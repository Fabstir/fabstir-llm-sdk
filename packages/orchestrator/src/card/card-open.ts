// CK1 section 5 (plan D12-D18): the card branch of the pool. One open sizes the hold from a fresh headroom read, picks a
// host, checks it answers, asks the payment service under ONE idempotency key whose exact body is resent on every
// retry, records the job, and joins the session with the authorisation. No chain write anywhere.
import type { CardService, Headroom, ServiceAnswer } from './card-service';
import { redactUrls } from '../openai/errors';
import { CardServiceError } from './card-service';
import {
  Breaker, CardCode, CardError, OpenLimiter, RefusalMemory, cardError, creditsCode, sizeHold, withBound,
} from './card-refusals';

const RETRY_WINDOW_MS = 180_000;    // "for at most three minutes"
const DEFAULT_WAIT_MS = 5_000;      // a retry with no Retry-After
const HOSTS_TTL_MS = 60_000;        // "keep your copy 60 seconds"
const FRESH_MS = 2_000;             // a headroom read this young is fresh (the gate's read reused by the open)
const REMEMBER_MS = 15_000;
const HEALTH_TIMEOUT_MS = 3_000;
const REGISTER_BOUND_MS = 20_000;

export interface SessionAuthorisation { scheme: string; signature: string; clientAddress: string }

export type OpenVerdict =
  | { kind: 'ok'; sessionId: bigint; jobId: bigint; authorisation: SessionAuthorisation }
  | { kind: 'retry'; uncertain: boolean; waitMs: number | 'random-15-60' }
  | { kind: 'refuse'; code: CardCode | 'INSUFFICIENT_BALANCE'; scope: 'account' | 'model'; rememberMs: number; reason?: string; bug?: boolean }
  | { kind: 'next-host'; reason: string }
  | { kind: 'not-now' }
  | { kind: 'bug'; reason: string };

const id = (v: unknown): bigint | undefined =>
  typeof v === 'string' && /^\d{1,30}$/.test(v) ? BigInt(v) : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : undefined;

function authorisationOf(v: unknown): SessionAuthorisation | undefined {
  const a = v as any;
  return a && typeof a.scheme === 'string' && typeof a.signature === 'string' && typeof a.clientAddress === 'string'
    ? { scheme: a.scheme, signature: a.signature, clientAddress: a.clientAddress } : undefined;
}

/** The message's table in section 5, as one pure function. */
export function classifyOpen(a: ServiceAnswer): OpenVerdict {
  if (a.kind === 'no-answer') return { kind: 'retry', uncertain: true, waitMs: DEFAULT_WAIT_MS };
  const b = a.body;
  const has = (w: string) => b.error === w || b.reason === w;
  // A reason word from the service, cut to 64 characters (it reaches the client's message)
  const reason = (typeof b.reason === 'string' ? b.reason : typeof b.error === 'string' ? b.error : `HTTP ${a.status}`).slice(0, 64);
  if (a.status >= 200 && a.status <= 299) {
    const sessionId = id(b.sessionId);
    const jobId = id(b.jobId);
    const authorisation = authorisationOf(b.authorisation);
    // A 2xx that names no whole session: one may exist all the same; the same key replays it
    if (sessionId === undefined || jobId === undefined || !authorisation) return { kind: 'retry', uncertain: true, waitMs: DEFAULT_WAIT_MS };
    return { kind: 'ok', sessionId, jobId, authorisation };
  }
  if (a.status === 401) return { kind: 'refuse', code: 'CARD_DISCONNECTED', scope: 'account', rememberMs: 60_000 };
  if (a.status === 503 && has('agent_keys_paused')) return { kind: 'refuse', code: 'CARD_PAUSED', scope: 'account', rememberMs: 60_000 };
  if (a.status === 409 && has('in_flight')) return { kind: 'retry', uncertain: true, waitMs: a.retryAfterMs ?? DEFAULT_WAIT_MS };
  if (a.status === 422) return { kind: 'bug', reason };
  if (a.status === 502 && has('chain_error')) return { kind: 'retry', uncertain: false, waitMs: 'random-15-60' };
  if (a.status === 503 || a.status === 500) return { kind: 'not-now' };
  if (a.status >= 502) return { kind: 'retry', uncertain: true, waitMs: a.retryAfterMs ?? DEFAULT_WAIT_MS };   // chain_pending, a gateway
  if (a.status === 403) {
    if (has('INSUFFICIENT_BALANCE')) return { kind: 'refuse', code: 'INSUFFICIENT_BALANCE', scope: 'account', rememberMs: REMEMBER_MS };
    if (has('DAILY_CAP_EXCEEDED')) return { kind: 'refuse', code: 'CARD_DAILY_CAP', scope: 'account', rememberMs: REMEMBER_MS };
    if (has('RATE_LIMITED')) return { kind: 'refuse', code: 'CARD_OPENS_RATE', scope: 'account', rememberMs: 60_000 };
    if (has('HOST_NOT_ALLOWED') || has('HOST_PRIVATE') || has('MODEL_NOT_PRICED')) return { kind: 'next-host', reason };
    if (has('MODEL_KIND_MISMATCH')) return { kind: 'refuse', code: 'CARD_REFUSED', scope: 'model', rememberMs: REMEMBER_MS, reason };
    return { kind: 'refuse', code: 'CARD_REFUSED', scope: 'account', rememberMs: REMEMBER_MS, reason, ...(has('KEY_SCOPE') ? { bug: true } : {}) };
  }
  if (a.status === 400) return { kind: 'refuse', code: 'CARD_REFUSED', scope: 'account', rememberMs: REMEMBER_MS, reason, bug: true };
  return { kind: 'refuse', code: 'CARD_REFUSED', scope: 'account', rememberMs: REMEMBER_MS, reason };
}

