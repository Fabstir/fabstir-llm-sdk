import { describe, it, expect } from 'vitest';
import { convertOpenAIMessages, toolsSystemBlock, parseToolFormat, templateJson } from '../../src/openai/converter';
import { inputToPrompt } from '../../src/openai/responses';

/**
 * 0.9.2 (IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON Addendum 2, T1-T4): the tools' full schemas in <tools>, as both the
 * Qwen and Hermes templates list them; the instructed call format JSON by default or the Qwen function form on
 * FABSTIR_TOOL_FORMAT=function; earlier calls replayed in the same format; Responses the same as chat.
 */

const LONG_DESC = 'Executes a bash command in a persistent shell session.\nSecond line with more detail that runs well past eighty characters in total length.';
const BASH = {
  type: 'function' as const,
  function: {
    name: 'bash', description: LONG_DESC,
    parameters: { type: 'object', properties: { command: { type: 'string', description: 'The command' }, timeout: { type: 'integer', description: 'Optional ms' } }, required: ['command'] },
  },
};
const WRITE = { type: 'function' as const, function: { name: 'write', description: 'Write a file', parameters: { type: 'object', properties: { filePath: { type: 'string' }, content: { type: 'string' } }, required: ['filePath', 'content'] } } };

describe('T1: full schemas inside <tools>', () => {
  it('chat: each tool is its full JSON function object, one per line, nothing cut', async () => {
    const { prompt } = await convertOpenAIMessages([{ role: 'user', content: 'hi' }], [BASH, WRITE] as any);
    expect(prompt).toContain('# Tools\n\nYou have access to the following functions:\n\n<tools>\n');
    expect(prompt).toContain(`${templateJson(BASH)}\n${templateJson(WRITE)}\n</tools>`);
    expect(prompt).toContain('"timeout": {"type": "integer"'); // an optional parameter and its type
    expect(prompt).toContain('more detail that runs well past eighty characters'); // the full description
  });

  it('Responses: flat tools are normalised to the same shape', () => {
    const flat = [{ type: 'function', name: 'bash', description: LONG_DESC, parameters: BASH.function.parameters }];
    const prompt = inputToPrompt('hi', undefined, flat);
    expect(prompt).toContain(templateJson(BASH));
  });
});

describe('T2: the instructed call format', () => {
  it('JSON by default; the function form on request, in the template\'s own words', () => {
    const json = toolsSystemBlock([BASH], 'json');
    expect(json).toContain('<tool_call>{"name": "ToolName", "arguments": {"param": "value"}}</tool_call>');
    expect(json).not.toContain('<function=');
    const fn = toolsSystemBlock([BASH], 'function');
    expect(fn).toContain('If you choose to call a function ONLY reply in the following format with NO suffix:\n\n<tool_call>\n<function=example_function_name>\n<parameter=example_parameter_1>\nvalue_1\n</parameter>');
    expect(fn).toContain('an inner <function=...></function> block must be nested within <tool_call></tool_call> XML tags');
    expect(fn).not.toContain('"arguments"');
  });

  it('FABSTIR_TOOL_FORMAT: unset → auto (0.9.3); auto / json / function accepted; anything else refused', () => {
    expect(parseToolFormat(undefined)).toBe('auto');
    expect(parseToolFormat('')).toBe('auto');
    expect(parseToolFormat('auto')).toBe('auto');
    expect(parseToolFormat('json')).toBe('json');
    expect(parseToolFormat('function')).toBe('function');
    expect(() => parseToolFormat('qwen')).toThrow(/FABSTIR_TOOL_FORMAT/);
  });
});

