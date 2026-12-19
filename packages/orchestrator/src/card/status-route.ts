// CK1 section 8 (plan D32): GET /v1/card/status, which the kit's start script waits on (ready). Behind the local-only
// rule like every route; never offered to a sandbox (it is not in the OpenShell allowlist).
import type { Headroom } from './card-service';
import { answered } from '../openai/errors';

export const CARD_STATUS_PATH = '/v1/card/status';

export interface CardStatusDeps {
  ready(): boolean;
  /** Why it is not ready (shown only when it is not): wait, or run connect. */
  reason(): string | undefined;
  version(): string;
  account(): string | undefined;
  keyId(): string | undefined;
  /** The last headroom read no older than 15 s, or undefined: the route never waits on the payment service. */
  headroom(): Headroom | undefined;
  /** Start a read in the background when the copy is old (never awaited here). */
  refresh?(): void;
  sessions(): { jobId: string; model: string; depositMicro: string; openedAt: number }[];
}

export function mountCardStatus(app: { get: Function }, d: CardStatusDeps): void {
  app.get(CARD_STATUS_PATH, answered('card.status', async (_req: any, res: any) => {
    const h = d.headroom();
    if (!h) d.refresh?.();
    const dayLeft = h ? (h.dailyCapMicro > h.spentInWindowMicro ? h.dailyCapMicro - h.spentInWindowMicro : 0n) : undefined;
    const ready = d.ready();
    res.status(200).json({
      mode: 'card',
      ready,
      ...(ready ? {} : { reason: d.reason() ?? null }),
      version: d.version(),
      account: d.account() ?? null,
      keyId: d.keyId() ?? null,
      availableMicro: h ? h.availableMicro.toString() : null,
      sessionCapMicro: h ? h.sessionCapMicro.toString() : null,
      dayLeftMicro: dayLeft !== undefined ? dayLeft.toString() : null,
      openSessions: d.sessions(),
    });
  }, 503));
}
