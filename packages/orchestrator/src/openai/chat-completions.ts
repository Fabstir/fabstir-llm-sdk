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
import { failureBody, hostRefusal, logFailure, RequestError } from './errors';
import { toToolCallingRequest } from './messages-converter';
import { outcomeOf, ToolCallingPlan, ToolCallingOutcome } from './tool-calling-turn';
import { toolFormatFor, ToolFormatSetting } from './converter';
import { dropOldestImages, messagesProblem, toolsProblem, modelProblem, samplingProblem, functionTools, webSearchOptionsProblem, regionSearchProblem, seedProblem } from './validate';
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
  /** The model queue, shared with /v1/conversation/summary (0.10.4 CS1 O1). A queue of its own when not given. */
  queue?: ModelQueue;
  /** Card mode (CK1 D30): a session of the model ready before a streamed answer starts, so a refusal has its status. */
  prepare?: (model: string) => Promise<void>;
}

/** CK1 D30: open the model's session before a stream's first byte; a refusal is answered with its own status. True: go on. */
export async function preparedForStream(prepare: ((model: string) => Promise<void>) | undefined, model: string, res: any, route: string): Promise<boolean> {
  if (!prepare) return true;
  try {
    await prepare(model);
    return true;
  } catch (err) {
    logFailure(route, model, err);
    if (!res.headersSent) res.status(hostRefusal(err)?.status ?? 500).json({ error: failureBody(err) });
    return false;
  }
}

export function sendOpenAIError(res: any, status: number, type: string, message: string): void {
  res.status(status).json({ error: { message, type } });
}

export class ChatCompletionsHandler {
  private readonly queue: ModelQueue;

  constructor(private readonly deps: ChatDeps) {
    this.queue = deps.queue ?? new ModelQueue();
  }


