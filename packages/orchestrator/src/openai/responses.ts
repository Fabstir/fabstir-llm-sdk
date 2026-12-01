// POST /v1/responses — full OpenAI Responses-API translation (ported from
// @fabstir/openai-bridge responses-handler.ts, Constraint 9). NOT a chat alias:
// its own inputToPrompt. Transport swapped to the delegate-aware SessionPool.
import { randomUUID } from 'crypto';
import type { SessionPool } from '../core/SessionPool';
import { createThinkSplitter, splitThink } from './think-stripper';
import { ToolCallParser, normalizeToolName } from './tool-parser';
import { sendOpenAIError } from './chat-completions';
import { resolveModel, ModelAliases } from './model-alias';
import { toolsSystemBlock, renderToolCall, toolFormatFor, ToolFormat, ToolFormatSetting } from './converter';
import { failureBody, logFailure } from './errors';
import { inputProblem, toolsProblem, modelProblem, samplingProblem, functionTools, regionSearchProblem } from './validate';
import { ModelQueue, QueueTicket } from './model-queue';
import { openSseStream } from './sse';
import { writeTrace, tapTokens } from './trace';
import { responsesEndState } from './finish-reason';

export interface ResponsesConfig {
  chainId: number;
  depositAmount: string;
  paymentToken?: string;
  /** Model used to acquire a session when the request omits `model`. */
  defaultModel?: string;
  /** `deep` / `fast` → the configured full ids (0.9.0 A1). */
  aliases?: ModelAliases;
  /** FABSTIR_OPENAI_TRACE: write each raw completion here (0.9.0 X1). */
  traceDir?: string;
  /** FABSTIR_TOOL_FORMAT: the call format the model is told to use (0.9.2 T2; `auto` by model since 0.9.3). */
  toolFormat?: ToolFormatSetting;
  /** FABSTIR_STORAGE_REGION: in a region, a request asking for web search is refused 400 up front (0.9.3 F6). */
  storageRegion?: string;
}

/** Convert Responses API input to a ChatML prompt string. */
export function inputToPrompt(input: any, instructions?: string, tools?: any[], format: ToolFormat = 'json'): string {
  const parts: string[] = [];
  const systemParts: string[] = [];
  if (instructions) systemParts.push(instructions);
  if (tools && tools.length > 0) systemParts.push(toolsSystemBlock(tools, format)); // the same block as chat (0.9.2 T4)
  if (systemParts.length > 0) parts.push(`<|im_start|>system\n${systemParts.join('\n\n')}<|im_end|>`);

  if (typeof input === 'string') {
    parts.push(`<|im_start|>user\n${input}<|im_end|>`);
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (item.type === 'function_call') {
        // Replayed in the format we instruct, as chat does (0.9.2 T3/T4).
        let args: string | Record<string, any> = '{}';
        if (typeof item.arguments === 'string') {
          try { JSON.parse(item.arguments); args = item.arguments; } catch { args = '{}'; }
        } else if (item.arguments && typeof item.arguments === 'object') {
          args = item.arguments;
        }
        parts.push(`<|im_start|>assistant\n${renderToolCall(item.name, args, format)}<|im_end|>`);
        continue;
      }
      if (item.type === 'function_call_output') {
        const output = typeof item.output === 'string' ? item.output : item.output == null ? '' : JSON.stringify(item.output);
        parts.push(`<|im_start|>observation\n${output}<|im_end|>`);
        continue;
      }
      const role = item.role || 'user';
      let text = '';
      if (typeof item.content === 'string') {
        text = item.content;
      } else if (Array.isArray(item.content)) {
        text = item.content
          .filter((p: any) => p.type === 'input_text' || p.type === 'text' || p.type === 'output_text')
          .map((p: any) => p.text)
          .join('');
      }
      if (text) parts.push(`<|im_start|>${role}\n${text}<|im_end|>`);
    }
  }
  parts.push('<|im_start|>assistant\n');
  return parts.join('\n');
}

/** Unwrap nested {arguments: {...}} when the model uses the single-key wrapper. */
function normalizeToolArgs(args: Record<string, any>): Record<string, any> {
  if (Object.keys(args).length === 1 && 'arguments' in args && typeof args.arguments === 'object' && args.arguments !== null) {
    return args.arguments;
  }
  return args;
}