export interface HostCandidate { address: string; apiUrl: string; isActive?: boolean; metadata?: unknown }

/** The SDK instance that will join the session: signed in with the identity key, given no seed (plan D6). */
export interface CardSdk {
  getWsClientAddress(): string;
  getSessionManager(): any;
}

export interface OpenerDeps {
  service: Pick<CardService, 'headroom' | 'hosts' | 'openSession'>;
  cardKey: () => string;
  depositMicro: bigint;
  chainId: number;
  /** FABSTIR_HOST. */
  namedHost?: string;
  creditsUrl: string;
  makeSdk: () => Promise<CardSdk>;
  registry: {
    hostInfo(address: string): Promise<HostCandidate>;
    hostsForModel(modelId: string): Promise<HostCandidate[]>;
    toolCalling(apiUrl: string, address: string): Promise<string>;
  };
  /** A registry entry with no access rule, or a public one (`hostAdmits(metadata, undefined)`). */
  isPublic: (metadata: unknown) => boolean;
  health: (apiUrl: string) => Promise<boolean>;
  modelIdOf: (model: string) => Promise<string>;
  limiter: OpenLimiter;
  refusals: RefusalMemory;
  breaker: Breaker;
  /** The state file: the job after a 200; the idempotency key from before the first POST until the outcome is known. */
  state: {
    addJob(jobId: bigint, openedAt: number): void;
    addPendingKey(idempotencyKey: string, since: number): void;
    removePendingKey(idempotencyKey: string): void;
    /** Marks the key of an open out now, so the reporter never asks about it (review round 2). */
    hold(idempotencyKey: string): void;
    release(idempotencyKey: string): void;
  };
  /** POST session/end with D27's rules (sessions module). */
  reportEnd: (jobId: bigint) => Promise<void>;
  /** The session-key follow-up after giving up on an uncertain open (sessions module). */
  followUp: (idempotencyKey: string) => void;
  onDisconnected?: () => void;
  log: (line: string) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  uuid: () => string;
}

export interface OpenedSession {
  sdk: CardSdk;
  sessionId: bigint;
  jobId: bigint;
  host: string;
  apiUrl: string;
  authorisation: SessionAuthorisation;
  depositMicro: bigint;
  openedAt: number;
}

