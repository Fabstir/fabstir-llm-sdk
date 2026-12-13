// Authorize-gating + loopback-default bind (Constraint 6, Spec §4.1/§5.5).
// Until the delegate is authorized WITH remaining allowance, /v1/* (chat/images/
// responses) return 402 with the authorize URL. /v1/models and /v1/delegate/* are
// not gated. The daemon binds 127.0.0.1 by default; 0.0.0.0 needs explicit confirm.

import { failureBody, logFailure } from './errors';

export interface AuthGate {
  /** Live authorization read (delegate authorized + remaining USDC allowance). */
  check: () => Promise<{ authorized: boolean; allowanceRemaining: bigint }>;
  /** UI URL the user opens to authorize the delegate / set an allowance. */
  authorizeUrl?: string;
  /** A live session can serve a request for this model (the request's `model` field), so no new allowance is needed
   *  (0.10.3 G1: the allowance is spent when a session opens, not per request). */
  hasOpenSession?: (model: string | undefined) => boolean;
}

/** Express middleware that blocks gated routes until authorized with allowance. */
export function makeAuthGate(gate: AuthGate) {
  return async (_req: any, res: any, next: () => void): Promise<void> => {
    let authorized: boolean;
    let allowanceRemaining: bigint;
    try {
      ({ authorized, allowanceRemaining } = await gate.check());
    } catch (err: any) {
      // Live authorization read failed (e.g. RPC) — fail closed, don't hang. The cause is redacted (an RPC URL can hold
      // a key, and the client may be a sandbox that must hold no secret) and logged (0.9.2 review).
      logFailure('auth gate', _req?.body?.model, err);
      const body = failureBody(err);
      res.status(503).json({ error: { ...body, message: `Authorization check failed: ${body.message}` } });
      return;
    }
    const servedByOpenSession = authorized && allowanceRemaining <= 0n && gate.hasOpenSession?.(_req?.body?.model) === true;
    if (!authorized || (allowanceRemaining <= 0n && !servedByOpenSession)) {
      res.status(402).json({
        error: {
          message: 'Delegate not authorized or allowance exhausted. Authorize the delegate and set a USDC allowance to proceed.',
          type: 'authorization_required',
          authorize_url: gate.authorizeUrl,
        },
      });
      return;
    }
    next();
  };
}

/**
 * Resolve the daemon bind host. Loopback by default; 0.0.0.0 is an explicit,
 * confirmed opt-in (FABSTIR_BIND=0.0.0.0 + FABSTIR_BIND_CONFIRM=1).
 */
export function resolveBindHost(env: Record<string, string | undefined>): string {
  const bind = env.FABSTIR_BIND;
  if (!bind || bind === '127.0.0.1' || bind === 'localhost') return '127.0.0.1';
  if (bind === '0.0.0.0') {
    if (env.FABSTIR_BIND_CONFIRM !== '1') {
      throw new Error(
        'FABSTIR_BIND=0.0.0.0 exposes the daemon beyond loopback and requires FABSTIR_BIND_CONFIRM=1 to confirm',
      );
    }
    return '0.0.0.0';
  }
  return bind;
}
