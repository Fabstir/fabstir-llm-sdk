// POST /v1/chat/completions handler (non-streaming).
// Bypasses orchestrate() (Constraint 1): convert → acquire(model) → per-model queue
// → SessionAdapter.sendPrompt(renderedChatML) → strip <think> → OpenAI response.
// Streaming (4.3) and tool-calls (4.4) extend this module.
import type { SessionPool } from '../core/SessionPool';
import type { OpenAIChatRequest } from './types';
import { convertOpenAIMessages, estimateInputTokens } from './converter';
import { generateMessageId, generateToolCallId, buildContentDelta, buildToolCallDelta } from './sse';
import { splitThink } from './think-stripper';
import { streamChatCompletion } from './streaming';
import { finishFromNode } from './finish-reason';
import { ToolCallParser, ParserEvent, normalizeToolName } from './tool-parser';
import { resolveModel, ModelAliases } from './model-alias';
import { writeTrace, tapTokens } from './trace';
import { failureBody, logFailure } from './errors';
import { toolFormatFor, ToolFormatSetting } from './converter';
import { messagesProblem, toolsProblem, modelProblem, samplingProblem, functionTools, webSearchOptionsProblem, regionSearchProblem, seedProblem } from './validate';
import { ModelQueue, MAX_QUEUED_PER_MODEL, QueueTicket } from './model-queue';

export { MAX_QUEUED_PER_MODEL };

export interface ChatHandlerConfig {
  chainId: number;
  depositAmount: string;
  paymentToken?: string;
  /** `deep` / `fast` → the configured full ids (0.9.0 A1). */
  aliases?: ModelAliases;
  /** FABSTIR_OPENAI_TRACE: write each raw completion here (0.9.0 X1). */
  traceDir?: string;
  /** FABSTIR_TOOL_FORMAT: the call format the model is told to use (0.9.2 T2; `auto` by model since 0.9.3). */
  toolFormat?: ToolFormatSetting;
  /** FABSTIR_STORAGE_REGION: in a region, a request asking for web search is refused 400 up front (0.9.3 F6). */
  storageRegion?: string;
}

export interface ChatDeps {
  pool: SessionPool;
  config: ChatHandlerConfig;
}

export function sendOpenAIError(res: any, status: number, type: string, message: string): void {
  res.status(status).json({ error: { message, type } });
}

export class ChatCompletionsHandler {
  private readonly queue = new ModelQueue();

  constructor(private readonly deps: ChatDeps) {}


  /** Acquire a (warm) session for the model, run the prompt, release back to the pool. */
  private async run(
    model: string, prompt: string, opts: any,
    onToken?: (t: string) => void, signal?: AbortSignal,
  ): Promise<{ response: string; tokensUsed: number; finishReason?: string }> {
    signal?.throwIfAborted(); // the client left while this request was queued: never take a session
    const { adapter, session } = await this.deps.pool.acquire(model, {
      chainId: this.deps.config.chainId,
      depositAmount: this.deps.config.depositAmount,
      paymentToken: this.deps.config.paymentToken,
    }, signal);
    const tap = tapTokens(this.deps.config.traceDir, onToken);
    let finished = false;
    try {
      // Feed the converter-rendered ChatML directly (NOT SessionAdapter's System: concat).
      const result = await adapter.sendPrompt(session.sessionId, prompt, undefined, tap.onToken, signal ? { ...opts, signal } : opts);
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
    const body = req.body as OpenAIChatRequest;
    if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
      return sendOpenAIError(res, 400, 'invalid_request_error', 'Missing required field: messages');
    }
    if (!body.model) {
      return sendOpenAIError(res, 400, 'invalid_request_error', 'Missing required field: model');
    }
    const problem = modelProblem(body.model) ?? messagesProblem(body.messages) ?? toolsProblem(body.tools) ?? samplingProblem(body)
      ?? webSearchOptionsProblem(body.web_search_options) ?? seedProblem(body.seed)
      ?? regionSearchProblem(body.web_search_options != null, this.deps.config.storageRegion);
    if (problem) return sendOpenAIError(res, 400, 'invalid_request_error', problem);

    const model = resolveModel(body.model, this.deps.config.aliases); // before the queue and the pool (A1)
    // A place in the model's queue is reserved BEFORE any work (conversion fetches images), so the cap bounds that work
    // too; too many in flight → 429, before a stream opens (0.9.2). Released below unless the prompt ran.
    const ticket = this.queue.reserve(model);
    if (!ticket) return sendOpenAIError(res, 429, 'rate_limit_error', `Too many requests are waiting for ${model}; retry shortly`);
    try {
      await this.handleReserved(req, res, body, model, ticket);
    } finally {
      ticket.release();
    }
  }

