import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { SessionPool } from '../../src/core/SessionPool';
import { ChatCompletionsHandler } from '../../src/openai/chat-completions';
import { ResponsesHandler } from '../../src/openai/responses';
import { createThinkSplitter, splitThink } from '../../src/openai/think-stripper';
import type { OrchestratorConfig, BudgetConfig } from '../../src/types';

/**
 * 0.9.5 (docs/development/IMPLEMENTATION-QWEN4-HOST2.md O1–O3, T5): the host's refusals that ran nothing and left the
 * session open — TOOL_CALLING_UNAVAILABLE (node 8.70.0 qwen4 hosts) and the image refusals — are client answers
 * (400, BUSY 429), not 500s, and the session goes back to the pool instead of being retired.
 */

const SENTENCE = "This host's model does not take tools yet, so a conversation that carries tool definitions, tool calls or tool results was not run. Nothing was billed.";
let sendImpl: (prompt: string, onToken?: (t: string) => void) => Promise<string>;

const createdSDKs: any[] = [];
function createSDK() {
  const sessionManager = {
    startSession: vi.fn().mockResolvedValue({ sessionId: 7n, jobId: 7n }),
    getToolCallingSupport: vi.fn(async () => 'unknown'),   // a host without tool calling: today's path
    sendPromptStreaming: vi.fn((_id: bigint, prompt: string, onToken?: (t: string) => void) => sendImpl(prompt, onToken)),
    getLastTokenUsage: vi.fn().mockReturnValue(undefined),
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
const poolConfig = (): OrchestratorConfig =>
  ({ sdk: createSDK() as any, chainId: 84532, privateKey: '0xabc', models: { fast: 'm' }, maxConcurrentSessions: 2, budget, proofGracePeriodMs: 0 });

function jsonRes() {
  const r: any = { statusCode: 0 };
  r.status = vi.fn((c: number) => { r.statusCode = c; return r; }); r.json = vi.fn((o: any) => { r.body = o; return r; });
  r.setHeader = vi.fn(); r.write = vi.fn(); r.end = vi.fn(); r.flushHeaders = vi.fn();
  return r;
}
function streamRes() {
  const chunks: string[] = [];
  const r: any = { _chunks: chunks, headers: {} };
  r.setHeader = vi.fn((k: string, v: string) => { r.headers[k] = v; }); r.flushHeaders = vi.fn();
  r.status = vi.fn(() => r); r.json = vi.fn(() => r);
  r.write = vi.fn((d: string) => { chunks.push(d); return true; }); r.end = vi.fn();
  return r;
}
const dataEvents = (r: any) => r._chunks.flatMap((c: string) => c.split('\n')).filter((l: string) => l.startsWith('data: ') && !l.includes('[DONE]'))
  .map((l: string) => JSON.parse(l.slice(6)));

/** An SDKError as sdk-core 1.39.47 throws it (the orchestrator only reads code / message / details). */
const refusal = (code: string, message = SENTENCE) => Object.assign(new Error(message), { name: 'SDKError', code, details: { nodeCode: code, retryable: code === 'IMAGE_INPUT_BUSY' } });

const CASES: Array<[string, number, string]> = [
  ['TOOL_CALLING_UNAVAILABLE', 400, 'invalid_request_error'],
  ['IMAGE_INPUT_UNAVAILABLE', 400, 'invalid_request_error'],
  ['IMAGE_INPUT_FAILED', 400, 'invalid_request_error'],
  ['IMAGE_INPUT_TOO_MANY', 400, 'invalid_request_error'],
  ['IMAGE_INPUT_BUSY', 429, 'rate_limit_error'],
];

let pool: SessionPool;
let release: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks(); createdSDKs.length = 0;
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  sendImpl = async () => 'Hello';
  pool = new SessionPool(poolConfig());
  release = vi.spyOn(pool, 'release');
});
const chat = () => new ChatCompletionsHandler({ pool, config: { chainId: 84532, depositAmount: '1' } });
const responses = () => new ResponsesHandler({ pool, config: { chainId: 84532, depositAmount: '1' } });
const chatBody = (over: any = {}) => ({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...over });
const kept = () => expect(release).toHaveBeenCalledWith(expect.anything(), expect.anything(), { retire: false });
const retired = () => expect(release).toHaveBeenCalledWith(expect.anything(), expect.anything(), { retire: true });

