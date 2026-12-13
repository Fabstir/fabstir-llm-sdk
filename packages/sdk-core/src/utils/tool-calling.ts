// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Tool calling done by the node, wire contract v1 (node 8.71.0; 1.39.48; docs/development/IMPLEMENTATION-TOOL-CALLING-V1.md
 * S3, S4, S8). The pure parts: the AADs a client builds for itself (contract 4.3), the strict readers of the node's
 * changes and final message (4.1, 4.2), the payload of a `messages` request (3), and the raw text of a chunk (4).
 */

import { SDKError } from '../types';
import type { ThinkingMode } from '../types';
import type { ToolCallingChange, ToolCallingFinalMessage, ToolCallingRequest } from '../types/tool-calling.types';
import { maxTokensField, seedField } from '../config/llm-config';

// Contract 4.3: on a `messages` turn every encrypted object is bound to the request id and its place. The client builds
// these itself and never reads the frame's aadHex: an object lifted from another request or chunk then fails to decrypt.
export const aadChunk = (index: number, id: string): string => `chunk_${index}_${id}`;
export const aadResponse = (id: string): string => `encrypted_response_final_${id}`;
export const aadParsed = (index: number, id: string): string => `parsed_${index}_${id}`;
export const aadMessage = (id: string): string => `parsed_message_${id}`;

const protocol = (what: string): SDKError =>
  new SDKError(`The host sent a tool-calling ${what} that does not follow the wire contract`, 'TOOL_CALLING_PROTOCOL_ERROR', { retryable: false });

const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const FINISH = new Set(['stop', 'tool_calls', 'length']);
const PARSE = new Set(['ok', 'partial', 'failed']);

function parseJson(text: string, what: string): unknown {
  try { return JSON.parse(text); } catch { throw protocol(what); }
}

/** The final message (contract 4.2): all seven fields, of their types; anything else is refused. */
export function readFinalMessage(text: string): ToolCallingFinalMessage {
  const m = parseJson(text, 'message');
  if (!isObject(m) || m.role !== 'assistant' || typeof m.content !== 'string' || typeof m.reasoning_content !== 'string'
    || !Array.isArray(m.tool_calls) || !FINISH.has(m.finish_reason) || !PARSE.has(m.parse) || typeof m.deltas_match !== 'boolean') {
    throw protocol('message');
  }
  for (const c of m.tool_calls) {
    if (!isObject(c) || typeof c.id !== 'string' || c.type !== 'function' || !isObject(c.function)
      || typeof c.function.name !== 'string' || typeof c.function.arguments !== 'string') throw protocol('message');
  }
  return m as ToolCallingFinalMessage;
}

/** A chunk's changes (contract 4.1): an array of objects whose fields, when present, have their types. */
export function readChanges(text: string): ToolCallingChange[] {
  const list = parseJson(text, 'change list');
  if (!Array.isArray(list)) throw protocol('change list');
  for (const c of list) {
    if (!isObject(c)) throw protocol('change list');
    if ('content_delta' in c && typeof c.content_delta !== 'string') throw protocol('change list');
    if ('reasoning_content_delta' in c && typeof c.reasoning_content_delta !== 'string') throw protocol('change list');
    if ('tool_call_delta' in c && (!isObject(c.tool_call_delta) || !Number.isInteger(c.tool_call_index))) throw protocol('change list');
  }
  return list as ToolCallingChange[];
}

/** The content and reasoning the changes add up to (equal to the final texts when `deltas_match`). */
export function applyChanges(changes: ToolCallingChange[]): { content: string; reasoning: string } {
  let content = '';
  let reasoning = '';
  for (const c of changes as any[]) {
    if (typeof c.content_delta === 'string') content += c.content_delta;
    if (typeof c.reasoning_content_delta === 'string') reasoning += c.reasoning_content_delta;
  }
  return { content, reasoning };
}

const invalid = (message: string, field: string): SDKError => new SDKError(message, 'INVALID_PARAMETER', { field, retryable: false });

/**
 * The decrypted payload of a `messages` request (contract 3). Never a `prompt`, and none of the search fields (rule 7).
 * The SDK checks only what it must to build it; the host checks the conversation itself (TOOL_CALLING_INVALID_REQUEST).
 */
export function buildToolCallingPayload(
  request: ToolCallingRequest,
  opts: { model: string; maxTokens?: number | null; temperature?: number; seed?: number; thinking?: ThinkingMode },
): Record<string, unknown> {
  if (!Array.isArray(request?.messages) || request.messages.length === 0) {
    throw invalid('messages must be a non-empty array', 'messages');
  }
  if (request.summary !== undefined && request.summary !== true) {
    // Only `true` asks for a summary: anything else would be sent as an ordinary, answered and billed turn (review)
    throw new SDKError('summary must be true or left out. Nothing was sent or billed.', 'TOOL_CALLING_INVALID_REQUEST',
      { source: 'sdk', field: 'summary', retryable: false });
  }
  if (request.summary === true) {
    // A summary request (contract 3a): the host cannot honour tools or images there, and would refuse them; so does this
    const refuse = (field: string) => new SDKError(`A summary request takes no ${field}. Nothing was sent or billed.`,
      'TOOL_CALLING_INVALID_REQUEST', { source: 'sdk', field, retryable: false });
    if (Array.isArray(request.tools) && request.tools.length > 0) throw refuse('tools');
    if (request.tools !== undefined && !Array.isArray(request.tools)) throw refuse('tools');
    if (request.images !== undefined && request.images !== null && !(Array.isArray(request.images) && request.images.length === 0)) throw refuse('images');
    return { history_compaction: { summary: true }, messages: request.messages, model: opts.model, stream: true };
  }
  if (request.toolChoice !== undefined && request.toolChoice !== 'auto' && request.toolChoice !== 'none') {
    throw invalid('toolChoice must be "auto" or "none" (contract v1)', 'toolChoice');
  }
  for (const img of request.images ?? []) {
    if (img.message !== undefined && !(Number.isInteger(img.message) && img.message >= 0)) {
      throw invalid('an image\'s message must be the index of a user message', 'images');
    }
  }
  return {
    messages: request.messages,
    ...(request.tools !== undefined ? { tools: request.tools } : {}),
    ...(request.toolChoice !== undefined ? { tool_choice: request.toolChoice } : {}),
    ...(typeof request.parallelToolCalls === 'boolean' ? { parallel_tool_calls: request.parallelToolCalls } : {}),
    ...(request.images && request.images.length > 0
      ? { images: request.images.map((i) => ({ data: i.data, format: i.format, ...(i.message !== undefined ? { message: i.message } : {}) })) }
      : {}),
    model: opts.model,
    ...maxTokensField(opts.maxTokens),
    temperature: opts.temperature ?? 0.7,
    ...seedField(opts.seed),
    ...(opts.thinking ? { thinking: opts.thinking } : {}),
    stream: true,
  };
}

/**
 * A chunk's contribution to the raw text (contract 4): its text, except the node's own "Error: …" last chunk after an
 * engine failure (tokens 0, final, not empty), which is not the model's and must not reach a client's parser.
 */
export function chunkRawText(text: string, frame: { tokens?: number; final?: boolean }): string {
  if (frame.final === true && frame.tokens === 0 && text !== '') return '';
  return text;
}
