// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Whether a host accepts image input (1.39.36, docs/development/IMPLEMENTATION-IMAGE-INPUT.md). Node 8.67.2 reports
 * `capabilities.imageInput` in GET /v1/version: true when a vision path is configured. Older nodes report nothing,
 * which is "unknown", not "no": such a node may still read images, or drop them.
 */

import { SDKError } from '../types';

export type ImageInputSupport = 'supported' | 'unsupported' | 'unknown';

/** The host's image refusals (node 8.67.2; IMAGE_INPUT_BUSY from 8.69.0): before any inference, nothing billed, nothing
 *  kept, the session stays open. Whether to send again is `details.retryable`, not membership of this set. */
export const IMAGE_INPUT_CODES: ReadonlySet<string> = new Set(['IMAGE_INPUT_UNAVAILABLE', 'IMAGE_INPUT_FAILED', 'IMAGE_INPUT_TOO_MANY', 'IMAGE_INPUT_BUSY']);

/** No decode slot on the host within its wait (node 8.69.0): the same message may be sent again (1.39.46 V1). */
const RETRYABLE_IMAGE_CODES: ReadonlySet<string> = new Set(['IMAGE_INPUT_BUSY']);

const VERSION_TIMEOUT_MS = 3000;

/** Node 8.69.0's default WS_MAX_MESSAGE_BYTES (128 MiB): a larger message closes the host's socket and every request on it. */
const HOST_WS_MAX_MESSAGE_BYTES = 128 * 1024 * 1024;
/** Room kept for what wraps the ciphertext: ids, nonce, AAD, web-search fields. */
const ENVELOPE_ALLOWANCE_BYTES = 64 * 1024;

/**
 * Refuses an image message whose encrypted form would pass the host's socket limit (1.39.46 R1): the ciphertext is sent
 * as hex (two bytes per byte, plus the 16-byte tag), so about 50 MB of images. Called before the message index moves.
 */
export function refuseOversizeImageMessage(plaintext: string): void {
  const wireBytes = 2 * (new TextEncoder().encode(plaintext).length + 16) + ENVELOPE_ALLOWANCE_BYTES;
  if (wireBytes <= HOST_WS_MAX_MESSAGE_BYTES) return;
  throw new SDKError(
    `These images are too large to send in one message (about ${Math.round(wireBytes / 1e6)} MB once encrypted; by default a host takes at most ` +
    `${Math.round(HOST_WS_MAX_MESSAGE_BYTES / 1e6)} MB, about 50 MB of images). Nothing was sent or billed. Send fewer or smaller images.`,
    'IMAGE_INPUT_TOO_MANY', { source: 'sdk', reason: 'MESSAGE_TOO_LARGE', wireBytes, limit: HOST_WS_MAX_MESSAGE_BYTES, retryable: false },
  );
}

/**
 * One GET `<httpUrl>/v1/version`. `answered`: the host gave a 2xx answer, so the result is its own word (it may be kept);
 * a failed or refused read is `unknown` and says nothing about the host.
 */
export async function readImageInputSupport(httpUrl: string): Promise<{ support: ImageInputSupport; answered: boolean }> {
  const read = await readHostCapabilities(httpUrl);
  if (!read.answered) return { support: 'unknown', answered: false };
  const value = read.capabilities?.imageInput;
  return { support: value === true ? 'supported' : value === false ? 'unsupported' : 'unknown', answered: true };
}

/**
 * One GET `<httpUrl>/v1/version` (3 s): the host's `capabilities` object, shared by the image and tool-calling reads
 * (1.39.48). `answered` false: no 2xx answer, so nothing is known about the host.
 */
export async function readHostCapabilities(httpUrl: string): Promise<{ capabilities: Record<string, unknown> | undefined; answered: boolean }> {
  let body: any;
  try {
    const response = await fetch(`${httpUrl.replace(/\/+$/, '')}/v1/version`, { signal: AbortSignal.timeout(VERSION_TIMEOUT_MS) });
    if (!response.ok) return { capabilities: undefined, answered: false };
    body = await response.json();
  } catch {
    return { capabilities: undefined, answered: false };
  }
  const caps = body?.capabilities;
  return { capabilities: typeof caps === 'object' && caps !== null ? caps : undefined, answered: true };
}

/** The host's image refusal as its own typed error, from any form the SDK receives it in (else undefined). */
export function imageInputRefusal(error: any): SDKError | undefined {
  if (IMAGE_INPUT_CODES.has(error?.code) && error instanceof SDKError) return error;
  const frame = error?.details?.originalError;
  const code = [error?.details?.nodeCode, frame?.code, frame?.error_code].find((c) => IMAGE_INPUT_CODES.has(c));
  if (!code) return undefined;
  return new SDKError(error?.message || frame?.message || code, code, { nodeCode: code, retryable: RETRYABLE_IMAGE_CODES.has(code) });
}