describe('T3/T4: earlier calls are replayed in the instructed format', () => {
  const history: any[] = [
    { role: 'user', content: 'make it' },
    { role: 'assistant', content: 'Writing.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: '{"command":"ls -la","timeout":120}' } }] },
    { role: 'tool', content: 'ok', tool_call_id: 'c1' },
  ];

  it('chat, JSON: as before', async () => {
    const { prompt } = await convertOpenAIMessages(history, [BASH] as any);
    expect(prompt).toContain('<tool_call>{"name":"bash","arguments":{"command":"ls -la","timeout":120}}</tool_call>');
  });

  it('chat, function form: strings raw, other values JSON, as the template renders them', async () => {
    const { prompt } = await convertOpenAIMessages(history, [BASH] as any, 'function');
    expect(prompt).toContain('Writing.\n\n<tool_call>\n<function=bash>\n<parameter=command>\nls -la\n</parameter>\n<parameter=timeout>\n120\n</parameter>\n</function>\n</tool_call>');
    expect(prompt).not.toContain('<tool_call>{"name":"bash"'); // no JSON-form replay
  });

  it('Responses: no <arg_key> any more, in either format', () => {
    const input = [
      { role: 'user', content: 'go' },
      { type: 'function_call', name: 'bash', arguments: '{"command":"ls"}' },
      { type: 'function_call_output', output: 'ok' },
    ];
    const json = inputToPrompt(input, undefined, [BASH]);
    expect(json).toContain('<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>');
    expect(json).not.toContain('<arg_key>');
    const fn = inputToPrompt(input, undefined, [BASH], 'function');
    expect(fn).toContain('<tool_call>\n<function=bash>\n<parameter=command>\nls\n</parameter>\n</function>\n</tool_call>');
    expect(fn).not.toContain('<arg_key>');
  });
});

describe('review round 1 (0.9.2): template fidelity', () => {
  it('<tools> lines and function-form values use the template\'s tojson spacing ({"a": 1})', async () => {
    const block = toolsSystemBlock([BASH], 'json');
    expect(block).toContain('{"type": "function", "function": {"name": "bash", "description": ');
    expect(block).toContain('"required": ["command"]');
    const { prompt } = await convertOpenAIMessages([
      { role: 'user', content: 'x' },
      { role: 'assistant', content: '  ', tool_calls: [{ id: 'c', type: 'function', function: { name: 'bash', arguments: '{"command":"ls","opts":{"a":1,"b":[1,2]}}' } }] },
    ] as any, [BASH] as any, 'function');
    expect(prompt).toContain('<parameter=opts>\n{"a": 1, "b": [1, 2]}\n</parameter>');
    // Whitespace-only content is trimmed away, as the template does: the call starts the turn.
    expect(prompt).toContain('<|im_start|>assistant\n<tool_call>\n<function=bash>');
  });

  it('function format: the tools block comes before the client\'s system text, as in the Qwen template', async () => {
    const { prompt } = await convertOpenAIMessages([{ role: 'system', content: 'CLIENT SYSTEM' }, { role: 'user', content: 'x' }] as any, [BASH] as any, 'function');
    expect(prompt.indexOf('</IMPORTANT>')).toBeLessThan(prompt.indexOf('CLIENT SYSTEM'));
    const { prompt: json } = await convertOpenAIMessages([{ role: 'system', content: 'CLIENT SYSTEM' }, { role: 'user', content: 'x' }] as any, [BASH] as any);
    expect(json.indexOf('CLIENT SYSTEM')).toBeLessThan(json.indexOf('# Tools')); // Hermes order kept for json
  });

  it('a replayed call whose arguments are not valid JSON is replayed with {} (as Responses does), never broken JSON', async () => {
    for (const bad of ['{bad', '   ', '']) {
      const { prompt } = await convertOpenAIMessages([
        { role: 'user', content: 'x' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c', type: 'function', function: { name: 'bash', arguments: bad } }] },
      ] as any, [BASH] as any);
      expect(prompt).toContain('<tool_call>{"name":"bash","arguments":{}}</tool_call>');
    }
  });
});

describe('review round 2 (0.9.2): redaction', () => {
  it('credentials, any case, escaped slashes; trailing punctuation kept', async () => {
    const { redactUrls } = await import('../../src/openai/errors');
    expect(redactUrls('see https://user:pass@host.io/path ok')).toBe('see https://host.io/… ok');
    expect(redactUrls('HTTPS://Host.io/v2/KEY')).toBe('HTTPS://Host.io/…');
    expect(redactUrls('{"requestUrl":"https:\\/\\/host.io\\/v2\\/KEY"}')).toBe('{"requestUrl":"https:\\/\\/host.io/…"}');
    expect(redactUrls('at https://a.b/K, then c.')).toBe('at https://a.b/…, then c.');
    expect(redactUrls('end https://a.b/K.')).toBe('end https://a.b/….');
    expect(redactUrls('ws://10.0.0.1:8080/ws?k=1 and http://[::1]:80/x')).toBe('ws://10.0.0.1:8080/… and http://[::1]:80/…');
    expect(redactUrls('plain https://a.b and https://a.b/')).toBe('plain https://a.b and https://a.b/');
    expect(redactUrls('no url here: a/b c')).toBe('no url here: a/b c');
  });
});

describe('0.9.3 F2: the model\'s earlier reasoning is replayed as the template renders it', () => {
  const turn = (extra: any) => [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: 'Done.', ...extra },
    { role: 'user', content: 'next' },
  ];
  it('both formats, with and without tool calls; trimmed; `reasoning` accepted; empty adds nothing', async () => {
    let { prompt } = await convertOpenAIMessages(turn({ reasoning_content: '\n  I should list files.  \n' }) as any);
    expect(prompt).toContain('<|im_start|>assistant\n<think>\nI should list files.\n</think>\n\nDone.');
    ({ prompt } = await convertOpenAIMessages(turn({ reasoning: 'Plan.' }) as any));
    expect(prompt).toContain('<|im_start|>assistant\n<think>\nPlan.\n</think>\n\nDone.');
    const calls = { tool_calls: [{ id: 'c', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }] };
    ({ prompt } = await convertOpenAIMessages(turn({ reasoning_content: 'Need ls.', ...calls }) as any, [BASH] as any));
    expect(prompt).toContain('<|im_start|>assistant\n<think>\nNeed ls.\n</think>\n\nDone.<tool_call>{"name":"bash"');
    ({ prompt } = await convertOpenAIMessages(turn({ reasoning_content: 'Need ls.', ...calls }) as any, [BASH] as any, 'function'));
    expect(prompt).toContain('<|im_start|>assistant\n<think>\nNeed ls.\n</think>\n\nDone.\n\n<tool_call>\n<function=bash>');
    for (const empty of [{ reasoning_content: '' }, { reasoning_content: '   ' }, {}]) {
      ({ prompt } = await convertOpenAIMessages(turn(empty) as any));
      expect(prompt).not.toContain('<think>');
    }
  });
});