  private async handleReserved(req: any, res: any, body: OpenAIChatRequest, model: string, ticket: QueueTicket): Promise<void> {
    // Non-streaming: a client that leaves at any point (during conversion, while queued, while running) stops its
    // prompt, as a streaming client does (0.9.2). A streaming client is watched by openSseStream.
    const ac = new AbortController();
    let replied = false;
    if (body.stream !== true) {
      res.on?.('close', () => { if (!replied) ac.abort(); });
      if (res.destroyed || res.socket?.destroyed) ac.abort();
    }
    const tools = functionTools(body.tools); // only function tools are offered to the model (0.9.2)
    const { prompt, images } = await convertOpenAIMessages(body.messages, tools, toolFormatFor(this.deps.config.toolFormat, model));
    const inputTokens = estimateInputTokens(prompt);
    // Web search only when the client asks (0.9.3 F3): otherwise the SDK's detection would run on the whole ChatML prompt.
    // No SDK heuristic acts on a daemon prompt (0.9.3): web search only when asked; image routing by text is off in
    // SessionAdapter.sendPrompt for every prompt (F5).
    const opts: any = { webSearch: body.web_search_options != null };
    if (body.temperature != null) opts.temperature = body.temperature;
    if (body.seed != null) opts.seed = body.seed; // the client's seed (sdk-core 1.39.42; node 8.67.11 reads it)
    // The client's limit (max_tokens, else OpenAI's newer max_completion_tokens); none → the SDK default (0.9.1 M5).
    const limit = body.max_tokens ?? body.max_completion_tokens;
    if (limit != null) opts.maxTokens = limit;
    if (images.length > 0) opts.images = images;
    const promptOpts = Object.keys(opts).length > 0 ? opts : undefined;

    const run = (onToken: any, signal: any) =>
      ticket.run(() => this.run(model, prompt, promptOpts, onToken, signal))
        .then(({ tokensUsed, finishReason }) => ({ tokensUsed, inputTokens, finishReason }));

    if (body.stream === true) {
      if (tools) {
        const parser = new ToolCallParser(tools);
        const state = { toolCallIndex: 0, hasToolUse: false };
        const emit = (events: ParserEvent[], write: (d: string) => void, msgId: string, m: string) => {
          for (const evt of events) {
            if (evt.type === 'text' && evt.text) write(buildContentDelta(msgId, m, evt.text));
            else if (evt.type === 'tool_call') {
              write(buildToolCallDelta(msgId, m, state.toolCallIndex, generateToolCallId(), normalizeToolName(evt.name, tools)));
              write(buildToolCallDelta(msgId, m, state.toolCallIndex, undefined, undefined, JSON.stringify(evt.arguments)));
              state.hasToolUse = true; state.toolCallIndex++;
            }
          }
        };
        await streamChatCompletion({
          res, req, model, run,
          onCleanToken: (cleaned, write, msgId, m) => emit(parser.feed(cleaned), write, msgId, m),
          finalize: (write, msgId, m) => { emit(parser.flush(), write, msgId, m); return { finishReason: state.hasToolUse ? 'tool_calls' : undefined }; },
        });
      } else {
        await streamChatCompletion({ res, req, model, run });
      }
      return;
    }

    if (ac.signal.aborted) return; // the client left during conversion: nothing queued, nobody to answer
    try {
      const { response, tokensUsed, finishReason: nodeReason } = await ticket.run(() => this.run(model, prompt, promptOpts, undefined, ac.signal));
      const { reasoning, content: clean } = splitThink(response);
      const message: any = { role: 'assistant', content: clean };
      if (reasoning) message.reasoning_content = reasoning;
      let finishReason: string = finishFromNode(nodeReason); // a completed tool call overrides it below

      if (tools) {
        const parser = new ToolCallParser(tools);
        const events = [...parser.feed(clean), ...parser.flush()];
        const textParts: string[] = [];
        const toolCalls: any[] = [];
        for (const evt of events) {
          if (evt.type === 'text' && evt.text.trim()) textParts.push(evt.text);
          else if (evt.type === 'tool_call') {
            toolCalls.push({ id: generateToolCallId(), type: 'function', function: { name: normalizeToolName(evt.name, tools), arguments: JSON.stringify(evt.arguments) } });
            finishReason = 'tool_calls';
          }
        }
        message.content = textParts.length > 0 ? textParts.join('') : null;
        if (toolCalls.length > 0) message.tool_calls = toolCalls;
      }

      replied = true;
      res.status(200).json({
        id: generateMessageId(),
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message, finish_reason: finishReason }],
        usage: { prompt_tokens: inputTokens, completion_tokens: tokensUsed, total_tokens: inputTokens + tokensUsed },
      });
    } catch (err: any) {
      replied = true;
      if (ac.signal.aborted) return; // the client left: nobody to answer
      logFailure('chat.completions', model, err);
      res.status(500).json({ error: failureBody(err) }); // the code and the cause, not only the top message (0.9.2 E2)
    }
  }
}
