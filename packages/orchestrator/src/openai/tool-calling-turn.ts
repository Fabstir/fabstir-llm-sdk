// What a tool-calling turn done by the host comes to (0.10.0, docs/development/IMPLEMENTATION-TOOL-CALLING-V1.md O4, O5).
// The host's final message is the authority: its calls, with the host's ids and the declared names. When the host could
// not read the reply (parse "failed") or there is no final message, our own parser reads the raw text, as on a host
// without the capability (wire contract v1 section 4.2).
import type { ToolCallingTurn, ToolCallingChange, ToolCallingRequest } from '@fabstir/sdk-core';
import type { OpenAITool, OpenAIToolCall } from './types';
import { splitThink } from './think-stripper';
import { ToolCallParser, normalizeToolName, generateToolCallId } from './tool-parser';
import { findTool } from './qwen-function-call';
import { finishFromNode } from './finish-reason';

/** A request's plan for the host's tool calling: the request, or the problem that keeps it off that path (a 400). */
export interface ToolCallingPlan {
  request?: ToolCallingRequest;
  problem?: string;
  tools?: OpenAITool[];
  /** The client's parallel_tool_calls: false keeps only the first call our own parser reads. */
  parallel?: boolean;
  /** The host's changes as they stream (display only). */
  onDelta?: (change: ToolCallingChange) => void;
}

export interface ToolCallingOutcome {
  content: string;
  reasoning: string;
  toolCalls: OpenAIToolCall[];
  finishReason: 'stop' | 'length' | 'tool_calls';
  /** Where the calls came from: the host's final message, or our parser on the raw text. */
  source: 'host' | 'own-parser';
}

export function outcomeOf(turn: ToolCallingTurn, tools: OpenAITool[] | undefined, parallel: boolean | undefined, nodeReason?: string): ToolCallingOutcome {
  const m = turn.message;
  if (m && m.parse !== 'failed') {
    return { content: m.content, reasoning: m.reasoning_content, toolCalls: m.tool_calls, finishReason: m.finish_reason, source: 'host' };
  }
  const { reasoning, content } = splitThink(turn.rawText);
  if (!tools || tools.length === 0) {
    return { content, reasoning, toolCalls: [], finishReason: finishFromNode(m?.finish_reason ?? nodeReason), source: 'own-parser' };
  }
  const parser = new ToolCallParser(tools);
  const text: string[] = [];
  let calls: OpenAIToolCall[] = [];
  for (const evt of [...parser.feed(content), ...parser.flush()]) {
    if (evt.type === 'text') text.push(evt.text);
    // A call only to a declared tool (the host vouched for none of this reply; review round 1 B1), and only with a
    // final message: without one (a cancel, an engine failure) there is no call to act on (contract 4.2; B5). A call
    // left out stays in the text, so the client sees what the model tried (review round 2 C2).
    else if (m && findTool(tools, normalizeToolName(evt.name, tools))) {
      calls.push({ id: generateToolCallId(), type: 'function', function: { name: normalizeToolName(evt.name, tools), arguments: JSON.stringify(evt.arguments) } });
    } else {
      text.push(`<tool_call>${JSON.stringify({ name: evt.name, arguments: evt.arguments })}</tool_call>`);
    }
  }
  if (parallel === false) calls = calls.slice(0, 1);
  const finishReason = calls.length > 0 ? 'tool_calls' : finishFromNode(m?.finish_reason ?? nodeReason);
  return { content: text.join(''), reasoning, toolCalls: calls, finishReason, source: 'own-parser' };
}

/**
 * What our own parser read beyond the text the host already streamed (review rounds 1 B2, 2 C1): compared without
 * leading whitespace, which the host's parser trims after the reasoning and ours keeps. Empty when the streamed text is
 * not where ours begins.
 */
export function remainderAfter(streamed: string, full: string): string {
  const s = streamed.trimStart();
  const f = full.trimStart();
  return f.startsWith(s) ? f.slice(s.length) : '';
}
