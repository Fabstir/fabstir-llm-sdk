import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync, mkdtempSync, readdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { SessionPool } from '../../src/core/SessionPool';
import { ConversationSummaryHandler } from '../../src/openai/conversation-summary';
import { ModelQueue } from '../../src/openai/model-queue';
import type { OrchestratorConfig, BudgetConfig } from '../../src/types';

/**
 * 0.10.4 CS1 O1-O7 (docs/development/IMPLEMENTATION-CONVERSATION-SUMMARY-CS1.md; node 8.79.0, contract v1.2 section 3a):
 * POST /v1/conversation/summary. The host writes the summary of a conversation the client holds. Never the prompt path,
 * never 200 for less than a whole summary, nothing of the conversation written or logged.
 */
const VECTOR = JSON.parse(readFileSync(join(__dirname, '../fixtures/summary-request.json'), 'utf8'));
// The node's worked example as an OpenAI client sends it: the same messages (it ends with an assistant message)
const MESSAGES = VECTOR.payload.messages;
const SUMMARY = 'The user asked to fix the parser build. Done: declared tokens before use. Next: run the tests.';

let support = 'supported';
let turnFor: (request: any, opts: any) => Promise<any>;
const createdSDKs: any[] = [];
function createSDK() {
  const sessionManager = {
    startSession: vi.fn().mockResolvedValue({ sessionId: 7n, jobId: 7n }),
    getToolCallingSupport: vi.fn(async () => 'supported'),
    getConversationSummarySupport: vi.fn(async () => support),
    sendMessagesStreaming: vi.fn((_id: bigint, request: any, _h: any, opts: any) => turnFor(request, opts)),
    sendPromptStreaming: vi.fn(async () => 'a prompt answer'),
    endSession: vi.fn().mockResolvedValue(undefined),
  };
  return {
    getSessionManager: vi.fn().mockReturnValue(sessionManager),
    getPaymentManager: vi.fn().mockReturnValue({ completeSessionJob: vi.fn().mockResolvedValue({}) }),
    getModelManager: vi.fn().mockReturnValue({}),
    authenticate: vi.fn().mockResolvedValue(undefined),
    _sessionManager: sessionManager,
  };
}
vi.mock('@fabstir/sdk-core', () => ({
  FabstirSDKCore: vi.fn().mockImplementation(() => { const s = createSDK(); createdSDKs.push(s); return s; }),
}));

const budget: BudgetConfig = { maxDepositPerSubTask: '1', maxTotalDeposit: '1000', maxSubTasks: 100 };
const poolConfig = (): OrchestratorConfig => ({ sdk: createSDK() as any, chainId: 84532, privateKey: '0xabc', models: { fast: 'm' }, maxConcurrentSessions: 2, budget, proofGracePeriodMs: 0 });
function jsonRes() {
  const r: any = { statusCode: 0, handlers: {} as Record<string, () => void> };
  r.status = vi.fn((c: number) => { r.statusCode = c; return r; }); r.json = vi.fn((o: any) => { r.body = o; return r; });
  r.setHeader = vi.fn(); r.write = vi.fn(); r.end = vi.fn(); r.flushHeaders = vi.fn();
  r.on = vi.fn((ev: string, fn: () => void) => { r.handlers[ev] = fn; });
  return r;
}
/** A whole summary turn as sdk-core returns it, with the host's usage. */
const whole = (o: { finish?: string; parse?: string; message?: boolean; cancelled?: boolean; depositExhausted?: boolean; usage?: any; noEnd?: boolean } = {}) =>
  async (_request: any, opts: any) => {
    if (!o.noEnd) opts?.onTokenUsage?.({ totalTokens: 40, finishReason: o.finish ?? 'stop', ...(o.usage === null ? {} : o.usage ?? { promptTokens: 1812, completionTokens: 38 }),
      ...(o.depositExhausted ? { depositExhausted: true } : {}) });
    return {
      ...(o.message === false ? {} : { message: { role: 'assistant', content: SUMMARY, reasoning_content: '', tool_calls: [], finish_reason: o.finish ?? 'stop', parse: o.parse ?? 'ok', deltas_match: true } }),
      rawText: SUMMARY, finishReason: o.finish ?? 'stop', cancelled: o.cancelled === true,
    };
  };
const refusal = (code: string) => Object.assign(new Error(`host said ${code}`), { code, details: { nodeCode: code } });

let pool: SessionPool;
let release: ReturnType<typeof vi.spyOn>;
let traceDir: string;
let handler: ConversationSummaryHandler;
beforeEach(() => {
  vi.clearAllMocks(); createdSDKs.length = 0; support = 'supported'; turnFor = whole();
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  pool = new SessionPool(poolConfig());
  release = vi.spyOn(pool, 'release');
  traceDir = mkdtempSync(join(tmpdir(), 'cs1-trace-'));
  handler = new ConversationSummaryHandler({ pool, queue: new ModelQueue(), config: { chainId: 84532, depositAmount: '1', traceDir } as any });
});
const post = async (body: any = { model: 'm', messages: MESSAGES }) => { const r = jsonRes(); await handler.handle({ body } as any, r); return r; };
const sm = () => createdSDKs[createdSDKs.length - 1]._sessionManager;
const retired = (v: boolean) => expect(release).toHaveBeenCalledWith(expect.anything(), expect.anything(), { retire: v });
const logLines = () => (['log', 'warn', 'error'] as const).flatMap((m) => (console[m] as any).mock.calls.map((c: any[]) => c.map(String).join(' ')));

