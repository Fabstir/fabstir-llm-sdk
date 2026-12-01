// Streaming Tool Call Parser (ported from @fabstir/openai-bridge tool-parser.ts, Constraint 9)
// Inside <tool_call>…</tool_call>: a JSON object (what the converter instructs), the Qwen function form
// <function=NAME><parameter=K>v</parameter></function> (0.9.0 F1, the model's own template), or the legacy
// Name<arg_key>k</arg_key><arg_value>v</arg_value>. A bare <function=NAME>…</function> with no wrapper is a call only
// when NAME is one of the request's tools (F1c).
import { randomUUID } from 'crypto';
import { FN_OPEN, FN_CLOSE, ToolList, Header, findTool, readHeader, functionEnd, parseParams } from './qwen-function-call';
import { partialSuffix } from './think-stripper';

export type ParserEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; name: string; arguments: Record<string, any> };

const OPEN_TAG = '<tool_call>';
const CLOSE_TAG = '</tool_call>';
// A legacy body with no argument tags is a call only when it is a plain tool name (F1e).
const IDENT = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;
// Whitespace and doubled opening tags before the body proper.
const LEAD = /^(?:\s|<tool_call>)*/;

type Step = { events: ParserEvent[]; again: boolean };
const WAIT: Step = { events: [], again: false };

export class ToolCallParser {
  private buffer = '';
  private state: 'text' | 'in_tool_call' | 'in_function' = 'text';
  /** In a function call: its header, and whether a <tool_call> opened it (wrapped) or not (bare). */
  private fn: { header: Header; wrapped: boolean } | null = null;
  /** Where the next search for a closing tag starts, so a long call is not rescanned on every token. */
  private scan = 0;

  /** `tools`: the request's tool list; types function-form values (F1d) and enables the bare form (F1c). */
  constructor(private readonly tools?: ToolList) {}

  feed(token: string): ParserEvent[] {
    this.buffer += token;
    return this.run(false);
  }

  /** The stream ended: settle what is buffered. A call that never closed is returned as text. */
  flush(): ParserEvent[] {
    const events = this.run(true);
    this.reset();
    return events;
  }

  reset(): void {
    this.buffer = ''; this.state = 'text'; this.fn = null; this.scan = 0;
  }

  private run(final: boolean): ParserEvent[] {
    const events: ParserEvent[] = [];
    for (;;) {
      const step = this.state === 'text' ? this.scanText(final)
        : this.state === 'in_tool_call' ? this.scanToolCall(final) : this.scanFunction(final);
      events.push(...step.events);
      if (!step.again) return events;
    }
  }

  /** Emit the first `n` buffered chars as text and enter `state` with the rest (after skipping `skip` chars). */
  private enter(n: number, skip: number, state: ToolCallParser['state']): Step {
    const text = this.buffer.slice(0, n);
    this.buffer = this.buffer.slice(n + skip);
    this.state = state; this.scan = 0;
    return { events: text ? [{ type: 'text', text }] : [], again: true };
  }

  private scanText(final: boolean): Step {
    const bare = !!this.tools?.length;
    for (let from = 0; ;) {
      const ti = this.buffer.indexOf(OPEN_TAG, from);
      const fi = bare ? this.buffer.indexOf(FN_OPEN, from) : -1;
      if (ti < 0 && fi < 0) break;
      if (ti >= 0 && (fi < 0 || ti < fi)) return this.enter(ti, OPEN_TAG.length, 'in_tool_call');
      const header = readHeader(this.buffer, fi);
      if (header === 'partial' && !final) return { ...this.enter(fi, 0, 'text'), again: false };
      if (header && header !== 'partial' && findTool(this.tools, header.name)) {
        const step = this.enter(fi, 0, 'in_function');
        this.fn = { header: { name: header.name, end: header.end - fi }, wrapped: false };
        return step;
      }
      from = fi + 1;
    }
    // Hold a partial opening tag (e.g. "<tool_" waiting for more chars).
    const keep = final ? 0 : Math.max(partialSuffix(this.buffer, OPEN_TAG), bare ? partialSuffix(this.buffer, FN_OPEN) : 0);
    return { ...this.enter(this.buffer.length - keep, 0, 'text'), again: false };
  }

