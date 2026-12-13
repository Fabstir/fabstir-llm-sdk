// POST /v1/conversation/summary (0.10.4 CS1, docs/development/IMPLEMENTATION-CONVERSATION-SUMMARY-CS1.md O1-O7; node
// 8.79.0, wire contract v1.2 section 3a). OpenCode's Compact session, through the host-summary plugin: the host writes
// the summary of a conversation the client holds. A route of its own, not an option on /v1/chat/completions: an older
// daemon answers an unknown route 404, but would ignore an unknown option and ANSWER the conversation, which the plugin
// would then keep as the summary.
//
// Rules: never the prompt path; never to a host that has not said conversationSummary (501); 200 only for a whole
// summary with the host's own figures; nothing of the conversation or the summary written to the trace or any log:
// one line per request, counts only.
import type { SessionPool } from '../core/SessionPool';
import type { ModelQueue } from './model-queue';
import type { OpenAIChatMessage } from './types';
import { toToolCallingRequest } from './messages-converter';
import { modelProblem, messagesProblem } from './validate';
import { resolveModel, ModelAliases } from './model-alias';
import { failureBody, hostRefusal } from './errors';

export interface ConversationSummaryConfig {
  chainId: number;
  depositAmount: string;
  paymentToken?: string;
  aliases?: ModelAliases;
}

export interface ConversationSummaryDeps {
  pool: SessionPool;
  /** The SAME queue as the chat completions' (OpenAIServer passes one to both): a summary waits its model's turn. */
  queue: ModelQueue;
  config: ConversationSummaryConfig;
}

const UNAVAILABLE = 'conversation_summary_unavailable';

/** Why the request is refused 400, or null. */
function bodyProblem(body: any): string | null {
  if (!body || typeof body !== 'object') return 'The body must be a JSON object { model, messages }';
  if (typeof body.model !== 'string' || body.model === '') return 'Missing required field: model';
  const m = modelProblem(body.model);
  if (m) return m;
  if (!Array.isArray(body.messages) || body.messages.length === 0) return 'Missing required field: messages';
  const p = messagesProblem(body.messages);
  if (p) return p;
  if (Array.isArray(body.tools) ? body.tools.length > 0 : body.tools !== undefined && body.tools !== null) return 'A summary request takes no tools';
  if (body.stream === true) return 'A summary request is not streamed';
  for (const msg of body.messages) {
    if (Array.isArray(msg?.content) && msg.content.some((part: any) => part?.image_url !== undefined || part?.type === 'image_url')) {
      return 'A summary request takes no images';
    }
  }
  return null;
}

type Outcome =
  | { kind: 'summary'; summary: string; finishReason: 'stop' | 'length'; usage?: { prompt_tokens: number; completion_tokens: number } }
  | { kind: 'unavailable' }
  | { kind: 'spent' }
  | { kind: 'incomplete' }
  | { kind: 'gone' };

const whole = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

export class ConversationSummaryHandler {
  constructor(readonly deps: ConversationSummaryDeps) {}

