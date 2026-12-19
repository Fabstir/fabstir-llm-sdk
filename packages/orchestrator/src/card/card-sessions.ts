// CK1 section 6 (plan D21-D25): card sessions while they run and when they leave. A turn that completes resets the stop
// after two; a forgotten grant (the host restarted) is posted again once; a session ends by closing its socket, or, when
// it never served a turn (no socket), by a report to session/end. Never a chain write.
import type { ToolCallingRequest, ToolCallingHandlers } from '@fabstir/sdk-core';
import { SessionAdapter, PromptOptions } from '../core/SessionAdapter';
import type { CardBranch, OrchestratorSession } from '../types';
import { hostRefusal, RequestError } from '../openai/errors';
import { withBound, type Breaker } from './card-refusals';
import type { CardOpener, OpenedSession, SessionAuthorisation } from './card-open';
import type { CardStateFile, EndReporter } from './state-file';

const REPOST_BOUND_MS = 20_000;   // postSessionAuth has no bound of its own (fetch's 300 s)

/**
 * The host forgot the grant (restarted) or refused the client, at ANY depth: the SDK wraps the init's
 * SESSION_INIT_ERROR {nodeCode SESSION_AUTH_DENIED} as WS_PROMPT_ERROR {details.originalError} on both prompt paths
 * (review round 1: matching the top level only, the re-post never fired on the real paths).
 */
function authDenied(err: any): boolean {
  for (let e = err, depth = 0; e && depth < 5; depth++) {
    if (e.code === 'SESSION_AUTH_DENIED' || (e.code === 'SESSION_INIT_ERROR' && e.details?.nodeCode === 'SESSION_AUTH_DENIED')) return true;
    e = e.details?.originalError ?? e.cause ?? e.details?.cause;
  }
  return false;
}



/** A failure that is the client's or the request's, or a host refusal that keeps the session: never a breaker count. */
function notTheHost(err: any, signal?: AbortSignal): boolean {
  if (signal?.aborted === true || err?.name === 'AbortError' || err instanceof RequestError) return true;
  const refusal = hostRefusal(err);
  return refusal !== undefined && !refusal.retire;   // e.g. DEPOSIT_CHECK_FAILED, IMAGE_INPUT_BUSY (review round 2)
}

export class CardSessionAdapter extends SessionAdapter {
  completedTurns = 0;
  /** Why the last failed turn failed, when it was the host's doing (D21). Cleared by a turn that completes. */
  hostFailure?: string;
  /** Refused again after the kept authorisation was posted again: counted toward the stop whatever the turns (message §6). */
  deniedAfterRepost = false;

  constructor(sdk: any, private readonly card: { apiUrl: string; authorisation: SessionAuthorisation; onTurnCompleted: () => void }) {
    super(sdk);
  }

  private async turn<T>(sessionId: bigint, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    let reposted = false;
    for (;;) {
      try {
        const result = await run();
        this.completedTurns += 1;
        this.hostFailure = undefined;
        this.card.onTurnCompleted();
        return result;
      } catch (err: any) {
        if (authDenied(err) && !reposted && signal?.aborted !== true) {
          reposted = true;
          try {
            await withBound(this.getSDK().getSessionManager().postSessionAuth(this.card.apiUrl, sessionId, this.card.authorisation), REPOST_BOUND_MS, 'SESSION_AUTH_TIMEOUT', 'the host');
            continue;   // the turn once more
          } catch (postErr: any) {
            this.hostFailure = `the host refused the authorisation (${postErr?.code ?? 'error'})`;
            throw postErr;
          }
        }
        if (!notTheHost(err, signal)) {
          if (authDenied(err)) {
            this.hostFailure = 'the host refused the session (SESSION_AUTH_DENIED)';
            this.deniedAfterRepost = reposted;
          } else {
            this.hostFailure = `the session failed (${err?.code ?? 'error'})`;
          }
        }
        throw err;
      }
    }
  }

  override sendPrompt(sessionId: bigint, prompt: string, systemPrompt?: string, onToken?: (token: string) => void, options?: PromptOptions) {
    return this.turn(sessionId, options?.signal, () => super.sendPrompt(sessionId, prompt, systemPrompt, onToken, options));
  }

