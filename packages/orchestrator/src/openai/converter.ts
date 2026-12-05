// messages → ChatML + tool/image prompt rendering
// (ported from @fabstir/openai-bridge openai-converter.ts, Constraint 9)
import type { OpenAIChatMessage, OpenAITool, OpenAIContentPart, ImageAttachment } from './types';
import { RequestError } from './errors';

const MEDIA_TYPE_MAP: Record<string, ImageAttachment['format']> = {
  'image/png': 'png', 'image/jpeg': 'jpeg', 'image/gif': 'gif', 'image/webp': 'webp',
};

const IMAGE_FETCH_TIMEOUT_MS = 15_000;
/**
 * The most image bytes one request may carry, all its images together (0.9.2 review): each is held in memory twice
 * (bytes, then base64) for as long as the request waits and runs.
 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** A request's remaining image bytes, shared by its fetches (which run in parallel). */
interface ImageBudget { remaining: number }

function imagesTooLarge(): RequestError {
  return new RequestError('The images in this request come to more than 20 MB, the most the daemon accepts');
}

function spend(budget: ImageBudget, bytes: number): void {
  budget.remaining -= bytes;
  if (budget.remaining < 0) throw imagesTooLarge();
}

/**
 * An image URL's bytes as base64, or null when it cannot be fetched (as before 0.9.2). Bounded in time (15 s) and in
 * size (20 MB, by the declared length or by counting while reading): an oversize image is a RequestError (400).
 */
async function fetchImageAsBase64(url: string, budget: ImageBudget): Promise<ImageAttachment | null> {
  let res: Response;
  try {
    res = await globalThis.fetch(url, { signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS) });
  } catch { return null; }
  if (!res.ok) return null;
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > budget.remaining) {
    await res.body?.cancel().catch(() => undefined);
    throw imagesTooLarge();
  }
  const ct = res.headers.get('content-type') || '';
  const format = MEDIA_TYPE_MAP[ct] || 'png';
  const chunks: Uint8Array[] = [];
  try {
    const reader = res.body?.getReader();
    if (!reader) return null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (budget.remaining - value.byteLength < 0) {
        await reader.cancel().catch(() => undefined);
        throw imagesTooLarge();
      }
      spend(budget, value.byteLength);
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof RequestError) throw err;
    return null;
  }
  return { data: Buffer.concat(chunks).toString('base64'), format };
}

async function extractContent(content: string | OpenAIContentPart[] | null, budget: ImageBudget = { remaining: MAX_IMAGE_BYTES }): Promise<{ text: string; images: ImageAttachment[] }> {
  if (content === null) return { text: '', images: [] };
  if (typeof content === 'string') return { text: content, images: [] };

  const parts: string[] = [];
  // One slot per image part, in part order: a fetched image keeps its place however long its fetch takes (0.10.0 O3:
  // a host that keeps context reuses an image only where it was before, with the same bytes)
  const slots: Array<ImageAttachment | null> = [];
  const fetches: Promise<void>[] = [];
  for (const part of content) {
    if (part.type === 'text' && part.text) {
      parts.push(part.text);
    } else if (part.type === 'image_url' && part.image_url) {
      const url = part.image_url.url;
      const match = url.match(/^data:(image\/\w+);base64,(.+)$/);
      if (match) {
        const format = MEDIA_TYPE_MAP[match[1]] || 'png';
        spend(budget, Math.floor(match[2].length * 3 / 4)); // inline images count against the same budget
        slots.push({ data: match[2], format });
      } else if (url.startsWith('http://') || url.startsWith('https://')) {
        const at = slots.push(null) - 1;
        fetches.push(fetchImageAsBase64(url, budget).then(img => { slots[at] = img; }));
      }
    }
  }
  if (fetches.length > 0) await Promise.all(fetches);
  return { text: parts.join(''), images: slots.filter((i): i is ImageAttachment => i !== null) };
}

/** The call format the model is told to use (0.9.2 T2): JSON (the default), or the Qwen function form. */
export type ToolFormat = 'json' | 'function';

/** FABSTIR_TOOL_FORMAT: `auto` (the default since 0.9.3), or a format forced for every model. */
export type ToolFormatSetting = 'auto' | ToolFormat;

