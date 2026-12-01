// Split <think>…</think> reasoning from content (0.9.0 F2, IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON).
// Reasoning never reaches content however long it runs: it is released AS reasoning as it arrives (the caller sends
// it as reasoning_content, or drops it), so nothing piles up and no size cap is needed. Only a partial "</think>"
// suffix (at most 7 chars) is ever held back.
const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

export interface ThinkParts {
  reasoning: string;
  content: string;
}

export interface ThinkSplitter {
  /** Feed one raw token; returns what is now known to be reasoning and content. */
  feed(token: string): ThinkParts;
  /** The stream ended: release what is held. A stream that ends inside reasoning has no content. */
  end(): ThinkParts;
}

/** Length of the longest suffix of `buf` that is a proper prefix of `tag` (also used by the tool parser). */
export function partialSuffix(buf: string, tag: string): number {
  for (let len = Math.min(tag.length - 1, buf.length); len > 0; len--) {
    if (buf.endsWith(tag.slice(0, len))) return len;
  }
  return 0;
}

export function createThinkSplitter(): ThinkSplitter {
  let state: 'start' | 'reasoning' | 'content' = 'start';
  let buf = '';

  const reasoningStep = (): ThinkParts => {
    const idx = buf.indexOf(THINK_CLOSE);
    if (idx >= 0) {
      const parts = { reasoning: buf.slice(0, idx), content: buf.slice(idx + THINK_CLOSE.length) };
      state = 'content'; buf = '';
      return parts;
    }
    const keep = partialSuffix(buf, THINK_CLOSE);
    const reasoning = buf.slice(0, buf.length - keep);
    buf = buf.slice(buf.length - keep);
    return { reasoning, content: '' };
  };

  return {
    feed(token: string): ThinkParts {
      if (state === 'content') return { reasoning: '', content: token };
      buf += token;
      if (state === 'reasoning') return reasoningStep();
      // start: wait only while the text so far could still be "<think>" (leading whitespace aside).
      const trimmed = buf.trimStart();
      if (trimmed.startsWith(THINK_OPEN)) {
        state = 'reasoning'; buf = trimmed.slice(THINK_OPEN.length);
        return reasoningStep();
      }
      if (THINK_OPEN.startsWith(trimmed)) return { reasoning: '', content: '' };
      state = 'content';
      const content = buf; buf = '';
      return { reasoning: '', content };
    },
    end(): ThinkParts {
      const held = buf; buf = '';
      if (state === 'reasoning') return { reasoning: held, content: '' };
      return { reasoning: '', content: held };
    },
  };
}

/**
 * Whole-text form for non-streaming replies. A reply that opens with <think> is reasoning up to </think> (all of it
 * when the reply was cut before the close). A reply without the opening tag but with a </think> (a host that prefills
 * the tag) is split at the first close, as before 0.9.0.
 */
export function splitThink(text: string): ThinkParts {
  const s = createThinkSplitter();
  const a = s.feed(text);
  const b = s.end();
  const reasoning = a.reasoning + b.reasoning;
  const content = a.content + b.content;
  if (reasoning) return { reasoning, content };
  const idx = content.indexOf(THINK_CLOSE);
  return idx >= 0 ? { reasoning: content.slice(0, idx), content: content.slice(idx + THINK_CLOSE.length) } : { reasoning: '', content };
}
