import { describe, it, expect } from 'vitest';
import { ToolCallParser, ParserEvent } from '../../src/openai/tool-parser';

/**
 * 0.9.0 F1 (IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON): the Qwen function form, read from the model's own chat
 * template (GGUF tokenizer.chat_template): <tool_call>\n<function=NAME>\n<parameter=KEY>\nVALUE\n</parameter>\n
 * </function>\n</tool_call>. String values raw, other types JSON.
 */

const TOOLS = [
  { type: 'function', function: { name: 'write', parameters: { type: 'object', properties: { filePath: { type: 'string' }, content: { type: 'string' } } } } },
  { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'integer' } } } } },
  { type: 'function', function: { name: 'typed', parameters: { type: 'object', properties: { n: { type: 'integer' }, ok: { type: 'boolean' }, o: { type: 'object' }, a: { type: ['array', 'null'] }, s: { type: 'string' }, maybe: { type: ['string', 'null'] } } } } },
];

/** Render a call exactly as the template does. */
function render(name: string, args: Record<string, unknown>, wrapped = true): string {
  const params = Object.entries(args).map(([k, v]) => `<parameter=${k}>\n${typeof v === 'string' ? v : JSON.stringify(v)}\n</parameter>\n`).join('');
  const fn = `<function=${name}>\n${params}</function>`;
  return wrapped ? `<tool_call>\n${fn}\n</tool_call>` : fn;
}

function collect(events: ParserEvent[]) {
  const calls = events.filter(e => e.type === 'tool_call') as Array<{ type: 'tool_call'; name: string; arguments: Record<string, any> }>;
  const text = events.filter(e => e.type === 'text').map(e => (e as any).text).join('');
  return { calls, text };
}
function whole(input: string, tools: any = TOOLS) {
  const p = new ToolCallParser(tools);
  return collect([...p.feed(input), ...p.flush()]);
}
function chunked(input: string, sizes: (i: number) => number, tools: any = TOOLS) {
  const p = new ToolCallParser(tools);
  const ev: ParserEvent[] = [];
  for (let i = 0, k = 0; i < input.length; k++) { const n = sizes(k); ev.push(...p.feed(input.slice(i, i + n))); i += n; }
  ev.push(...p.flush());
  return collect(ev);
}
/** Deterministic pseudo-random chunk sizes 1..17. */
function seeded(seed: number) { let x = seed; return () => { x = (x * 1103515245 + 12345) & 0x7fffffff; return 1 + (x % 17); }; }

const SOURCE = [
  'import React from "react";',
  'export function List<T>(props: { items: T[] }) {',
  '  if (props.items.length < 1 && 2 > 1) return <div className="empty">none</div>;',
  '  const html = "</parameter> is a literal here, and so is </tool_call>";',
  '  return <ul>{props.items.map(i => <li>{String(i)}</li>)}</ul>;',
  '}',
];
const BIG_FILE = Array.from({ length: 300 }, (_, i) => `${SOURCE[i % SOURCE.length]} // line ${i}`).join('\n') + '\n';

