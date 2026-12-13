// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * The host's tools refusal (node 8.70.0, 1.39.47; docs/development/IMPLEMENTATION-QWEN4-HOST2.md T1). A host whose chat
 * template is qwen4 does not run a conversation that carries tool definitions, tool calls or tool results: an error
 * frame then stream_end with tokens_used 0, or REST 400 `{error, message}`. Nothing ran, nothing billed, the session
 * stays open. /v1/version does not say which hosts refuse: the refusal itself is the signal.
 */

import { SDKError } from '../types';
import type { ToolCallingSupport } from '../types/tool-calling.types';
import { readHostCapabilities } from './host-image-input';

export const TOOL_CALLING_UNAVAILABLE = 'TOOL_CALLING_UNAVAILABLE';
/** Node 8.71.0 (contract v1 section 5): a messages request the host will not take as sent. */
export const TOOL_CALLING_INVALID_REQUEST = 'TOOL_CALLING_INVALID_REQUEST';
const TOOL_CALLING_CODES: ReadonlySet<string> = new Set([TOOL_CALLING_UNAVAILABLE, TOOL_CALLING_INVALID_REQUEST]);

/**
 * Whether the host does tool calling itself (contract v1 section 2): `capabilities.toolCalling` true → 'supported';
 * false → 'unsupported'; absent (a node before 8.71.0) or no answer → 'unknown', which a caller must treat as NO: such
 * a node takes a messages payload as a prompt, answers it and bills it.
 */
export async function readToolCallingSupport(httpUrl: string): Promise<{ support: ToolCallingSupport; answered: boolean }> {
  const read = await readHostCapabilities(httpUrl);
  if (!read.answered) return { support: 'unknown', answered: false };
  const value = read.capabilities?.toolCalling;
  return { support: value === true ? 'supported' : value === false ? 'unsupported' : 'unknown', answered: true };
}

/** A summary request refused here (1.39.53 CS1 S2): the host has not said capabilities.conversationSummary true. */
export const CONVERSATION_SUMMARY_UNAVAILABLE = 'CONVERSATION_SUMMARY_UNAVAILABLE';

/**
 * Whether the host writes a summary on request (contract v1.2 section 2, node 8.79.0): `capabilities.conversationSummary`
 * true → 'supported'; false → 'unsupported'; anything else, or no answer → 'unknown', which a caller must treat as NO:
 * a node before 8.71.0 would answer the payload's text as a prompt and bill it.
 */
export async function readConversationSummarySupport(httpUrl: string): Promise<{ support: ToolCallingSupport; answered: boolean }> {
  const read = await readHostCapabilities(httpUrl);
  if (!read.answered) return { support: 'unknown', answered: false };
  const value = read.capabilities?.conversationSummary;
  return { support: value === true ? 'supported' : value === false ? 'unsupported' : 'unknown', answered: true };
}

/** The host's tool-calling refusals as their own typed errors, from any form the SDK receives them in (else undefined). */
export function toolCallingRefusal(error: any): SDKError | undefined {
  if (TOOL_CALLING_CODES.has(error?.code) && error instanceof SDKError) return error;
  const frame = error?.details?.originalError;
  const code = [error?.details?.nodeCode, frame?.code, frame?.error_code].find((c) => TOOL_CALLING_CODES.has(c));
  if (!code) return undefined;
  return new SDKError(frame?.message || error?.message || code, code, { nodeCode: code, retryable: false });
}
