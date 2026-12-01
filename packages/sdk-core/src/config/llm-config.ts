/**
 * LLM Configuration Constants
 *
 * Single source of truth for LLM parameters.
 * Values are loaded from environment variables defined in .env.test
 */

import { SDKError } from '../types';

/**
 * max_tokens sent when a caller gives no limit (1.39.40, owner decision 2026-11-30; was 4000). Room for a whole
 * source file in a coding agent's tool call after long reasoning. The node clamps it to the context window.
 */
export const DEFAULT_LLM_MAX_TOKENS = 32768;

/**
 * The default max_tokens from LLM_MAX_TOKENS, else NEXT_PUBLIC_LLM_MAX_TOKENS, else DEFAULT_LLM_MAX_TOKENS. A value
 * that is not a whole number ≥ 1 throws (it used to warn and send NaN). No upper bound: the node clamps.
 */
export function maxTokensFromEnv(env: Record<string, string | undefined>): number {
  const raw = env.LLM_MAX_TOKENS || env.NEXT_PUBLIC_LLM_MAX_TOKENS;
  if (raw === undefined) return DEFAULT_LLM_MAX_TOKENS;
  if (!/^[1-9][0-9]*$/.test(raw.trim())) {
    throw new Error(`[LLM Config] LLM_MAX_TOKENS / NEXT_PUBLIC_LLM_MAX_TOKENS must be a whole number of tokens ≥ 1, got "${raw}"`);
  }
  return parseInt(raw, 10);
}

/** Maximum tokens for LLM responses when the caller gives none. */
// Literal process.env reads, as before: bundlers (Next.js) inline NEXT_PUBLIC_* only where it is written literally.
export const LLM_MAX_TOKENS = maxTokensFromEnv({
  LLM_MAX_TOKENS: process.env.LLM_MAX_TOKENS,
  NEXT_PUBLIC_LLM_MAX_TOKENS: process.env.NEXT_PUBLIC_LLM_MAX_TOKENS,
});

/**
 * The max_tokens field of an inference payload (1.39.40): a number is sent as is; undefined sends LLM_MAX_TOKENS;
 * null sends no field, so the node applies its own default (4000 before node 8.67.7, the remaining context from it).
 */
export function maxTokensField(maxTokens: number | null | undefined): { max_tokens?: number } {
  if (maxTokens === null) return {};
  return { max_tokens: maxTokens ?? LLM_MAX_TOKENS };
}

/**
 * The largest seed that reproduces (1.39.42 review): node 8.67.11 keeps the low 32 bits, and llama.cpp reads
 * 4294967295 (u32::MAX) as "draw a random seed", so larger values collide or turn random.
 */
export const MAX_PROMPT_SEED = 4294967294;

/**
 * The seed field of an inference payload (1.39.42; node 8.67.11 reads it on every chat path): a whole number
 * 0..MAX_PROMPT_SEED is sent as `seed`; absent sends nothing (the node draws a random seed). Anything else is refused:
 * the node would ignore or alter it, and the caller would believe the reply reproducible.
 */
export function seedField(seed: number | undefined): { seed?: number } {
  if (seed === undefined) return {};
  if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > MAX_PROMPT_SEED) {
    throw new SDKError(`seed must be a whole number from 0 to ${MAX_PROMPT_SEED}, got ${String(seed)}`,
      'INVALID_PARAMETER', { field: 'seed', retryable: false });
  }
  return { seed };
}

/**
 * max_tokens where the node's request type requires the field (InferenceRequest.max_tokens: u32): REST
 * /v1/inference, and the plaintext (unencrypted) WebSocket prompt, which the node drops without an error when the
 * field is missing. null (no limit) cannot be expressed there, so it is refused before anything is sent (1.39.40).
 * Only the encrypted WebSocket path, every session's default, takes null.
 */
export function requiredMaxTokens(maxTokens: number | null | undefined): number {
  if (maxTokens === null) {
    throw new SDKError(
      'maxTokens: null (no limit) needs an encrypted session on sendPromptStreaming(); REST and unencrypted prompts require max_tokens. Pass a number.',
      'MAX_TOKENS_REQUIRED',
      { retryable: false },
    );
  }
  return maxTokens ?? LLM_MAX_TOKENS;
}

/**
 * Proof submission interval (tokens per checkpoint)
 * Default: 1000 (production default, optimal gas efficiency)
 */
export const LLM_PROOF_INTERVAL = parseInt(process.env.LLM_PROOF_INTERVAL || process.env.NEXT_PUBLIC_LLM_PROOF_INTERVAL || '1000', 10);

/**
 * Session duration in seconds
 * Default: 86400 (24 hours)
 */
export const LLM_SESSION_DURATION = parseInt(process.env.LLM_SESSION_DURATION || process.env.NEXT_PUBLIC_LLM_SESSION_DURATION || '86400', 10);

// Validation (LLM_MAX_TOKENS is validated by maxTokensFromEnv, which throws)
if (isNaN(LLM_PROOF_INTERVAL) || LLM_PROOF_INTERVAL < 1) {
  console.warn(`[LLM Config] Invalid LLM_PROOF_INTERVAL: ${process.env.LLM_PROOF_INTERVAL}, using default 1000`);
}

if (isNaN(LLM_SESSION_DURATION) || LLM_SESSION_DURATION < 60) {
  console.warn(`[LLM Config] Invalid LLM_SESSION_DURATION: ${process.env.LLM_SESSION_DURATION}, using default 86400`);
}