describe('Qwen function form (F1a, F1b)', () => {
  it('T1: wrapped call, two string params, fed whole', () => {
    const r = whole(render('write', { filePath: 'app.py', content: 'print("hi")' }));
    expect(r.calls).toEqual([{ type: 'tool_call', name: 'write', arguments: { filePath: 'app.py', content: 'print("hi")' } }]);
    expect(r.text).toBe('');
  });

  it('T2: one char at a time, and random chunks, give the same call', () => {
    const input = render('write', { filePath: 'src/App.tsx', content: BIG_FILE });
    const expected = { calls: [{ type: 'tool_call', name: 'write', arguments: { filePath: 'src/App.tsx', content: BIG_FILE } }], text: 'Before.\n' };
    const withText = `Before.\n${input}`;
    expect(whole(withText)).toEqual(expected);
    expect(chunked(withText, () => 1)).toEqual(expected);
    for (const seed of [1, 7, 42]) expect(chunked(withText, seeded(seed))).toEqual(expected);
  });

  it('T3: a 300-line value with angle brackets and literal closing tags is byte-identical', () => {
    const r = chunked(render('write', { filePath: 'x.tsx', content: BIG_FILE }), seeded(3));
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].arguments.content).toBe(BIG_FILE);
    expect(r.text).toBe('');
  });

  it('T3b: a value holding a literal </function> (even followed by </tool_call>) does not end the call', () => {
    const tricky = 'const s = `\n</function>\n</tool_call>\n`;\n// and </function> inline\n';
    for (const wrapped of [true, false]) {
      const r = chunked(render('write', { filePath: 'p.ts', content: tricky }, wrapped), seeded(13));
      expect(r.calls).toEqual([{ type: 'tool_call', name: 'write', arguments: { filePath: 'p.ts', content: tricky } }]);
      expect(r.text).toBe('');
    }
  });

  it('T3c: wrapped, a value holding "</parameter></function>" then more text is still one value', () => {
    const tricky = 'x\n</parameter>\n</function>\nstill in the value\n';
    const r = chunked(render('write', { filePath: 'p.ts', content: tricky }), seeded(17));
    expect(r.calls).toEqual([{ type: 'tool_call', name: 'write', arguments: { filePath: 'p.ts', content: tricky } }]);
  });

  it('T6b: a long call then a short one, in either form, char by char', () => {
    const longJson = `<tool_call>{"name":"write","arguments":{"filePath":"a","content":${JSON.stringify(BIG_FILE)}}}</tool_call>`;
    const shortJson = '<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>';
    for (const input of [longJson + shortJson, render('write', { filePath: 'a', content: BIG_FILE }) + shortJson, longJson + render('bash', { command: 'ls' })]) {
      const r = chunked(input, () => 1);
      expect(r.calls.map(c => c.name)).toEqual(['write', 'bash']);
      expect(r.calls[1].arguments).toEqual({ command: 'ls' });
      // The short call arriving whole, right after the long one was streamed char by char.
      const p = new ToolCallParser(TOOLS);
      const cut = input.indexOf('</tool_call>') + '</tool_call>'.length;
      const ev: ParserEvent[] = [];
      for (const ch of input.slice(0, cut)) ev.push(...p.feed(ch));
      ev.push(...p.feed(input.slice(cut)), ...p.flush());
      expect(collect(ev).calls.map(c => c.name)).toEqual(['write', 'bash']);
    }
  });

  it('T4: exactly one newline is removed each side; the file\'s own newlines are kept', () => {
    const r = whole(render('write', { filePath: 'a', content: '\n\nbody\n' }));
    expect(r.calls[0].arguments.content).toBe('\n\nbody\n');
    const bare = whole('<tool_call><function=write><parameter=filePath>a</parameter><parameter=content>x</parameter></function></tool_call>');
    expect(bare.calls[0].arguments).toEqual({ filePath: 'a', content: 'x' });
  });

  it('T5: types follow the tool schema (F1d)', () => {
    const r = whole(render('typed', { n: 3, ok: true, o: { k: [1, 2] }, a: [1], s: '42', maybe: 'true', extra: '7' }));
    expect(r.calls[0].arguments).toEqual({ n: 3, ok: true, o: { k: [1, 2] }, a: [1], s: '42', maybe: 'true', extra: '7' });
    const bad = whole('<tool_call>\n<function=bash>\n<parameter=command>\nls\n</parameter>\n<parameter=timeout>\nsoon\n</parameter>\n</function>\n</tool_call>');
    expect(bad.calls[0].arguments).toEqual({ command: 'ls', timeout: 'soon' });
  });

  it('T6: two calls joined by a newline, in order', () => {
    const r = chunked(`${render('bash', { command: 'mkdir src' })}\n${render('write', { filePath: 'src/a.py', content: 'x = 1\n' })}`, seeded(9));
    expect(r.calls.map(c => c.name)).toEqual(['bash', 'write']);
    expect(r.calls[1].arguments.content).toBe('x = 1\n');
  });

  it('T7: prose before the call is text', () => {
    const r = chunked(`I'll create the file.\n\n${render('write', { filePath: 'a', content: 'b' })}`, seeded(5));
    expect(r.text).toBe("I'll create the file.\n\n");
    expect(r.calls).toEqual([{ type: 'tool_call', name: 'write', arguments: { filePath: 'a', content: 'b' } }]);
  });

  it('a complete function whose </tool_call> never came is still a call at the end of the stream', () => {
    const r = whole('<tool_call>\n<function=bash>\n<parameter=command>\nls\n</parameter>\n</function>\n');
    expect(r.calls).toEqual([{ type: 'tool_call', name: 'bash', arguments: { command: 'ls' } }]);
    expect(r.text).toBe('');
  });

  it('a call with no parameters', () => {
    const r = whole('<tool_call>\n<function=bash>\n</function>\n</tool_call>');
    expect(r.calls).toEqual([{ type: 'tool_call', name: 'bash', arguments: {} }]);
  });

  it('a doubled opening <tool_call> is tolerated', () => {
    const r = whole(`<tool_call>${render('bash', { command: 'ls' })}`);
    expect(r.calls).toEqual([{ type: 'tool_call', name: 'bash', arguments: { command: 'ls' } }]);
  });
});

