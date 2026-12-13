// Copyright (c) 2026 Fabstir
// SPDX-License-Identifier: BUSL-1.1
//
// OpenCode plugin: a compaction's summary written by the Platformless AI host
// (plan CS1, D2 and D2a). OpenCode calls its session hook `compaction` before it
// builds its own compaction request; when the hook leaves `event.result`,
// OpenCode stores `result.summary` as the checkpoint and asks no model.
//
// This plugin posts the conversation to the daemon's route
// `POST <baseURL>/conversation/summary` and sets the result only from a whole
// summary. On anything else it sets nothing, and OpenCode compacts by its own
// route exactly as it does without the plugin. It never throws: a throw would
// end the user's turn with an error.
//
// Options (the plugin's entry in opencode.json):
//   baseURL     the daemon's base URL, as the provider has it (required)
//   providerID  the provider whose sessions this serves (required)
//   timeoutMs   the most it waits for one summary; 300000 when not usable
//   logFile     a file for one line per call: time, outcome, counts. No content.
//
// Nothing here but what OpenCode's runtime has built in: fetch,
// AbortController, timers, node:fs. No dependency.

import fs from "node:fs";

export const DEFAULT_TIMEOUT_MS = 300_000;
export const PAUSE_MS = 15 * 60 * 1000;
// The largest delay a timer takes; above it a timer fires at once.
const MAX_TIMER_MS = 2 ** 31 - 1;
// Shared by every loaded copy of this plugin (two config files may name it).
export const PAUSE_KEY = "__fabstirConversationSummaryPausedUntil";

/** The time limit from the options: `timeoutMs` when it is a usable number of milliseconds. */
export function timeoutFrom(options) {
  const t = options?.timeoutMs;
  if (typeof t === "number" && Number.isFinite(t) && t > 0 && t <= MAX_TIMER_MS) return t;
  return DEFAULT_TIMEOUT_MS;
}

// OpenCode's live messages are instances of its own (minified) classes, not
// plain objects (seen in OpenCode 2.4.3 at CS1.3a; the JSON fixtures cannot
// show it): a message, a part or a result need only be an object.
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// A call's `input` must be a plain JSON object: it is sent as the call's arguments.
const isPlainObject = (v) => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const nonEmptyString = (v) => typeof v === "string" && v.length > 0;

/**
 * OpenCode's hook messages as OpenAI chat messages (plan D2a), or `null` for
 * anything it does not know or the host would refuse. Never a guess.
 */
export function convert(messages) {
  if (!Array.isArray(messages)) return null;
  const out = [];
  const callIds = new Set();
  const answered = new Set();
  for (const m of messages) {
    if (!isObject(m) || !Array.isArray(m.content)) return null;
    if (m.role === "user") {
      const lines = [];
      for (const p of m.content) {
        if (!isObject(p)) return null;
        if (p.type === "text" && typeof p.text === "string") lines.push(p.text);
        else if (p.type === "media")
          lines.push(
            nonEmptyString(p.filename)
              ? `[image or file attached here: ${p.filename}]`
              : "[image or file attached here]",
          );
        else return null;
      }
      out.push({ role: "user", content: lines.join("\n") });
    } else if (m.role === "assistant") {
      const texts = [];
      const calls = [];
      for (const p of m.content) {
        if (!isObject(p)) return null;
        if (p.type === "text" && typeof p.text === "string") texts.push(p.text);
        else if (p.type === "reasoning") continue;
        else if (p.type === "tool-call") {
          if (!nonEmptyString(p.id) || !nonEmptyString(p.name) || !isPlainObject(p.input)) return null;
          if (callIds.has(p.id)) return null;
          callIds.add(p.id);
          calls.push({
            id: p.id,
            type: "function",
            function: { name: p.name, arguments: JSON.stringify(p.input) },
          });
        } else return null;
      }
      const message = { role: "assistant", content: texts.length ? texts.join("\n") : null };
      if (calls.length) message.tool_calls = calls;
      out.push(message);
    } else if (m.role === "tool") {
      for (const p of m.content) {
        if (!isObject(p) || p.type !== "tool-result") return null;
        if (!nonEmptyString(p.id) || !callIds.has(p.id) || answered.has(p.id)) return null;
        answered.add(p.id);
        const content = resultText(p.result);
        if (content === null) return null;
        out.push({ role: "tool", tool_call_id: p.id, content });
      }
    } else return null;
  }
  return out;
}