function estimateTokens(text: string): number { return Math.max(1, Math.ceil(text.length / 4)); }
function genId(prefix: string): string { return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 24)}`; }

/** Per-request SSE event writer with an isolated sequence counter (concurrency-safe). */
function makeSse() {
  let seq = 0;
  return (eventName: string, data: any): string => {
    const payload = { type: eventName, sequence_number: seq++, ...data };
    return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  };
}

export class ResponsesHandler {
  private readonly queue = new ModelQueue();

  constructor(private readonly deps: { pool: SessionPool; config: ResponsesConfig }) {}


  private async run(model: string, prompt: string, onToken?: (t: string) => void, signal?: AbortSignal, sampling?: { temperature?: number; maxTokens?: number; webSearch?: boolean }): Promise<{ response: string; tokensUsed: number; finishReason?: string }> {
    signal?.throwIfAborted(); // the client left while this request was queued: never take a session
    const { adapter, session } = await this.deps.pool.acquire(model, {
      chainId: this.deps.config.chainId,
      depositAmount: this.deps.config.depositAmount,
      paymentToken: this.deps.config.paymentToken,
    }, signal);
    const tap = tapTokens(this.deps.config.traceDir, onToken);
    let finished = false;
    try {
      const promptOpts: any = { ...sampling };
      if (signal) promptOpts.signal = signal;
      const result = await adapter.sendPrompt(session.sessionId, prompt, undefined, tap.onToken, Object.keys(promptOpts).length > 0 ? promptOpts : undefined);
      writeTrace(this.deps.config.traceDir, result.response);
      finished = true;
      return result;
    } catch (err) {
      if (tap.seen()) writeTrace(this.deps.config.traceDir, tap.seen());
      throw err;
    } finally {
      // A session whose prompt was cancelled or failed may still receive that prompt's frames: never reuse it.
      await this.deps.pool.release(adapter, session, { retire: !finished || signal?.aborted === true });
    }
  }

  async handle(req: any, res: any): Promise<void> {
    const body = req.body || {};
    if (body.input === undefined) {
      return sendOpenAIError(res, 400, 'invalid_request_error', 'Missing required field: input');
    }
    const asksSearch = Array.isArray(body.tools) && body.tools.some((t: any) => t?.type === 'web_search' || t?.type === 'web_search_preview');
    const problem = modelProblem(body.model) ?? inputProblem(body.input) ?? toolsProblem(body.tools) ?? samplingProblem(body)
      ?? regionSearchProblem(asksSearch, this.deps.config.storageRegion);
    if (problem) return sendOpenAIError(res, 400, 'invalid_request_error', problem);
    const model = resolveModel(body.model || this.deps.config.defaultModel, this.deps.config.aliases);
    if (!model) {
      return sendOpenAIError(res, 400, 'invalid_request_error', 'Missing required field: model');
    }
    const tools = functionTools(body.tools); // built-in tools are skipped (0.9.2)
    const prompt = inputToPrompt(body.input, body.instructions, tools, toolFormatFor(this.deps.config.toolFormat, model));
    const inputTokens = estimateTokens(prompt);
    // Web search only when the client asks, with a Responses web_search tool (0.9.3 F3).
    // No SDK heuristic acts on a daemon prompt (0.9.3): search only when asked; image routing by text is off in
    // SessionAdapter.sendPrompt for every prompt (F5).
    const sampling: { temperature?: number; maxTokens?: number; webSearch?: boolean } = { webSearch: asksSearch };
    if (body.temperature != null) sampling.temperature = body.temperature;
    if (body.max_output_tokens != null) sampling.maxTokens = body.max_output_tokens;

    // A place in the model's queue, reserved before the run; too many in flight → 429, before a stream opens (0.9.2).
    const ticket = this.queue.reserve(model);
    if (!ticket) return sendOpenAIError(res, 429, 'rate_limit_error', `Too many requests are waiting for ${model}; retry shortly`);
    try {
      if (body.stream === true) await this.handleStreaming(res, model, prompt, inputTokens, tools, sampling, ticket);
      else await this.handleNonStreaming(res, model, prompt, inputTokens, tools, sampling, ticket);
    } finally {
      ticket.release();
    }
  }

  private async handleNonStreaming(res: any, model: string, prompt: string, inputTokens: number, tools: any[] | undefined, sampling: { temperature?: number; maxTokens?: number; webSearch?: boolean }, ticket: QueueTicket): Promise<void> {
    // A client that leaves while this waits in the queue (or runs) stops its prompt (0.9.2).
    const ac = new AbortController();
    let replied = false;
    res.on?.('close', () => { if (!replied) ac.abort(); });
    if (res.destroyed || res.socket?.destroyed) return; // already gone: nothing queued, nobody to answer
    try {
      const { response, tokensUsed, finishReason: nodeReason } = await ticket.run(() => this.run(model, prompt, undefined, ac.signal, sampling));
      const text = splitThink(response).content; // reasoning is dropped on this route (0.9.0 F2d)
      const output: any[] = [];

      if (tools) {
        const parser = new ToolCallParser(tools);
        const events = [...parser.feed(text), ...parser.flush()];
        let textContent = '';
        for (const evt of events) {
          if (evt.type === 'text' && evt.text.trim()) textContent += evt.text;
          else if (evt.type === 'tool_call') {
            output.push({
              type: 'function_call', id: genId('fc'), call_id: genId('call'),
              name: normalizeToolName(evt.name, tools), arguments: JSON.stringify(normalizeToolArgs(evt.arguments)), status: 'completed',
            });
          }
        }
        if (textContent) {
          output.unshift({ type: 'message', id: genId('msg'), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: textContent }] });
        }
      } else {
        output.push({ type: 'message', id: genId('msg'), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] });
      }

      replied = true;
      res.status(200).json({
        id: genId('resp'), object: 'response', created_at: Math.floor(Date.now() / 1000), model,
        ...responsesEndState(nodeReason), output,
        usage: { input_tokens: inputTokens, output_tokens: tokensUsed, total_tokens: inputTokens + tokensUsed },
      });
    } catch (err: any) {
      replied = true;
      if (ac.signal.aborted) return; // the client left: nobody to answer
      logFailure('responses', model, err);
      res.status(500).json({ error: failureBody(err) }); // 0.9.2 E2
    }
  }

  private async handleStreaming(res: any, model: string, prompt: string, inputTokens: number, tools: any[] | undefined, sampling: { temperature?: number; maxTokens?: number; webSearch?: boolean }, ticket: QueueTicket): Promise<void> {
    const sse = makeSse();
    const respId = genId('resp');
    const msgId = genId('msg');
    // Aborts the underlying prompt if the client disconnects (no leaked spend).
    const stream = openSseStream(res);
    const write = stream.write;

    const respObj = { id: respId, object: 'response', created_at: Math.floor(Date.now() / 1000), model, status: 'in_progress', output: [] as any[], usage: null as any };
    write(sse('response.created', { response: { ...respObj } }));
    write(sse('response.in_progress', { response: { ...respObj } }));
    const msgItem: any = { type: 'message', id: msgId, role: 'assistant', status: 'in_progress', content: [] };
    write(sse('response.output_item.added', { output_index: 0, item: { ...msgItem } }));
    write(sse('response.content_part.added', { item_id: msgId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } }));

    try {
      let fullText = '';
      const think = createThinkSplitter(); // reasoning is dropped on this route (0.9.0 F2d)
      const outputItems: any[] = [];
      let outputIndex = 1;
      const parser = tools ? new ToolCallParser(tools) : null;

      const processEvents = (events: any[]) => {
        for (const evt of events) {
          if (evt.type === 'text' && evt.text) {
            fullText += evt.text;
            write(sse('response.output_text.delta', { item_id: msgId, output_index: 0, content_index: 0, delta: evt.text }));
          } else if (evt.type === 'tool_call') {
            const fcId = genId('fc');
            const args = JSON.stringify(normalizeToolArgs(evt.arguments));
            const fcItem = { type: 'function_call', id: fcId, call_id: genId('call'), name: normalizeToolName(evt.name, tools), arguments: '', status: 'in_progress' };
            write(sse('response.output_item.added', { output_index: outputIndex, item: { ...fcItem } }));
            write(sse('response.function_call_arguments.delta', { item_id: fcId, output_index: outputIndex, delta: args }));
            write(sse('response.function_call_arguments.done', { item_id: fcId, output_index: outputIndex, arguments: args }));
            const doneItem = { ...fcItem, arguments: args, status: 'completed' };
            write(sse('response.output_item.done', { output_index: outputIndex, item: doneItem }));
            outputItems.push(doneItem);
            outputIndex++;
          }
        }
      };

      const onContent = (content: string) => {
        if (!content) return;
        if (parser) processEvents(parser.feed(content));
        else processEvents([{ type: 'text', text: content }]);
      };
      // Nothing may throw back into the SDK's message handler; a failure stops the prompt and fails the stream (0.9.2).
      let callbackError: unknown;
      const onToken = (token: string) => {
        if (callbackError !== undefined) return;
        try { onContent(think.feed(token).content); } catch (err) { callbackError = err; stream.abort(); }
      };
      const { tokensUsed, finishReason: nodeReason } = await ticket.run(() => this.run(model, prompt, onToken, stream.signal, sampling));
      if (callbackError !== undefined) throw callbackError;
      onContent(think.end().content);
      if (parser) processEvents(parser.flush());

      write(sse('response.output_text.done', { item_id: msgId, output_index: 0, content_index: 0, text: fullText }));
      write(sse('response.content_part.done', { item_id: msgId, output_index: 0, content_index: 0, part: { type: 'output_text', text: fullText } }));
      const doneMsg = { ...msgItem, status: 'completed', content: [{ type: 'output_text', text: fullText }] };
      write(sse('response.output_item.done', { output_index: 0, item: doneMsg }));

      const usage = { input_tokens: inputTokens, output_tokens: tokensUsed, total_tokens: inputTokens + tokensUsed };
      const end = responsesEndState(nodeReason);
      write(sse(end.status === 'incomplete' ? 'response.incomplete' : 'response.completed', { response: { ...respObj, ...end, output: [doneMsg, ...outputItems], usage } }));
      stream.end();
    } catch (err: any) {
      logFailure('responses (stream)', model, err);
      const body = failureBody(err);
      const error = { code: body.code ?? 'server_error', message: body.message }; // 0.9.2 E2
      write(sse('response.failed', { response: { ...respObj, status: 'failed', error, output: [] } }));
      stream.end();
    }
  }
}
