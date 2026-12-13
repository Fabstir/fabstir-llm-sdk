import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { SessionPool } from '../../src/core/SessionPool';
import { ChatCompletionsHandler } from '../../src/openai/chat-completions';
import { ResponsesHandler } from '../../src/openai/responses';
import { ImagesHandler } from '../../src/openai/images';
import { OpenAIServer } from '../../src/openai/OpenAIServer';
import type { OrchestratorConfig, BudgetConfig } from '../../src/types';

/**
 * orchestrator 0.9.0 (IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON): the daemon as a coding agent sees it.
 * F3 finish_reason, F2 reasoning, F1 handler wiring, A1 aliases, H1 keep-alive.
 */

// What the mocked node sends: tokens (streaming), the whole text (non-streaming), and the stream_end reason.
let tokens: string[] = [];
let finishReason: string | undefined;
let lastAcquireModels: string[] = [];
// When set, the node is this function instead (H1 holds the stream open with it).
let nodeImpl: ((onToken: any, opts: any) => Promise<string>) | undefined;
// How many image generations fail with SESSION_NOT_FOUND before they succeed.
let imageFailures = 0;
// The last prompt the mocked node received, and the options it came with.
let lastPromptSent = '';
let lastNodeOpts: any;
const createdSDKs: any[] = [];
function createSDK() {
  const sessionManager = {
    startSession: vi.fn(async (cfg: any) => { lastAcquireModels.push(cfg.modelId); return { sessionId: 7n, jobId: 7n }; }),
    getToolCallingSupport: vi.fn(async () => 'unknown'),   // a host without tool calling: today's path
    sendPromptStreaming: vi.fn(async (_sid: bigint, _p: string, onToken: any, opts: any) => {
      lastPromptSent = _p;
      lastNodeOpts = opts;
      if (nodeImpl) return nodeImpl(onToken, opts);
      if (onToken) for (const t of tokens) onToken(t);
      opts?.onTokenUsage?.({ totalTokens: 80, llmTokens: 80, vlmTokens: 0, imageGenTokens: 0, ...(finishReason ? { finishReason } : {}) });
      return tokens.join('');
    }),
    endSession: vi.fn().mockResolvedValue(undefined),
    generateImage: vi.fn(async () => {
      if (imageFailures > 0) { imageFailures--; throw Object.assign(new Error('SESSION_NOT_FOUND'), { code: 'SESSION_NOT_FOUND' }); }
      return { image: 'B64' };
    }),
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
function makePool() {
  const sdk = createSDK();
  createdSDKs.push(sdk);
  const cfg: OrchestratorConfig = { sdk: sdk as any, chainId: 84532, privateKey: '0xabc', models: { fast: 'm' }, maxConcurrentSessions: 2, budget, proofGracePeriodMs: 0 };
  return new SessionPool(cfg);
}
function jsonRes() {
  const r: any = { headers: {}, _chunks: [] as string[] };
  r.status = vi.fn(() => r); r.json = vi.fn((o: any) => { r.body = o; return r; });
  r.setHeader = vi.fn((k: string, v: string) => { r.headers[k] = v; });
  r.write = vi.fn((d: string) => { r._chunks.push(d); return true; }); r.end = vi.fn(); r.flushHeaders = vi.fn();
  r.on = vi.fn();
  return r;
}
function chatDeltas(res: any): any[] {
  return res._chunks.filter((c: string) => c.startsWith('data: ') && !c.includes('[DONE]'))
    .map((c: string) => JSON.parse(c.replace(/^data: /, '').trim()));
}
function responsesEvents(res: any): any[] {
  return res._chunks.filter((c: string) => c.startsWith('event: '))
    .map((c: string) => JSON.parse(c.split('\n')[1].replace(/^data: /, '')));
}
const WRITE_TOOL = [{ type: 'function', function: { name: 'write', description: 'Write a file', parameters: { type: 'object', properties: { filePath: { type: 'string' }, content: { type: 'string' } }, required: ['filePath', 'content'] } } }];
const chatReq = (over: any = {}) => Object.assign(new EventEmitter(), { body: { model: 'm', messages: [{ role: 'user', content: 'hi' }], ...over } });
const respReq = (over: any = {}) => ({ body: { model: 'm', input: 'hi', ...over } });

let chat: ChatCompletionsHandler;
let responses: ResponsesHandler;
beforeEach(() => {
  vi.clearAllMocks(); createdSDKs.length = 0; lastAcquireModels = []; nodeImpl = undefined; imageFailures = 0;
  tokens = ['Hello ', 'there']; finishReason = 'stop';
  chat = new ChatCompletionsHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1' } });
  responses = new ResponsesHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1' } });
});

describe('F3 finish_reason from the node', () => {
  it('L2: chat non-streaming reports length when the node says length', async () => {
    finishReason = 'length';
    const res = jsonRes();
    await chat.handle(chatReq() as any, res);
    expect(res.body.choices[0].finish_reason).toBe('length');
  });

  it('L2: chat streaming reports length when the node says length', async () => {
    finishReason = 'length';
    const res = jsonRes();
    await chat.handle(chatReq({ stream: true }) as any, res);
    const finish = chatDeltas(res).map(d => d.choices[0]?.finish_reason).filter(Boolean);
    expect(finish).toEqual(['length']);
  });

  it('L2: chat streaming with tools and no call reports length', async () => {
    finishReason = 'length';
    const res = jsonRes();
    await chat.handle(chatReq({ stream: true, tools: WRITE_TOOL }) as any, res);
    const finish = chatDeltas(res).map(d => d.choices[0]?.finish_reason).filter(Boolean);
    expect(finish).toEqual(['length']);
  });

  it('L3: a complete tool call wins over length (non-streaming and streaming)', async () => {
    finishReason = 'length';
    tokens = ['<tool_call>{"name":"write","arguments":{"filePath":"a","content":"b"}}</tool_call>', 'and then some'];
    const res = jsonRes();
    await chat.handle(chatReq({ tools: WRITE_TOOL }) as any, res);
    expect(res.body.choices[0].finish_reason).toBe('tool_calls');
    const sres = jsonRes();
    await chat.handle(chatReq({ stream: true, tools: WRITE_TOOL }) as any, sres);
    expect(chatDeltas(sres).map(d => d.choices[0]?.finish_reason).filter(Boolean)).toEqual(['tool_calls']);
  });

  it('L4: node stop, or no reason at all, reports stop', async () => {
    for (const r of ['stop', undefined]) {
      finishReason = r;
      const res = jsonRes();
      await chat.handle(chatReq() as any, res);
      expect(res.body.choices[0].finish_reason).toBe('stop');
      const sres = jsonRes();
      await chat.handle(chatReq({ stream: true }) as any, sres);
      expect(chatDeltas(sres).map(d => d.choices[0]?.finish_reason).filter(Boolean)).toEqual(['stop']);
    }
  });

  it('L5: responses non-streaming, length → incomplete with max_output_tokens', async () => {
    finishReason = 'length';
    const res = jsonRes();
    await responses.handle(respReq() as any, res);
    expect(res.body.status).toBe('incomplete');
    expect(res.body.incomplete_details).toEqual({ reason: 'max_output_tokens' });
  });

  it('L5: responses streaming, length → ends with response.incomplete, not response.completed', async () => {
    finishReason = 'length';
    const res = jsonRes();
    await responses.handle(respReq({ stream: true }) as any, res);
    const types = responsesEvents(res).map(e => e.type);
    expect(types[types.length - 1]).toBe('response.incomplete');
    expect(types).not.toContain('response.completed');
    const last = responsesEvents(res).pop();
    expect(last.response.status).toBe('incomplete');
    expect(last.response.incomplete_details).toEqual({ reason: 'max_output_tokens' });
  });

  it('L5: responses with node stop stays completed', async () => {
    const res = jsonRes();
    await responses.handle(respReq() as any, res);
    expect(res.body.status).toBe('completed');
    expect(res.body.incomplete_details).toBeUndefined();
  });
});

const QWEN_CALL = '<tool_call>\n<function=write>\n<parameter=filePath>\napp.py\n</parameter>\n<parameter=content>\nif a < b:\n    print("<ok>")\n\n</parameter>\n</function>\n</tool_call>';
const QWEN_ARGS = { filePath: 'app.py', content: 'if a < b:\n    print("<ok>")\n' };

describe('F1 the model\'s own tool-call shape reaches the client', () => {
  it('T13: chat non-streaming → tool_calls with JSON arguments, finish tool_calls', async () => {
    tokens = ['<think>plan</think>\n\n', 'Creating it.\n\n', QWEN_CALL];
    const res = jsonRes();
    await chat.handle(chatReq({ tools: WRITE_TOOL }) as any, res);
    const msg = res.body.choices[0].message;
    expect(msg.tool_calls).toHaveLength(1);
    expect(msg.tool_calls[0].function.name).toBe('write');
    expect(JSON.parse(msg.tool_calls[0].function.arguments)).toEqual(QWEN_ARGS);
    expect(msg.content).toBe('\n\nCreating it.\n\n');
    expect(res.body.choices[0].finish_reason).toBe('tool_calls');
  });

  it('T13: chat streaming, char by char → one tool-call head + one arguments delta; no tag text leaks', async () => {
    tokens = [...'<think>plan</think>\n\n', ...QWEN_CALL.replace('function=write', 'function=Write')];
    const res = jsonRes();
    await chat.handle(chatReq({ stream: true, tools: WRITE_TOOL }) as any, res);
    const ds = chatDeltas(res);
    const tc = ds.flatMap(d => d.choices[0]?.delta?.tool_calls ?? []);
    expect(tc[0].function.name).toBe('write');
    expect(JSON.parse(tc.map((t: any) => t.function.arguments ?? '').join(''))).toEqual(QWEN_ARGS);
    const content = ds.map(d => d.choices[0]?.delta?.content ?? '').join('');
    expect(content).not.toContain('</parameter>');
    expect(content).not.toContain('</tool_call>');
    expect(ds.map(d => d.choices[0]?.finish_reason).filter(Boolean)).toEqual(['tool_calls']);
  });

  it('T13: responses, both modes → a function_call item with JSON arguments', async () => {
    const rtools = [{ type: 'function', name: 'write', parameters: { type: 'object', properties: { filePath: { type: 'string' }, content: { type: 'string' } } } }];
    tokens = [...QWEN_CALL];
    const res = jsonRes();
    await responses.handle(respReq({ tools: rtools }) as any, res);
    const fc = res.body.output.find((o: any) => o.type === 'function_call');
    expect(fc.name).toBe('write');
    expect(JSON.parse(fc.arguments)).toEqual(QWEN_ARGS);
    const sres = jsonRes();
    await responses.handle(respReq({ stream: true, tools: rtools }) as any, sres);
    const done = responsesEvents(sres).find(e => e.type === 'response.output_item.done' && e.item.type === 'function_call');
    expect(JSON.parse(done.item.arguments)).toEqual(QWEN_ARGS);
    expect(sres._chunks.join('')).not.toContain('</parameter>');
  });

  it('T13: streaming uses the request\'s tools: a bare call is recognised and an integer is typed', async () => {
    const tools = [{ type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'integer' } } } } }];
    tokens = [...'Running it.\n<function=bash>\n<parameter=command>\n42\n</parameter>\n<parameter=timeout>\n120\n</parameter>\n</function>\n</tool_call>'];
    const res = jsonRes();
    await chat.handle(chatReq({ stream: true, tools }) as any, res);
    const tc = chatDeltas(res).flatMap(d => d.choices[0]?.delta?.tool_calls ?? []);
    expect(tc[0].function.name).toBe('bash');
    expect(JSON.parse(tc.map((t: any) => t.function.arguments ?? '').join(''))).toEqual({ command: '42', timeout: 120 });
    expect(chatDeltas(res).map(d => d.choices[0]?.delta?.content ?? '').join('')).toBe('Running it.\n');
  });

  it('T13: an integer parameter is typed from the request schema', async () => {
    const tools = [{ type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'integer' } } } } }];
    tokens = ['<tool_call>\n<function=bash>\n<parameter=command>\n42\n</parameter>\n<parameter=timeout>\n120\n</parameter>\n</function>\n</tool_call>'];
    const res = jsonRes();
    await chat.handle(chatReq({ tools }) as any, res);
    expect(JSON.parse(res.body.choices[0].message.tool_calls[0].function.arguments)).toEqual({ command: '42', timeout: 120 });
  });
});

