// An OpenAI chat request → the messages request of the tool-calling wire contract v1 (node 8.71.0; 0.10.0,
// docs/development/IMPLEMENTATION-TOOL-CALLING-V1.md O2, O3). Used only for a session whose host says
// capabilities.toolCalling true: the host renders the conversation with its model's own chat template, so nothing here
// chooses a tool-call format. No I/O: images arrive resolved, with the index of the input message each came from.
import type { ToolCallingRequest, ToolCallingMessage, ToolCallingImage, ToolDefinition } from '@fabstir/sdk-core';
import type { OpenAIChatMessage, OpenAIContentPart, ImageAttachment } from './types';

export interface ToolCallingInputs {
  images: ImageAttachment[];
  /** For each image, the index in the INPUT messages of the message it came from (convertOpenAIMessages). */
  imageMessages: number[];
  tools?: ToolDefinition[];
  toolChoice?: unknown;
  parallelToolCalls?: unknown;
  /** The client asked for web search: not on this path (contract rule 7: an agent's client searches itself). */
  webSearch?: boolean;
  /** A summary request (contract 3a; 0.10.4 CS1): the conversation may end with any role. */
  anyLast?: boolean;
}

type Text = string | Array<{ type: 'text'; text: string }>;

/** Content as the contract takes it: a string, or text parts (the host joins them with a newline). */
function textOf(content: string | OpenAIContentPart[] | null | undefined): Text {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = content.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => ({ type: 'text' as const, text: p.text as string }));
  return parts;
}

const plain = (t: Text): string => (typeof t === 'string' ? t : t.map((p) => p.text).join('\n'));

/**
 * A call's arguments as the contract takes them: a string holding a JSON object. What a client sends back that is not
 * one (a model's broken JSON from an earlier turn) becomes {}, as the ChatML path replays it; refusing would refuse
 * every later turn of that conversation (review round 1 B4).
 */
function objectArguments(args: unknown): string {
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) return JSON.stringify(args);
  if (typeof args === 'string') {
    try { const v = JSON.parse(args); if (v !== null && typeof v === 'object' && !Array.isArray(v)) return args; } catch { /* below */ }
  }
  return '{}';
}

/** `{ request }`, or `{ problem }` (a 400) when the conversation cannot go to the host as it is. */
export function toToolCallingRequest(input: OpenAIChatMessage[], inputs: ToolCallingInputs): { request?: ToolCallingRequest; problem?: string } {
  if (inputs.webSearch) return { problem: 'web search is not available with tool calling on this host: the agent\'s own tools search' };
  const system: string[] = [];
  const messages: ToolCallingMessage[] = [];
  const indexOf = new Map<number, number>();   // input index → contract index, for user messages (images)
  for (const [i, m] of input.entries()) {
    const role = m.role as string;
    if (role === 'system' || role === 'developer') {
      const t = plain(textOf(m.content));
      if (t) system.push(t);
    } else if (role === 'user') {
      indexOf.set(i, messages.length);
      messages.push({ role: 'user', content: textOf(m.content) });
    } else if (role === 'assistant') {
      const reasoning = typeof m.reasoning_content === 'string' && m.reasoning_content ? m.reasoning_content
        : typeof m.reasoning === 'string' && m.reasoning ? m.reasoning : undefined;
      // Function calls, with or without `type` (older clients leave it out; review round 1 B4)
      const calls = (m.tool_calls ?? []).filter((c: any) => (c?.type === undefined || c?.type === 'function') && typeof c?.function?.name === 'string')
        .map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.function.name, arguments: objectArguments(c.function.arguments) } }));
      messages.push({
        role: 'assistant',
        content: m.content === null || m.content === undefined ? null : textOf(m.content),
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(calls.length ? { tool_calls: calls } : {}),
      });
    } else if (role === 'tool') {
      if (typeof m.tool_call_id !== 'string' || !m.tool_call_id) return { problem: `messages[${i}]: a tool message needs its tool_call_id` };
      messages.push({ role: 'tool', tool_call_id: m.tool_call_id, content: textOf(m.content) });
    } else {
      return { problem: `messages[${i}]: role "${role}" is not one of system, developer, user, assistant, tool` };
    }
  }
  if (messages.length === 0) return { problem: 'the conversation has no user message' };
  const last = messages[messages.length - 1].role;
  if (!inputs.anyLast && last !== 'user' && last !== 'tool') {
    return { problem: 'the last message must be a user or tool message: a reply to continue (an assistant message last) is not supported with tool calling' };
  }
  if (system.length) messages.unshift({ role: 'system', content: system.join('\n\n') });
  const shift = system.length ? 1 : 0;

  // Images keep their user message (rule 5); one on another kind of message is left out (the host takes none there)
  const images: ToolCallingImage[] = [];
  inputs.images.forEach((img, k) => {
    const at = indexOf.get(inputs.imageMessages[k]);
    if (at !== undefined) images.push({ data: img.data, format: img.format, message: at + shift });
  });

  return {
    request: {
      messages,
      ...(inputs.tools && inputs.tools.length ? { tools: inputs.tools } : {}),
      ...(inputs.toolChoice === 'none' ? { toolChoice: 'none' as const } : {}),   // others: the host's auto (contract v1)
      ...(typeof inputs.parallelToolCalls === 'boolean' ? { parallelToolCalls: inputs.parallelToolCalls } : {}),
      ...(images.length ? { images } : {}),
    },
  };
}

/**
 * Responses API `input` (+ `instructions`) as chat messages, for toToolCallingRequest (0.10.0 O7). Message items keep
 * their role and text; function_call items become calls on an assistant message (consecutive ones on the same message);
 * function_call_output items become tool messages. Other items (reasoning) are not sent.
 */
export function responsesInputToMessages(input: unknown, instructions?: unknown): OpenAIChatMessage[] {
  const out: OpenAIChatMessage[] = [];
  if (typeof instructions === 'string' && instructions) out.push({ role: 'system', content: instructions });
  if (typeof input === 'string') { out.push({ role: 'user', content: input }); return out; }
  if (!Array.isArray(input)) return out;
  for (const item of input as any[]) {
    if (item?.type === 'function_call') {
      const call = { id: item.call_id, type: 'function' as const, function: { name: item.name, arguments: objectArguments(item.arguments) } };
      const prev = out[out.length - 1];
      if (prev?.role === 'assistant') prev.tool_calls = [...(prev.tool_calls ?? []), call];
      else out.push({ role: 'assistant', content: null, tool_calls: [call] });
    } else if (item?.type === 'function_call_output') {
      const output = typeof item.output === 'string' ? item.output : item.output == null ? '' : JSON.stringify(item.output);
      out.push({ role: 'tool', tool_call_id: item.call_id, content: output });
    } else if (item?.type === undefined || item?.type === 'message') {
      const text = typeof item?.content === 'string' ? item.content
        : Array.isArray(item?.content) ? item.content.filter((p: any) => ['input_text', 'text', 'output_text'].includes(p?.type)).map((p: any) => p.text).join('') : '';
      out.push({ role: item?.role || 'user', content: text } as OpenAIChatMessage);
    }
  }
  return out;
}