describe('O4 a whole summary', () => {
  it('200 {summary, finish_reason, usage} with the host\'s own figures; the request is a summary, the session kept', async () => {
    const r = await post();
    expect(r.statusCode).toBe(200);
    expect(r.body).toEqual({ summary: SUMMARY, finish_reason: 'stop', usage: { prompt_tokens: 1812, completion_tokens: 38 } });
    const request = sm().sendMessagesStreaming.mock.calls[0][1];
    expect(request.summary).toBe(true);
    expect(request.tools).toBeUndefined();
    expect(request.images).toBeUndefined();
    expect(request.messages[request.messages.length - 1].role).toBe('assistant');   // ends with the assistant: taken
    retired(false);
    expect(sm().sendPromptStreaming).not.toHaveBeenCalled();
  });

  it('length: 200 with finish_reason length (the plugin cuts it back)', async () => {
    turnFor = whole({ finish: 'length' });
    const r = await post();
    expect(r.statusCode).toBe(200);
    expect(r.body.finish_reason).toBe('length');
  });

  it('a host that sent no usage: 200 without usage, never the daemon\'s own estimate', async () => {
    turnFor = whole({ usage: null });
    const r = await post();
    expect(r.statusCode).toBe(200);
    expect('usage' in r.body).toBe(false);
  });
});

describe('O3 never the prompt path, never to a host without the capability', () => {
  it.each(['unsupported', 'unknown'])('%s: 501 conversation_summary_unavailable, nothing sent, the session kept', async (s) => {
    support = s;
    const r = await post();
    expect(r.statusCode).toBe(501);
    expect(r.body.error.code).toBe('conversation_summary_unavailable');
    expect(sm().sendMessagesStreaming).not.toHaveBeenCalled();
    expect(sm().sendPromptStreaming).not.toHaveBeenCalled();
    retired(false);
  });

  it('sdk-core\'s own refusal (CONVERSATION_SUMMARY_UNAVAILABLE): 501 as well', async () => {
    turnFor = async () => { throw Object.assign(new Error('no summaries here'), { code: 'CONVERSATION_SUMMARY_UNAVAILABLE', details: { source: 'sdk' } }); };
    const r = await post();
    expect(r.statusCode).toBe(501);
    expect(r.body.error.code).toBe('conversation_summary_unavailable');
    retired(false);
  });
});

describe('O4/O5 never 200 for less than a whole summary', () => {
  it.each([
    // The chat completions' release rule: a turn that finished leaves a healthy session (kept); a cancelled one retires it
    ['no final message', whole({ message: false }), false],
    ['parse failed', whole({ parse: 'failed' }), false],
    ['cancelled', whole({ cancelled: true }), true],
    ['a finish reason that is not stop or length', whole({ finish: 'tool_calls' }), false],
  ] as const)('%s: 502, never the raw text', async (_l, t, retire) => {
    turnFor = t;
    const r = await post();
    expect(r.statusCode).toBe(502);
    expect(JSON.stringify(r.body)).not.toContain(SUMMARY);
    retired(retire);
  });

  it('a reply cut because the deposit ran out: 503 DEPOSIT_EXHAUSTED, retired', async () => {
    turnFor = whole({ finish: 'length', depositExhausted: true });
    const r = await post();
    expect(r.statusCode).toBe(503);
    expect(r.body.error.code).toBe('DEPOSIT_EXHAUSTED');
    retired(true);
  });

  it.each([
    ['TOKEN_LIMIT_EXCEEDED', 400, 'context_length_exceeded', false],
    ['TOOL_CALLING_INVALID_REQUEST', 400, 'TOOL_CALLING_INVALID_REQUEST', false],
    ['DEPOSIT_EXHAUSTED', 503, 'DEPOSIT_EXHAUSTED', true],
    ['HOST_PRIVATE', 403, 'HOST_PRIVATE', true],
  ])('the host\'s refusal %s: %i, as on chat', async (code, status, wireCode, retire) => {
    turnFor = async () => { throw refusal(code); };
    const r = await post();
    expect(r.statusCode).toBe(status);
    expect(r.body.error.code).toBe(wireCode);
    retired(retire);
  });

  it('anything else: 502, retired', async () => {
    turnFor = async () => { throw new Error('the socket closed'); };
    const r = await post();
    expect(r.statusCode).toBe(502);
    retired(true);
  });
});