  /** Inside <tool_call>: decide the form. The function form moves to scanFunction; the others end at </tool_call>. */
  private scanToolCall(final: boolean): Step {
    const lead = LEAD.exec(this.buffer)![0].length;
    if (this.buffer.startsWith(FN_OPEN, lead)) {
      const header = readHeader(this.buffer, lead);
      if (header === 'partial' && !final) return WAIT;
      if (header && header !== 'partial') {
        this.fn = { header, wrapped: true };
        this.state = 'in_function'; this.scan = 0;
        return { events: [], again: true };
      }
    } else if (!final && this.buffer.length - lead < FN_OPEN.length && FN_OPEN.startsWith(this.buffer.slice(lead))) {
      return WAIT; // not yet known which form this is
    }
    const endIdx = this.buffer.indexOf(CLOSE_TAG, this.scan);
    if (endIdx < 0) {
      this.scan = Math.max(0, this.buffer.length - (CLOSE_TAG.length - 1));
      if (!final) return WAIT;
      const call = this.completeJsonCall(this.buffer);
      if (!call) return this.asText(OPEN_TAG);
      this.reset();
      return { events: [{ type: 'tool_call', name: call.name, arguments: call.args }], again: false };
    }
    const content = this.buffer.slice(0, endIdx);
    const parsed = this.parseContent(content);
    this.enter(0, endIdx + CLOSE_TAG.length, 'text');
    return {
      events: parsed ? [{ type: 'tool_call', name: parsed.name, arguments: parsed.args }] : [{ type: 'text', text: OPEN_TAG + content + CLOSE_TAG }],
      again: true,
    };
  }

  /**
   * In a function call: it ends at a structural </function>. A </tool_call> right after it is consumed. Wrapped, any
   * other text after it means that </function> was inside a value, so the search goes on; bare, the call ends there.
   */
  private scanFunction(final: boolean): Step {
    const { header, wrapped } = this.fn!;
    for (;;) {
      const fe = functionEnd(this.buffer, header.end, Math.max(header.end, this.scan));
      if (fe < 0) {
        this.scan = Math.max(header.end, this.buffer.length - (FN_CLOSE.length - 1));
        return final ? this.asText(wrapped ? OPEN_TAG : '') : WAIT;
      }
      const after = this.buffer.slice(fe).trimStart();
      if (after.startsWith(CLOSE_TAG)) return this.emitCall(fe, this.buffer.indexOf(CLOSE_TAG, fe) + CLOSE_TAG.length);
      if (CLOSE_TAG.startsWith(after)) {
        this.scan = fe - FN_CLOSE.length; // look at this </function> again when more arrives
        return final ? this.emitCall(fe, this.buffer.length) : WAIT;
      }
      if (!wrapped) return this.emitCall(fe, fe);
      this.scan = fe;
    }
  }

  /** Emit the current function call, which ends at `fnEnd`, and drop the buffer up to `consumeTo`. */
  private emitCall(fnEnd: number, consumeTo: number): Step {
    const { header } = this.fn!;
    const args = parseParams(header.name, this.buffer.slice(header.end, fnEnd - FN_CLOSE.length), this.tools);
    this.enter(0, consumeTo, 'text');
    this.fn = null;
    return { events: [{ type: 'tool_call', name: header.name, arguments: args }], again: true };
  }

  /** The stream ended inside an unclosed call: give it back as text, tags included. */
  private asText(prefix: string): Step {
    const text = prefix + this.buffer;
    this.reset();
    return { events: text ? [{ type: 'text', text }] : [], again: false };
  }

