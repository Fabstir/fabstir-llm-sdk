// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Tool calling done by the node (wire contract v1, node 8.71.0; 1.39.48). The client sends OpenAI-shaped messages and
 * tools; the node renders them with the model's own chat template and returns the reply parsed. Shapes as the contract
 * gives them (snake_case where they travel as they are).
 */

import type { ImageFormat, PromptOptions } from './index';

export type ToolCallingSupport = 'supported' | 'unsupported' | 'unknown';

export interface ToolCallingTextPart { type: 'text'; text: string }
export type ToolCallingContent = string | ToolCallingTextPart[];

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type ToolCallingMessage =
  | { role: 'system'; content: ToolCallingContent }
  | { role: 'user'; content: ToolCallingContent }
  | { role: 'assistant'; content: ToolCallingContent | null; reasoning_content?: string; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: ToolCallingContent };

export interface ToolDefinition {
  type: 'function';
  function: { name: string; description?: string; parameters?: Record<string, unknown> };
}

/** An image of the request: `message` is the index in `messages` of the user message it belongs to (default: the last). */
export interface ToolCallingImage { data: string; format: ImageFormat; message?: number }

export interface ToolCallingRequest {
  messages: ToolCallingMessage[];
  tools?: ToolDefinition[];
  /** `auto` (the node's default) or `none`; `required` and named functions are not in contract v1. */
  toolChoice?: 'auto' | 'none';
  parallelToolCalls?: boolean;
  images?: ToolCallingImage[];
  /**
   * Ask the host to SUMMARISE the conversation instead of answering it (contract v1.2 section 3a, node 8.79.0; 1.39.53
   * CS1). The payload then carries exactly `history_compaction: {summary: true}` and the messages; the conversation may
   * end with any role. No tools and no images (refused here); maxTokens, temperature, seed and thinking are not sent (the
   * host uses its own settings). Refused here, nothing sent, unless the host says capabilities.conversationSummary.
   * The summary is `message.content` of the turn; it is billed as the reply it is.
   */
  summary?: true;
}

/** One streamed change (contract 4.1): for display only; act on calls from the final message. */
export type ToolCallingChange =
  | { reasoning_content_delta: string }
  | { content_delta: string }
  | { tool_call_index: number; tool_call_delta: { id?: string; name?: string; arguments?: string } };

/** The final parsed message (contract 4.2): the authority for the turn. */
export interface ToolCallingFinalMessage {
  role: 'assistant';
  content: string;
  reasoning_content: string;
  tool_calls: ToolCall[];
  finish_reason: 'stop' | 'tool_calls' | 'length';
  /** `failed`: no calls; run your own parser on `rawText`. `partial`: cut, only whole calls listed. */
  parse: 'ok' | 'partial' | 'failed';
  /** The changes joined equal the final texts. */
  deltas_match: boolean;
}

export interface ToolCallingTurn {
  /** Absent when the turn was cancelled or the engine failed: there is no parsed result, and no call to act on. */
  message?: ToolCallingFinalMessage;
  /** Every chunk's text joined, as streamed (markup included; the node's own "Error: …" chunk left out). */
  rawText: string;
  /** stream_end.finish_reason when the node sent one. */
  finishReason?: string;
  cancelled: boolean;
}

export interface ToolCallingHandlers {
  /** Each streamed change, in order. */
  onDelta?: (change: ToolCallingChange) => void;
  /** Each chunk's raw text (markup included). */
  onToken?: (text: string) => void;
}

/** The prompt options that apply to a messages turn. */
export type ToolCallingOptions = Pick<PromptOptions, 'maxTokens' | 'temperature' | 'seed' | 'thinking' | 'signal' | 'onTokenUsage' | 'onSessionInit'>;
