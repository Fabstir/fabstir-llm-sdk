// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * The host's deposit guard (node 8.75.0, feature `deposit-guard`; 1.39.51 D1). A turn the session's deposit cannot pay
 * for is refused before any work, nothing billed. The session stays open: it is not settled.
 * - DEPOSIT_EXHAUSTED: the deposit is used up (REST 402). Open a new session.
 * - DEPOSIT_CHECK_FAILED: the host could not read the deposit from the chain (REST 503). Retryable.
 * - DEPOSIT_BELOW_MINIMUM: a new session's deposit does not cover its first charge (REST 402). A larger deposit.
 */

import { SDKError } from '../types';

export const DEPOSIT_CODES: ReadonlySet<string> = new Set(['DEPOSIT_EXHAUSTED', 'DEPOSIT_CHECK_FAILED', 'DEPOSIT_BELOW_MINIMUM']);
const RETRYABLE: ReadonlySet<string> = new Set(['DEPOSIT_CHECK_FAILED']);

/** The host's deposit refusal as its own typed error, from any form the SDK receives it in (else undefined). */
export function depositRefusal(error: any, extra: Record<string, unknown> = {}): SDKError | undefined {
  if (DEPOSIT_CODES.has(error?.code) && error instanceof SDKError) return error;
  const frame = error?.details?.originalError;
  const code = [error?.details?.nodeCode, frame?.code, frame?.error_code].find((c) => DEPOSIT_CODES.has(c));
  if (!code) return undefined;
  return new SDKError(frame?.message || error?.message || code, code, { nodeCode: code, retryable: RETRYABLE.has(code), ...extra });
}

/**
 * The host's own access rule (node 8.76.0, feature `host-access-rule`; 1.39.52 H1), checked at a session's first billed
 * turn. Nothing is billed, and the host does NOT complete a refused session: the SessionManager ends it and returns its
 * deposit (H2). Neither is retryable on that host.
 * - HOST_PRIVATE: a private host whose list does not hold the session's depositor (REST 403).
 * - SESSION_WRONG_HOST: the session's on-chain record names another host (REST 403).
 */
export const HOST_ACCESS_CODES: ReadonlySet<string> = new Set(['HOST_PRIVATE', 'SESSION_WRONG_HOST']);
/** Every node refusal of a session's turn the SDK types by its own code (deposit guard + access rule). */
export const SESSION_REFUSAL_CODES: ReadonlySet<string> = new Set([...DEPOSIT_CODES, ...HOST_ACCESS_CODES]);

/** Any of SESSION_REFUSAL_CODES as its own typed error, from any form the SDK receives it in (else undefined). */
export function sessionRefusal(error: any, extra: Record<string, unknown> = {}): SDKError | undefined {
  if (SESSION_REFUSAL_CODES.has(error?.code) && error instanceof SDKError) return error;
  const frame = error?.details?.originalError;
  const code = [error?.details?.nodeCode, frame?.code, frame?.error_code].find((c) => SESSION_REFUSAL_CODES.has(c));
  if (!code) return undefined;
  return new SDKError(frame?.message || error?.message || code, code, { nodeCode: code, retryable: RETRYABLE.has(code), ...extra });
}
