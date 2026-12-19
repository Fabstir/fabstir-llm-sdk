// CK1 D14, D15, D20, D21, D31: how a card refusal is named and answered, the hold's size, the memory of refusals, the
// stop after two failed sessions and the three opens a minute.
import type { Headroom } from './card-service';

/** The contract's minimum deposit (0.5 USDC), which the service does not check. */
export const MIN_HOLD_MICRO = 500_000n;
const STOP_MS = 10 * 60_000;

export const CARD_ANSWERS = {
  CARD_NO_CREDITS: { status: 402, type: 'payment_required' },
  CARD_CREDITS_HELD: { status: 402, type: 'payment_required' },
  CARD_NOT_ENOUGH_CREDITS: { status: 402, type: 'payment_required' },
  CARD_DISCONNECTED: { status: 401, type: 'authentication_error' },
  CARD_PAUSED: { status: 503, type: 'server_error' },
  CARD_DAILY_CAP: { status: 429, type: 'rate_limit_error' },
  CARD_OPENS_RATE: { status: 429, type: 'rate_limit_error' },
  CARD_HOST_REFUSED: { status: 403, type: 'permission_error' },
  CARD_REFUSED: { status: 403, type: 'permission_error' },
  CARD_SERVICE_UNAVAILABLE: { status: 503, type: 'server_error' },
  CARD_OPEN_UNCERTAIN: { status: 503, type: 'server_error' },
  CARD_STOPPED: { status: 503, type: 'server_error' },
  CARD_NO_HOST: { status: 503, type: 'server_error' },
  CARD_HOST_UNREACHABLE: { status: 503, type: 'server_error' },
  CARD_SESSION_CAP_LOW: { status: 503, type: 'server_error' },
  CARD_NOT_READY: { status: 503, type: 'server_error' },
  CARD_SESSION_SETUP_FAILED: { status: 502, type: 'server_error' },
  CARD_OPEN_BUG: { status: 500, type: 'server_error' },
} as const satisfies Record<string, { status: number; type: string }>;

export type CardCode = keyof typeof CARD_ANSWERS;

export interface CardDetail {
  /** The service's reason word (HOST_PRIVATE, KEY_SCOPE, ...). */
  reason?: string;
  model?: string;
  /** Why new sessions are stopped, or why the daemon is not ready. */
  why?: string;
}

export class CardError extends Error {
  readonly httpStatus: number;
  constructor(readonly code: CardCode, message: string, readonly reason?: string) {
    super(message);
    this.name = 'CardError';
    this.httpStatus = CARD_ANSWERS[code].status;
  }
}

function messageOf(code: CardCode, d: CardDetail, creditsUrl?: string): string {
  switch (code) {
    case 'CARD_NO_CREDITS': return `You have no card credits left: buy credits at ${creditsUrl ?? 'the Platformless AI page'}.`;
    case 'CARD_CREDITS_HELD': return 'Your credits are held by sessions still open on another computer or on the web page; they return when those end.';
    case 'CARD_NOT_ENOUGH_CREDITS': return `Not enough card credits are available: buy credits at ${creditsUrl ?? 'the Platformless AI page'}, or wait for sessions open elsewhere to end.`;
    case 'CARD_DISCONNECTED': return 'This computer was disconnected from your account: run connect again.';
    case 'CARD_PAUSED': return 'Card coding is paused by Platformless AI.';
    case 'CARD_DAILY_CAP': return 'You have reached today\'s card spending limit.';
    case 'CARD_OPENS_RATE': return 'Too many new sessions were opened this minute; try again in a minute.';
    case 'CARD_HOST_REFUSED': return `This host cannot serve your account or this model by card (${d.reason ?? 'refused'}).`;
    case 'CARD_REFUSED': return `The payment service refused the session (${d.reason ?? 'refused'}).`;
    case 'CARD_SERVICE_UNAVAILABLE': return 'Cannot open a session through the payment service now; sessions already open go on working.';
    case 'CARD_OPEN_UNCERTAIN': return 'The session did not open in time; try again shortly.';
    case 'CARD_STOPPED': return `New sessions are stopped for ten minutes: ${d.why ?? 'two sessions in a row failed'}.`;
    case 'CARD_NO_HOST': return `No host serves ${d.model ?? 'this model'} by card now.`;
    case 'CARD_HOST_UNREACHABLE': return `The host does not answer now${d.reason ? ` (${d.reason})` : ''}; nothing was paid.`;
    case 'CARD_SESSION_CAP_LOW': return 'The payment service\'s per-session limit is below the minimum session deposit (0.5 USDC).';
    case 'CARD_NOT_READY': return `The card daemon is not ready: ${d.why ?? 'waiting for the payment service'}.`;
    case 'CARD_SESSION_SETUP_FAILED': return `The session opened but its host did not take it (${d.reason ?? 'failed'}); it was ended and its credits return.`;
    case 'CARD_OPEN_BUG': return `The daemon sent a session request the payment service could not take (${d.reason ?? 'conflict'}): a bug, please report it.`;
  }
}