const LONG_REASONING = 'I should write the file with <tool_call>{"name":"write","arguments":{}}</tool_call> maybe. '.repeat(250).slice(0, 20000);
const thinkTokens = (after: string) => (`<think>${LONG_REASONING}</think>\n\n${after}`.match(/[\s\S]{1,5}/g) ?? []);

describe('F2 reasoning never reaches content', () => {
  it('R5: chat streaming sends reasoning as reasoning_content deltas, then content', async () => {
    tokens = thinkTokens('print("hi")');
    const res = jsonRes();
    await chat.handle(chatReq({ stream: true }) as any, res);
    const ds = chatDeltas(res).map(d => d.choices[0]?.delta ?? {});
    const reasoning = ds.map(d => d.reasoning_content ?? '').join('');
    const content = ds.map(d => d.content ?? '').join('');
    expect(reasoning).toBe(LONG_REASONING);
    expect(content).toBe('\n\nprint("hi")');
    // Every reasoning delta comes before the first content delta.
    const firstContent = ds.findIndex(d => d.content);
    const lastReasoning = ds.map(d => !!d.reasoning_content).lastIndexOf(true);
    expect(lastReasoning).toBeLessThan(firstContent);
  });

  it('R6: chat non-streaming returns reasoning_content beside content; unclosed reasoning gives empty content', async () => {
    tokens = thinkTokens('answer');
    let res = jsonRes();
    await chat.handle(chatReq() as any, res);
    expect(res.body.choices[0].message.content).toBe('\n\nanswer');
    expect(res.body.choices[0].message.reasoning_content).toBe(LONG_REASONING);

    tokens = ['<think>', LONG_REASONING];
    finishReason = 'length';
    res = jsonRes();
    await chat.handle(chatReq() as any, res);
    expect(res.body.choices[0].message.content).toBe('');
    expect(res.body.choices[0].message.reasoning_content).toBe(LONG_REASONING);
    expect(res.body.choices[0].finish_reason).toBe('length');

    res = jsonRes();
    await chat.handle(chatReq({ tools: WRITE_TOOL }) as any, res);
    expect(res.body.choices[0].message.content).toBeNull();
    expect(res.body.choices[0].message.tool_calls).toBeUndefined();

    tokens = ['plain answer'];
    finishReason = 'stop';
    res = jsonRes();
    await chat.handle(chatReq() as any, res);
    expect(res.body.choices[0].message).toEqual({ role: 'assistant', content: 'plain answer' });
  });

  it('R7: a tool call written inside the reasoning is not a tool call (streaming and non-streaming)', async () => {
    tokens = thinkTokens('Done.');
    const sres = jsonRes();
    await chat.handle(chatReq({ stream: true, tools: WRITE_TOOL }) as any, sres);
    expect(chatDeltas(sres).some(d => d.choices[0]?.delta?.tool_calls)).toBe(false);
    expect(chatDeltas(sres).map(d => d.choices[0]?.finish_reason).filter(Boolean)).toEqual(['stop']);
    const res = jsonRes();
    await chat.handle(chatReq({ tools: WRITE_TOOL }) as any, res);
    expect(res.body.choices[0].message.tool_calls).toBeUndefined();
    expect(res.body.choices[0].message.content).toBe('\n\nDone.');
  });

  it('R8: responses never put 20,000 chars of reasoning in output_text (both modes, with and without tools)', async () => {
    for (const tools of [undefined, [{ type: 'function', name: 'write', parameters: { type: 'object', properties: {} } }]]) {
      tokens = thinkTokens('the answer');
      const res = jsonRes();
      await responses.handle(respReq({ tools }) as any, res);
      const text = JSON.stringify(res.body.output);
      expect(text).not.toContain('I should write the file');
      expect(text).toContain('the answer');
      const sres = jsonRes();
      await responses.handle(respReq({ stream: true, tools }) as any, sres);
      const all = sres._chunks.join('');
      expect(all).not.toContain('I should write the file');
      expect(all).toContain('the answer');
    }
    tokens = ['<think>', LONG_REASONING];
    const cut = jsonRes();
    await responses.handle(respReq() as any, cut);
    expect(JSON.stringify(cut.body.output)).not.toContain('I should write the file');
  });
});

const DEEP = 'unsloth/Qwen3.8-Flash-Next-GGUF:Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf';
const FAST = 'CohereForAI/TinyVicuna-1B-32k-GGUF:tiny-vicuna-1b.q4_k_m.gguf';
const ALIASES = { deep: DEEP, fast: FAST };