  override sendMessages(sessionId: bigint, request: ToolCallingRequest, handlers: ToolCallingHandlers, options?: PromptOptions) {
    return this.turn(sessionId, options?.signal, () => super.sendMessages(sessionId, request, handlers, options));
  }

  override generateImage(sessionId: bigint, prompt: string, options?: { size?: string; steps?: number }) {
    return this.turn(sessionId, undefined, () => super.generateImage(sessionId, prompt, options));
  }
}

interface Live {
  jobId: bigint;
  model: string;
  depositMicro: bigint;
  openedAt: number;
  settled: boolean;
  unsubscribe: () => void;
}

export interface CardSessionsDeps {
  opener: Pick<CardOpener, 'open'>;
  reporter: Pick<EndReporter, 'report'>;
  state: Pick<CardStateFile, 'removeJob'>;
  breaker: Breaker;
  chainId: number;
  now: () => number;
  log: (line: string) => void;
}

/** The pool's card branch, less its ageing settings (the daemon adds idleMs and maxAgeMs). */
export class CardSessions implements Omit<CardBranch, 'idleMs' | 'maxAgeMs'> {
  private readonly live = new Map<SessionAdapter, Live>();
  private settledHandler?: (adapter: SessionAdapter) => void;

  constructor(private readonly d: CardSessionsDeps) {}

  now(): number { return this.d.now(); }
  onSettled(handler: (adapter: SessionAdapter) => void): void { this.settledHandler = handler; }
  isSettled(adapter: SessionAdapter): boolean { return this.live.get(adapter)?.settled === true; }
  openedAt(adapter: SessionAdapter): number { return this.live.get(adapter)?.openedAt ?? 0; }

  /** For /v1/card/status. */
  list(): { jobId: string; model: string; depositMicro: string; openedAt: number }[] {
    return [...this.live.values()].map((l) => ({ jobId: l.jobId.toString(), model: l.model, depositMicro: l.depositMicro.toString(), openedAt: l.openedAt }));
  }

  async open(model: string, remainingBudgetMicro: bigint): Promise<{ adapter: SessionAdapter; session: OrchestratorSession; depositUsdc: number }> {
    const s: OpenedSession = await this.d.opener.open(model, { remainingBudgetMicro });
    const adapter = new CardSessionAdapter(s.sdk, { apiUrl: s.apiUrl, authorisation: s.authorisation, onTurnCompleted: () => this.d.breaker.reset() });
    const live: Live = { jobId: s.jobId, model, depositMicro: s.depositMicro, openedAt: s.openedAt, settled: false, unsubscribe: () => {} };
    live.unsubscribe = s.sdk.getSessionManager().onSessionSettled((e: { sessionId: bigint }) => {
      if (String(e.sessionId) !== String(s.sessionId) || live.settled) return;
      live.settled = true;
      this.settledHandler?.(adapter);
    });
    this.live.set(adapter, live);
    return { adapter, session: { sessionId: s.sessionId, jobId: s.jobId, model, chainId: this.d.chainId }, depositUsdc: Number(s.depositMicro) / 1e6 };
  }

  async retire(adapter: SessionAdapter, session: OrchestratorSession): Promise<void> {
    const live = this.live.get(adapter);
    this.live.delete(adapter);
    live?.unsubscribe();
    const card = adapter instanceof CardSessionAdapter ? adapter : undefined;
    const turns = card?.completedTurns ?? 0;
    let closed = false;
    try {
      await adapter.endSession(session.sessionId);   // code 1000: the host settles at once
      closed = true;
    } catch (e: any) {
      this.d.log(`[fabstir-card] closing job ${session.jobId} failed (${e?.code ?? e?.message ?? e}); reporting it instead`);
    }
    if (live?.settled) {
      this.d.state.removeJob(session.jobId);   // the host said settled
    } else if (turns > 0 && closed && !card?.hostFailure) {
      this.d.state.removeJob(session.jobId);   // a working socket closed with 1000: the host settles at once
    } else {
      // No socket (never served a turn), a close that failed, or a host that failed (restarted: the close went nowhere):
      // the payment service asks the host to end it (review round 1)
      await this.d.reporter.report(session.jobId).catch(() => undefined);
    }
    if (card?.deniedAfterRepost || (turns === 0 && (card?.hostFailure || live?.settled))) {
      this.d.breaker.count(card?.hostFailure ?? 'the host settled the session before it served a turn');
    }
  }
}