  /**
   * The stream ended inside <tool_call> with no </tool_call> (0.9.1 J1, trace 48a33d77). A body that is strictly valid
   * JSON — no brace repair, so a reply cut inside a write never becomes a call with half a file — naming one of the
   * request's tools, with object arguments (or a string holding one, as the closed form allows), is a call. Doubled
   * opening tags and a trailing partial </tool_call> are tolerated, as in the other forms. Anything else stays text.
   */
  private completeJsonCall(body: string): { name: string; args: Record<string, any> } | null {
    let text = body.slice(LEAD.exec(body)![0].length).trimEnd();
    text = text.slice(0, text.length - partialSuffix(text, CLOSE_TAG));
    let obj: any;
    try { obj = JSON.parse(text.trim()); } catch { return null; }
    if (!obj || typeof obj !== 'object' || typeof obj.name !== 'string' || !findTool(this.tools, obj.name.trim())) return null;
    let args = obj.arguments ?? obj.parameters ?? {};
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return null; } }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
    return { name: obj.name.trim(), args };
  }

  private parseContent(content: string): { name: string; args: Record<string, any> } | null {
    const trimmed = content.slice(LEAD.exec(content)![0].length).trim(); // doubled opening tags tolerated (0.9.1)
    // Native JSON tool call (Hermes/ChatML): {"name":"...","arguments":{...}}.
    // This is what the converter now instructs; trust the model's JSON types (no coercion).
    if (trimmed.startsWith('{')) {
      // The model intermittently truncates the JSON by its trailing brace(s); on parse
      // failure, repair (string-aware brace/bracket balancing) and retry before giving up.
      let obj: any;
      try { obj = JSON.parse(trimmed); }
      catch { try { obj = JSON.parse(completeJson(trimmed)); } catch { /* fall through to XML */ } }
      if (obj && typeof obj.name === 'string' && obj.name.trim()) {
        let args = obj.arguments ?? obj.parameters ?? {};
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
        return { name: obj.name.trim(), args: (args && typeof args === 'object') ? args : {} };
      }
    }
    // Legacy fallback: hand-rolled <arg_key>/<arg_value> XML (other models still emit it).
    // Name ends at the first arg tag. Tolerate a malformed first key opened with
    // <arg_value> (some models do this), so the name isn't swallowed.
    const ki = content.indexOf('<arg_key>');
    const vi = content.indexOf('<arg_value>');
    const firstArg = ki < 0 ? vi : (vi < 0 ? ki : Math.min(ki, vi));
    const name = (firstArg >= 0 ? content.slice(0, firstArg) : content).trim();
    // With no argument tags, the body must be a plain tool name; prose or a stray function form is not a call (F1e).
    // Stray <tool_call> tags are allowed here and cleaned later by normalizeToolName.
    if (!name || (firstArg < 0 && !IDENT.test(name.replace(/<\/?tool_call>/gi, '').trim()))) return null;
    const args: Record<string, any> = {};
    // A key may open with <arg_key> OR (malformed) <arg_value>; the </arg_key> close
    // disambiguates a key from a value, so a real <arg_value>v</arg_value> (which closes
    // with </arg_value>) is never mis-read as a key.
    const re = /<arg_(?:key|value)>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g;
    let m;
    while ((m = re.exec(content)) !== null) {
      args[m[1].trim()] = this.coerce(m[2].trim());
    }
    return { name, args };
  }

  private coerce(v: string): any {
    if (v === 'true') return true;
    if (v === 'false') return false;
    const n = Number(v);
    if (!isNaN(n) && v !== '') return n;
    try { return JSON.parse(v); } catch {}
    return v;
  }
}

/**
 * Repair truncated JSON by closing any unterminated string and unbalanced braces/brackets.
 * String-aware: `{`/`}`/`[`/`]` inside a JSON string value (e.g. CSS/JS in `content`) are
 * ignored — only structural brackets are balanced. Used to recover tool-call JSON that the
 * model cut one or more closing braces short.
 */
export function completeJson(str: string): string {
  const stack: string[] = [];
  let inStr = false, esc = false;
  for (const ch of str) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') stack.pop();
  }
  let out = str;
  if (inStr) out += '"';
  for (let i = stack.length - 1; i >= 0; i--) out += stack[i] === '{' ? '}' : ']';
  return out;
}

export function generateToolCallId(): string {
  return 'call_' + randomUUID().replace(/-/g, '').slice(0, 24);
}

/**
 * Reconcile a model-emitted tool-call name with the request's own tool list before
 * surfacing it as `tool_calls`. Strips stray <tool_call> tags the model may glue on,
 * then case-insensitively maps the name onto the caller's declared tool so strict
 * clients (e.g. OpenCode) accept it (`Bash` -> `bash`, `<tool_call>write` -> `write`).
 * Handles both the chat-completions (`function.name`) and Responses (`name`) tool
 * shapes. An unknown name passes through cleaned — never silently dropped.
 */
export function normalizeToolName(
  raw: string,
  tools?: Array<{ name?: string; function?: { name?: string } }>,
): string {
  const cleaned = String(raw ?? '').replace(/<\/?tool_call>/gi, '').trim();
  return findTool(tools, cleaned)?.name ?? cleaned;
}