describe('A model aliases', () => {
  it('A1: "deep" and its full id share one warm session; the pool only ever sees the full id', async () => {
    const pool = makePool();
    const h = new ChatCompletionsHandler({ pool, config: { chainId: 84532, depositAmount: '1', aliases: ALIASES } });
    await h.handle(chatReq({ model: 'deep' }) as any, jsonRes());
    await h.handle(chatReq({ model: DEEP }) as any, jsonRes());
    await h.handle(chatReq({ model: 'deep', stream: true }) as any, jsonRes());
    expect(lastAcquireModels).toEqual([DEEP]);
  });

  it('A3: the reply names the full id, streaming and not', async () => {
    const h = new ChatCompletionsHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', aliases: ALIASES } });
    const res = jsonRes();
    await h.handle(chatReq({ model: 'fast' }) as any, res);
    expect(res.body.model).toBe(FAST);
    const sres = jsonRes();
    await h.handle(chatReq({ model: 'fast', stream: true }) as any, sres);
    expect(new Set(chatDeltas(sres).map(d => d.model))).toEqual(new Set([FAST]));
  });

  it('A4: responses and images resolve aliases', async () => {
    const r = new ResponsesHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', aliases: ALIASES } });
    const res = jsonRes();
    await r.handle(respReq({ model: 'deep' }) as any, res);
    expect(res.body.model).toBe(DEEP);
    const img = new ImagesHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', aliases: ALIASES } });
    await img.handle({ body: { model: 'fast', prompt: 'a cat' } } as any, jsonRes());
    expect(lastAcquireModels).toEqual([DEEP, FAST]);
  });

  it('A5: an unknown name, and an alias that is not configured, pass through unchanged', async () => {
    const h = new ChatCompletionsHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', aliases: { deep: DEEP } } });
    await h.handle(chatReq({ model: 'some/other:model.gguf' }) as any, jsonRes());
    await h.handle(chatReq({ model: 'fast' }) as any, jsonRes());
    expect(lastAcquireModels).toEqual(['some/other:model.gguf', 'fast']);
  });

  it('A2: /v1/models lists an alias only when configured and its target is available', async () => {
    const list = async (aliases: any, available: string[]) => {
      const server = new OpenAIServer({
        pool: makePool(), modelRouter: { getAvailableModels: () => available },
        config: { chainId: 84532, depositAmount: '1', aliases } as any,
      });
      const res = jsonRes();
      await server.handleModels({}, res);
      return res.body.data.map((m: any) => m.id);
    };
    expect(await list(ALIASES, [DEEP, FAST])).toEqual([DEEP, FAST, 'deep', 'fast']);
    expect(await list({ deep: DEEP }, [DEEP, FAST])).toEqual([DEEP, FAST, 'deep']);
    expect(await list(ALIASES, [FAST])).toEqual([FAST, 'fast']);
    expect(await list(undefined, [DEEP])).toEqual([DEEP]);
  });
});

describe('H1 SSE keep-alive', () => {
  const KA = ': keep-alive\n\n';
  /** A node that answers only when told to (or fails). */
  function gatedNode() {
    let release!: (fail?: boolean) => void;
    const gate = new Promise<boolean>((r) => { release = (fail = false) => r(fail); });
    nodeImpl = async (onToken: any, opts: any) => {
      onToken?.('Hel');
      if (await gate) throw new Error('node failed');
      onToken?.('lo');
      opts?.onTokenUsage?.({ totalTokens: 2, finishReason: 'stop' });
      return 'Hello';
    };
    return { pool: makePool(), release };
  }
  const flush = () => new Promise((r) => setImmediate(r));

  for (const route of ['chat', 'responses'] as const) {
    it(`K1/K2 ${route}: a comment after 15 s of silence, none once the stream ends; cleared on failure and on close`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      try {
        for (const ending of ['done', 'fail', 'close'] as const) {
          const { pool, release } = gatedNode();
          const h = route === 'chat'
            ? new ChatCompletionsHandler({ pool, config: { chainId: 84532, depositAmount: '1' } })
            : new ResponsesHandler({ pool, config: { chainId: 84532, depositAmount: '1' } });
          const req = route === 'chat' ? chatReq({ stream: true }) : Object.assign(new EventEmitter(), respReq({ stream: true }));
          const res = jsonRes();
          const closers: Array<() => void> = [];
          res.on = vi.fn((ev: string, fn: () => void) => { if (ev === 'close') closers.push(fn); });
          const p = h.handle(req as any, res);
          for (let i = 0; i < 10; i++) await flush();
          const kaCount = () => res._chunks.filter((c: string) => c === KA).length;
          await vi.advanceTimersByTimeAsync(14_000);
          expect(kaCount()).toBe(0);
          await vi.advanceTimersByTimeAsync(1_000);
          expect(kaCount()).toBe(1);
          await vi.advanceTimersByTimeAsync(15_000);
          expect(kaCount()).toBe(2);
          if (ending === 'close') { (req as any).emit('close'); closers.forEach((f) => f()); }
          else release(ending === 'fail');
          for (let i = 0; i < 10; i++) await flush();
          const after = kaCount();
          await vi.advanceTimersByTimeAsync(60_000);
          expect(kaCount()).toBe(after);
          expect(vi.getTimerCount()).toBe(0);
          if (ending === 'close') release(false);
          await p;
        }
      } finally {
        vi.useRealTimers();
      }
    });
  }
});

