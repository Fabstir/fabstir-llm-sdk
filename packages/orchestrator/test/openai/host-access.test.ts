import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SessionPool } from '../../src/core/SessionPool';
import { ChatCompletionsHandler } from '../../src/openai/chat-completions';
import { ResponsesHandler } from '../../src/openai/responses';
import { ImagesHandler } from '../../src/openai/images';
import type { OrchestratorConfig, BudgetConfig } from '../../src/types';

/**
 * 0.10.3 H1 (docs/development/IMPLEMENTATION-RUNNING-LIST-1-39-52.md; node 8.76.0 access rule, sdk-core 1.39.52): a host
 * that refuses the session (HOST_PRIVATE, SESSION_WRONG_HOST) will refuse every turn on it, so the answer is 403
 * permission_error (clients do not retry a 403) and the session is retired. sdk-core ends it and returns its deposit.
 */
let support = 'unknown';
let send: (onTokenUsage?: (u: any) => void) => Promise<any>;
const createdSDKs: any[] = [];
function createSDK() {
  const sessionManager = {
    startSession: vi.fn().mockResolvedValue({ sessionId: 7n, jobId: 7n }),
    getToolCallingSupport: vi.fn(async () => support),
    sendPromptStreaming: vi.fn((_id: bigint, _p: string, _t: any, opts: any) => send(opts?.onTokenUsage)),
    sendMessagesStreaming: vi.fn(async (_id: bigint, _r: any, _h: any, opts: any) => {
      await send(opts?.onTokenUsage);
      return { message: { role: 'assistant', content: 'cut', reasoning_content: '', tool_calls: [], finish_reason: 'length', parse: 'partial', deltas_match: true }, rawText: 'cut', finishReason: 'length', cancelled: false };
    }),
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
  const r: any = { statusCode: 0 };
  r.status = vi.fn((c: number) => { r.statusCode = c; return r; }); r.json = vi.fn((o: any) => { r.body = o; return r; });
  r.setHeader = vi.fn(); r.write = vi.fn(); r.end = vi.fn(); r.flushHeaders = vi.fn();
  return r;
}
const refusal = (code: string) => Object.assign(new Error(`host said ${code}`), { code, details: { nodeCode: code, retryable: false } });

let pool: SessionPool;
let release: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks(); createdSDKs.length = 0; support = 'unknown';
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  pool = new SessionPool(poolConfig());
  release = vi.spyOn(pool, 'release');
});
const post = async () => { const r = jsonRes(); await new ChatCompletionsHandler({ pool, config: { chainId: 84532, depositAmount: '1' } }).handle({ body: { model: 'm', messages: [{ role: 'user', content: 'hi' }] } } as any, r); return r; };
const retired = (v: boolean) => expect(release).toHaveBeenCalledWith(expect.anything(), expect.anything(), { retire: v });


describe.each(['HOST_PRIVATE', 'SESSION_WRONG_HOST'])('%s', (code) => {
  it('chat completions: 403 permission_error with the code, the session retired', async () => {
    send = async () => { throw refusal(code); };
    const r = await post();
    expect(r.statusCode).toBe(403);
    expect(r.body.error).toMatchObject({ code, type: 'permission_error' });
    retired(true);
  });

  it('chat completions, tool-calling host: the same', async () => {
    support = 'supported';
    send = async () => { throw refusal(code); };
    const r = jsonRes();
    await new ChatCompletionsHandler({ pool, config: { chainId: 84532, depositAmount: '1' } }).handle({ body: { model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }] } } as any, r);
    expect(r.statusCode).toBe(403);
    retired(true);
  });

  it('responses: 403, retired', async () => {
    send = async () => { throw refusal(code); };
    const r = jsonRes();
    await new ResponsesHandler({ pool, config: { chainId: 84532, depositAmount: '1', defaultModel: 'm' } } as any).handle({ body: { model: 'm', input: 'hi' } } as any, r);
    expect(r.statusCode).toBe(403);
    expect(r.body.error.code).toBe(code);
    retired(true);
  });

  it('images: 403, retired', async () => {
    const rel = vi.fn(async () => {});
    const acquire = vi.fn(async () => ({ adapter: { generateImage: async () => { throw refusal(code); } }, session: { sessionId: 7n } }));
    const r = jsonRes();
    await new ImagesHandler({ pool: { acquire, release: rel } as any, config: { chainId: 84532, depositAmount: '1', imageModel: 'm' } }).handle({ body: { prompt: 'a cat' } } as any, r);
    expect(r.statusCode).toBe(403);
    expect(r.body.error.code).toBe(code);
    expect(rel).toHaveBeenCalledWith(expect.anything(), expect.anything(), { retire: true });
  });
});

it('review: an images request the allowance cannot open a session for: 402 authorization_required, as on chat', async () => {
  const acquire = vi.fn(async () => { throw Object.assign(new Error('Allowance exceeded'), { code: 'CAP_EXCEEDED_ALLOWANCE' }); });
  const r = jsonRes();
  await new ImagesHandler({ pool: { acquire, release: vi.fn() } as any, config: { chainId: 84532, depositAmount: '1', imageModel: 'm' } }).handle({ body: { prompt: 'a cat' } } as any, r);
  expect(r.statusCode).toBe(402);
  expect(r.body.error.type).toBe('authorization_required');
});
