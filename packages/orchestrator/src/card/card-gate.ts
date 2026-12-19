// CK1 section 7 (plan D29): in card mode this gate replaces the delegate gate on every inference route, before any answer
// is started. A live session of the request's model passes; otherwise readiness, the remembered refusals and a FRESH
// headroom read decide, so the ordinary no-credits case is answered with a real HTTP status.
import { CARD_ANSWERS, CardError } from './card-refusals';
import { failureBody, logFailure } from '../openai/errors';

export interface CardGateDeps {
  /** Not connected or not yet ready: its refusal (CARD_NOT_READY, CARD_DISCONNECTED). */
  readiness(): CardError | undefined;
  hasOpenSession(model: string): boolean;
  /** The request's `model` as the routes resolve it (aliases, the default); undefined when there is none. */
  resolve(requested: unknown): string | undefined;
  /** The opener's gate check: memory, the stop, a fresh headroom read. */
  check(model: string): Promise<CardError | undefined>;
}

export function sendCardError(res: any, err: CardError): void {
  res.status(CARD_ANSWERS[err.code].status).json({ error: failureBody(err) });
}

export function makeCardGate(d: CardGateDeps) {
  return async (req: any, res: any, next: () => void): Promise<void> => {
    try {
      const model = d.resolve(req?.body?.model);
      if (model !== undefined && d.hasOpenSession(model)) { next(); return; }   // paid for already: it serves
      const notReady = d.readiness();
      if (notReady) { sendCardError(res, notReady); return; }
      if (model === undefined) { next(); return; }   // the route refuses a request with no model (400)
      const refused = await d.check(model);
      if (refused) { sendCardError(res, refused); return; }
      next();
    } catch (err) {
      // Fail closed: never let a request through to an open the gate could not judge
      logFailure('card gate', req?.body?.model, err);
      res.status(503).json({ error: { ...failureBody(err), message: `The card check failed: ${failureBody(err).message}` } });
    }
  };
}
