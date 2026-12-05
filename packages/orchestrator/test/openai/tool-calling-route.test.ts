import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import { join } from 'path';
import { SessionPool } from '../../src/core/SessionPool';
import { ChatCompletionsHandler } from '../../src/openai/chat-completions';
import { ResponsesHandler } from '../../src/openai/responses';
import { responsesInputToMessages } from '../../src/openai/messages-converter';
import type { OrchestratorConfig, BudgetConfig } from '../../src/types';

/**
 * 0.10.0 (docs/development/IMPLEMENTATION-TOOL-CALLING-V1.md O1, O4–O6): on a session whose host does tool calling the
 * chat route sends the conversation as contract messages (sdk-core sendMessagesStreaming) and answers from the host's
 * parsed reply; elsewhere it is unchanged. The host is played by the node's own vectors (sdk-core fixtures).
 */
const VEC = join(__dirname, '../../../sdk-core/tests/fixtures/tool-calling-vectors');
const vec = (f: string) => JSON.parse(readFileSync(join(VEC, f), 'utf8'));

let support: string;
let turnOf: (request: any) => any;   // the vector the host answers with
const createdSDKs: any[] = [];
function createSDK() {
  const sessionManager = {
    startSession: vi.fn().mockResolvedValue({ sessionId: 7n, jobId: 7n }),
    sendPromptStreaming: vi.fn().mockResolvedValue('<think>r</think>Hello there'),
    getToolCallingSupport: vi.fn(async () => support),
    sendMessagesStreaming: vi.fn(async (_id: bigint, request: any, handlers: any, options: any) => {
      const v = turnOf(request);
      if (v instanceof Error) throw v;
      for (const c of v.changes?.list ?? []) handlers?.onDelta?.(c);
      handlers?.onToken?.(v.generation.raw_text);
      options?.onTokenUsage?.({ totalTokens: 42, finishReason: v.generation.ended });
      return { message: v.message ?? undefined, rawText: v.generation.raw_text, finishReason: v.generation.ended, cancelled: v.generation.ended === 'cancelled' };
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
function streamRes() {
  const chunks: string[] = [];
  const r: any = { _chunks: chunks, headers: {} };
  r.setHeader = vi.fn(); r.flushHeaders = vi.fn(); r.status = vi.fn(() => r); r.json = vi.fn(() => r);
  r.write = vi.fn((d: string) => { chunks.push(d); return true; }); r.end = vi.fn();
  return r;
}
const events = (r: any) => r._chunks.flatMap((c: string) => c.split('\n')).filter((l: string) => l.startsWith('data: ') && !l.includes('[DONE]')).map((l: string) => JSON.parse(l.slice(6)));
const sm = () => createdSDKs[createdSDKs.length - 1]._sessionManager;

let pool: SessionPool;
let release: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks(); createdSDKs.length = 0; support = 'supported';
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  pool = new SessionPool(poolConfig());
  release = vi.spyOn(pool, 'release');
});
const handler = () => new ChatCompletionsHandler({ pool, config: { chainId: 84532, depositAmount: '1' } });
const bodyOf = (v: any, over: any = {}) => ({ model: 'm', messages: v.request.payload.messages, tools: v.request.payload.tools, ...over });
const post = async (body: any) => { const r = jsonRes(); await handler().handle({ body } as any, r); return r; };
const postStream = async (body: any) => { const r = streamRes(); await handler().handle(Object.assign(new EventEmitter(), { body: { ...body, stream: true } }) as any, r); return r; };

describe('O1: the path follows the session host\'s capability', () => {
  it('a host that does tool calling: the conversation goes as contract messages, never as a ChatML prompt', async () => {
    const v = vec('qwen4-35b-a3b--single-call.json'); turnOf = () => v;
    await post(bodyOf(v));
    expect(sm().sendMessagesStreaming).toHaveBeenCalledTimes(1);
    expect(sm().sendPromptStreaming).not.toHaveBeenCalled();
    const [, request, , options] = sm().sendMessagesStreaming.mock.calls[0];
    expect(request).toEqual({ messages: v.request.payload.messages, tools: v.request.payload.tools });
    expect(options.signal).toBeDefined();
  });

  it.each(['unsupported', 'unknown'])('a host whose answer is %s: today\'s path, unchanged', async (s) => {
    support = s; turnOf = () => { throw new Error('not this path'); };
    const r = await post({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    expect(r.statusCode).toBe(200);
    expect(sm().sendPromptStreaming).toHaveBeenCalledTimes(1);
    expect(sm().sendMessagesStreaming).not.toHaveBeenCalled();
  });

  it('sessions are opened preferring a host that does tool calling', async () => {
    turnOf = () => vec('qwen4-35b-a3b--messages-without-tools.json');
    await post({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    expect(sm().startSession).toHaveBeenCalledWith(expect.objectContaining({ preferHostCapability: 'toolCalling' }));
  });
});

describe('O4/O5: not streamed', () => {
  it('ok: the host\'s calls, ids and declared names; finish tool_calls', async () => {
    const v = vec('qwen4-35b-a3b--declared-tool-in-another-case.json'); turnOf = () => v;
    const r = await post(bodyOf(v));
    expect(r.statusCode).toBe(200);
    expect(r.body.choices[0].finish_reason).toBe('tool_calls');
    expect(r.body.choices[0].message.tool_calls).toEqual(v.message.tool_calls);
  });

  it('ok without calls: content and reasoning as the host read them', async () => {
    const v = vec('live-qwen4-35b-a3b/result.json'); turnOf = () => v;
    const r = await post(bodyOf(v));
    expect(r.body.choices[0]).toMatchObject({ finish_reason: 'stop', message: { role: 'assistant', content: v.message.content } });
    expect(r.body.choices[0].message.tool_calls).toBeUndefined();
  });

  it('reasoning comes back as reasoning_content', async () => {
    const v = vec('live-qwen4-35b-a3b/reasoning.json'); turnOf = () => v;
    const r = await post(bodyOf(v));
    expect(r.body.choices[0].message.reasoning_content).toBe(v.message.reasoning_content);
  });

  it('partial: finish length, only the whole calls', async () => {
    const v = vec('qwen4-35b-a3b--cut-inside-the-second-call.json'); turnOf = () => v;
    const r = await post(bodyOf(v));
    expect(r.body.choices[0].finish_reason).toBe('length');
    expect(r.body.choices[0].message.tool_calls).toEqual(v.message.tool_calls);
  });

  it('failed: our own parser on the raw text gives the calls (an optional parameter first is well formed)', async () => {
    const v = vec('qwen4-35b-a3b--optional-parameter-before-a-required-one.json'); turnOf = () => v;
    const r = await post(bodyOf(v));
    expect(r.body.choices[0].finish_reason).toBe('tool_calls');
    const calls = r.body.choices[0].message.tool_calls;
    expect(calls).toHaveLength(1);
    expect(calls[0].function.name).toBe('write_file');
    expect(JSON.parse(calls[0].function.arguments)).toMatchObject({ path: expect.any(String), content: expect.any(String) });
  });

  it('failed with one call at a time asked: only the first of the calls our parser reads', async () => {
    const v = vec('live-qwen4-35b-a3b/two-single.json'); turnOf = () => v;
    const r = await post(bodyOf(v, { parallel_tool_calls: false }));
    expect(sm().sendMessagesStreaming.mock.calls[0][1].parallelToolCalls).toBe(false);
    expect(r.body.choices[0].message.tool_calls).toHaveLength(1);
    expect(JSON.parse(r.body.choices[0].message.tool_calls[0].function.arguments)).toEqual({ city: 'Paris' });
  });
});

describe('O4/O5: streamed', () => {
  it('content and reasoning from the host\'s changes; calls whole after the text, from the final message', async () => {
    const v = vec('live-qwen4-35b-a3b/reasoning.json'); turnOf = () => v;
    const r = await postStream(bodyOf(v));
    const ev = events(r);
    const reasoning = ev.map((e: any) => e.choices?.[0]?.delta?.reasoning_content).filter(Boolean).join('');
    const content = ev.map((e: any) => e.choices?.[0]?.delta?.content).filter(Boolean).join('');
    expect(reasoning).toBe(v.message.reasoning_content);
    expect(content).toBe(v.message.content);
    const calls = ev.flatMap((e: any) => e.choices?.[0]?.delta?.tool_calls ?? []);
    expect(calls[0]).toMatchObject({ index: 0, id: v.message.tool_calls[0].id, function: { name: 'get_weather' } });
    expect(JSON.parse(calls.map((c: any) => c.function?.arguments ?? '').join(''))).toEqual(JSON.parse(v.message.tool_calls[0].function.arguments));
    expect(ev.find((e: any) => e.choices?.[0]?.finish_reason)?.choices[0].finish_reason).toBe('tool_calls');
  });

  it('two calls back to back (live Qwen4): both, in order', async () => {
    const v = vec('live-qwen4-35b-a3b/two.json'); turnOf = () => v;
    const r = await postStream(bodyOf(v));
    const ids = events(r).flatMap((e: any) => e.choices?.[0]?.delta?.tool_calls ?? []).filter((c: any) => c.id).map((c: any) => c.id);
    expect(ids).toEqual(v.message.tool_calls.map((c: any) => c.id));
  });

  it('no raw markup ever reaches the client', async () => {
    const v = vec('qwen4-35b-a3b--argument-holds-the-models-tags-as-tokens.json'); turnOf = () => v;
    const r = await postStream(bodyOf(v));
    const content = events(r).map((e: any) => e.choices?.[0]?.delta?.content).filter(Boolean).join('');
    expect(content).not.toContain('<tool_call>');
    expect(content).not.toContain('<function=');
  });
});

describe('O6: refusals', () => {
  const refusal = (code: string, extra: any = {}) => Object.assign(new Error('the host said no'), { code, details: { nodeCode: code, retryable: false }, ...extra });

  it('TOKEN_LIMIT_EXCEEDED → 400 context_length_exceeded, with the counts; the session is kept', async () => {
    turnOf = () => refusal('TOKEN_LIMIT_EXCEEDED', { promptTokens: 140000, contextWindowSize: 131072 });
    const r = await post({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toMatchObject({ type: 'invalid_request_error', code: 'context_length_exceeded' });
    expect(r.body.error.message).toMatch(/140000.*131072/);
    expect(release).toHaveBeenCalledWith(expect.anything(), expect.anything(), { retire: false });
  });

  it('TOOL_CALLING_INVALID_REQUEST → 400, the session kept', async () => {
    turnOf = () => refusal('TOOL_CALLING_INVALID_REQUEST');
    const r = await post({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toMatchObject({ type: 'invalid_request_error', code: 'TOOL_CALLING_INVALID_REQUEST' });
    expect(release).toHaveBeenCalledWith(expect.anything(), expect.anything(), { retire: false });
  });

  it('a conversation this path cannot take (an assistant message last) → 400 naming the rule; nothing sent; the session kept', async () => {
    turnOf = () => { throw new Error('must not be sent'); };
    const r = await post({ model: 'm', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Sure' }] });
    expect(r.statusCode).toBe(400);
    expect(r.body.error.message).toMatch(/last message/);
    expect(sm().sendMessagesStreaming).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith(expect.anything(), expect.anything(), { retire: false });
  });

  it('a frame that does not decrypt → 500, the session retired', async () => {
    turnOf = () => refusal('DECRYPTION_FAILED');
    const r = await post({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    expect(r.statusCode).toBe(500);
    expect(release).toHaveBeenCalledWith(expect.anything(), expect.anything(), { retire: true });
  });
});

describe('O7: the Responses API on a host that does tool calling', () => {
  const responses = () => new ResponsesHandler({ pool, config: { chainId: 84532, depositAmount: '1' } });
  const RTOOLS = [{ type: 'function', name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }];

  it('input items → contract messages: instructions as system, calls on an assistant message, outputs as tool messages', () => {
    expect(responsesInputToMessages([
      { role: 'user', content: [{ type: 'input_text', text: 'Weather in Paris?' }] },
      { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' },
      { type: 'function_call', call_id: 'call_2', name: 'get_weather', arguments: { city: 'Rome' } },
      { type: 'function_call_output', call_id: 'call_1', output: 'sunny' },
      { type: 'function_call_output', call_id: 'call_2', output: { temp: 21 } },
      { type: 'reasoning', summary: [] },
    ], 'Be brief.')).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Weather in Paris?' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
        { id: 'call_2', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Rome"}' } },
      ] },
      { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
      { role: 'tool', tool_call_id: 'call_2', content: '{"temp":21}' },
    ]);
    expect(responsesInputToMessages('hi')).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('not streamed: a function_call item per host call, with the host\'s id as call_id; tools sent in the chat shape', async () => {
    const v = vec('live-qwen4-35b-a3b/call.json'); turnOf = () => v;
    const r = jsonRes();
    await responses().handle({ body: { model: 'm', input: 'Weather in Paris?', tools: RTOOLS } } as any, r);
    expect(r.statusCode).toBe(200);
    const fc = r.body.output.filter((o: any) => o.type === 'function_call');
    expect(fc).toEqual([expect.objectContaining({ call_id: v.message.tool_calls[0].id, name: 'get_weather', arguments: v.message.tool_calls[0].function.arguments })]);
    expect(r.body.output.find((o: any) => o.type === 'message').content[0].text).toBe(v.message.content);
    const request = sm().sendMessagesStreaming.mock.calls[0][1];
    expect(request.tools).toEqual([{ type: 'function', function: { name: 'get_weather', description: 'Weather', parameters: RTOOLS[0].parameters } }]);
  });

  it('streamed: output_text deltas from the host\'s changes, then the call as a function_call item', async () => {
    const v = vec('live-qwen4-35b-a3b/call.json'); turnOf = () => v;
    const r = streamRes();
    await responses().handle({ body: { model: 'm', input: 'Weather in Paris?', tools: RTOOLS, stream: true } } as any, r);
    const datas = r._chunks.filter((c: string) => c.startsWith('event: ')).map((c: string) => JSON.parse(c.split('\n').find((l: string) => l.startsWith('data: '))!.slice(6)));
    const text = datas.filter((d: any) => d.type === 'response.output_text.delta').map((d: any) => d.delta).join('');
    expect(text).toBe(v.message.content);
    const added = datas.find((d: any) => d.type === 'response.output_item.added' && d.item.type === 'function_call');
    expect(added.item).toMatchObject({ call_id: v.message.tool_calls[0].id, name: 'get_weather' });
    expect(datas[datas.length - 1].type).toBe('response.completed');
  });
});

describe('Review round 1 (orchestrator)', () => {
  it('B1 failed: a call our parser reads to a tool the request never declared is not handed to the client', async () => {
    const v = vec('qwen4-35b-a3b--undeclared-tool.json'); turnOf = () => v;
    for (const stream of [false, true]) {
      const r = stream ? await postStream(bodyOf(v)) : await post(bodyOf(v));
      if (stream) {
        const ev = events(r);
        expect(ev.flatMap((e: any) => e.choices?.[0]?.delta?.tool_calls ?? [])).toEqual([]);
        expect(ev.find((e: any) => e.choices?.[0]?.finish_reason)?.choices[0].finish_reason).toBe('stop');
      } else {
        expect(r.body.choices[0].message.tool_calls).toBeUndefined();
        expect(r.body.choices[0].finish_reason).toBe('stop');
      }
    }
  });

  it('B2 failed with nothing our parser can call: the streamed text is the non-streamed text', async () => {
    const v = vec('qwen4-35b-a3b--unreadable-markup.json'); turnOf = () => v;
    const plain = await post(bodyOf(v));
    const r = await postStream(bodyOf(v));
    const streamed = events(r).map((e: any) => e.choices?.[0]?.delta?.content).filter(Boolean).join('');
    expect(streamed).toBe(plain.body.choices[0].message.content ?? '');
    expect(streamed.length).toBeGreaterThan(0);
  });

  it('B5 no final message (an engine failure, a cancel): no call to act on, even a whole one in the raw text', async () => {
    const v = vec('qwen4-35b-a3b--single-call.json');
    turnOf = () => ({ ...v, message: null, generation: { ...v.generation, ended: 'stop' } });
    const r = await post(bodyOf(v));
    expect(r.body.choices[0].message.tool_calls).toBeUndefined();
    expect(r.body.choices[0].finish_reason).toBe('stop');
  });

  it('B4 a Responses web_search tool merely offered is left out on this path, not refused; tool_choice none is passed', async () => {
    const v = vec('live-qwen4-35b-a3b/call.json'); turnOf = () => v;
    const r = jsonRes();
    await new ResponsesHandler({ pool, config: { chainId: 84532, depositAmount: '1' } }).handle({ body: {
      model: 'm', input: 'Weather in Paris?', tool_choice: 'none',
      tools: [{ type: 'web_search' }, { type: 'function', name: 'get_weather', parameters: { type: 'object' } }],
    } } as any, r);
    expect(r.statusCode).toBe(200);
    expect(sm().sendMessagesStreaming.mock.calls[0][1].toolChoice).toBe('none');
  });
});

describe('Review round 2 (orchestrator)', () => {
  const RT = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
  const failedTurn = (raw: string, message: any = { role: 'assistant', content: 'Sure.', reasoning_content: 'hm', tool_calls: [], finish_reason: 'stop', parse: 'failed', deltas_match: true }) => ({
    message, generation: { raw_text: raw, ended: 'stop' }, changes: { list: [{ reasoning_content_delta: 'hm' }, { content_delta: 'Sure.' }] },
  });

  it('C1 the text after a call reaches a streaming client although the host trimmed the whitespace after </think>', async () => {
    turnOf = () => failedTurn('<think>hm</think>\n\nSure.\n<tool_call>\n<function=read_file>\n<parameter=path>\na.rs\n</parameter>\n</function>\n</tool_call>\nDone.');
    const r = await postStream({ model: 'm', messages: [{ role: 'user', content: 'go' }], tools: RT });
    const content = events(r).map((e: any) => e.choices?.[0]?.delta?.content).filter(Boolean).join('');
    expect(content).toContain('Sure.');
    expect(content).toContain('Done.');
  });

  it('C2 a call that is dropped (an undeclared tool) comes back as text, not as nothing', async () => {
    turnOf = () => failedTurn('Sure.\n<tool_call>{"name":"nope","arguments":{"x":1}}</tool_call>', { role: 'assistant', content: 'Sure.', reasoning_content: '', tool_calls: [], finish_reason: 'stop', parse: 'failed', deltas_match: true });
    const r = await post({ model: 'm', messages: [{ role: 'user', content: 'go' }], tools: RT });
    expect(r.body.choices[0].message.tool_calls).toBeUndefined();
    expect(r.body.choices[0].message.content).toContain('nope');
  });
});