describe('X1 raw trace (opt-in)', () => {
  it('writes each completion\'s raw text, before any splitting, to one 0600 file; nothing when unset', async () => {
    const { mkdtempSync, readdirSync, readFileSync, statSync, rmSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const { writeTrace } = await import('../../src/openai/trace');
    const dir = mkdtempSync(join(tmpdir(), 'fabstir-trace-'));
    try {
      tokens = ['<think>why</think>\n\n', '<tool_call>\n<function=write>', '\n</function>\n</tool_call>'];
      const h = new ChatCompletionsHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', traceDir: join(dir, 'raw') } });
      await h.handle(chatReq({ stream: true, tools: WRITE_TOOL }) as any, jsonRes());
      await h.handle(chatReq() as any, jsonRes());
      const r = new ResponsesHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', traceDir: join(dir, 'raw') } });
      await r.handle(respReq() as any, jsonRes());
      const files = readdirSync(join(dir, 'raw'));
      expect(files).toHaveLength(3);
      for (const f of files) {
        expect(readFileSync(join(dir, 'raw', f), 'utf8')).toBe(tokens.join(''));
        expect(statSync(join(dir, 'raw', f)).mode & 0o777).toBe(0o600);
      }
      // Unset: nothing is written and nothing throws (without the guard, mkdirSync(undefined) would throw).
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(() => { writeTrace(undefined, 'x'); writeTrace('', 'x'); }).not.toThrow();
      expect(logged).not.toHaveBeenCalled();
      logged.mockRestore();
      expect(readdirSync(join(dir, 'raw'))).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('review round 1', () => {
  /** A response that is an EventEmitter, as express's is: 'close' on client disconnect AND after end(). */
  function emitterRes() {
    const r: any = Object.assign(new EventEmitter(), jsonRes());
    r.on = EventEmitter.prototype.on.bind(r);
    r.end = vi.fn(() => { r.emit('close'); });
    return r;
  }
  let signals: AbortSignal[] = [];
  let hold: { release: () => void } | undefined;
  beforeEach(() => {
    signals = []; hold = undefined;
    nodeImpl = async (onToken: any, opts: any) => {
      signals.push(opts?.signal);
      onToken?.('Hel');
      if (hold) await new Promise<void>((r) => { hold!.release = r; });
      onToken?.('lo');
      opts?.onTokenUsage?.({ totalTokens: 2, finishReason: 'stop' });
      return 'Hello';
    };
  });
  const tick = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

  for (const route of ['chat', 'responses'] as const) {
    const start = (res: any) => route === 'chat'
      ? chat.handle(chatReq({ stream: true }) as any, res)
      : responses.handle(respReq({ stream: true }) as any, res);

    it(`D1 ${route}: a client that disconnects mid-stream (response 'close') aborts the prompt`, async () => {
      hold = { release: () => {} };
      const res = emitterRes();
      const p = start(res);
      await tick();
      expect(signals).toHaveLength(1);
      expect(signals[0].aborted).toBe(false);
      res.emit('close');
      expect(signals[0].aborted).toBe(true);
      hold.release();
      await p;
    });

    it(`D1 ${route}: the 'close' that follows a finished stream does not abort (it would cancel the next request on the session)`, async () => {
      const res = emitterRes();
      await start(res);
      expect(res.end).toHaveBeenCalled();
      expect(signals[0].aborted).toBe(false);
    });
  }

  it('D3: a chat stream that fails ends with an OpenAI error event, not a silent stop', async () => {
    nodeImpl = async (onToken: any) => { onToken?.('par'); throw new Error('node went away'); };
    const res = jsonRes();
    await chat.handle(chatReq({ stream: true }) as any, res);
    const ds = chatDeltas(res);
    expect(ds[ds.length - 1]).toEqual({ error: { message: 'node went away', type: 'server_error' } });
    expect(ds.some(d => d.choices?.[0]?.finish_reason)).toBe(false);
    expect(res._chunks[res._chunks.length - 1]).toBe('data: [DONE]\n\n');
  });

  it('D3: a Responses stream that fails ends with response.failed', async () => {
    nodeImpl = async () => { throw new Error('node went away'); };
    const res = jsonRes();
    await responses.handle(respReq({ stream: true }) as any, res);
    const last = responsesEvents(res).pop();
    expect(last.type).toBe('response.failed');
    expect(last.response.status).toBe('failed');
  });

  it('D4: the finish chunk comes before the usage chunk', async () => {
    const res = jsonRes();
    await chat.handle(chatReq({ stream: true }) as any, res);
    const ds = chatDeltas(res);
    const finishAt = ds.findIndex(d => d.choices?.[0]?.finish_reason);
    const usageAt = ds.findIndex(d => d.usage);
    expect(finishAt).toBeGreaterThan(0);
    expect(usageAt).toBe(finishAt + 1);
  });

  it('D2: a trace that cannot be written never changes the reply; a failed stream still traces what arrived', async () => {
    const { mkdtempSync, writeFileSync, readdirSync, readFileSync, rmSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const dir = mkdtempSync(join(tmpdir(), 'fabstir-trace-'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const aFile = join(dir, 'not-a-dir');
      writeFileSync(aFile, 'x');
      nodeImpl = undefined;
      tokens = ['<tool_call>{"name":"write","arguments":{"filePath":"a","content":"b"}}</tool_call>'];
      const h = new ChatCompletionsHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', traceDir: aFile } });
      const res = jsonRes();
      await h.handle(chatReq({ tools: WRITE_TOOL }) as any, res);
      expect(res.body.choices[0].message.tool_calls).toHaveLength(1);
      expect(err).toHaveBeenCalled();

      nodeImpl = async (onToken: any) => { onToken?.('<think>partial'); onToken?.(' thought'); throw new Error('cut'); };
      const traced = new ChatCompletionsHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', traceDir: join(dir, 'raw') } });
      await traced.handle(chatReq({ stream: true }) as any, jsonRes());
      const files = readdirSync(join(dir, 'raw'));
      expect(files).toHaveLength(1);
      expect(readFileSync(join(dir, 'raw', files[0]), 'utf8')).toBe('<think>partial thought');
    } finally {
      err.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('A4: responses and images resolve their configured default too', async () => {
    nodeImpl = undefined;
    const r = new ResponsesHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', aliases: ALIASES, defaultModel: DEEP } });
    const res = jsonRes();
    await r.handle({ body: { input: 'hi' } } as any, res);
    expect(res.body.model).toBe(DEEP);
    const img = new ImagesHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', aliases: ALIASES, imageModel: 'fast' } });
    await img.handle({ body: { prompt: 'a cat' } } as any, jsonRes());
    expect(lastAcquireModels).toEqual([DEEP, FAST]);
  });
});

describe('review round 2', () => {
  function emitterRes() {
    const r: any = Object.assign(new EventEmitter(), jsonRes());
    r.on = EventEmitter.prototype.on.bind(r);
    r.end = vi.fn(() => { r.emit('close'); });
    return r;
  }
  const tick = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
  const startCount = () => createdSDKs.reduce((n, s) => n + s._sessionManager.startSession.mock.calls.length, 0);
  const sendCount = () => createdSDKs.reduce((n, s) => n + s._sessionManager.sendPromptStreaming.mock.calls.length, 0);

  for (const route of ['chat', 'responses'] as const) {
    const start = (res: any) => route === 'chat'
      ? chat.handle(chatReq({ stream: true }) as any, res)
      : responses.handle(respReq({ stream: true }) as any, res);

    it(`E1 ${route}: a session whose prompt was aborted is not reused (the node may still send it frames)`, async () => {
      let release!: () => void;
      nodeImpl = async (onToken: any, opts: any) => {
        onToken?.('Hel');
        await new Promise<void>((r) => { release = r; opts?.signal?.addEventListener('abort', () => r()); });
        if (opts?.signal?.aborted) return 'Hel';
        return 'Hello';
      };
      const res = emitterRes();
      const p = start(res);
      await tick();
      res.emit('close'); // client gone mid-stream
      await p;
      nodeImpl = undefined;
      await start(emitterRes());
      expect(startCount()).toBe(2); // a fresh session, not the cancelled one
      const ended = createdSDKs.reduce((n, s) => n + s._sessionManager.endSession.mock.calls.length, 0);
      expect(ended).toBe(1); // the cancelled one was ended, once
    });

    it(`E1 ${route}: a session whose prompt failed is not reused either`, async () => {
      nodeImpl = async (onToken: any) => { onToken?.('par'); throw new Error('node went away'); };
      await start(emitterRes());
      nodeImpl = undefined;
      await start(emitterRes());
      expect(startCount()).toBe(2);
    });

    it(`E1 ${route}: a session whose prompt finished normally is still reused`, async () => {
      nodeImpl = undefined;
      await start(emitterRes());
      await start(emitterRes());
      expect(startCount()).toBe(1);
    });

    it(`E2 ${route}: a client already gone when the stream opens never reaches the node`, async () => {
      const res = emitterRes();
      res.destroyed = true;
      await start(res);
      expect(sendCount()).toBe(0);
      expect(startCount()).toBe(0);
    });
  }

  it('E4: an expired image session is ended, and the retry gets a fresh one', async () => {
    imageFailures = 1;
    const img = new ImagesHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', imageModel: 'img' } });
    const res = jsonRes();
    await img.handle({ body: { prompt: 'a cat' } } as any, res);
    expect(res.body.data).toEqual([{ b64_json: 'B64', revised_prompt: 'a cat' }]);
    expect(startCount()).toBe(2);
    expect(createdSDKs.reduce((n, s) => n + s._sessionManager.endSession.mock.calls.length, 0)).toBe(1);
  });

  it('E3: response.failed carries the error', async () => {
    nodeImpl = async () => { throw new Error('node went away'); };
    const res = jsonRes();
    await responses.handle(respReq({ stream: true }) as any, res);
    const last = responsesEvents(res).pop();
    expect(last.type).toBe('response.failed');
    expect(last.response.error).toEqual({ code: 'server_error', message: 'node went away' });
  });
});

describe('retest round (0.9.1)', () => {
  let lastOpts: any[] = [];
  beforeEach(() => {
    lastOpts = [];
    nodeImpl = async (onToken: any, opts: any) => {
      lastOpts.push(opts);
      for (const t of tokens) onToken?.(t);
      opts?.onTokenUsage?.({ totalTokens: 1, finishReason: 'stop' });
      return tokens.join('');
    };
  });

  it('M5: max_completion_tokens is the limit when max_tokens is absent; max_tokens wins; neither → no maxTokens (SDK default)', async () => {
    await chat.handle(chatReq({ max_completion_tokens: 900 }) as any, jsonRes());
    await chat.handle(chatReq({ max_completion_tokens: 900, max_tokens: 50 }) as any, jsonRes());
    await chat.handle(chatReq({ stream: true }) as any, jsonRes());
    expect(lastOpts.map((o) => o?.maxTokens)).toEqual([900, 50, undefined]);
  });

  const SHELL = [{ type: 'function', function: { name: 'shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }];
  const UNCLOSED = '<think>\nNow run tests.\n</think>\n\n<tool_call>\n{"name": "shell", "arguments": {"command": "python3 -m pytest test_todo.py -q"}}';

  it('J1: trace 48a33d77 — a complete JSON call whose </tool_call> never came is a call (streaming and not)', async () => {
    tokens = [...UNCLOSED];
    const sres = jsonRes();
    await chat.handle(chatReq({ stream: true, tools: SHELL }) as any, sres);
    const tc = chatDeltas(sres).flatMap(d => d.choices?.[0]?.delta?.tool_calls ?? []);
    expect(tc[0].function.name).toBe('shell');
    expect(JSON.parse(tc.map((t: any) => t.function.arguments ?? '').join(''))).toEqual({ command: 'python3 -m pytest test_todo.py -q' });
    expect(chatDeltas(sres).map(d => d.choices?.[0]?.delta?.content ?? '').join('')).not.toContain('<tool_call>');
    expect(chatDeltas(sres).map(d => d.choices?.[0]?.finish_reason).filter(Boolean)).toEqual(['tool_calls']);
    const res = jsonRes();
    await chat.handle(chatReq({ tools: SHELL }) as any, res);
    expect(res.body.choices[0].message.tool_calls[0].function.name).toBe('shell');
  });

  it('J1: responses too', async () => {
    tokens = [...UNCLOSED];
    const res = jsonRes();
    await responses.handle(respReq({ tools: [{ type: 'function', name: 'shell', parameters: { type: 'object', properties: {} } }] }) as any, res);
    expect(res.body.output.find((o: any) => o.type === 'function_call')?.name).toBe('shell');
  });
});

describe('E1/E2: a failed request says why (0.9.2)', () => {
  /** An error shaped like sdk-core's: a code, details with ids, and the real reason in a cause. */
  function fundedFailure() {
    const rpc = Object.assign(new Error('nonce too low'), { code: 'NONCE_EXPIRED' });
    return Object.assign(new Error('Session setup failed after funding'), {
      code: 'SESSION_FUNDED_SETUP_FAILED', details: { sessionId: 1742n, jobId: 1742n, cause: rpc },
    });
  }
  let logged: string[];
  let spy: any;
  beforeEach(() => {
    logged = [];
    spy = vi.spyOn(console, 'error').mockImplementation((...a: any[]) => { logged.push(a.join(' ')); });
    nodeImpl = async () => { throw fundedFailure(); };
  });
  afterEach(() => spy.mockRestore());

  it('chat non-streaming: the 500 body carries the code and the cause; one log line names the job', async () => {
    const res = jsonRes();
    await chat.handle(chatReq({ messages: [{ role: 'user', content: 'SECRET PROMPT TEXT' }] }) as any, res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.body.error).toEqual({
      message: 'Session setup failed after funding — caused by: nonce too low (NONCE_EXPIRED)',
      type: 'server_error', code: 'SESSION_FUNDED_SETUP_FAILED',
    });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('chat.completions');
    expect(logged[0]).toContain('SESSION_FUNDED_SETUP_FAILED');
    expect(logged[0]).toContain('nonce too low');
    expect(logged[0]).toContain('jobId=1742');
    expect(logged[0]).not.toContain('SECRET PROMPT TEXT');
  });

  it('chat streaming: the error event carries the same, and it is logged', async () => {
    const res = jsonRes();
    await chat.handle(chatReq({ stream: true }) as any, res);
    const ds = chatDeltas(res);
    expect(ds[ds.length - 1].error).toEqual({
      message: 'Session setup failed after funding — caused by: nonce too low (NONCE_EXPIRED)',
      type: 'server_error', code: 'SESSION_FUNDED_SETUP_FAILED',
    });
    expect(logged.some((l) => l.includes('jobId=1742'))).toBe(true);
  });

  it('Responses (both modes) and images: the same body / event, logged', async () => {
    const res = jsonRes();
    await responses.handle(respReq() as any, res);
    expect(res.body.error.code).toBe('SESSION_FUNDED_SETUP_FAILED');
    expect(res.body.error.message).toContain('caused by: nonce too low');
    const sres = jsonRes();
    await responses.handle(respReq({ stream: true }) as any, sres);
    const failed = responsesEvents(sres).pop();
    expect(failed.response.error).toEqual({ code: 'SESSION_FUNDED_SETUP_FAILED', message: 'Session setup failed after funding — caused by: nonce too low (NONCE_EXPIRED)' });
    // Images: the session cannot be opened, with the same error shape.
    const pool = makePool();
    (pool as any).acquire = vi.fn().mockRejectedValue(fundedFailure());
    const img = new ImagesHandler({ pool, config: { chainId: 84532, depositAmount: '1', imageModel: 'img' } });
    const ires = jsonRes();
    await img.handle({ body: { prompt: 'a cat' } } as any, ires);
    expect(ires.body.error.code).toBe('SESSION_FUNDED_SETUP_FAILED');
    expect(ires.body.error.message).toContain('caused by: nonce too low');
    expect(logged.filter((l) => l.includes('SESSION_FUNDED_SETUP_FAILED')).length).toBe(3); // responses ×2, images
  });
});

describe('T4: the configured tool format reaches the prompt (0.9.2)', () => {
  it('chat and Responses: function → the template\'s instruction; default → JSON', async () => {
    const fnChat = new ChatCompletionsHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', toolFormat: 'function' } });
    await fnChat.handle(chatReq({ tools: WRITE_TOOL }) as any, jsonRes());
    expect(lastPromptSent).toContain('<function=example_function_name>');
    await chat.handle(chatReq({ tools: WRITE_TOOL }) as any, jsonRes());
    expect(lastPromptSent).not.toContain('<function=example_function_name>');
    expect(lastPromptSent).toContain('<tool_call>{"name": "ToolName"');
    const rtools = [{ type: 'function', name: 'write', parameters: { type: 'object', properties: {} } }];
    const fnResp = new ResponsesHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', toolFormat: 'function' } });
    await fnResp.handle(respReq({ tools: rtools }) as any, jsonRes());
    expect(lastPromptSent).toContain('<function=example_function_name>');
  });
});

describe('review round 1 (0.9.2): a bad request never takes the daemon down; failures never leak a URL', () => {
  it('malformed bodies get an answer (no unhandled rejection) on every route', async () => {
    const { OpenAIServer: Server } = await import('../../src/openai/OpenAIServer');
    const server = new Server({ pool: makePool(), modelRouter: { getAvailableModels: () => [] }, config: { chainId: 84532, depositAmount: '1' } as any });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    await server.start(0);
    const port = (server as any).server.address().port;
    try {
      for (const [path, body] of [
        ['/v1/chat/completions', { model: 'm', messages: [null] }],
        ['/v1/chat/completions', { model: 'm', messages: [{ role: 'assistant', tool_calls: [{}] }] }],
        ['/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'x' }], tools: 'abc' }],
        ['/v1/responses', { model: 'm', input: [null] }],
      ] as const) {
        const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        expect(r.status).toBeGreaterThanOrEqual(400);
        const json: any = await r.json();
        expect(json.error.message).toBeTruthy();
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
      err.mockRestore();
      await server.stop();
    }
  });

  it('URLs in an error chain are cut to their origin (an RPC URL can carry an API key in its path)', async () => {
    const { failureBody, describeFailure } = await import('../../src/openai/errors');
    const rpc = Object.assign(new Error('server response 403 (request={  }, response={  }, error=null, info={ "requestUrl": "https://base-sepolia.g.alchemy.com/v2/SECRETKEY123", "responseBody": "x" }, code=SERVER_ERROR)'), { code: 'SERVER_ERROR' });
    const top = Object.assign(new Error('could not read https://rpc.example/key/SECRETKEY456?apikey=SECRETKEY789'), { code: 'SESSION_FUNDING_UNCERTAIN', cause: rpc });
    const body = failureBody(top);
    expect(body.message).not.toMatch(/SECRETKEY/);
    expect(body.message).toContain('https://base-sepolia.g.alchemy.com/…');
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a: any[]) => { logged.push(a.join(' ')); });
    const { logFailure } = await import('../../src/openai/errors');
    logFailure('chat.completions', 'm', top);
    spy.mockRestore();
    expect(logged.join('')).not.toMatch(/SECRETKEY/);
    // Robust: a thrown string keeps its text; a hostile cause never makes reporting throw.
    expect(failureBody('plain string failure').message).toBe('plain string failure');
    const hostile: any = new Error('outer');
    Object.defineProperty(hostile, 'cause', { get() { throw new Error('getter boom'); } });
    expect(failureBody(hostile).message).toBe('outer'); // the error's own text survives a cause that throws
    expect(describeFailure(Object.create(null)).message).toBe('unprintable error');
  });
});

describe('review round 2 (0.9.2): nothing a request sends or an RPC returns crashes the daemon or leaks a URL', () => {
  const SECRET_RPC = 'https://base-sepolia.g.alchemy.com/v2/SECRETKEY123';
  async function withServer(opts: { gate?: any; controlPlaneRead?: () => Promise<any> }, fn: (port: number, logged: string[]) => Promise<void>) {
    const { DelegateControlPlane } = await import('../../src/delegate/control-plane');
    const server = new OpenAIServer({ pool: makePool(), modelRouter: { getAvailableModels: () => [] }, config: { chainId: 84532, depositAmount: '1' } as any, gate: opts.gate });
    if (opts.controlPlaneRead) {
      new DelegateControlPlane({ sdk: { getPaymentManager: () => ({ getDelegateAuthorization: opts.controlPlaneRead }) } as any, delegateAddress: '0x' + '1'.repeat(40), chainId: 84532, initialPayer: '0x' + '2'.repeat(40) }).mount(server.app);
    }
    const logged: string[] = [];
    const err = vi.spyOn(console, 'error').mockImplementation((...a: any[]) => { logged.push(a.map(String).join(' ')); });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    await server.start(0);
    try {
      await fn((server as any).server.address().port, logged);
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
      err.mockRestore();
      await server.stop();
    }
  }
  const rpcDown = () => Promise.reject(Object.assign(new Error(`server response 403 (info={ "requestUrl": "${SECRET_RPC}" }, code=SERVER_ERROR)`), { code: 'SERVER_ERROR' }));

  it('control plane: an RPC failure answers 503 with no URL, is logged, and does not crash', async () => {
    await withServer({ controlPlaneRead: rpcDown }, async (port, logged) => {
      for (const [method, path, body] of [['GET', '/v1/delegate/status', undefined], ['POST', '/v1/delegate/payer', { payer: '0x' + '3'.repeat(40) }]] as const) {
        const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        expect(r.status).toBe(503);
        const text = await r.text();
        expect(text).not.toContain('SECRETKEY');
        expect(JSON.parse(text).error.message).toContain('https://base-sepolia.g.alchemy.com/…');
      }
      expect(logged.join('\n')).not.toContain('SECRETKEY');
      expect(logged.some((l) => l.includes('delegate'))).toBe(true);
    });
  });

  it('auth gate: an RPC failure answers 503 with no URL, and is logged', async () => {
    await withServer({ gate: { check: rpcDown } }, async (port, logged) => {
      const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }] }) });
      expect(r.status).toBe(503);
      const text = await r.text();
      expect(text).not.toContain('SECRETKEY');
      expect(text).toContain('Authorization check failed');
      expect(logged.join('\n')).not.toContain('SECRETKEY');
      expect(logged.length).toBeGreaterThan(0);
    });
  });

  it('client errors answer 400 invalid_request_error, OpenAI-shaped, with no stack trace', async () => {
    await withServer({}, async (port) => {
      const post = (path: string, raw: string) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
      const cases: Array<[string, string]> = [
        ['/v1/chat/completions', '{not json'],
        ['/v1/chat/completions', JSON.stringify({ model: 'm', messages: [null] })],
        ['/v1/chat/completions', JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 5 }] })],
        ['/v1/chat/completions', JSON.stringify({ model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 5 } }] }] })],
        ['/v1/chat/completions', JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }], tools: 'abc' })],
        ['/v1/chat/completions', JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 5 } }] })],
        ['/v1/responses', JSON.stringify({ model: 'm', input: [null] })],
        ['/v1/responses', JSON.stringify({ model: 'm', input: 'x', tools: [{ type: 'function', name: 5 }] })],
        ['/v1/images/generations', JSON.stringify({ model: 'm', prompt: 'a cat', n: 1000 })],
        ['/v1/images/generations', JSON.stringify({ model: 'm', prompt: 'a cat', n: 1.5 })],
      ];
      for (const [path, raw] of cases) {
        const r = await post(path, raw);
        const text = await r.text();
        expect({ raw, status: r.status }).toEqual({ raw, status: 400 });
        const json = JSON.parse(text);
        expect(json.error.type).toBe('invalid_request_error');
        expect(text).not.toMatch(/at .*\.js:\d+|\/workspace\//);
      }
    });
  });

  it('a token callback never throws into the SDK: a failure inside it fails the stream cleanly', async () => {
    let threwIntoSdk = false;
    nodeImpl = async (onToken: any) => {
      for (const t of ['Hel', 'lo']) { try { onToken?.(t); } catch { threwIntoSdk = true; } }
      return 'Hello';
    };
    const res = jsonRes();
    let writes = 0;
    res.write = vi.fn((d: string) => { writes++; if (d.includes('"content"')) throw new Error('socket gone'); res._chunks.push(d); return true; });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await chat.handle(chatReq({ stream: true }) as any, res);
    } finally { err.mockRestore(); }
    expect(threwIntoSdk).toBe(false);
    expect(chatDeltas(res).pop().error.message).toContain('socket gone');
    expect(writes).toBeGreaterThan(0);
  });
});

