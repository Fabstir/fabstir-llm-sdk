// OpenAI SSE delta builders (ported from @fabstir/openai-bridge openai-sse.ts, Constraint 9)
import { randomUUID } from 'crypto';

export function generateMessageId(): string {
  return 'chatcmpl-' + randomUUID();
}

function chunk(id: string, model: string, delta: any, finishReason: string | null = null): string {
  const data = {
    id, object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return `data: ${JSON.stringify(data)}\n\n`;
}

export function buildRoleDelta(id: string, model: string): string {
  return chunk(id, model, { role: 'assistant' });
}

export function buildContentDelta(id: string, model: string, content: string): string {
  return chunk(id, model, { content });
}

/** Reasoning as its own delta field (0.9.0 F2b): clients that read it show progress; others ignore it. */
export function buildReasoningDelta(id: string, model: string, reasoning: string): string {
  return chunk(id, model, { reasoning_content: reasoning });
}

export function buildToolCallDelta(
  id: string, model: string, toolCallIndex: number,
  toolCallId?: string, functionName?: string, argumentChunk?: string
): string {
  const tc: any = { index: toolCallIndex };
  if (toolCallId) {
    tc.id = toolCallId;
    tc.type = 'function';
    tc.function = { name: functionName || '' };
  } else {
    tc.function = { arguments: argumentChunk || '' };
  }
  return chunk(id, model, { tool_calls: [tc] });
}

export function buildFinishDelta(id: string, model: string, finishReason: string): string {
  return chunk(id, model, {}, finishReason);
}

/** SSE comment sent after this long with nothing written (0.9.0 H1). */
export const KEEP_ALIVE_MS = 15_000;

export interface SseStream {
  /** Write an event; resets the keep-alive. */
  write(data: string): void;
  /** Aborted when the client disconnects, so the prompt stops spending. */
  signal: AbortSignal;
  /** Mark the stream done (no more keep-alives, a later 'close' is not a disconnect), then end the response. */
  end(): void;
  /** Stop the prompt (as a client disconnect does): used when the stream itself failed mid-way (0.9.2). */
  abort(): void;
}

/**
 * Open an SSE response: headers, an abort when the client goes, and a keep-alive (H1): after KEEP_ALIVE_MS with
 * nothing written, an SSE comment, which every compliant parser ignores, again each period until the stream ends.
 *
 * Only a disconnect while the stream runs aborts (review round 1). The response's 'close' is the signal: the request's
 * fires as soon as express has read the body, before any listener exists. The response also emits 'close' after
 * end(); aborting then would cancel whatever runs next on the same warm session, so a finished stream never aborts.
 */
export function openSseStream(res: any): SseStream {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  const arm = () => {
    if (ended) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { res.write(': keep-alive\n\n'); arm(); }, KEEP_ALIVE_MS);
    timer.unref?.();
  };
  const done = () => { ended = true; if (timer) clearTimeout(timer); timer = undefined; };
  res.on?.('close', () => { if (ended) return; done(); ac.abort(); });
  // A client that left before the stream opened (e.g. while images were fetched) has already emitted 'close'.
  if (res.destroyed || res.socket?.destroyed) { done(); ac.abort(); }
  arm();
  return { write: (data) => { res.write(data); arm(); }, signal: ac.signal, end: () => { done(); res.end(); }, abort: () => ac.abort() };
}

/** A stream that failed after it started: an OpenAI error object, so the client shows the failure (review round 1;
 *  0.9.2 E2: with the code and the cause, from failureBody). */
export function buildErrorEvent(error: { message: string; type: string; code?: string }): string {
  return `data: ${JSON.stringify({ error })}\n\n`;
}

export function buildDoneEvent(): string {
  return 'data: [DONE]\n\n';
}

export function generateToolCallId(): string {
  return 'call_' + randomUUID().replace(/-/g, '').slice(0, 24);
}
