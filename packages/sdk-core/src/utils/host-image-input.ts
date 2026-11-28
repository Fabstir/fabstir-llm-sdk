// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Whether a host accepts image input (1.39.36, docs/development/IMPLEMENTATION-IMAGE-INPUT.md). Node 8.67.2 reports
 * `capabilities.imageInput` in GET /v1/version: true when a vision path is configured. Older nodes report nothing,
 * which is "unknown", not "no": such a node may still read images, or drop them.
 */

import { SDKError } from '../types';

export type ImageInputSupport = 'supported' | 'unsupported' | 'unknown';

/** The host's image refusals (node 8.67.2): before any inference, nothing billed, the session stays open. */
export const IMAGE_INPUT_CODES: ReadonlySet<string> = new Set(['IMAGE_INPUT_UNAVAILABLE', 'IMAGE_INPUT_FAILED', 'IMAGE_INPUT_TOO_MANY']);

const VERSION_TIMEOUT_MS = 3000;

/**
 * One GET `<httpUrl>/v1/version`. `answered`: the host gave a 2xx answer, so the result is its own word (it may be kept);
 * a failed or refused read is `unknown` and says nothing about the host.
 */
export async function readImageInputSupport(httpUrl: string): Promise<{ support: ImageInputSupport; answered: boolean }> {
  let body: any;
  try {
    const response = await fetch(`${httpUrl.replace(/\/+$/, '')}/v1/version`, { signal: AbortSignal.timeout(VERSION_TIMEOUT_MS) });
    if (!response.ok) return { support: 'unknown', answered: false };
    body = await response.json();
  } catch {
    return { support: 'unknown', answered: false };
  }
  const value = body?.capabilities?.imageInput;
  return { support: value === true ? 'supported' : value === false ? 'unsupported' : 'unknown', answered: true };
}

/** The host's image refusal as its own typed error, from any form the SDK receives it in (else undefined). */
export function imageInputRefusal(error: any): SDKError | undefined {
  if (IMAGE_INPUT_CODES.has(error?.code) && error instanceof SDKError) return error;
  const frame = error?.details?.originalError;
  const code = [error?.details?.nodeCode, frame?.code, frame?.error_code].find((c) => IMAGE_INPUT_CODES.has(c));
  if (!code) return undefined;
  return new SDKError(error?.message || frame?.message || code, code, { nodeCode: code, retryable: false });
}
