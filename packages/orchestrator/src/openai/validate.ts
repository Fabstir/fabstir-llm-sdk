// Request shapes checked before any work (0.9.2 review): a malformed body answers 400 invalid_request_error, instead of
// throwing somewhere inside the conversion as a 500 (or, before the route wrapper, ending the process).

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isFunctionTool(t: Record<string, any>): boolean {
  return t.type === 'function' || isObj(t.function);
}

/**
 * A tool list in either shape. Every function tool needs a string name; other tool types (Responses built-ins such as
 * web_search_preview, chat custom tools) are allowed and skipped, as the daemon cannot run them. Null when valid.
 */
export function toolsProblem(tools: unknown): string | null {
  if (tools === undefined || tools === null) return null;
  if (!Array.isArray(tools)) return 'tools must be an array';
  for (const [i, t] of tools.entries()) {
    if (!isObj(t)) return `tools[${i}] must be an object`;
    if (!isFunctionTool(t)) continue;
    const name = isObj(t.function) ? t.function.name : t.name;
    if (typeof name !== 'string' || !name) return `tools[${i}] must have a string name`;
  }
  return null;
}

/** The function tools of a (valid) tool list, or undefined when there are none. */
export function functionTools<T>(tools: T[] | undefined | null): T[] | undefined {
  const list = (tools ?? []).filter((t: any) => isObj(t) && isFunctionTool(t));
  return list.length > 0 ? list : undefined;
}

/** web_search_options, when present, is an object (0.9.3 F7). Null when valid, else the reason. */
export function webSearchOptionsProblem(v: unknown): string | null {
  return v === undefined || v === null || isObj(v) ? null : 'web_search_options must be an object';
}

/** A request asking for web search in a storage region: refused before any work (0.9.3 F6). Null when allowed. */
export function regionSearchProblem(asksSearch: boolean, storageRegion: string | undefined): string | null {
  return asksSearch && storageRegion !== undefined && storageRegion !== 'global'
    ? `web search is not available in storage region "${storageRegion}" (it would send prompt text outside the region)`
    : null;
}

/** The largest seed that reproduces on the node (32 bits; 4294967295 means "random"), as sdk-core's MAX_PROMPT_SEED. */
const MAX_SEED = 4294967294;

/** seed, when given, is a whole number 0..4294967294, as sdk-core accepts it (0.9.4). Null when valid. */
export function seedProblem(seed: unknown): string | null {
  return seed === undefined || seed === null || (Number.isInteger(seed) && (seed as number) >= 0 && (seed as number) <= MAX_SEED)
    ? null : `seed must be a whole number from 0 to ${MAX_SEED}`;
}

/** model, when given, is a string. Null when valid, else the reason. */
export function modelProblem(model: unknown): string | null {
  return model === undefined || model === null || typeof model === 'string' ? null : 'model must be a string';
}

/** Output limits are whole numbers ≥ 1; temperature a number in 0..2. Null when valid, else the reason. */
export function samplingProblem(body: Record<string, any>): string | null {
  for (const k of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    const v = body[k];
    if (v !== undefined && v !== null && !(Number.isInteger(v) && v >= 1)) return `${k} must be a whole number ≥ 1`;
  }
  const t = body.temperature;
  if (t !== undefined && t !== null && !(typeof t === 'number' && t >= 0 && t <= 2)) return 'temperature must be a number from 0 to 2';
  return null;
}

/** The most images one request may carry (0.9.2 review): each URL is fetched and held in memory. */
export const MAX_IMAGES_PER_REQUEST = 10;
/** The most inline (data: URL) image bytes kept for one request, all together; the converter's own 20 MB limit. */
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
/** What stands in a dropped image's place, so the model knows one was there (0.10.3 M1). */
export const DROPPED_IMAGE_NOTE = "[An image was left out here: this request had more images than the daemon takes.]";