describe('bare <function=…> without the wrapper (F1c)', () => {
  it('T8: a declared name is a call; the stray </tool_call> after it is consumed', () => {
    const input = `Writing it now.\n${render('write', { filePath: 'app.py', content: BIG_FILE }, false)}\n</tool_call>`;
    for (const r of [whole(input), chunked(input, () => 1), chunked(input, seeded(11))]) {
      expect(r.calls).toEqual([{ type: 'tool_call', name: 'write', arguments: { filePath: 'app.py', content: BIG_FILE } }]);
      expect(r.text).toBe('Writing it now.\n');
    }
  });

  it('T8: a bare call at the very end of the stream, with no close after it', () => {
    const r = chunked(render('bash', { command: 'ls' }, false), () => 2);
    expect(r.calls).toEqual([{ type: 'tool_call', name: 'bash', arguments: { command: 'ls' } }]);
  });

  it('T9: an undeclared name stays text, unchanged', () => {
    const input = `See ${render('nottool', { x: 'y' }, false)} for the syntax.`;
    expect(whole(input)).toEqual({ calls: [], text: input });
    expect(chunked(input, () => 1)).toEqual({ calls: [], text: input });
  });

  it('T9: without a tools list the bare form is never a call', () => {
    const input = render('write', { filePath: 'a', content: 'b' }, false);
    expect(whole(input, [])).toEqual({ calls: [], text: input });
    const p = new ToolCallParser();
    expect(collect([...p.feed(input), ...p.flush()])).toEqual({ calls: [], text: input });
  });
});

describe('legacy fallback (F1e)', () => {
  it('T10: a body that is not an identifier is text, not a tool named after the body', () => {
    for (const body of ['\nthis is just prose\n', 'rm -rf /', '<function=write']) {
      const input = `<tool_call>${body}</tool_call>`;
      expect(whole(input)).toEqual({ calls: [], text: input });
    }
  });

  it('F1e: the identifier rule is for bodies with no argument tags; a legacy name before <arg_key> is kept as before', () => {
    const r = whole('<tool_call>Read File<arg_key>path</arg_key><arg_value>a.py</arg_value></tool_call>');
    expect(r.calls).toEqual([{ type: 'tool_call', name: 'Read File', arguments: { path: 'a.py' } }]);
  });

  it('T10: an identifier body is still a no-argument call', () => {
    expect(whole('<tool_call>list_files</tool_call>').calls).toEqual([{ type: 'tool_call', name: 'list_files', arguments: {} }]);
  });

  it('T12: an unclosed function call at the end of the stream is text', () => {
    const input = '<tool_call>\n<function=write>\n<parameter=content>\nhalf a fi';
    expect(whole(input)).toEqual({ calls: [], text: input });
    expect(chunked(input, () => 3)).toEqual({ calls: [], text: input });
  });
});

describe('J1: an unclosed JSON call at the end of the stream', () => {
  const T = [{ type: 'function', function: { name: 'shell', parameters: {} } }, { type: 'function', function: { name: 'write', parameters: {} } }];
  it('strictly valid JSON naming a declared tool → a call (whole or char by char)', () => {
    const input = 'Running.\n<tool_call>\n{"name": "shell", "arguments": {"command": "ls"}}\n';
    const expected = { calls: [{ type: 'tool_call', name: 'shell', arguments: { command: 'ls' } }], text: 'Running.\n' };
    expect(whole(input, T)).toEqual(expected);
    expect(chunked(input, () => 1, T)).toEqual(expected);
  });

  it('as tolerant as the closed form: a trailing partial </tool_call>, a doubled <tool_call>, string arguments holding an object', () => {
    for (const input of [
      '<tool_call>\n{"name": "shell", "arguments": {"command": "ls"}}\n</tool_',
      '<tool_call><tool_call>{"name": "shell", "arguments": {"command": "ls"}}',
      '<tool_call>{"name": "shell", "arguments": "{\\"command\\": \\"ls\\"}"}',
    ]) {
      expect(whole(input, T)).toEqual({ calls: [{ type: 'tool_call', name: 'shell', arguments: { command: 'ls' } }], text: '' });
    }
  });

  it('truncated JSON (cut inside a write), an undeclared name, no name, or non-object arguments stay text', () => {
    for (const body of [
      '{"name": "write", "arguments": {"filePath": "a.py", "content": "print(1)\\nprin',
      '{"name": "write", "arguments": {"filePath": "a.py", "content": "x"}',
      '{"name": "nottool", "arguments": {}}',
      '{"arguments": {"command": "ls"}}',
      '{"name": "shell", "arguments": "ls"}',
      '{"name": "shell", "arguments": [1]}',
      'shell',
    ]) {
      const input = `<tool_call>${body}`;
      expect(whole(input, T)).toEqual({ calls: [], text: input });
    }
  });
});