export function cardError(code: CardCode, detail: CardDetail = {}, creditsUrl?: string): CardError {
  return new CardError(code, messageOf(code, detail, creditsUrl), detail.reason);
}

/** Held or none (node dev's answer to point 1): held when holds exist and would cover the minimum once they end. */
export function creditsCode(h: Headroom): 'CARD_CREDITS_HELD' | 'CARD_NO_CREDITS' {
  return h.heldMicro > 0n && h.availableMicro + h.heldMicro >= MIN_HOLD_MICRO ? 'CARD_CREDITS_HELD' : 'CARD_NO_CREDITS';
}

/** D15: the hold, or the code that says why none can be opened: the smallest term's (ties: what is available, then the day). */
export function sizeHold(h: Headroom, depositMicro: bigint): { hold: bigint } | { code: CardCode } {
  const dayLeft = h.dailyCapMicro > h.spentInWindowMicro ? h.dailyCapMicro - h.spentInWindowMicro : 0n;
  const terms = [depositMicro, h.sessionCapMicro, h.availableMicro, dayLeft];
  const hold = terms.reduce((a, b) => (b < a ? b : a));
  if (hold >= MIN_HOLD_MICRO) return { hold };
  // The term that limited the hold decides the answer; a tie goes to what is available (review round 1)
  if (h.availableMicro <= hold) return { code: creditsCode(h) };
  if (dayLeft <= hold) return { code: 'CARD_DAILY_CAP' };
  return { code: 'CARD_SESSION_CAP_LOW' };
}

/** D20: refusals answered from memory instead of asking the service again on every retry of the coding tool's. */
export class RefusalMemory {
  private account?: { err: CardError; until: number };
  private readonly models = new Map<string, { err: CardError; until: number }>();
  private readonly hosts = new Map<string, { err: CardError; until: number }>();

  constructor(private readonly now: () => number) {}

  rememberAccount(err: CardError, ms: number): void { this.account = { err, until: this.now() + ms }; }
  rememberModel(model: string, err: CardError, ms: number): void { this.models.set(model, { err, until: this.now() + ms }); }
  rememberHost(host: string, model: string, err: CardError, ms: number): void {
    this.hosts.set(`${host.toLowerCase()} ${model}`, { err, until: this.now() + ms });
  }
  clearAccount(): void { this.account = undefined; }

  private live(e?: { err: CardError; until: number }): CardError | undefined {
    return e && this.now() < e.until ? e.err : undefined;
  }

  /** The answer for a request of this model (and, with a host named in the settings, that host's refusal). */
  answerFor(model: string, namedHost?: string): CardError | undefined {
    return this.live(this.account) ?? this.live(this.models.get(model))
      ?? (namedHost ? this.live(this.hosts.get(`${namedHost.toLowerCase()} ${model}`)) : undefined);
  }

  hostRefused(host: string, model: string): boolean {
    return this.live(this.hosts.get(`${host.toLowerCase()} ${model}`)) !== undefined;
  }
}

/** D21: two sessions in a row that opened and served nothing for a host reason stop opening for ten minutes. */
export class Breaker {
  private inRow = 0;
  private stoppedUntil = 0;
  private why = '';

  constructor(private readonly now: () => number) {}

  count(why: string): void {
    this.inRow += 1;
    if (this.inRow >= 2) {
      this.stoppedUntil = this.now() + STOP_MS;
      this.why = `two sessions in a row failed: ${why}`;
      this.inRow = 0;
    }
  }

  reset(): void { this.inRow = 0; }

  check(): CardError | undefined {
    return this.now() < this.stoppedUntil ? cardError('CARD_STOPPED', { why: this.why }) : undefined;
  }
}

/** `p`, or a rejection with `code` after `ms` (a call that may never answer). */
export function withBound<T>(p: Promise<T>, ms: number, code: string, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${what} did not answer in ${ms / 1000} s`), { code })), ms);
  })]).finally(() => { if (timer) clearTimeout(timer); });
}

/** D14: at most `max` POST session in any rolling minute, daemon-wide. */
export class OpenLimiter {
  private readonly stamps: number[] = [];

  constructor(private readonly now: () => number, private readonly sleep: (ms: number) => Promise<void>,
    private readonly max = 3, private readonly windowMs = 60_000) {}

  /** Take a place, waiting for one when it frees by `deadline`; otherwise CARD_OPENS_RATE. */
  async slot(deadline: number): Promise<void> {
    for (;;) {
      const t = this.now();
      while (this.stamps.length > 0 && this.stamps[0] <= t - this.windowMs) this.stamps.shift();
      if (this.stamps.length < this.max) { this.stamps.push(t); return; }
      const free = this.stamps[0] + this.windowMs;
      if (free > deadline) throw cardError('CARD_OPENS_RATE');
      await this.sleep(free - t);
    }
  }
}