describe('review round 3 (0.9.2)', () => {
  const hostile = { toString: 1, valueOf: 1 };
  it('a hostile model or text value is a 400, never a crash; logging and the wrapper never throw', async () => {
    const server = new OpenAIServer({ pool: makePool(), modelRouter: { getAvailableModels: () => [] }, config: { chainId: 84532, depositAmount: '1' } as any });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    await server.start(0);
    const port = (server as any).server.address().port;
    try {
      for (const [path, body] of [
        ['/v1/chat/completions', { model: hostile, messages: [{ role: 'user', content: 'x' }] }],
        ['/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: hostile }] }] }],
        ['/v1/chat/completions', { model: 5, messages: [{ role: 'user', content: 'x' }] }],
        ['/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'x' }], max_tokens: 'abc' }],
        ['/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'x' }], max_tokens: -5 }],
        ['/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'x' }], temperature: 99 }],
        ['/v1/responses', { model: hostile, input: 'x' }],
        ['/v1/responses', { model: 'm', input: 'x', max_output_tokens: 1.5 }],
        ['/v1/images/generations', { model: hostile, prompt: 'a cat' }],
      ] as const) {
        const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        expect({ body, status: r.status }).toEqual({ body, status: 400 });
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
      err.mockRestore();
      await server.stop();
    }
    const { logFailure, answered } = await import('../../src/openai/errors');
    const lines: string[] = [];
    const quiet = vi.spyOn(console, 'error').mockImplementation((...a: any[]) => { lines.push(a.map(String).join(' ')); });
    expect(() => logFailure('x', hostile as any, new Error('e'))).not.toThrow();
    expect(lines[0]).toContain('(model <object>)'); // still logged, the model named by its type
    const unhandled2 = vi.fn();
    process.on('unhandledRejection', unhandled2);
    const res: any = { headersSent: false, status: () => { throw new Error('socket gone'); }, end: vi.fn() };
    answered('x', async () => { throw new Error('boom'); })({ body: { model: hostile } }, res);
    await new Promise((r) => setTimeout(r, 20));
    process.off('unhandledRejection', unhandled2);
    quiet.mockRestore();
    expect(unhandled2).not.toHaveBeenCalled();
  });

  it('non-function tools (Responses built-ins, chat custom) are skipped, not refused; tool_calls: null is absent', async () => {
    const rtools = [{ type: 'web_search_preview' }, { type: 'local_shell' }, { type: 'function', name: 'write', parameters: { type: 'object', properties: {} } }];
    const res = jsonRes();
    await responses.handle(respReq({ tools: rtools }) as any, res);
    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(lastPromptSent).toContain('"name": "write"');
    expect(lastPromptSent).not.toContain('web_search_preview');
    const listed = lastPromptSent.slice(lastPromptSent.indexOf('<tools>\n') + 8, lastPromptSent.indexOf('\n</tools>')).split('\n');
    expect(listed).toHaveLength(1); // only the function tool is offered
    const cres = jsonRes();
    await chat.handle(chatReq({ tools: [{ type: 'custom', custom: { name: 'grammar' } }, ...WRITE_TOOL] }) as any, cres);
    expect(cres.status).not.toHaveBeenCalledWith(400);
    expect(lastPromptSent).not.toContain('grammar');
    const nres = jsonRes();
    await chat.handle(chatReq({ messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y', tool_calls: null }, { role: 'user', content: 'z' }] }) as any, nres);
    expect(nres.status).not.toHaveBeenCalledWith(400);
  });

  it('an image URL is fetched with a timeout', async () => {
    const seen: any[] = [];
    const real = globalThis.fetch;
    (globalThis as any).fetch = vi.fn(async (_u: string, init?: any) => { seen.push(init); return { ok: false } as any; });
    try {
      const { convertOpenAIMessages } = await import('../../src/openai/converter');
      await convertOpenAIMessages([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://img.example/a.png' } }] }] as any);
    } finally {
      (globalThis as any).fetch = real;
    }
    expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('review round 4 (0.9.2)', () => {
  const MB = 1024 * 1024;
  function streamOf(totalBytes: number, chunk = MB) {
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { if (sent >= totalBytes) { c.close(); return; } const n = Math.min(chunk, totalBytes - sent); sent += n; c.enqueue(new Uint8Array(n)); },
      cancel() { cancelled = true; },
    });
    return { body, read: () => sent, cancelled: () => cancelled };
  }

  it('an image URL over 20 MB is refused with a 400: by its declared length, or by counting while reading', async () => {
    const { convertOpenAIMessages } = await import('../../src/openai/converter');
    const real = globalThis.fetch;
    const msg = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://img.example/big.png' } }] }] as any;
    try {
      const declared = streamOf(1);
      (globalThis as any).fetch = vi.fn(async () => new Response(declared.body, { headers: { 'content-type': 'image/png', 'content-length': String(300 * MB) } }));
      await expect(convertOpenAIMessages(msg)).rejects.toMatchObject({ httpStatus: 400 });
      const undeclared = streamOf(300 * MB);
      (globalThis as any).fetch = vi.fn(async () => new Response(undeclared.body, { headers: { 'content-type': 'image/png' } }));
      await expect(convertOpenAIMessages(msg)).rejects.toMatchObject({ httpStatus: 400 });
      expect(undeclared.read()).toBeLessThanOrEqual(22 * MB); // stopped soon after the cap, not 300 MB
      expect(undeclared.cancelled()).toBe(true); // the body is cancelled, not left half-read
      const small = streamOf(2 * MB);
      (globalThis as any).fetch = vi.fn(async () => new Response(small.body, { headers: { 'content-type': 'image/png' } }));
      const { images } = await convertOpenAIMessages(msg);
      expect(images).toHaveLength(1);
      expect(Buffer.from(images[0].data, 'base64').length).toBe(2 * MB);
    } finally {
      (globalThis as any).fetch = real;
    }
  });

  it('through the server: an oversize fetched image is a 400 invalid_request_error; more than 10 images drops the oldest (0.10.3 M1)', async () => {
    const server = new OpenAIServer({ pool: makePool(), modelRouter: { getAvailableModels: () => [] }, config: { chainId: 84532, depositAmount: '1' } as any });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await server.start(0);
    const port = (server as any).server.address().port;
    const realFetch = globalThis.fetch;
    try {
      const post = (body: any) => realFetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const eleven = Array.from({ length: 11 }, () => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }));
      // 0.10.3 M1: more than 10 images is no longer refused: the oldest is dropped, and the reply says so
      let r = await post({ model: 'm', messages: [{ role: 'user', content: eleven }] });
      expect(r.status).not.toBe(400);
      expect(r.headers.get('x-fabstir-images-dropped')).toBe('1');
      await r.text();
      (globalThis as any).fetch = vi.fn(async () => new Response(streamOf(1).body, { headers: { 'content-length': String(300 * MB) } }));
      r = await post({ model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://img.example/big.png' } }] }] });
      expect(r.status).toBe(400);
      const j = await r.json();
      expect(j.error.type).toBe('invalid_request_error');
      expect(j.error.message).toMatch(/20 MB/);
    } finally {
      (globalThis as any).fetch = realFetch;
      err.mockRestore();
      await server.stop();
    }
  });

  it('MINORs: null content part 400 on Responses; custom tool_calls skipped; system/tool array content kept; array output serialised', async () => {
    const { messagesProblem, inputProblem } = await import('../../src/openai/validate');
    expect(inputProblem([{ role: 'user', content: [null] }])).toMatch(/content/);
    expect(messagesProblem([{ role: 'assistant', content: null, tool_calls: [{ type: 'custom', custom: { name: 'g', input: 'x' } }] }])).toBeNull();
    const { convertOpenAIMessages } = await import('../../src/openai/converter');
    const { prompt } = await convertOpenAIMessages([
      { role: 'system', content: [{ type: 'text', text: 'SYS PART' }] },
      { role: 'user', content: 'u' },
      { role: 'assistant', content: null, tool_calls: [{ type: 'custom', custom: { name: 'g', input: 'x' } }, { id: 'c', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
      { role: 'tool', content: [{ type: 'text', text: 'TOOL PART' }], tool_call_id: 'c' },
    ] as any);
    expect(prompt).toContain('SYS PART');
    expect(prompt).toContain('TOOL PART');
    expect(prompt).toContain('<tool_call>{"name":"bash"');
    const { inputToPrompt } = await import('../../src/openai/responses');
    expect(inputToPrompt([{ type: 'function_call_output', output: [{ type: 'output_text', text: 'OUT' }] }])).toContain('"text":"OUT"');
  });
});

describe('review round 5 (0.9.2): what waits, and how much it holds, is bounded', () => {
  const MB = 1024 * 1024;
  it('images share one 20 MB budget per request (two of 15 MB are refused)', async () => {
    const { convertOpenAIMessages } = await import('../../src/openai/converter');
    const real = globalThis.fetch;
    (globalThis as any).fetch = vi.fn(async () => new Response(new Uint8Array(15 * MB), { headers: { 'content-type': 'image/png' } }));
    try {
      const two = [{ role: 'user', content: [1, 2].map((i) => ({ type: 'image_url', image_url: { url: `https://img.example/${i}.png` } })) }] as any;
      await expect(convertOpenAIMessages(two)).rejects.toMatchObject({ httpStatus: 400, message: expect.stringMatching(/20 MB/) });
      const one = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://img.example/1.png' } }] }] as any;
      expect((await convertOpenAIMessages(one)).images).toHaveLength(1);
    } finally {
      (globalThis as any).fetch = real;
    }
  });

  it('at most 8 requests wait per model; the next one is a 429 (streaming and not), and the queue drains', async () => {
    const { MAX_QUEUED_PER_MODEL } = await import('../../src/openai/chat-completions');
    expect(MAX_QUEUED_PER_MODEL).toBe(8);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let started = 0;
    nodeImpl = async (onToken: any, opts: any) => { started++; await gate; onToken?.('ok'); opts?.onTokenUsage?.({ totalTokens: 1, finishReason: 'stop' }); return 'ok'; };
    const pending: Promise<void>[] = [];
    for (let i = 0; i < MAX_QUEUED_PER_MODEL; i++) pending.push(chat.handle(chatReq() as any, jsonRes()));
    await new Promise((r) => setTimeout(r, 20));
    const over = jsonRes();
    await chat.handle(chatReq() as any, over);
    expect(over.status).toHaveBeenCalledWith(429);
    expect(over.body.error.type).toBe('rate_limit_error');
    const overStream = jsonRes();
    await chat.handle(chatReq({ stream: true }) as any, overStream);
    expect(overStream.status).toHaveBeenCalledWith(429);
    expect(overStream.headers['Content-Type']).toBeUndefined(); // refused before the stream opened
    release();
    await Promise.all(pending);
    const after = jsonRes();
    await chat.handle(chatReq() as any, after);
    expect(after.status).not.toHaveBeenCalledWith(429);
    expect(started).toBe(MAX_QUEUED_PER_MODEL + 1);
  });

  it('a non-streaming request whose client left while queued never reaches the node (chat and Responses)', async () => {
    for (const route of ['chat', 'responses'] as const) {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const prompts: string[] = [];
      nodeImpl = async (onToken: any, opts: any) => { prompts.push(lastPromptSent); await gate; opts?.onTokenUsage?.({ totalTokens: 1, finishReason: 'stop' }); return 'ok'; };
      const first = route === 'chat' ? chat.handle(chatReq() as any, jsonRes()) : responses.handle(respReq() as any, jsonRes());
      await new Promise((r) => setTimeout(r, 20));
      const res = Object.assign(new EventEmitter(), jsonRes());
      res.on = EventEmitter.prototype.on.bind(res);
      const second = route === 'chat'
        ? chat.handle(chatReq({ messages: [{ role: 'user', content: 'LEFT' }] }) as any, res)
        : responses.handle(respReq({ input: 'LEFT' }) as any, res);
      await new Promise((r) => setTimeout(r, 20));
      res.emit('close'); // the client gave up while waiting behind the first
      release();
      await Promise.all([first, second]);
      expect(prompts.some((p) => p.includes('LEFT'))).toBe(false);
    }
  });
});

describe('review round 5 (0.9.2): the caps hold across messages and on Responses', () => {
  it('the image budget is per request: two 15 MB images in different messages are refused', async () => {
    const { convertOpenAIMessages } = await import('../../src/openai/converter');
    const real = globalThis.fetch;
    (globalThis as any).fetch = vi.fn(async () => new Response(new Uint8Array(15 * 1024 * 1024), { headers: { 'content-type': 'image/png' } }));
    try {
      const img = (i: number) => ({ role: 'user', content: [{ type: 'image_url', image_url: { url: `https://img.example/${i}.png` } }] });
      await expect(convertOpenAIMessages([img(1), { role: 'assistant', content: 'seen' }, img(2)] as any)).rejects.toMatchObject({ httpStatus: 400 });
    } finally {
      (globalThis as any).fetch = real;
    }
  });

  it('Responses: the 9th request for a busy model is a 429', async () => {
    const { MAX_QUEUED_PER_MODEL } = await import('../../src/openai/model-queue');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    nodeImpl = async (_t: any, opts: any) => { await gate; opts?.onTokenUsage?.({ totalTokens: 1, finishReason: 'stop' }); return 'ok'; };
    const pending = Array.from({ length: MAX_QUEUED_PER_MODEL }, () => responses.handle(respReq() as any, jsonRes()));
    await new Promise((r) => setTimeout(r, 20));
    for (const stream of [false, true]) {
      const over = jsonRes();
      await responses.handle(respReq({ stream }) as any, over);
      expect(over.status).toHaveBeenCalledWith(429);
    }
    release();
    await Promise.all(pending);
  });
});

describe('review round 6 (0.9.2): the place is reserved before any work', () => {
  it('12 concurrent requests with slow image URLs: only 8 fetch; the rest are 429 without fetching', async () => {
    const real = globalThis.fetch;
    let fetches = 0;
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((r) => { releaseFetch = r; });
    (globalThis as any).fetch = vi.fn(async () => { fetches++; await fetchGate; return new Response(new Uint8Array(1024), { headers: { 'content-type': 'image/png' } }); });
    try {
      const req = () => chatReq({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://img.example/slow.png' } }] }] });
      const results = Array.from({ length: 12 }, () => { const res = jsonRes(); return { res, done: chat.handle(req() as any, res) }; });
      await new Promise((r) => setTimeout(r, 20));
      expect(fetches).toBe(8);
      const refused = results.filter((r) => (r.res.status as any).mock.calls.some((c: any[]) => c[0] === 429));
      expect(refused).toHaveLength(4);
      releaseFetch();
      await Promise.all(results.map((r) => r.done));
      // All places are given back: a new request is admitted.
      const later = jsonRes();
      await chat.handle(chatReq() as any, later);
      expect(later.status).not.toHaveBeenCalledWith(429);
    } finally {
      (globalThis as any).fetch = real;
    }
  });

  it('a conversion that fails gives its place back', async () => {
    const real = globalThis.fetch;
    (globalThis as any).fetch = vi.fn(async () => new Response(new Uint8Array(1), { headers: { 'content-length': String(300 * 1024 * 1024) } }));
    try {
      for (let i = 0; i < 12; i++) {
        await chat.handle(chatReq({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://img.example/big.png' } }] }] }) as any, jsonRes()).catch(() => {});
      }
    } finally {
      (globalThis as any).fetch = real;
    }
    const later = jsonRes();
    await chat.handle(chatReq() as any, later);
    expect(later.status).not.toHaveBeenCalledWith(429);
  });
});

describe('review round 6 (0.9.2): a client gone during conversion', () => {
  it('non-streaming: a client that leaves while its images are fetched never reaches the node', async () => {
    const real = globalThis.fetch;
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((r) => { releaseFetch = r; });
    (globalThis as any).fetch = vi.fn(async () => { await fetchGate; return new Response(new Uint8Array(1024), { headers: { 'content-type': 'image/png' } }); });
    const prompts: string[] = [];
    nodeImpl = async (_t: any, opts: any) => { prompts.push(lastPromptSent); opts?.onTokenUsage?.({ totalTokens: 1, finishReason: 'stop' }); return 'ok'; };
    try {
      const res = Object.assign(new EventEmitter(), jsonRes());
      res.on = EventEmitter.prototype.on.bind(res);
      const done = chat.handle(chatReq({ messages: [{ role: 'user', content: [{ type: 'text', text: 'GONE' }, { type: 'image_url', image_url: { url: 'https://img.example/slow.png' } }] }] }) as any, res);
      await new Promise((r) => setTimeout(r, 20));
      // A first request holds the model's queue the whole time.
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => { releaseFirst = r; });
      nodeImpl = async (_t: any, opts: any) => { prompts.push(lastPromptSent); if (!lastPromptSent.includes('GONE')) await firstGate; opts?.onTokenUsage?.({ totalTokens: 1, finishReason: 'stop' }); return 'ok'; };
      const first = chat.handle(chatReq() as any, jsonRes());
      await new Promise((r) => setTimeout(r, 10));
      res.emit('close'); // the client gives up while the image is still loading
      releaseFetch();
      await done;
      // Its place is given back at once, not held until its turn behind the first request.
      expect((chat as any).queue.counts.get('m')).toBe(1);
      releaseFirst();
      await first;
      expect(prompts.some((p) => p.includes('GONE'))).toBe(false);
    } finally {
      (globalThis as any).fetch = real;
    }
  });
});

describe('0.9.3: native format for Qwen3.8 by default, reasoning replayed, no unasked web search', () => {
  const QWEN = 'unsloth/Qwen3.8-Flash-Next-GGUF:Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf';
  const OTHER = 'CohereForAI/TinyVicuna-1B-32k-GGUF:tiny-vicuna-1b.q4_k_m.gguf';
  const NATIVE = '<function=example_function_name>';

  it('F1: auto (the default) gives the function form for a Qwen3.8 model, JSON otherwise; by the resolved model', async () => {
    const h = new ChatCompletionsHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', aliases: { deep: QWEN, fast: OTHER } } });
    await h.handle(chatReq({ model: QWEN, tools: WRITE_TOOL }) as any, jsonRes());
    expect(lastPromptSent).toContain(NATIVE);
    await h.handle(chatReq({ model: 'deep', tools: WRITE_TOOL }) as any, jsonRes());
    expect(lastPromptSent).toContain(NATIVE);
    await h.handle(chatReq({ model: OTHER, tools: WRITE_TOOL }) as any, jsonRes());
    expect(lastPromptSent).not.toContain(NATIVE);
    expect(lastPromptSent).toContain('<tool_call>{"name": "ToolName"');
    const r = new ResponsesHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', toolFormat: 'auto' } });
    await r.handle(respReq({ model: QWEN, tools: [{ type: 'function', name: 'write', parameters: {} }] }) as any, jsonRes());
    expect(lastPromptSent).toContain(NATIVE);
  });

  it('F1: a forced format wins over auto', async () => {
    const json = new ChatCompletionsHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', toolFormat: 'json' } });
    await json.handle(chatReq({ model: QWEN, tools: WRITE_TOOL }) as any, jsonRes());
    expect(lastPromptSent).not.toContain(NATIVE);
    const fn = new ChatCompletionsHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', toolFormat: 'function' } });
    await fn.handle(chatReq({ model: OTHER, tools: WRITE_TOOL }) as any, jsonRes());
    expect(lastPromptSent).toContain(NATIVE);
  });

  it('F3: web search is off unless the client asked (chat web_search_options; Responses web_search tool)', async () => {
    await chat.handle(chatReq() as any, jsonRes());
    expect(lastNodeOpts.webSearch).toBe(false);
    await chat.handle(chatReq({ stream: true, messages: [{ role: 'user', content: 'search the web for the latest news' }] }) as any, jsonRes());
    expect(lastNodeOpts.webSearch).toBe(false);
    await chat.handle(chatReq({ web_search_options: {} }) as any, jsonRes());
    expect(lastNodeOpts.webSearch).toBe(true);
    await responses.handle(respReq() as any, jsonRes());
    expect(lastNodeOpts.webSearch).toBe(false);
    await responses.handle(respReq({ stream: true, tools: [{ type: 'web_search_preview' }] }) as any, jsonRes());
    expect(lastNodeOpts.webSearch).toBe(true);
  });
});

describe('0.9.3 review round 1: no SDK text heuristic acts on a daemon prompt; region refusals are 400 and free', () => {
  it('F5: every prompt goes with imageIntent: false (chat and Responses, streaming and not)', async () => {
    for (const run of [
      () => chat.handle(chatReq({ messages: [{ role: 'user', content: 'Render a list of todos in React' }] }) as any, jsonRes()),
      () => chat.handle(chatReq({ stream: true }) as any, jsonRes()),
      () => responses.handle(respReq({ input: 'Draw the architecture as ASCII' }) as any, jsonRes()),
      () => responses.handle(respReq({ stream: true }) as any, jsonRes()),
    ]) {
      lastNodeOpts = undefined;
      await run();
      expect(lastNodeOpts.imageIntent).toBe(false);
    }
  });

  it('F6: in a storage region, asking for web search is a 400 before any queue place or session', async () => {
    const regional = { chainId: 84532, depositAmount: '1', storageRegion: 'uk' };
    const h = new ChatCompletionsHandler({ pool: makePool(), config: regional });
    const res = jsonRes();
    await h.handle(chatReq({ web_search_options: {} }) as any, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body.error.message).toMatch(/web search/i);
    const r = new ResponsesHandler({ pool: makePool(), config: regional });
    const rres = jsonRes();
    await r.handle(respReq({ tools: [{ type: 'web_search_preview' }] }) as any, rres);
    expect(rres.status).toHaveBeenCalledWith(400);
    expect(lastAcquireModels).toEqual([]); // no session was opened for either
    // Without the ask, a regional daemon answers as usual; 'global' is not a region.
    await h.handle(chatReq() as any, jsonRes());
    const g = new ChatCompletionsHandler({ pool: makePool(), config: { chainId: 84532, depositAmount: '1', storageRegion: 'global' } });
    const gres = jsonRes();
    await g.handle(chatReq({ web_search_options: {} }) as any, gres);
    expect(gres.status).not.toHaveBeenCalledWith(400);
  });

  it('F7: web_search_options must be an object', async () => {
    for (const bad of [false, '', 'x', 0, []]) {
      const res = jsonRes();
      await chat.handle(chatReq({ web_search_options: bad }) as any, res);
      expect({ bad, status: (res.status as any).mock.calls[0]?.[0] }).toEqual({ bad, status: 400 });
    }
  });
});

describe('0.9.4: the client seed reaches the node (node 8.67.11 reads it)', () => {
  it('S2: chat `seed` is passed through (streaming and not); absent → none; invalid → 400', async () => {
    await chat.handle(chatReq({ seed: 1234 }) as any, jsonRes());
    expect(lastNodeOpts.seed).toBe(1234);
    await chat.handle(chatReq({ stream: true, seed: 0 }) as any, jsonRes());
    expect(lastNodeOpts.seed).toBe(0);
    await chat.handle(chatReq() as any, jsonRes());
    expect(lastNodeOpts).not.toHaveProperty('seed');
    await chat.handle(chatReq({ seed: 4294967294 }) as any, jsonRes());
    expect(lastNodeOpts.seed).toBe(4294967294);
    for (const bad of [-1, 1.5, '7', 4294967295, 2 ** 32, Number.MAX_SAFE_INTEGER]) {
      const res = jsonRes();
      await chat.handle(chatReq({ seed: bad }) as any, res);
      expect({ bad, status: (res.status as any).mock.calls[0]?.[0] }).toEqual({ bad, status: 400 });
    }
  });
});