describe('O2 the body', () => {
  it.each([
    ['no model', { messages: MESSAGES }],
    ['no messages', { model: 'm' }],
    ['empty messages', { model: 'm', messages: [] }],
    ['tools', { model: 'm', messages: MESSAGES, tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }] }],
    ['stream', { model: 'm', messages: MESSAGES, stream: true }],
    ['an image', { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }] }],
    ['only a system message', { model: 'm', messages: [{ role: 'system', content: 'x' }] }],
  ])('%s: 400 invalid_request_error, no session taken', async (_l, body) => {
    const r = await post(body);
    expect(r.statusCode).toBe(400);
    expect(r.body.error.type).toBe('invalid_request_error');
    expect(createdSDKs.length).toBe(0);
  });

  it('an empty tools list is fine', async () => {
    const r = await post({ model: 'm', messages: MESSAGES, tools: [] });
    expect(r.statusCode).toBe(200);
  });
});

describe('O6 a client that goes away', () => {
  it('the turn is cancelled on the host (the signal) and the session retired; no answer', async () => {
    let seenSignal: AbortSignal | undefined;
    const r = jsonRes();
    turnFor = (_req, opts) => new Promise((resolve) => {
      seenSignal = opts.signal;
      opts.signal.addEventListener('abort', () => resolve({ rawText: '', cancelled: true }));
      setTimeout(() => r.handlers.close?.(), 5);
    });
    await handler.handle({ body: { model: 'm', messages: MESSAGES } } as any, r);
    expect(seenSignal?.aborted).toBe(true);
    expect(r.status).not.toHaveBeenCalled();
    retired(true);
  });
});

describe('O6 (mutation round)', () => {
  it('a client that left while a whole summary was being finished: no answer, and the session still retired', async () => {
    const r = jsonRes();
    turnFor = async (req, opts) => {
      r.handlers.close?.();   // the client goes; the host still ends the turn whole
      return whole()(req, opts);
    };
    await handler.handle({ body: { model: 'm', messages: MESSAGES } } as any, r);
    expect(r.status).not.toHaveBeenCalled();
    retired(true);
  });
});

describe('review round 1', () => {
  it('no stream_end (sdk-core ended the turn 3 s after the final message): not a whole summary, 502, retired', async () => {
    turnFor = whole({ finish: 'length', noEnd: true });   // could be a summary cut by the deposit: nobody can tell
    const r = await post();
    expect(r.statusCode).toBe(502);
    retired(true);
  });

  it('a client already gone when the handler starts: nothing runs, no answer', async () => {
    const r = jsonRes();
    r.destroyed = true;
    await handler.handle({ body: { model: 'm', messages: MESSAGES } } as any, r);
    expect(createdSDKs.length).toBe(0);
    expect(r.status).not.toHaveBeenCalled();
  });

  it('a client that leaves while the session is being acquired: no answer written, logged client-closed', async () => {
    const r = jsonRes();
    vi.spyOn(pool, 'acquire').mockImplementationOnce(async () => { r.handlers.close?.(); throw new Error('aborted'); });
    await handler.handle({ body: { model: 'm', messages: MESSAGES } } as any, r);
    expect(r.status).not.toHaveBeenCalled();
    expect(logLines().find((l) => l.includes('conversation.summary'))).toMatch(/status=client-closed/);
  });
});

describe('O7 nothing written, one log line with counts', () => {
  it('nothing reaches the trace directory; exactly one line, counts only, never content', async () => {
    const r = await post();
    expect(r.statusCode).toBe(200);
    expect(readdirSync(traceDir)).toEqual([]);
    const lines = logLines();
    const mine = lines.filter((l) => l.includes('conversation.summary'));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatch(/model=m messages=7 status=200 prompt_tokens=1812 completion_tokens=38 ms=\d+/);
    for (const l of lines) {
      expect(l).not.toContain(SUMMARY);
      expect(l).not.toContain('cargo build');
      expect(l).not.toContain('coding agent');
    }
  });

  it('a failure logs its one line with the code, not the error text', async () => {
    turnFor = async () => { throw Object.assign(new Error('the host quoted: cargo build -p parser'), { code: 'SOMETHING' }); };
    await post();
    const lines = logLines();
    expect(lines.filter((l) => l.includes('conversation.summary'))).toHaveLength(1);
    for (const l of lines) expect(l).not.toContain('cargo build');
  });
});

describe('O1 the same queue as chat completions', () => {
  it('a summary waits for a running chat completion of the same model', async () => {
    const queue = new ModelQueue();
    const h = new ConversationSummaryHandler({ pool, queue, config: { chainId: 84532, depositAmount: '1' } as any });
    const chat = queue.reserve('m')!;
    let releaseChat!: () => void;
    const chatRun = chat.run(() => new Promise<void>((r) => { releaseChat = r; }));
    const r = jsonRes();
    const summary = h.handle({ body: { model: 'm', messages: MESSAGES } } as any, r);
    await new Promise((res) => setTimeout(res, 20));
    expect(createdSDKs.length).toBe(0);   // not started while the chat runs
    releaseChat(); await chatRun; chat.release();
    await summary;
    expect(r.statusCode).toBe(200);
  });
});
