import { describe, it, expect, vi, afterEach } from 'vitest';
import { toToolCallingRequest } from '../../src/openai/messages-converter';
import { convertOpenAIMessages } from '../../src/openai/converter';

/**
 * 0.10.0 (docs/development/IMPLEMENTATION-TOOL-CALLING-V1.md O2, O3): an OpenAI chat request → the contract's messages
 * request (wire contract v1). No I/O: images come resolved from convertOpenAIMessages with the index of their message.
 */
const TOOLS = [{ type: 'function' as const, function: { name: 'bash', description: 'Run', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }];
const IMG = { data: 'aaaa', format: 'png' as const };

describe('O2: messages', () => {
  it('system and developer messages merge into one leading system message, in order', () => {
    const { request } = toToolCallingRequest([
      { role: 'system', content: 'You are an agent.' },
      { role: 'user', content: 'hi' },
      { role: 'developer' as any, content: 'Be brief.' },
    ], { images: [], imageMessages: [] });
    expect(request!.messages).toEqual([{ role: 'system', content: 'You are an agent.\n\nBe brief.' }, { role: 'user', content: 'hi' }]);
  });

  it('text parts are kept as text parts; assistant reasoning, calls and tool results are passed back', () => {
    const { request } = toToolCallingRequest([
      { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] },
      { role: 'assistant', content: null, reasoning_content: 'think', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'file.txt' },
    ], { images: [], imageMessages: [] });
    expect(request!.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] },
      { role: 'assistant', content: null, reasoning_content: 'think', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'file.txt' },
    ]);
  });

  it('`reasoning` is read where `reasoning_content` is absent; object arguments are written as a JSON string; non-function calls are dropped', () => {
    const { request } = toToolCallingRequest([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'ok', reasoning: 'r', tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'bash', arguments: { command: 'ls' } as any } },
        { id: 'c2', type: 'custom' as any, custom: {} } as any,
      ] },
      { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'out' }] },
    ], { images: [], imageMessages: [] });
    expect(request!.messages[1]).toEqual({ role: 'assistant', content: 'ok', reasoning_content: 'r', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }] });
    expect(request!.messages[2]).toEqual({ role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'out' }] });
  });

  it.each([
    ['a conversation that ends with an assistant message', [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Sure' }], /last message/],
    ['an unknown role', [{ role: 'function', content: 'x' }, { role: 'user', content: 'hi' }], /role/],
    ['a tool message without tool_call_id', [{ role: 'user', content: 'hi' }, { role: 'tool', content: 'x' }], /tool_call_id/],
    ['no message but system ones', [{ role: 'system', content: 'x' }], /user/],
  ])('%s is a problem (answered 400 on this path)', (_n, messages, re) => {
    const { request, problem } = toToolCallingRequest(messages as any, { images: [], imageMessages: [] });
    expect(request).toBeUndefined();
    expect(problem).toMatch(re);
  });
});

describe('O2: tools and choices', () => {
  it('tools as given; tool_choice none passed, anything else left to the host (auto); parallel_tool_calls when a boolean', () => {
    expect(toToolCallingRequest([{ role: 'user', content: 'hi' }], { images: [], imageMessages: [], tools: TOOLS, toolChoice: 'none', parallelToolCalls: false }).request)
      .toEqual({ messages: [{ role: 'user', content: 'hi' }], tools: TOOLS, toolChoice: 'none', parallelToolCalls: false });
    for (const choice of ['auto', 'required', { type: 'function', function: { name: 'bash' } }]) {
      const r = toToolCallingRequest([{ role: 'user', content: 'hi' }], { images: [], imageMessages: [], tools: TOOLS, toolChoice: choice as any }).request!;
      expect('toolChoice' in r).toBe(false);
    }
  });

  it('web search asked for is a problem on this path (the agent\'s client searches itself)', () => {
    expect(toToolCallingRequest([{ role: 'user', content: 'hi' }], { images: [], imageMessages: [], webSearch: true }).problem).toMatch(/web search/i);
  });
});

describe('O3: images keep their message', () => {
  it('each image gets the index of its user message after the system merge', () => {
    const { request } = toToolCallingRequest([
      { role: 'system', content: 's' },
      { role: 'user', content: 'look' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'and this' },
    ], { images: [IMG, { ...IMG, data: 'bbbb' }, { ...IMG, data: 'cccc' }], imageMessages: [1, 3, 3] });
    expect(request!.images).toEqual([{ ...IMG, message: 1 }, { ...IMG, data: 'bbbb', message: 3 }, { ...IMG, data: 'cccc', message: 3 }]);
  });

  it('an image on a message that is not a user message is left out', () => {
    const { request } = toToolCallingRequest([
      { role: 'user', content: 'look' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go' },
    ], { images: [IMG, { ...IMG, data: 'bbbb' }], imageMessages: [1, 2] });
    expect(request!.images).toEqual([{ ...IMG, data: 'bbbb', message: 2 }]);
  });
});

describe('O3: convertOpenAIMessages keeps image order and says whose each image is', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('a slow fetched image stays in its place; imageMessages names each image\'s input message', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      await new Promise((r) => setTimeout(r, url.includes('slow') ? 30 : 0));
      const body = new Blob([url.includes('slow') ? 'SLOW' : 'FAST']).stream();
      return { ok: true, headers: new Headers({ 'content-type': 'image/png' }), body } as any;
    }));
    const { images, imageMessages } = await convertOpenAIMessages([
      { role: 'system', content: 's' },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/slow.png' } }, { type: 'image_url', image_url: { url: 'https://x/fast.png' } }, { type: 'image_url', image_url: { url: 'data:image/png;base64,REFUQQ==' } }] },
    ] as any);
    expect(images.map((i) => Buffer.from(i.data, 'base64').toString())).toEqual(['SLOW', 'FAST', 'DATA']);
    expect(imageMessages).toEqual([1, 1, 1]);
  });
});

describe('Review round 1 (converter)', () => {
  it('B4 a call without `type` (older clients) is kept; its tool result then has its call', () => {
    const { request } = toToolCallingRequest([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'bash', arguments: '{}' } } as any] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ], { images: [], imageMessages: [] });
    expect((request!.messages[1] as any).tool_calls).toEqual([{ id: 'c1', type: 'function', function: { name: 'bash', arguments: '{}' } }]);
  });

  it('B4 arguments the client sends back that are not a JSON object become {} (as on the ChatML path)', () => {
    for (const bad of ['{"command": "ls"', 'not json', '[1,2]', '"x"']) {
      const { request } = toToolCallingRequest([
        { role: 'user', content: 'go' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: bad } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },
      ], { images: [], imageMessages: [] });
      expect((request!.messages[1] as any).tool_calls[0].function.arguments, bad).toBe('{}');
    }
  });
});
