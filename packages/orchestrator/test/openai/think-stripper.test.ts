import { describe, it, expect } from 'vitest';
import { createThinkSplitter, splitThink } from '../../src/openai/think-stripper';

/** 0.9.0 F2 (IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON): reasoning never reaches content, however long it runs. */

function run(tokens: string[]) {
  const s = createThinkSplitter();
  let reasoning = '', content = '';
  const held: number[] = [];
  let fed = '';
  for (const t of tokens) {
    const p = s.feed(t);
    reasoning += p.reasoning; content += p.content; fed += t;
    // Held back while inside reasoning: what was fed, less what came out, less the consumed "<think>" tag.
    if (fed.includes('<think>') && !fed.includes('</think>')) held.push(fed.length - (reasoning.length + content.length) - 7);
  }
  const e = s.end();
  reasoning += e.reasoning; content += e.content;
  return { reasoning, content, held };
}
const chunk = (text: string, n: number) => text.match(new RegExp(`[\\s\\S]{1,${n}}`, 'g')) ?? [];

describe('think splitter (F2a)', () => {
  it('splits <think>…</think> across chunk boundaries', () => {
    const r = run(['<thi', 'nk>reason', 'ing</thi', 'nk>hel', 'lo']);
    expect(r.reasoning).toBe('reasoning');
    expect(r.content).toBe('hello');
  });

  it('R1: 20,000 chars of reasoning in 3-char tokens never reach content, and nothing beyond 7 chars is held', () => {
    const reasoning = 'Let me think about <tool_call> and a < b. '.repeat(500).slice(0, 20000);
    const r = run(chunk(`<think>${reasoning}</think>\n\nprint("hi")\n`, 3));
    expect(r.reasoning).toBe(reasoning);
    expect(r.content).toBe('\n\nprint("hi")\n');
    // Once inside reasoning, at most a partial "</think>" (7 chars) is ever held back.
    expect(r.held.length).toBeGreaterThan(6000);
    expect(Math.max(...r.held)).toBeLessThanOrEqual(7);
  });

  it('R2: </think> split at every offset is found exactly', () => {
    for (let i = 1; i < '</think>'.length; i++) {
      const text = '<think>abc</think>xyz';
      const cut = text.indexOf('</think>') + i;
      const r = run([text.slice(0, cut), text.slice(cut)]);
      expect(r).toMatchObject({ reasoning: 'abc', content: 'xyz' });
    }
  });

  it('R3: a stream that ends inside reasoning produces no content', () => {
    const r = run(chunk('<think>still thinking when max_tokens hit </thi', 4));
    expect(r.content).toBe('');
    expect(r.reasoning).toBe('still thinking when max_tokens hit </thi');
  });

  it('R4: a reply that is not a think block passes through at once', () => {
    const s = createThinkSplitter();
    expect(s.feed('Hello world')).toEqual({ reasoning: '', content: 'Hello world' });
    expect(s.feed(' more')).toEqual({ reasoning: '', content: ' more' });
    // Only a "<think>" prefix is waited on; leading whitespace before a think block is dropped.
    const t = createThinkSplitter();
    expect(t.feed('\n<thi')).toEqual({ reasoning: '', content: '' });
    expect(t.feed('s is not')).toEqual({ reasoning: '', content: '\n<this is not' });
    const u = createThinkSplitter();
    expect(u.feed('  <think>r')).toEqual({ reasoning: 'r', content: '' });
    // A held partial prefix at the end is content (it never became a think block).
    const v = createThinkSplitter();
    v.feed('<thin');
    expect(v.end()).toEqual({ reasoning: '', content: '<thin' });
  });

  it('splitThink: closed, unclosed, absent, and an orphan close', () => {
    expect(splitThink('<think>reasoning</think>final')).toEqual({ reasoning: 'reasoning', content: 'final' });
    expect(splitThink('\n<think>cut off mid thought')).toEqual({ reasoning: 'cut off mid thought', content: '' });
    expect(splitThink('no think here')).toEqual({ reasoning: '', content: 'no think here' });
    expect(splitThink('prefilled reasoning</think>answer')).toEqual({ reasoning: 'prefilled reasoning', content: 'answer' });
  });
});