describe('O1/O2 chat completions, not streamed', () => {
  it.each(CASES)('%s → %i %s with the SDK code and the host\'s sentence; the session is kept', async (code, status, type) => {
    sendImpl = async () => { throw refusal(code); };
    const r = jsonRes();
    await chat().handle({ body: chatBody() } as any, r);
    expect(r.statusCode).toBe(status);
    expect(r.body.error).toEqual({ message: SENTENCE, type, code });
    kept();
  });

  it('the kept session serves the next request without a new one', async () => {
    sendImpl = async () => { throw refusal('TOOL_CALLING_UNAVAILABLE'); };
    await chat().handle({ body: chatBody() } as any, jsonRes());
    sendImpl = async () => 'Hello';
    const r = jsonRes();
    await chat().handle({ body: chatBody() } as any, r);
    expect(r.statusCode).toBe(200);
    const starts = createdSDKs.reduce((n, s) => n + s._sessionManager.startSession.mock.calls.length, 0);
    expect(starts).toBe(1);
  });

  it('any other failure is still 500 server_error and retires the session', async () => {
    sendImpl = async () => { throw Object.assign(new Error('Failed to send prompt via WebSocket: socket closed'), { code: 'WS_PROMPT_ERROR' }); };
    const r = jsonRes();
    await chat().handle({ body: chatBody() } as any, r);
    expect(r.statusCode).toBe(500);
    expect(r.body.error).toMatchObject({ type: 'server_error', code: 'WS_PROMPT_ERROR' });
    retired();
  });

  it('a refusal code carried only inside a cause does not count (the SDK types its own)', async () => {
    sendImpl = async () => { throw Object.assign(new Error('wrapped'), { code: 'WS_PROMPT_ERROR', cause: refusal('TOOL_CALLING_UNAVAILABLE') }); };
    const r = jsonRes();
    await chat().handle({ body: chatBody() } as any, r);
    expect(r.statusCode).toBe(500);
    retired();
  });

  it('an inherited property name as code is not a refusal', async () => {
    sendImpl = async () => { throw Object.assign(new Error('odd'), { code: 'constructor' }); };
    const r = jsonRes();
    await chat().handle({ body: chatBody() } as any, r);
    expect(r.statusCode).toBe(500);
    retired();
  });
});

describe('O3 chat completions, streamed', () => {
  it.each(CASES)('%s (%i) → an SSE error event of type %s with the code; the session is kept', async (code, _status, type) => {
    sendImpl = async () => { throw refusal(code); };
    const r = streamRes();
    await chat().handle(Object.assign(new EventEmitter(), { body: chatBody({ stream: true }) }) as any, r);
    const err = dataEvents(r).find((d: any) => d.error)?.error;
    expect(err).toEqual({ message: SENTENCE, type, code });
    expect(r._chunks[r._chunks.length - 1]).toBe('data: [DONE]\n\n');
    kept();
  });

  it('another failure is still server_error and retires', async () => {
    sendImpl = async () => { throw Object.assign(new Error('boom'), { code: 'WS_PROMPT_ERROR' }); };
    const r = streamRes();
    await chat().handle(Object.assign(new EventEmitter(), { body: chatBody({ stream: true }) }) as any, r);
    expect(dataEvents(r).find((d: any) => d.error)?.error).toMatchObject({ type: 'server_error' });
    retired();
  });
});

describe('O1–O3 Responses API', () => {
  it.each(CASES)('%s not streamed → %i %s; the session is kept', async (code, status, type) => {
    sendImpl = async () => { throw refusal(code); };
    const r = jsonRes();
    await responses().handle({ body: { model: 'm', input: 'go' } } as any, r);
    expect(r.statusCode).toBe(status);
    expect(r.body.error).toEqual({ message: SENTENCE, type, code });
    kept();
  });

  it('streamed: response.failed carries the code and the sentence; the session is kept', async () => {
    sendImpl = async () => { throw refusal('TOOL_CALLING_UNAVAILABLE'); };
    const r = streamRes();
    await responses().handle({ body: { model: 'm', input: 'go', stream: true } } as any, r);
    const failed = r._chunks.find((c: string) => c.startsWith('event: response.failed'));
    expect(failed).toBeTruthy();
    const body = JSON.parse(failed.split('\n').find((l: string) => l.startsWith('data: ')).slice(6));
    expect(body.response.error).toEqual({ code: 'TOOL_CALLING_UNAVAILABLE', message: SENTENCE });
    kept();
  });

  it('another failure not streamed is still 500 and retires', async () => {
    sendImpl = async () => { throw Object.assign(new Error('boom'), { code: 'WS_PROMPT_ERROR' }); };
    const r = jsonRes();
    await responses().handle({ body: { model: 'm', input: 'go' } } as any, r);
    expect(r.statusCode).toBe(500);
    retired();
  });
});

describe('T5 the Qwen4 stream shape: "<think>" with no newline, "</think>" straight into the answer', () => {
  it('whole text', () => {
    expect(splitThink('<think>plan it</think>The answer')).toEqual({ reasoning: 'plan it', content: 'The answer' });
  });

  it('tags split across chunks', () => {
    const s = createThinkSplitter();
    const parts = ['<thi', 'nk>pla', 'n it</th', 'ink>The', ' answer'].map((t) => s.feed(t));
    parts.push(s.end());
    expect(parts.map((p) => p.reasoning).join('')).toBe('plan it');
    expect(parts.map((p) => p.content).join('')).toBe('The answer');
  });

  it('the Qwen3.8 shape is unchanged (newlines kept as text)', () => {
    expect(splitThink('<think>\nplan it\n</think>\n\nThe answer')).toEqual({ reasoning: '\nplan it\n', content: '\n\nThe answer' });
  });
});