  /** Acquire a (warm) session for the model, run the prompt, release back to the pool. */
  private async run(
    model: string, prompt: string, opts: any,
    onToken?: (t: string) => void, signal?: AbortSignal, plan?: ToolCallingPlan,
  ): Promise<{ response: string; tokensUsed: number; finishReason?: string; outcome?: ToolCallingOutcome }> {
    signal?.throwIfAborted(); // the client left while this request was queued: never take a session
    const { adapter, session } = await this.deps.pool.acquire(model, {
      chainId: this.deps.config.chainId,
      depositAmount: this.deps.config.depositAmount,
      paymentToken: this.deps.config.paymentToken,
    }, signal);
    const tap = tapTokens(this.deps.config.traceDir, onToken);
    let finished = false;
    let refused = false; // the host refused before running anything: the session is as it was (0.9.5 O2)
    let spent = false;   // the reply used up the session's deposit (0.10.2 O1)
    try {
      // A host that does tool calling takes the conversation as contract messages and renders it with its model's own
      // template: no ChatML, no tool-call format chosen here (0.10.0 O1). Other hosts: the ChatML path below, unchanged.
      if (plan && (await adapter.toolCallingSupport(session.sessionId)) === 'supported') {
        if (!plan.request) throw new RequestError(plan.problem ?? 'this conversation cannot be sent to a host that does tool calling');
        const mtap = tapTokens(this.deps.config.traceDir, this.deps.config.traceDir ? () => {} : undefined);   // raw text for the trace only
        const mopts: any = {};
        for (const k of ['temperature', 'seed', 'maxTokens']) if (opts?.[k] !== undefined) mopts[k] = opts[k];
        if (signal) mopts.signal = signal;
        const { turn, tokensUsed, finishReason, depositExhausted } = await adapter.sendMessages(session.sessionId, plan.request, { onDelta: plan.onDelta, onToken: mtap.onToken }, mopts);
        writeTrace(this.deps.config.traceDir, turn.rawText);
        finished = !turn.cancelled;
        spent = depositExhausted === true;   // the deposit ran out in this reply: no more turns on the session (0.10.2 O1)
        if (turn.message && !turn.message.deltas_match) {
          console.error(`[fabstir-openai] chat.completions: the host's streamed text and its final message differ (deltas_match false) jobId=${session.jobId}`);
        }
        return { response: turn.rawText, tokensUsed, finishReason, outcome: outcomeOf(turn, plan.tools, plan.parallel, finishReason) };
      }
      // Feed the converter-rendered ChatML directly (NOT SessionAdapter's System: concat).
      const result = await adapter.sendPrompt(session.sessionId, prompt, undefined, tap.onToken, signal ? { ...opts, signal } : opts);
      writeTrace(this.deps.config.traceDir, result.response);
      finished = true;
      spent = result.depositExhausted === true;
      return result;
    } catch (err) {
      if (tap.seen()) writeTrace(this.deps.config.traceDir, tap.seen());
      const answer = hostRefusal(err);
      refused = answer !== undefined && !answer.retire;   // a refusal that ran nothing, or a request found unfit before it was sent, keeps the session; a used-up deposit does not (0.10.2 O1)
      throw err;
    } finally {
      // A session whose prompt was cancelled or failed may still receive that prompt's frames: never reuse it. A host
      // refusal ran nothing, and its late stream_end names its own request id, which the next prompt ignores (sdk-core
      // 1.39.47 R1): the session is kept (0.9.5 O2).
      await this.deps.pool.release(adapter, session, { retire: (!finished && !refused) || spent || signal?.aborted === true });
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
    // Too many images: the oldest are dropped, not the request (0.10.3 M1); the header only on a request that goes ahead
    const trimmed = dropOldestImages(body.messages);
    body.messages = trimmed.messages;
    const problem = modelProblem(body.model) ?? messagesProblem(body.messages) ?? toolsProblem(body.tools) ?? samplingProblem(body)
      ?? webSearchOptionsProblem(body.web_search_options) ?? seedProblem(body.seed)
      ?? regionSearchProblem(body.web_search_options != null, this.deps.config.storageRegion);
    if (problem) return sendOpenAIError(res, 400, 'invalid_request_error', problem);

    const model = resolveModel(body.model, this.deps.config.aliases); // before the queue and the pool (A1)
    // A place in the model's queue is reserved BEFORE any work (conversion fetches images), so the cap bounds that work
    // too; too many in flight → 429, before a stream opens (0.9.2). Released below unless the prompt ran.
    const ticket = this.queue.reserve(model);
    if (!ticket) return sendOpenAIError(res, 429, 'rate_limit_error', `Too many requests are waiting for ${model}; retry shortly`);
    if (trimmed.dropped > 0) res.setHeader?.('x-fabstir-images-dropped', String(trimmed.dropped));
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
    const converted = await convertOpenAIMessages(body.messages, tools, toolFormatFor(this.deps.config.toolFormat, model));
    const { prompt, images } = converted;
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

    // The plan for a host that does tool calling (0.10.0 O2): built here, used only if the session's host says it does
    const imageMessages = converted.imageMessages;
    const tc = toToolCallingRequest(body.messages, {
      images, imageMessages, tools: tools as any, toolChoice: body.tool_choice, parallelToolCalls: body.parallel_tool_calls,
      webSearch: body.web_search_options != null,
    });
    const plan = (onDelta?: ToolCallingPlan['onDelta']): ToolCallingPlan => ({ ...tc, tools, parallel: body.parallel_tool_calls, onDelta });

    const run = (onToken: any, signal: any, onDelta?: ToolCallingPlan['onDelta']) =>
      ticket.run(() => this.run(model, prompt, promptOpts, onToken, signal, plan(onDelta)))
        .then(({ tokensUsed, finishReason, outcome }) => ({ tokensUsed, inputTokens, finishReason, outcome }));

    if (body.stream === true) {
      if (!(await preparedForStream(this.deps.prepare, model, res, 'chat.completions (stream)'))) return;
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
      const { response, tokensUsed, finishReason: nodeReason, outcome } = await ticket.run(() => this.run(model, prompt, promptOpts, undefined, ac.signal, plan()));
      if (outcome) {   // the host did tool calling (0.10.0 O4/O5)
        const message: any = { role: 'assistant', content: outcome.content || (tools ? null : '') };
        if (outcome.reasoning) message.reasoning_content = outcome.reasoning;
        if (outcome.toolCalls.length > 0) message.tool_calls = outcome.toolCalls;
        replied = true;
        res.status(200).json({
          id: generateMessageId(), object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
          choices: [{ index: 0, message, finish_reason: outcome.finishReason }],
          usage: { prompt_tokens: inputTokens, completion_tokens: tokensUsed, total_tokens: inputTokens + tokensUsed },
        });
        return;
      }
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
      res.status(hostRefusal(err)?.status ?? 500).json({ error: failureBody(err) }); // the code and the cause, not only the top message (0.9.2 E2)
    }
  }
}