  async handle(req: any, res: any): Promise<void> {
    const started = Date.now();
    const body = req?.body;
    const count = Array.isArray(body?.messages) ? body.messages.length : 0;
    const name = typeof body?.model === 'string' ? body.model : body?.model === undefined ? '?' : `<${typeof body.model}>`;
    let status: number | string = 'error';
    let usage: { prompt_tokens: number; completion_tokens: number } | undefined;
    const answer = (code: number, payload: unknown) => { status = code; res.status(code).json(payload); };
    // A client that leaves at any point stops the summary, as on a chat completion
    const ac = new AbortController();
    let replied = false;
    const error = (code: number, type: string, message: string, wireCode?: string) =>
      answer(code, { error: { message, type, ...(wireCode ? { code: wireCode } : {}) } });
    try {
      const problem = bodyProblem(body);
      if (problem) return error(400, 'invalid_request_error', problem);
      const converted = toToolCallingRequest(body.messages as OpenAIChatMessage[], { images: [], imageMessages: [], anyLast: true });
      if (!converted.request) return error(400, 'invalid_request_error', converted.problem ?? 'This conversation cannot be summarised');
      const model = resolveModel(body.model as string, this.deps.config.aliases);
      const ticket = this.deps.queue.reserve(model);
      if (!ticket) return error(429, 'rate_limit_error', `Too many requests are waiting for ${model}; retry shortly`);
      res.on?.('close', () => { if (!replied) ac.abort(); });
      // Already gone (it left after the body was read, before this ran): nothing is run for nobody (review round 1)
      if (res.destroyed || res.socket?.destroyed) ac.abort();
      let outcome: Outcome;
      try {
        outcome = await ticket.run(() => this.run(model, converted.request!, ac.signal, (u) => { usage = u; }));
      } finally {
        ticket.release();
      }
      replied = true;
      switch (outcome.kind) {
        case 'gone': status = 'client-closed'; return;
        case 'unavailable':
          return error(501, 'invalid_request_error', 'This host does not write summaries on request (capabilities.conversationSummary)', UNAVAILABLE);
        case 'spent':
          return error(503, 'server_error', 'The session\'s deposit ran out before the summary was whole', 'DEPOSIT_EXHAUSTED');
        case 'incomplete':
          return error(502, 'server_error', 'The host did not return a whole summary');
        case 'summary':
          return answer(200, { summary: outcome.summary, finish_reason: outcome.finishReason, ...(outcome.usage ? { usage: outcome.usage } : {}) });
      }
    } catch (err: any) {
      if (ac.signal.aborted) { status = 'client-closed'; return; }   // nobody to answer (review round 1)
      if (res.headersSent) return;
      if (err?.code === 'CONVERSATION_SUMMARY_UNAVAILABLE') {
        return error(501, 'invalid_request_error', 'This host does not write summaries on request (capabilities.conversationSummary)', UNAVAILABLE);
      }
      const refusal = hostRefusal(err);
      if (refusal) { status = refusal.status; res.status(refusal.status).json({ error: failureBody(err) }); return; }
      status = 502;
      res.status(502).json({ error: { message: 'The summary failed', type: 'server_error', ...(typeof err?.code === 'string' ? { code: err.code } : {}) } });
    } finally {
      // The one line: counts only, never a word of the conversation, the summary or an error's text
      console.log(`[fabstir-openai] conversation.summary model=${name} messages=${count} status=${status}`
        + ` prompt_tokens=${usage?.prompt_tokens ?? '-'} completion_tokens=${usage?.completion_tokens ?? '-'} ms=${Date.now() - started}`);
    }
  }

  /** Acquire the model's pooled session, ask for the summary, release it by the chat completions' rule. */
  private async run(model: string, request: any, signal: AbortSignal, onUsage: (u: { prompt_tokens: number; completion_tokens: number }) => void): Promise<Outcome> {
    if (signal.aborted) return { kind: 'gone' };
    const { adapter, session } = await this.deps.pool.acquire(model, {
      chainId: this.deps.config.chainId,
      depositAmount: this.deps.config.depositAmount,
      paymentToken: this.deps.config.paymentToken,
    }, signal);
    let finished = false;
    let kept = false;    // nothing ran on the session: it goes back as it was
    let spent = false;
    try {
      if ((await adapter.conversationSummarySupport(session.sessionId)) !== 'supported') {
        kept = true;
        return { kind: 'unavailable' };
      }
      let promptTokens: unknown;
      let completionTokens: unknown;
      let ended = false;   // stream_end came: without it a deposit cut cannot be told from a size cut (review round 1)
      const { turn, depositExhausted } = await adapter.sendMessages(session.sessionId, { ...request, summary: true }, {}, {
        signal,
        onTokenUsage: (u: any) => { ended = true; promptTokens = u?.promptTokens; completionTokens = u?.completionTokens; },
      } as any);
      finished = !turn.cancelled && ended;   // a turn whose end never came is not known to be over: retired
      spent = depositExhausted === true;
      if (whole(promptTokens) && whole(completionTokens)) onUsage({ prompt_tokens: promptTokens, completion_tokens: completionTokens });
      if (signal.aborted) return { kind: 'gone' };
      if (spent) return { kind: 'spent' };
      const m: any = turn.message;
      const reason = m?.finish_reason;
      if (!ended || turn.cancelled || !m || m.parse === 'failed' || typeof m.content !== 'string' || (reason !== 'stop' && reason !== 'length')) {
        return { kind: 'incomplete' };
      }
      return { kind: 'summary', summary: m.content, finishReason: reason,
        ...(whole(promptTokens) && whole(completionTokens) ? { usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens } } : {}) };
    } catch (err: any) {
      const refusal = hostRefusal(err);
      kept = err?.code === 'CONVERSATION_SUMMARY_UNAVAILABLE' || (refusal !== undefined && !refusal.retire);
      if (signal.aborted) return { kind: 'gone' };
      throw err;
    } finally {
      // As on chat: a refusal that ran nothing keeps the session; a failure, a used-up deposit or a client that left retires it
      await this.deps.pool.release(adapter, session, { retire: (!finished && !kept) || spent || signal.aborted });
    }
  }
}