/** FABSTIR_TOOL_FORMAT: unset or empty → auto; auto | json | function; anything else refused (no fallback). */
export function parseToolFormat(value: string | undefined): ToolFormatSetting {
  if (value === undefined || value === '' || value === 'auto') return 'auto';
  if (value === 'json' || value === 'function') return value;
  throw new Error(`FABSTIR_TOOL_FORMAT must be "auto", "json" or "function", got "${value}"`);
}

/**
 * The format for a request's model (0.9.3 F1). `auto`: the function form for Qwen3.8 models, whose template it is
 * (read from the GGUF; tested live by the node developer, where JSON broke after the first file write), else JSON.
 */
export function toolFormatFor(setting: ToolFormatSetting | undefined, model: string): ToolFormat {
  if (setting === 'json' || setting === 'function') return setting;
  return /qwen3\.8/i.test(model) ? 'function' : 'json';
}

/** The model's earlier reasoning as the template renders it at the start of its turn; '' when there is none (0.9.3 F2). */
function thinkBlock(msg: any): string {
  const r = typeof msg?.reasoning_content === 'string' ? msg.reasoning_content : typeof msg?.reasoning === 'string' ? msg.reasoning : '';
  return r.trim() ? `<think>\n${r.trim()}\n</think>\n\n` : '';
}

/**
 * JSON as the chat template's `tojson` writes it (Python json.dumps defaults: ", " and ": " separators, keys in order),
 * so the model sees its tools and arguments exactly as in training (0.9.2 review).
 */
export function templateJson(v: any): string {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : templateJson(x))).join(', ')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `${JSON.stringify(k)}: ${templateJson(x)}`).join(', ')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** A tool in chat completions' shape, whichever shape it came in (Responses' tools are flat). */
function asChatTool(t: any): { type: 'function'; function: { name: string; description?: string; parameters?: any } } {
  if (t?.function) return { type: 'function', function: t.function };
  const fn: any = { name: t?.name };
  if (t?.description !== undefined) fn.description = t.description;
  if (t?.parameters !== undefined) fn.parameters = t.parameters;
  return { type: 'function', function: fn };
}

const JSON_INSTRUCTION = [
  'IMPORTANT: To perform actions, you MUST output a <tool_call> tag containing a single JSON object.',
  'Format: <tool_call>{"name": "ToolName", "arguments": {"param": "value"}}</tool_call>',
  'Example: <tool_call>{"name": "Bash", "arguments": {"command": "npm install"}}</tool_call>',
].join('\n');

// The Qwen3.5+ template's own words (read from the Qwen3.8 GGUF's tokenizer.chat_template).
const FUNCTION_INSTRUCTION = 'If you choose to call a function ONLY reply in the following format with NO suffix:\n\n<tool_call>\n<function=example_function_name>\n<parameter=example_parameter_1>\nvalue_1\n</parameter>\n<parameter=example_parameter_2>\nThis is the value for the second parameter\nthat can span\nmultiple lines\n</parameter>\n</function>\n</tool_call>\n\n<IMPORTANT>\nReminder:\n- Function calls MUST follow the specified format: an inner <function=...></function> block must be nested within <tool_call></tool_call> XML tags\n- Required parameters MUST be specified\n- You may provide optional reasoning for your function call in natural language BEFORE the function call, but NOT after\n- If there is no function call available, answer the question like normal with your current knowledge and do not tell the user about function calls\n</IMPORTANT>';

/**
 * The system block for a request's tools (0.9.2 T1/T2): every tool's full JSON function object, one per line, inside
 * <tools>, as the Qwen and Hermes templates list them, then the instruction for the chosen call format.
 */
export function toolsSystemBlock(tools: readonly any[], format: ToolFormat = 'json'): string {
  const listed = tools.map((t) => templateJson(asChatTool(t))).join('\n');
  return `# Tools\n\nYou have access to the following functions:\n\n<tools>\n${listed}\n</tools>\n\n${format === 'function' ? FUNCTION_INSTRUCTION : JSON_INSTRUCTION}`;
}

