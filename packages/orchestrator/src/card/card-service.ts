// CK1: the payment service client (the routes of the node dev's message, sections 2, 4, 5 and 6). The card key is a
// bearer secret: it goes in the Authorization header only, and an error carries a status, an error/reason word and a
// transport word, never a header, a body we sent or a URL.
import { isAddress } from 'ethers';

/** The open's own bound: above the service's 170 s create deadline. */
export const OPEN_TIMEOUT_MS = 180_000;
/** Every other call's bound. */
export const READ_TIMEOUT_MS = 20_000;

export interface Headroom {
  availableMicro: bigint;
  heldMicro: bigint;
  spentInWindowMicro: bigint;
  dailyCapMicro: bigint;
  sessionCapMicro: bigint;
}
export type ConnectState = 'pending' | 'approved' | 'denied' | 'expired' | 'removed';
export interface ConnectStatus { state: ConnectState; keyId?: string; account?: string }
export interface ConnectStart { userCode: string; keyId: string; verifyUrl: string; expiresIn: number; interval: number }
/** A service answer of any status, or none (a dropped connection, the bound). */
export type ServiceAnswer =
  | { kind: 'answer'; status: number; body: Record<string, unknown>; retryAfterMs?: number }
  | { kind: 'no-answer'; timedOut: boolean };
export type SessionKeyState = { state: 'none' } | { state: 'pending' } | { state: 'done'; jobId: bigint };

