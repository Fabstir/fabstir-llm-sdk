// SSE streaming for /v1/chat/completions: OpenAI chat.completion.chunk deltas via
// sse.ts, split by the think splitter (reasoning → reasoning_content), terminated by [DONE]. Client disconnect
// aborts the underlying prompt. Tool-call buffering (4.4) plugs into onToken.
import {
  generateMessageId, buildRoleDelta, buildContentDelta, buildReasoningDelta, buildFinishDelta, buildDoneEvent, buildErrorEvent, openSseStream,
  buildToolCallDelta,
} from './sse';
import type { ToolCallingChange } from '@fabstir/sdk-core';
import { remainderAfter, type ToolCallingOutcome } from './tool-calling-turn';
import { createThinkSplitter, ThinkParts } from './think-stripper';
import { finishFromNode } from './finish-reason';
import { failureBody, logFailure } from './errors';

export interface StreamParams {
  res: any;
  req?: any;
  model: string;
  /**
   * Runs the prompt, streaming raw tokens to onToken; resolves with token usage. On a host that does tool calling
   * (0.10.0) it streams the host's changes to onDelta instead, and resolves with the outcome (calls from the final message).
   */
  run: (onToken: (token: string) => void, signal: AbortSignal, onDelta: (change: ToolCallingChange) => void) =>
    Promise<{ tokensUsed: number; inputTokens: number; finishReason?: string; outcome?: ToolCallingOutcome }>;
  /** Optional per-token transform of CONTENT only (4.4 tool parsing); defaults to a content delta. Reasoning never reaches it. */
  onCleanToken?: (cleaned: string, write: (data: string) => void, msgId: string, model: string) => void;
  /** Optional finalizer before the finish delta (4.4 flushes a buffered tool call); a finishReason it returns overrides the node's. */
  finalize?: (write: (data: string) => void, msgId: string, model: string) => { finishReason?: string };
}

function usageChunk(id: string, model: string, inputTokens: number, completionTokens: number): string {
  const data = {
    id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
    choices: [],
    usage: { prompt_tokens: inputTokens, completion_tokens: completionTokens, total_tokens: inputTokens + completionTokens },
  };
  return `data: ${JSON.stringify(data)}\n\n`;
}

export async function streamChatCompletion(params: StreamParams): Promise<void> {
  const { res, req, model, run, onCleanToken, finalize } = params;
  const msgId = generateMessageId();
  const stream = openSseStream(res);
  const write = stream.write;
  write(buildRoleDelta(msgId, model));

  const think = createThinkSplitter();
  const emit = ({ reasoning, content }: ThinkParts) => {
    if (reasoning) write(buildReasoningDelta(msgId, model, reasoning));
    if (!content) return;
    if (onCleanToken) onCleanToken(content, write, msgId, model);
    else write(buildContentDelta(msgId, model, content));
  };

  try {
    // The SDK calls this from its own message handler: nothing may throw back into it (on an unencrypted session that
    // ends the process). A failure here stops the prompt and fails the stream (0.9.2 review).
    let callbackError: unknown;
    const onToken = (token: string) => {
      if (callbackError !== undefined) return;
      try { emit(think.feed(token)); } catch (err) { callbackError = err; stream.abort(); }
    };
    // The host's own changes (0.10.0 O4): reasoning and content as the host read them, never its markup
    let streamedContent = '';
    const onDelta = (change: ToolCallingChange) => {
      if (callbackError !== undefined) return;
      try {
        const c = change as any;
        if (typeof c.reasoning_content_delta === 'string' && c.reasoning_content_delta) write(buildReasoningDelta(msgId, model, c.reasoning_content_delta));
        if (typeof c.content_delta === 'string' && c.content_delta) { streamedContent += c.content_delta; write(buildContentDelta(msgId, model, c.content_delta)); }
      } catch (err) { callbackError = err; stream.abort(); }
    };
    const { tokensUsed, inputTokens, finishReason: nodeReason, outcome } = await run(onToken, stream.signal, onDelta);
    if (callbackError !== undefined) throw callbackError;
    emit(think.end());

    let finishReason: string;
    if (outcome) {
      // Where our own parser read the reply, what it read beyond the host's streamed text follows it (review round 1 B2)
      const rest = outcome.source === 'own-parser' ? remainderAfter(streamedContent, outcome.content) : '';
      if (rest) write(buildContentDelta(msgId, model, rest));
      // Calls only from the final message (or our own parser where the host could not read the reply), whole, after the text
      outcome.toolCalls.forEach((call, i) => {
        write(buildToolCallDelta(msgId, model, i, call.id, call.function.name));
        write(buildToolCallDelta(msgId, model, i, undefined, undefined, call.function.arguments));
      });
      finishReason = outcome.finishReason;
    } else {
      finishReason = finalize?.(write, msgId, model).finishReason ?? finishFromNode(nodeReason);
    }
    write(buildFinishDelta(msgId, model, finishReason));
    if (tokensUsed > 0) write(usageChunk(msgId, model, inputTokens, tokensUsed));
    write(buildDoneEvent());
    stream.end();
  } catch (err: any) {
    logFailure('chat.completions (stream)', model, err);
    write(buildErrorEvent(failureBody(err)));
    write(buildDoneEvent());
    stream.end();
  }
}