function resultText(result) {
  if (!isObject(result) || result.value === undefined) return null;
  if (result.type === "content") {
    if (!Array.isArray(result.value)) return null;
    const lines = [];
    for (const q of result.value) {
      if (!isObject(q)) return null;
      if (q.type === "text" && typeof q.text === "string") lines.push(q.text);
      else if (q.type === "file") lines.push(nonEmptyString(q.mime) ? `[file: ${q.mime}]` : "[file]");
      else return null;
    }
    return lines.join("\n");
  }
  return typeof result.value === "string" ? result.value : JSON.stringify(result.value);
}

/**
 * A summary that stopped at the token limit, cut back to its last complete
 * line or sentence, as the host cuts its own (HC1's clean_summary). `null` when
 * nothing is left. One difference from HC1: a cut text with no complete line
 * and no complete sentence at all is not kept whole; nothing of it is complete.
 */
export function trimCut(raw) {
  let text = raw.trim();
  if (!/[.!?]$/.test(text)) {
    const line = text.lastIndexOf("\n");
    let sentence = -1;
    for (const m of text.matchAll(/[.!?]/g)) sentence = m.index + 1;
    if (sentence >= text.length) sentence = -1;
    const cut = Math.max(line, sentence);
    text = cut >= 0 ? text.slice(0, cut).trim() : "";
  }
  return text.length ? text : null;
}

const wholeCount = (n) => Number.isInteger(n) && n >= 0;

/** The `result` for OpenCode from a 200 body, or `null` when it is not a whole summary. */
export function resultFrom(bodyText) {
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (!isPlainObject(body) || typeof body.summary !== "string") return null;
  let summary;
  if (body.finish_reason === "stop") summary = body.summary.trim();
  else if (body.finish_reason === "length") summary = trimCut(body.summary);
  else return null;
  if (!summary) return null;
  const result = { summary };
  const u = body.usage;
  if (isPlainObject(u) && wholeCount(u.prompt_tokens) && wholeCount(u.completion_tokens)) {
    result.tokens = {
      input: u.prompt_tokens,
      output: u.completion_tokens,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    };
  }
  return result;
}

const pausedUntil = () => {
  const t = globalThis[PAUSE_KEY];
  return typeof t === "number" ? t : 0;
};
const startPause = () => {
  globalThis[PAUSE_KEY] = Date.now() + PAUSE_MS;
};

function writeLog(file, outcome, messages, ms) {
  if (!nonEmptyString(file)) return;
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} ${outcome} messages=${messages} ms=${ms}\n`);
  } catch {
    // a line that cannot be written is skipped
  }
}

/** The hook's function for these options (exported for the tests). */
export function makeHook(options) {
  const base = String(options.baseURL).replace(/\/+$/, "");
  const url = `${base}/conversation/summary`;
  const limit = timeoutFrom(options);
  const logFile = options.logFile;

  return async function compaction(event) {
    const started = Date.now();
    let outcome = "failed";
    let count = 0;
    try {
      count = Array.isArray(event?.messages) ? event.messages.length : 0;
      if (event?.result !== undefined && event?.result !== null) {
        outcome = "already-set";
        return;
      }
      if (Date.now() < pausedUntil()) {
        outcome = "paused";
        return;
      }
      const messages = convert(event?.messages);
      const model = event?.model?.id;
      if (messages === null || !nonEmptyString(model)) {
        outcome = "unknown-shape";
        return;
      }
      // Built before the request, so a local failure here starts no pause.
      const body = JSON.stringify({ model, messages });
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, limit);
      let status;
      let bodyText;
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: controller.signal,
          // Nowhere but the daemon's base URL: a redirect is a failure.
          redirect: "error",
        });
        status = response.status;
        // The abort covers the reading of the body too.
        bodyText = await response.text();
      } catch {
        outcome = timedOut ? "timeout" : "failed";
        startPause();
        return;
      } finally {
        clearTimeout(timer);
      }
      if (status === 200) {
        const result = resultFrom(bodyText);
        if (result === null) {
          outcome = "bad-answer";
          return;
        }
        event.result = result;
        outcome = "used";
        return;
      }
      if (status === 501 || status === 404) {
        outcome = "unavailable";
        return;
      }
      if (status >= 500) {
        outcome = "failed";
        startPause();
        return;
      }
      outcome = "refused";
    } catch {
      outcome = "failed";
    } finally {
      writeLog(logFile, outcome, count, Date.now() - started);
    }
  };
}

export default {
  id: "fabstir-host-summary",
  setup(ctx) {
    try {
      const options = ctx?.options;
      if (!nonEmptyString(options?.baseURL) || !nonEmptyString(options?.providerID)) return;
      ctx.session.hook("compaction", makeHook(options), { providerID: options.providerID });
    } catch {
      // never throw into OpenCode
    }
  },
};