/** µUSDC as the SDK's decimal string ("2", "1.234567"). */
export function microToUsdc(micro: bigint): string {
  const frac = (micro % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${micro / 1_000_000n}${frac ? `.${frac}` : ''}`;
}

/** GET <apiUrl>/v1/health: a 2xx with a status, within 3 s (as sdk-core's own check). */
export async function checkHealth(apiUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${apiUrl.replace(/\/+$/, '')}/v1/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    if (!res.ok) return false;
    const body: any = await res.json();
    return typeof body?.status === 'string';
  } catch {
    return false;
  }
}

export class CardOpener {
  private headroomAt = -Infinity;
  private headroomValue?: Headroom;
  private headroomInFlight?: Promise<Headroom>;
  private listed?: { at: number; hosts: Set<string> };
  private readonly toolCallingCache = new Map<string, { at: number; support: string }>();

  constructor(private readonly d: OpenerDeps) {}

  private err(code: CardCode, detail: { reason?: string; model?: string; why?: string } = {}): CardError {
    return cardError(code, detail, this.d.creditsUrl);
  }

  /** A headroom read no older than `maxAgeMs`; concurrent callers share one request. Failures are coded. */
  async freshHeadroom(maxAgeMs = FRESH_MS): Promise<Headroom> {
    if (this.headroomValue && this.d.now() - this.headroomAt < maxAgeMs) return this.headroomValue;   // 0: always a new read
    if (!this.headroomInFlight) {
      this.headroomInFlight = this.d.service.headroom(this.d.cardKey())
        .then((h) => { this.headroomValue = h; this.headroomAt = this.d.now(); return h; })
        .finally(() => { this.headroomInFlight = undefined; });
    }
    try {
      return await this.headroomInFlight;
    } catch (e) {
      throw this.readFailure(e);
    }
  }

  /** The last headroom read if it is no older than `maxAgeMs` (the status route's 15 s copy), else undefined. */
  cachedHeadroom(maxAgeMs: number): Headroom | undefined {
    return this.headroomValue && this.d.now() - this.headroomAt < maxAgeMs ? this.headroomValue : undefined;
  }

  private readFailure(e: unknown): CardError {
    if (e instanceof CardServiceError && e.kind === 'answer' && e.status === 401) return this.disconnected();
    if (e instanceof CardServiceError && e.status === 503 && (e.error === 'agent_keys_paused' || e.reason === 'agent_keys_paused')) {
      const err = this.err('CARD_PAUSED');
      this.d.refusals.rememberAccount(err, 60_000);
      return err;
    }
    return this.err('CARD_SERVICE_UNAVAILABLE');
  }

  private disconnected(): CardError {
    const err = this.err('CARD_DISCONNECTED');
    this.d.refusals.rememberAccount(err, 60_000);
    this.d.onDisconnected?.();
    return err;
  }

  /** D29: the gate's check for a request no live session can serve. Undefined: let it through. */
  async gateCheck(model: string): Promise<CardError | undefined> {
    const remembered = this.d.refusals.answerFor(model, this.d.namedHost) ?? this.d.breaker.check();
    if (remembered) return remembered;
    let h: Headroom;
    try { h = await this.freshHeadroom(); } catch (e) { return e as CardError; }
    const sized = sizeHold(h, this.d.depositMicro);
    if ('code' in sized) {
      const err = this.err(sized.code);
      this.d.refusals.rememberAccount(err, REMEMBER_MS);
      return err;
    }
    return undefined;
  }

  async open(model: string, opts: { remainingBudgetMicro: bigint }): Promise<OpenedSession> {
    const remembered = this.d.refusals.answerFor(model, this.d.namedHost) ?? this.d.breaker.check();
    if (remembered) throw remembered;

    const sized = sizeHold(await this.freshHeadroom(), this.d.depositMicro);
    if ('code' in sized) {
      const err = this.err(sized.code);
      this.d.refusals.rememberAccount(err, REMEMBER_MS);
      throw err;
    }
    if (sized.hold > opts.remainingBudgetMicro) {
      throw Object.assign(new Error(`Budget exceeded: a session of ${microToUsdc(sized.hold)} USDC would pass FABSTIR_MAX_TOTAL_DEPOSIT `
        + `(${microToUsdc(opts.remainingBudgetMicro)} USDC left while the open sessions hold the rest)`), { code: 'CAP_EXCEEDED_SDK_BUDGET' });
    }

    const modelId = (await this.d.modelIdOf(model)).toLowerCase();
    const candidates = this.d.namedHost ? [await this.d.registry.hostInfo(this.d.namedHost)] : await this.autoCandidates(model, modelId);
    if (candidates.length === 0) throw this.err('CARD_NO_HOST', { model });

    const sdk = await this.d.makeSdk();
    const clientAddress = sdk.getWsClientAddress();   // the SDK that joins the session, read before the POST
    let lastRefusal: CardError | undefined;
    for (const host of candidates) {
      if (!host.apiUrl || !(await this.d.health(host.apiUrl))) {
        this.d.log(`[fabstir-card] host ${host.address} did not answer its health check; not funded`);
        if (this.d.namedHost) throw this.err('CARD_HOST_UNREACHABLE', { reason: host.address });
        continue;
      }
      const verdict = await this.openAt(host, model, modelId, sized.hold, clientAddress);
      if ('refused' in verdict) {
        lastRefusal = verdict.refused;
        this.d.refusals.rememberHost(host.address, model, verdict.refused, REMEMBER_MS);
        if (this.d.namedHost) throw verdict.refused;
        continue;
      }
      return this.register(sdk, host, model, sized.hold, verdict);
    }
    throw lastRefusal ?? this.err('CARD_NO_HOST', { model });
  }

  private async autoCandidates(model: string, modelId: string): Promise<HostCandidate[]> {
    if (!this.listed || this.d.now() - this.listed.at >= HOSTS_TTL_MS) {
      let hosts: string[];
      try { hosts = await this.d.service.hosts(); } catch { throw this.err('CARD_SERVICE_UNAVAILABLE'); }
      this.listed = { at: this.d.now(), hosts: new Set(hosts) };
    }
    const listed = this.listed.hosts;
    const all = await this.d.registry.hostsForModel(modelId);
    const fit = all.filter((h) => listed.has(h.address.toLowerCase()) && this.d.isPublic(h.metadata) && h.isActive !== false
      && !!h.apiUrl && !this.d.refusals.hostRefused(h.address, model));
    const tiers: HostCandidate[][] = [[], []];
    for (const h of fit) tiers[(await this.toolCalling(h)) === 'supported' ? 0 : 1].push(h);
    return [...this.shuffle(tiers[0]), ...this.shuffle(tiers[1])];
  }

  private async toolCalling(h: HostCandidate): Promise<string> {
    const cached = this.toolCallingCache.get(h.apiUrl);
    if (cached && this.d.now() - cached.at < HOSTS_TTL_MS) return cached.support;
    const support = await this.d.registry.toolCalling(h.apiUrl, h.address).catch(() => 'unknown');
    this.toolCallingCache.set(h.apiUrl, { at: this.d.now(), support });
    return support;
  }

  private shuffle<T>(xs: T[]): T[] {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(this.d.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  /**
   * One session at one host, under one key: retried with the same bytes until it answers or the window closes. The key is
   * in the state file before the first POST and leaves it only on a definitive answer (or, after a 200, once the job is
   * recorded); any other way out - the window closing, a 503 after an uncertain answer, the opens limit, an exception, a
   * kill - leaves it to the session-key follow-up (review round 1: no open whose outcome is unknown is ever forgotten).
   */
  private async openAt(host: HostCandidate, model: string, modelId: string, hold: bigint, clientAddress: string)
    : Promise<(Extract<OpenVerdict, { kind: 'ok' }> & { idempotencyKey: string }) | { refused: CardError }> {
    const idempotencyKey = this.d.uuid();
    const bytes = JSON.stringify({ host: host.address, modelId, depositMicro: hold.toString(), clientAddress, kind: 'chat', idempotencyKey });
    let windowStart: number | undefined;
    let uncertain = false;
    let sent = false;
    let outcome: 'ok' | 'definitive' | 'unknown' = 'unknown';
    // After an answer that left a session possible, no later answer is definitive for this key (review round 2)
    const settle = () => { outcome = uncertain ? 'unknown' : 'definitive'; };
    this.d.state.hold(idempotencyKey);
    this.d.state.addPendingKey(idempotencyKey, this.d.now());
    try {
      for (;;) {
        const windowEnd = windowStart === undefined ? undefined : windowStart + RETRY_WINDOW_MS;
        try {
          await this.d.limiter.slot(windowEnd ?? this.d.now() + 60_000);
        } catch (e) {
          if (!sent) { outcome = 'definitive'; throw e; }   // nothing was ever sent: no session can exist
          break;                                             // the opens limit is full to the window's end: give up
        }
        const left = windowEnd === undefined ? undefined : windowEnd - this.d.now();
        if (left !== undefined && left <= 0) break;
        sent = true;
        const v = classifyOpen(await this.d.service.openSession(this.d.cardKey(), bytes, left));
        switch (v.kind) {
          case 'ok': outcome = 'ok'; return { ...v, idempotencyKey };
          case 'next-host': settle(); return { refused: this.err('CARD_HOST_REFUSED', { reason: v.reason }) };
          case 'bug':
            settle();
            this.d.log(`[fabstir-card] the payment service answered 422 ${v.reason} to a session request: a bug in the daemon`);
            throw this.err('CARD_OPEN_BUG', { reason: v.reason });
          case 'not-now': {
            if (uncertain) break;   // says nothing of the earlier attempt: give up and follow it up
            outcome = 'definitive';
            const err = this.err('CARD_SERVICE_UNAVAILABLE');
            this.d.refusals.rememberAccount(err, 15_000 + Math.floor(this.d.random() * 45_000));
            throw err;
          }
          case 'refuse': settle(); throw await this.refusal(v, model);
          case 'retry': {
            uncertain ||= v.uncertain;
            windowStart ??= this.d.now();
            const wait = v.waitMs === 'random-15-60' ? 15_000 + Math.floor(this.d.random() * 45_000) : v.waitMs;
            if (this.d.now() + wait >= windowStart + RETRY_WINDOW_MS) break;
            await this.d.sleep(wait);
            continue;
          }
        }
        break;   // not-now after an uncertain answer
      }
      // The window closed: remembered 15 s, so the coding tool's retry opens nothing new under a new key
      if (!uncertain) outcome = 'definitive';
      const err = this.err(uncertain ? 'CARD_OPEN_UNCERTAIN' : 'CARD_SERVICE_UNAVAILABLE');
      this.d.refusals.rememberAccount(err, REMEMBER_MS);
      throw err;
    } finally {
      this.d.state.release(idempotencyKey);   // released before any follow-up can look at it
      if (outcome === 'definitive') this.d.state.removePendingKey(idempotencyKey);
      else if (outcome === 'unknown') this.d.followUp(idempotencyKey);
      // 'ok': removed by register once the job is recorded
    }
  }

  private async refusal(v: Extract<OpenVerdict, { kind: 'refuse' }>, model: string): Promise<CardError> {
    if (v.code === 'CARD_DISCONNECTED') return this.disconnected();
    let err: CardError;
    if (v.code === 'INSUFFICIENT_BALANCE') {
      // The 403 body does not say which: read headroom afresh (node dev's answer to point 1)
      try { err = this.err(creditsCode(await this.freshHeadroom(0))); } catch { err = this.err('CARD_NOT_ENOUGH_CREDITS'); }
    } else {
      err = this.err(v.code, { reason: v.reason });
    }
    if (v.bug) this.d.log(`[fabstir-card] the payment service refused a session request (${v.reason}): a bug in the daemon`);
    if (v.scope === 'model') this.d.refusals.rememberModel(model, err, v.rememberMs);
    else this.d.refusals.rememberAccount(err, v.rememberMs);
    return err;
  }

  private async register(sdk: CardSdk, host: HostCandidate, model: string, hold: bigint, ok: Extract<OpenVerdict, { kind: 'ok' }> & { idempotencyKey: string }): Promise<OpenedSession> {
    const openedAt = this.d.now();
    try {
      this.d.state.addJob(ok.jobId, openedAt);   // first: a crash from here on still reports it
      this.d.state.removePendingKey(ok.idempotencyKey);
      // Bounded: the SDK's delivery of the authorisation to the host has no bound of its own (review round 3)
      await withBound(sdk.getSessionManager().registerDelegatedSession({
        sessionId: ok.sessionId, jobId: ok.jobId, hostUrl: host.apiUrl, hostAddress: host.address, model, chainId: this.d.chainId,
        depositAmount: microToUsdc(hold), pricePerToken: 0, proofInterval: 1000, duration: 14400,
        authorisation: ok.authorisation, nodeHttpUrl: host.apiUrl, conversationLog: false,
      }), REGISTER_BOUND_MS, 'SESSION_AUTH_TIMEOUT', 'the host (the session authorisation)');
    } catch (e: any) {
      // Paid for, with no socket: endSession would send nothing. Reported at once, and counted.
      await this.d.reportEnd(ok.jobId).catch(() => undefined);
      const cause = redactUrls(typeof e?.code === 'string' ? `${e.code}: ${e.message}` : String(e?.message ?? e)).slice(0, 200);
      this.d.breaker.count(`the host did not take the session (${typeof e?.code === 'string' ? e.code : 'registration failed'})`);
      throw this.err('CARD_SESSION_SETUP_FAILED', { reason: cause });
    }
    return { sdk, sessionId: ok.sessionId, jobId: ok.jobId, host: host.address, apiUrl: host.apiUrl, authorisation: ok.authorisation, depositMicro: hold, openedAt };
  }
}