/** An earlier tool call replayed in the instructed format (0.9.2 T3). `args` is the JSON arguments string or object. */
export function renderToolCall(name: string, args: string | Record<string, any> | undefined, format: ToolFormat = 'json'): string {
  if (format === 'json') {
    // Arguments that are not valid JSON are replayed as {}, never as broken JSON (0.9.2 review; as Responses does).
    let json = '{}';
    if (typeof args === 'string') { try { JSON.parse(args); json = args; } catch { json = '{}'; } }
    else if (args && typeof args === 'object') json = JSON.stringify(args);
    return `<tool_call>{"name":${JSON.stringify(name)},"arguments":${json}}</tool_call>`;
  }
  let obj: Record<string, any> = {};
  if (typeof args === 'string') { try { obj = args ? JSON.parse(args) : {}; } catch { obj = {}; } }
  else if (args && typeof args === 'object') obj = args;
  // As the template renders it: string values raw, every other value as JSON.
  const params = Object.entries(obj)
    .map(([k, v]) => `<parameter=${k}>\n${typeof v === 'string' ? v : templateJson(v)}\n</parameter>\n`).join('');
  return `<tool_call>\n<function=${name}>\n${params}</function>\n</tool_call>`;
}

export async function convertOpenAIMessages(
  messages: OpenAIChatMessage[],
  tools?: OpenAITool[],
  format: ToolFormat = 'json',
): Promise<{ prompt: string; images: ImageAttachment[]; imageMessages: number[] }> {
  const allImages: ImageAttachment[] = [];
  const imageMessages: number[] = [];   // for each image, the index of its input message (0.10.0 O3)
  const budget: ImageBudget = { remaining: MAX_IMAGE_BYTES }; // one budget for all of the request's images (0.9.2)
  let prompt = '';

  // Separate system messages and build system block
  const systemParts: string[] = [];
  const nonSystemMessages: OpenAIChatMessage[] = [];
  const inputIndex = new Map<OpenAIChatMessage, number>(messages.map((m, i) => [m, i]));
  for (const msg of messages) {
    if (msg.role === 'system') {
      // Text parts are kept (they were dropped before 0.9.2).
      const content = typeof msg.content === 'string' ? msg.content : (await extractContent(msg.content, budget)).text;
      systemParts.push(content);
    } else {
      nonSystemMessages.push(msg);
    }
  }
  // The tools block follows the client's system text (Hermes), or precedes it in the function format (Qwen template).
  if (tools && tools.length > 0) {
    if (format === 'function') systemParts.unshift(toolsSystemBlock(tools, format));
    else systemParts.push(toolsSystemBlock(tools, format));
  }
  if (systemParts.length > 0) {
    prompt += `<|im_start|>system\n${systemParts.join('\n\n')}\n<|im_end|>\n`;
  }

  for (const msg of nonSystemMessages) {
    if (msg.role === 'tool') {
      const text = typeof msg.content === 'string' ? msg.content : (await extractContent(msg.content, budget)).text;
      prompt += `<|im_start|>observation\n${text}\n<|im_end|>\n`;
      continue;
    }

    const { text, images } = await extractContent(msg.content, budget);
    allImages.push(...images);
    imageMessages.push(...images.map(() => inputIndex.get(msg)!));

    // Only function calls are replayed: other kinds (e.g. custom) have no function to name (0.9.2).
    const calls = (msg.tool_calls ?? []).filter((tc: any) => typeof tc?.function?.name === 'string');
    const think = msg.role === 'assistant' ? thinkBlock(msg) : '';
    if (msg.role === 'assistant' && calls.length) {
      // Replay prior tool calls in the format we instruct (0.9.2 T3), after the turn's reasoning (0.9.3 F2).
      if (format === 'json') {
        const toolText = calls.map(tc => renderToolCall(tc.function.name, tc.function.arguments, 'json')).join('');
        prompt += `<|im_start|>assistant\n${think}${text}${toolText}\n<|im_end|>\n`;
      } else {
        const toolText = calls.map(tc => renderToolCall(tc.function.name, tc.function.arguments, 'function')).join('\n');
        const said = text.trim(); // the template trims the content first
        prompt += `<|im_start|>assistant\n${think}${said ? `${said}\n\n` : ''}${toolText}\n<|im_end|>\n`;
      }
    } else if (text || think) {
      prompt += `<|im_start|>${msg.role}\n${think}${text}\n<|im_end|>\n`;
    }
  }

  prompt += '<|im_start|>assistant\n';
  return { prompt, images: allImages, imageMessages };
}

export function estimateInputTokens(prompt: string): number {
  return Math.ceil(prompt.length / 4);
}