export class CardServiceError extends Error {
  constructor(
    readonly kind: 'answer' | 'no-answer' | 'malformed',
    message: string,
    readonly status?: number,
    readonly error?: string,
    readonly reason?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'CardServiceError';
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** FABSTIR_CARD_SERVICE_URL: https (plain http only on a loopback host), no credentials, query or fragment. */
export function parseCardServiceUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(`FABSTIR_CARD_SERVICE_URL is not a URL: ${JSON.stringify(raw)}`); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) {
    throw new Error('FABSTIR_CARD_SERVICE_URL must be https:// (plain http only on this computer)');
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new Error('FABSTIR_CARD_SERVICE_URL must hold no credentials, query or fragment');
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/** Retry-After as ms: delta-seconds or an HTTP date; anything else is ignored. */
function retryAfterOf(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (raw === null) return undefined;
  if (/^\d+$/.test(raw.trim())) return Number(raw.trim()) * 1000;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

const word = (v: unknown) => (typeof v === 'string' && v.length <= 64 ? v : undefined);
const micro = (v: unknown): bigint | undefined => (typeof v === 'string' && /^\d{1,30}$/.test(v) ? BigInt(v) : undefined);

function malformed(what: string): CardServiceError {
  return new CardServiceError('malformed', `the payment service sent a malformed answer to ${what}`);
}

export class CardService {
  private readonly base: string;
  private readonly readTimeoutMs: number;
  private readonly openTimeoutMs: number;

  constructor(opts: { baseUrl: string; readTimeoutMs?: number; openTimeoutMs?: number }) {
    this.base = parseCardServiceUrl(opts.baseUrl);
    this.readTimeoutMs = opts.readTimeoutMs ?? READ_TIMEOUT_MS;
    this.openTimeoutMs = opts.openTimeoutMs ?? OPEN_TIMEOUT_MS;
  }

  /** One call; never throws: an answer of any status, or no answer. */
  private async call(method: 'GET' | 'POST', path: string, opts: { key?: string; body?: string; timeoutMs?: number } = {}): Promise<ServiceAnswer> {
    const headers: Record<string, string> = {};
    if (opts.key !== undefined) headers.authorization = `Bearer ${opts.key}`;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        method, headers, body: opts.body, redirect: 'error',
        signal: AbortSignal.timeout(opts.timeoutMs ?? this.readTimeoutMs),
      });
    } catch (e: any) {
      return { kind: 'no-answer', timedOut: e?.name === 'TimeoutError' || e?.name === 'AbortError' };
    }
    let body: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(await res.text());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed;
    } catch { /* not JSON: an empty body */ }
    const after = retryAfterOf(res);
    return { kind: 'answer', status: res.status, body, ...(after !== undefined ? { retryAfterMs: after } : {}) };
  }

  /** A read: the 2xx body, else a CardServiceError (answer with status and words, or no-answer). */
  private async read(method: 'GET' | 'POST', path: string, what: string, opts: { key?: string; body?: string } = {}): Promise<Record<string, unknown>> {
    const a = await this.call(method, path, opts);
    if (a.kind === 'no-answer') {
      throw new CardServiceError('no-answer', `the payment service did not answer ${what} (${a.timedOut ? 'timed out' : 'no connection'})`);
    }
    if (a.status < 200 || a.status > 299) {
      const error = word(a.body.error);
      const reason = word(a.body.reason);
      // The wait: the Retry-After header, else the body's retryAfter in seconds (every connect-route 429 carries it)
      const bodyWait = typeof a.body.retryAfter === 'number' && Number.isFinite(a.body.retryAfter) && a.body.retryAfter >= 0 ? a.body.retryAfter * 1000 : undefined;
      throw new CardServiceError('answer', `the payment service answered ${a.status}${error ?? reason ? ` ${error ?? reason}` : ''} to ${what}`,
        a.status, error, reason, a.retryAfterMs ?? bodyWait);
    }
    return a.body;
  }

  async connectInfo(): Promise<{ enabled: boolean; paused: boolean }> {
    const b = await this.read('GET', '/connect/info', 'connect/info');
    if (typeof b.enabled !== 'boolean' || typeof b.paused !== 'boolean') throw malformed('connect/info');
    return { enabled: b.enabled, paused: b.paused };
  }

  async connectStart(keyHash: string, label: string): Promise<ConnectStart> {
    const b = await this.read('POST', '/connect/start', 'connect/start', { body: JSON.stringify({ keyHash, label }) });
    const ok = typeof b.userCode === 'string' && b.userCode.length > 0 && typeof b.keyId === 'string' && /^[0-9a-f]{12}$/.test(b.keyId)
      && typeof b.verifyUrl === 'string' && b.verifyUrl.length > 0 && Number.isFinite(b.expiresIn) && Number.isFinite(b.interval);
    if (!ok) throw malformed('connect/start');
    return { userCode: b.userCode as string, keyId: b.keyId as string, verifyUrl: b.verifyUrl as string, expiresIn: b.expiresIn as number, interval: b.interval as number };
  }

  async connectStatus(key: string): Promise<ConnectStatus> {
    const b = await this.read('GET', '/connect/status', 'connect/status', { key });
    const states: ConnectState[] = ['pending', 'approved', 'denied', 'expired', 'removed'];
    if (!states.includes(b.state as ConnectState)) throw malformed('connect/status');
    if (b.state !== 'approved') return { state: b.state as ConnectState };
    if (typeof b.keyId !== 'string' || !/^[0-9a-f]{12}$/.test(b.keyId) || typeof b.account !== 'string' || b.account.length === 0) {
      throw malformed('connect/status');
    }
    return { state: 'approved', keyId: b.keyId, account: b.account };
  }

  async selfRemove(key: string): Promise<ServiceAnswer> {
    return this.call('POST', '/agents/self-remove', { key });
  }

  async headroom(key: string): Promise<Headroom> {
    const b = await this.read('GET', '/headroom?kind=chat', 'the headroom read', { key });
    const f = {
      availableMicro: micro(b.availableMicro), heldMicro: micro(b.heldMicro), spentInWindowMicro: micro(b.spentInWindowMicro),
      dailyCapMicro: micro(b.dailyCapMicro), sessionCapMicro: micro(b.sessionCapMicro),
    };
    if (Object.values(f).some((v) => v === undefined)) throw malformed('the headroom read');
    return f as Headroom;
  }

  async hosts(): Promise<string[]> {
    const b = await this.read('GET', '/hosts', 'the hosts list');
    if (!Array.isArray(b.hosts) || !b.hosts.every((h) => typeof h === 'string' && isAddress(h))) throw malformed('the hosts list');
    return (b.hosts as string[]).map((h) => h.toLowerCase());
  }

  /** POST session with the exact bytes given (a retry must send the same ones). Never throws. `timeoutMs`: a retry's
   *  bound when less than the open's own is left of its window (review round 1). */
  async openSession(key: string, bodyBytes: string, timeoutMs?: number): Promise<ServiceAnswer> {
    return this.call('POST', '/session', { key, body: bodyBytes, timeoutMs: Math.min(timeoutMs ?? this.openTimeoutMs, this.openTimeoutMs) });
  }

  async endSession(key: string, jobId: bigint): Promise<ServiceAnswer> {
    return this.call('POST', '/session/end', { key, body: JSON.stringify({ jobId: jobId.toString() }) });
  }

  async sessionKey(key: string, idempotencyKey: string): Promise<SessionKeyState> {
    const b = await this.read('GET', `/session-key/${encodeURIComponent(idempotencyKey)}`, 'the session-key read', { key });
    if (b.state === 'none' || b.state === 'pending') return { state: b.state };
    if (b.state === 'done' && typeof b.jobId === 'string' && /^\d{1,30}$/.test(b.jobId)) return { state: 'done', jobId: BigInt(b.jobId) };
    throw malformed('the session-key read');
  }
}
