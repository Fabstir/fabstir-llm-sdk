// The Qwen function-call form (0.9.0 F1, IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON), read from the model's own chat
// template: <function=NAME>\n<parameter=KEY>\nVALUE\n</parameter>\n…</function>. String values are written raw, every
// other type as JSON. Values are whole source files, so a closing tag only counts when the structure around it says
// so (F1b): </parameter> followed by <parameter= or </function> (or the end), </function> preceded by </parameter> or
// by the header itself.

export const FN_OPEN = '<function=';
export const FN_CLOSE = '</function>';
const P_OPEN = '<parameter=';
const P_CLOSE = '</parameter>';
const MAX_NAME = 64;

/** A tool list in either shape: chat completions `{function: {name, parameters}}` or Responses `{name, parameters}`. */
export type ToolList = ReadonlyArray<{ name?: string; parameters?: any; function?: { name?: string; parameters?: any } }>;

/** The request's tool definition named `name`, case-insensitively, in either tool shape. */
export function findTool(tools: ToolList | undefined, name: string): { name?: string; parameters?: any } | undefined {
  const lower = name.toLowerCase();
  for (const t of tools ?? []) {
    const def = t?.function ?? t;
    if (typeof def?.name === 'string' && def.name.toLowerCase() === lower) return def;
  }
  return undefined;
}

export type Header = { name: string; end: number };

/** The header `<function=NAME>` at `at`: the name and the index after `>`; 'partial' while `>` has not arrived; null when not a name. */
export function readHeader(buf: string, at: number): Header | 'partial' | null {
  const gt = buf.indexOf('>', at + FN_OPEN.length);
  const nameSoFar = buf.slice(at + FN_OPEN.length, gt < 0 ? undefined : gt);
  if (/[\s<]/.test(nameSoFar) || nameSoFar.length > MAX_NAME) return null;
  if (gt < 0) return 'partial';
  return nameSoFar ? { name: nameSoFar, end: gt + 1 } : null;
}

/**
 * Index just after the first structural </function> in `buf` at or after `from` (≥ the header's end), or -1.
 * Structural: what precedes it, whitespace aside, is a </parameter> or the header itself (which ends at `headerEnd`).
 */
export function functionEnd(buf: string, headerEnd: number, from: number): number {
  for (let i = buf.indexOf(FN_CLOSE, from); i >= 0; i = buf.indexOf(FN_CLOSE, i + 1)) {
    let j = i;
    while (j > headerEnd && /\s/.test(buf[j - 1])) j--;
    if (j === headerEnd || buf.startsWith(P_CLOSE, j - P_CLOSE.length)) return i + FN_CLOSE.length;
  }
  return -1;
}

/** Schema typing (F1d): raw text unless every declared type is a non-string one; then JSON, else the raw text. */
function typed(def: any, key: string, raw: string): unknown {
  const t = def?.parameters?.properties?.[key]?.type;
  const types: unknown[] = Array.isArray(t) ? t : t === undefined ? [] : [t];
  if (types.length === 0 || types.includes('string')) return raw;
  try { return JSON.parse(raw.trim()); } catch { return raw; }
}

/** The parameters of a function body: the text between the header and its structural </function>. */
export function parseParams(name: string, body: string, tools?: ToolList): Record<string, any> {
  const def = findTool(tools, name);
  const args: Record<string, any> = {};
  let pos = 0;
  for (let p = body.indexOf(P_OPEN); p >= 0; p = body.indexOf(P_OPEN, pos)) {
    const gt = body.indexOf('>', p + P_OPEN.length);
    if (gt < 0) break;
    const key = body.slice(p + P_OPEN.length, gt).trim();
    let close = -1;
    for (let c = body.indexOf(P_CLOSE, gt + 1); c >= 0; c = body.indexOf(P_CLOSE, c + 1)) {
      const after = body.slice(c + P_CLOSE.length).trimStart();
      if (after === '' || after.startsWith(P_OPEN)) { close = c; break; }
    }
    let value = body.slice(gt + 1, close < 0 ? body.length : close);
    if (value.startsWith('\n')) value = value.slice(1);
    if (value.endsWith('\n')) value = value.slice(0, -1);
    args[key] = typed(def, key, value);
    if (close < 0) break;
    pos = close + P_CLOSE.length;
  }
  return args;
}
