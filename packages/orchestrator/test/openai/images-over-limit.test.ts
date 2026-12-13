import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SessionPool } from '../../src/core/SessionPool';
import { ChatCompletionsHandler } from '../../src/openai/chat-completions';
import type { OrchestratorConfig, BudgetConfig } from '../../src/types';
import { dropOldestImages, DROPPED_IMAGE_NOTE } from '../../src/openai/validate';

/**
 * 0.10.3 M1 (the SDK developer's promise of 6 December): a request with more images than the daemon takes (10, or 20 MB
 * of inline images) keeps the NEWEST that fit and drops the oldest, instead of answering 400. Each dropped image
 * becomes a short text note in its place, and the reply says how many in x-fabstir-images-dropped.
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


const png = (n: number, bytes = 8) => `data:image/png;base64,${Buffer.alloc(bytes, n).toString('base64')}`;
const imagePart = (n: number, bytes?: number) => ({ type: 'image_url', image_url: { url: png(n, bytes) } });
const userWith = (ns: number[], bytes?: number) => ({ role: 'user', content: [{ type: 'text', text: 'look' }, ...ns.map((n) => imagePart(n, bytes))] });

describe('dropOldestImages', () => {
  it('10 or fewer, under 20 MB: unchanged, the same array', () => {
    const messages = [userWith([1, 2, 3])];
    const out = dropOldestImages(messages);
    expect(out).toEqual({ messages, dropped: 0 });
    expect(out.messages).toBe(messages);
  });

  it('12 images across messages: the 2 oldest become notes, the newest 10 stay in place', () => {
    const messages = [userWith([1, 2, 3]), { role: 'assistant', content: 'ok' }, userWith([4, 5, 6, 7, 8, 9, 10, 11, 12])];
    const out = dropOldestImages(messages);
    expect(out.dropped).toBe(2);
    const first = out.messages[0].content as any[];
    expect(first[1]).toEqual({ type: 'text', text: DROPPED_IMAGE_NOTE });
    expect(first[2]).toEqual({ type: 'text', text: DROPPED_IMAGE_NOTE });
    expect(first[3]).toEqual(imagePart(3));
    expect((out.messages[2].content as any[]).filter((p) => p.type === 'image_url')).toHaveLength(9);
    expect(messages[0].content).toHaveLength(4);   // the caller's messages are not changed
    expect((messages[0].content as any[])[1]).toEqual(imagePart(1));
  });

  it('inline images over 20 MB together: the oldest go until the rest fit', () => {
    const MB = 1024 * 1024;
    const messages = [userWith([1], 8 * MB), userWith([2], 8 * MB), userWith([3], 8 * MB)];   // 24 MB
    const out = dropOldestImages(messages);
    expect(out.dropped).toBe(1);
    expect((out.messages[0].content as any[])[1]).toEqual({ type: 'text', text: DROPPED_IMAGE_NOTE });
    expect((out.messages[2].content as any[])[1].type).toBe('image_url');
  });

  it('one inline image over 20 MB by itself: dropped (nothing newer to keep in its place)', () => {
    const out = dropOldestImages([userWith([1], 21 * 1024 * 1024)]);
    expect(out.dropped).toBe(1);
  });

  it('not messages, or malformed parts: left for validation to refuse', () => {
    expect(dropOldestImages('x' as any)).toEqual({ messages: 'x', dropped: 0 });
    const bad = [{ role: 'user', content: [{ type: 'image_url', image_url: 5 }] }];
    expect(dropOldestImages(bad as any).messages).toBe(bad);
  });
});

describe('the chat completions route', () => {
  it('12 images: 200 instead of 400, the newest 10 sent to the host, the header says 2', async () => {
    let sentImages: any[] = [];
    const createdBefore = createdSDKs.length;
    send = async () => 'seen';
    const r = jsonRes();
    await new ChatCompletionsHandler({ pool, config: { chainId: 84532, depositAmount: '1' } }).handle({ body: { model: 'm', messages: [userWith([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])] } } as any, r);
    expect(r.statusCode).toBe(200);
    expect(r.setHeader).toHaveBeenCalledWith('x-fabstir-images-dropped', '2');
    const sm = createdSDKs[createdBefore]._sessionManager;
    sentImages = sm.sendPromptStreaming.mock.calls[0][3].images;
    expect(sentImages).toHaveLength(10);
    expect(sentImages[0].data).toBe(Buffer.alloc(8, 3).toString('base64'));
  });

  it('10 images: no header', async () => {
    send = async () => 'seen';
    const r = jsonRes();
    await new ChatCompletionsHandler({ pool, config: { chainId: 84532, depositAmount: '1' } }).handle({ body: { model: 'm', messages: [userWith([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])] } } as any, r);
    expect(r.statusCode).toBe(200);
    expect(r.setHeader).not.toHaveBeenCalledWith('x-fabstir-images-dropped', expect.anything());
  });
});

describe('review round 1', () => {
  it('the note does not say "earlier" (the newest can be the one dropped, when it alone is over 20 MB)', () => {
    expect(DROPPED_IMAGE_NOTE).not.toMatch(/earlier/i);
  });

  it('a request refused 400 for another reason carries no x-fabstir-images-dropped header', async () => {
    const r = jsonRes();
    await new ChatCompletionsHandler({ pool, config: { chainId: 84532, depositAmount: '1' } }).handle({ body: { model: 'm', temperature: 9, messages: [userWith([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])] } } as any, r);
    expect(r.statusCode).toBe(400);
    expect(r.setHeader).not.toHaveBeenCalledWith('x-fabstir-images-dropped', expect.anything());
  });

  it('through the server: a body with 12 MB of inline images is read (not 413) and served', async () => {
    const { OpenAIServer } = await import('../../src/openai/OpenAIServer');
    send = async () => 'seen';
    const server = new OpenAIServer({ pool, modelRouter: { getAvailableModels: () => [] } as any, config: { chainId: 84532, depositAmount: '1' } as any });
    await server.start(0);
    const port = (server as any).server.address().port;
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', messages: [userWith([1], 12 * 1024 * 1024)] }) });
      expect(r.status).toBe(200);
      await r.text();
    } finally {
      await server.stop();
    }
  });
});
