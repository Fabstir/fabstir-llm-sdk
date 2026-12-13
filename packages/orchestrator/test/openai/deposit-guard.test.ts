import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SessionPool } from '../../src/core/SessionPool';
import { ChatCompletionsHandler } from '../../src/openai/chat-completions';
import type { OrchestratorConfig, BudgetConfig } from '../../src/types';

/**
 * 0.10.2 O1 (docs/development/IMPLEMENTATION-COMBINED-1-39-51.md; node 8.75.0 deposit guard, sdk-core 1.39.51):
 * a session whose deposit is used up takes no more turns, so it is retired, and the client's retry gets a new one.
 * A deposit that could not be read is worth retrying on the same session.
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
const refusal = (code: string) => Object.assign(new Error(`host said ${code}`), { code, details: { nodeCode: code, retryable: code === 'DEPOSIT_CHECK_FAILED' } });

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

describe('O1 the deposit refusals', () => {
  it('DEPOSIT_EXHAUSTED: 503 (clients retry), the session retired so the retry gets a new one', async () => {
    send = async () => { throw refusal('DEPOSIT_EXHAUSTED'); };
    const r = await post();
    expect(r.statusCode).toBe(503);
    expect(r.body.error).toMatchObject({ code: 'DEPOSIT_EXHAUSTED', message: 'host said DEPOSIT_EXHAUSTED' });
    retired(true);
  });

  it('DEPOSIT_CHECK_FAILED: 503, the session kept (the host reads again next turn)', async () => {
    send = async () => { throw refusal('DEPOSIT_CHECK_FAILED'); };
    const r = await post();
    expect(r.statusCode).toBe(503);
    retired(false);
  });

  it('DEPOSIT_BELOW_MINIMUM: 500 (the daemon\'s deposit is too small), retired', async () => {
    send = async () => { throw refusal('DEPOSIT_BELOW_MINIMUM'); };
    const r = await post();
    expect(r.statusCode).toBe(500);
    expect(r.body.error.code).toBe('DEPOSIT_BELOW_MINIMUM');
    retired(true);
  });
});

describe('O1 a reply cut by the deposit', () => {
  it.each([['the ChatML path', 'unknown'], ['the tool-calling path', 'supported']])('%s: answered (finish length), then the session is retired', async (_n, s) => {
    support = s;
    send = async (onTokenUsage) => { onTokenUsage?.({ totalTokens: 412, finishReason: 'length', depositExhausted: true }); return 'cut'; };
    const r = await post();
    expect(r.statusCode).toBe(200);
    expect(r.body.choices[0].finish_reason).toBe('length');
    retired(true);
  });

  it('a reply cut by max_tokens alone keeps its session', async () => {
    send = async (onTokenUsage) => { onTokenUsage?.({ totalTokens: 50, finishReason: 'length' }); return 'cut'; };
    await post();
    retired(false);
  });
});