/** The decoded size of a data: URL's payload, without decoding it; 0 for any other URL (its size is known only once fetched). */
function inlineBytes(url: string): number {
  if (!url.startsWith('data:')) return 0;
  const comma = url.indexOf(',');
  if (comma < 0 || !url.slice(0, comma).includes(';base64')) return Math.max(0, url.length - comma - 1);
  const b64 = url.slice(comma + 1);
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

/**
 * 0.10.3 M1: keep the NEWEST images that fit the daemon's limits (10 per request, 20 MB of inline images) and drop the
 * oldest, each replaced by a text note, instead of refusing the request. Agents send the whole conversation every turn,
 * so the oldest images are the ones the model needs least. Returns the caller's array itself when nothing is dropped,
 * else a copy (the caller's messages are not changed). Malformed messages are returned as they are, for
 * messagesProblem to refuse. Images fetched from a URL count toward the 10; their bytes are checked when fetched.
 */
export function dropOldestImages<T>(messages: T): { messages: T; dropped: number } {
  if (!Array.isArray(messages)) return { messages, dropped: 0 };
  const images: Array<{ i: number; j: number; bytes: number }> = [];
  for (const [i, m] of messages.entries()) {
    if (!isObj(m) || !Array.isArray(m.content)) continue;
    for (const [j, part] of m.content.entries()) {
      if (!isObj(part) || part.image_url === undefined) continue;
      if (!isObj(part.image_url) || typeof part.image_url.url !== 'string') return { messages, dropped: 0 };
      images.push({ i, j, bytes: inlineBytes(part.image_url.url) });
    }
  }
  const drop = new Set<string>();
  let kept = 0;
  let bytes = 0;
  for (let k = images.length - 1; k >= 0; k--) {   // newest first
    const img = images[k];
    if (kept < MAX_IMAGES_PER_REQUEST && bytes + img.bytes <= MAX_INLINE_IMAGE_BYTES) { kept++; bytes += img.bytes; }
    else drop.add(`${img.i}:${img.j}`);
  }
  if (drop.size === 0) return { messages, dropped: 0 };
  const copy = messages.map((m: any, i: number) => (Array.isArray(m?.content) && m.content.some((_: unknown, j: number) => drop.has(`${i}:${j}`))
    ? { ...m, content: m.content.map((p: any, j: number) => (drop.has(`${i}:${j}`) ? { type: 'text', text: DROPPED_IMAGE_NOTE } : p)) }
    : m));
  return { messages: copy as T, dropped: drop.size };
}

/** /v1/chat/completions messages. Null when valid, else the reason. */

export function messagesProblem(messages: unknown): string | null {
  if (!Array.isArray(messages)) return 'messages must be an array';
  let images = 0;
  for (const [i, m] of messages.entries()) {
    if (!isObj(m) || typeof m.role !== 'string') return `messages[${i}] must be an object with a string role`;
    const c = m.content;
    if (c !== undefined && c !== null && typeof c !== 'string' && !Array.isArray(c)) return `messages[${i}].content must be a string, an array or null`;
    if (Array.isArray(c)) {
      for (const [j, part] of c.entries()) {
        if (!isObj(part)) return `messages[${i}].content[${j}] must be an object`;
        if (part.type === 'text' && typeof part.text !== 'string') return `messages[${i}].content[${j}].text must be a string`;
        if (part.image_url !== undefined && (!isObj(part.image_url) || typeof part.image_url.url !== 'string')) {
          return `messages[${i}].content[${j}].image_url.url must be a string`;
        }
        if (part.image_url !== undefined && ++images > MAX_IMAGES_PER_REQUEST) return `at most ${MAX_IMAGES_PER_REQUEST} images per request`;
      }
    }
    // Function calls need a function name; other kinds (custom) are allowed and not replayed (0.9.2).
    if (m.tool_calls !== undefined && m.tool_calls !== null && (!Array.isArray(m.tool_calls)
      || m.tool_calls.some((tc: any) => !isObj(tc) || ((tc.type === 'function' || tc.function !== undefined) && (!isObj(tc.function) || typeof tc.function.name !== 'string'))))) {
      return `messages[${i}].tool_calls must be an array of calls; a function call needs {function: {name, arguments}}`;
    }
  }
  return null;
}

/** /v1/responses input: a string, or an array of objects. Null when valid, else the reason. */
export function inputProblem(input: unknown): string | null {
  if (typeof input === 'string') return null;
  if (!Array.isArray(input)) return 'input must be a string or an array';
  for (const [i, item] of input.entries()) {
    if (!isObj(item)) return `input[${i}] must be an object`;
    if (Array.isArray(item.content) && item.content.some((p: unknown) => !isObj(p))) return `input[${i}].content parts must be objects`;
  }
  return null;
}

/** /v1/images/generations n: a whole number 1..10 (each image is a paid job). Null when valid, else the reason. */
export function imageCountProblem(n: unknown): string | null {
  if (n === undefined || n === null) return null;
  return Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 10 ? null : 'n must be a whole number from 1 to 10';
}
