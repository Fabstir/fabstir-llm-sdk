// CS1.3a (plan section 7): the plugin's unit tests, driven through a fake ctx
// (it captures the function given to session.hook) and a replaced fetch.
// Run: node --test test/
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import plugin, { PAUSE_KEY, PAUSE_MS, DEFAULT_TIMEOUT_MS, timeoutFrom } from "../index.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "..", "..", "fixtures");
const golden = path.join(here, "..", "golden");
const BASE = "http://127.0.0.1:8189/v1";
const realFetch = globalThis.fetch;
const realNow = Date.now;

function load(options) {
  const hooks = [];
  plugin.setup({
    options,
    session: { hook: (name, fn, filter) => hooks.push({ name, fn, filter }) },
  });
  return hooks;
}
const hookFor = (options = { baseURL: BASE, providerID: "fabstir" }) => {
  const hooks = load(options);
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].name, "compaction");
  assert.deepEqual(hooks[0].filter, { providerID: "fabstir" });
  return hooks[0].fn;
};
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(fixtures, name), "utf8"));
const ok = (body) => new Response(JSON.stringify(body), { status: 200 });
const goodBody = {
  summary: "The user asked for a review. Done: read two files.",
  finish_reason: "stop",
  usage: { prompt_tokens: 120, completion_tokens: 30 },
};
let seen;
const fakeFetch = (answer) => {
  seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined });
    return typeof answer === "function" ? answer(url, init) : answer.clone();
  };
};
const event = (messages, extra = {}) => ({
  sessionID: "ses_test",
  model: { id: "deep", providerID: "fabstir", variant: "default" },
  system: [],
  messages,
  options: { maxTokens: 3000 },
  tools: {},
  ...extra,
});
const call = (id, name = "shell", input = { command: "ls" }) => ({ type: "tool-call", id, name, input });
const result = (id, value = "out", name = "shell") => ({ type: "tool-result", id, name, result: { type: "text", value } });
const user = (text) => ({ role: "user", content: [{ type: "text", text }] });

beforeEach(() => {
  delete globalThis[PAUSE_KEY];
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  delete globalThis[PAUSE_KEY];
});

test("every_fixture_becomes_its_golden_body", async () => {
  const names = fs.readdirSync(fixtures).filter((f) => f.endsWith(".json")).sort();
  assert.equal(names.length, 7);
  for (const name of names) {
    fakeFetch(ok(goodBody));
    const e = fixture(name);
    await hookFor()(e);
    assert.equal(seen.length, 1, name);
    const want = JSON.parse(fs.readFileSync(path.join(golden, name), "utf8"));
    assert.deepEqual(seen[0].body, want, name);
    assert.equal(e.result.summary, goodBody.summary, name);
  }
  // And the node's copy is the same bytes (tests/cs1/plugin_bodies/).
  const nodeCopy = path.join(here, "..", "..", "..", "..", "tests", "cs1", "plugin_bodies");
  if (fs.existsSync(nodeCopy)) {
    for (const name of names) {
      assert.equal(
        fs.readFileSync(path.join(nodeCopy, name), "utf8"),
        fs.readFileSync(path.join(golden, name), "utf8"),
        `node copy of ${name}`,
      );
    }
  }
});

test("messages_that_are_class_instances_are_read", async () => {
  // OpenCode hands the hook instances of its own classes (seen in OpenCode
  // 2.4.3 at CS1.3a); the JSON fixtures are plain objects and cannot show it.
  class UserMessage {
    constructor(o) {
      Object.assign(this, o);
    }
  }
  class AssistantMessage extends UserMessage {}
  class ToolMessage extends UserMessage {}
  const plain = fixture("auto-five-tool-calls.json");
  const byRole = { user: UserMessage, assistant: AssistantMessage, tool: ToolMessage };
  const live = { ...plain, messages: plain.messages.map((m) => new byRole[m.role](m)) };
  fakeFetch(ok(goodBody));
  await hookFor()(live);
  assert.equal(seen.length, 1, "posted");
  const want = JSON.parse(fs.readFileSync(path.join(golden, "auto-five-tool-calls.json"), "utf8"));
  assert.deepEqual(seen[0].body, want);
  assert.equal(live.result.summary, goodBody.summary);
});

test("a_result_is_tied_by_its_id", async () => {
  fakeFetch(ok(goodBody));
  await hookFor()(
    event([
      user("go"),
      { role: "assistant", content: [call("A", "read"), call("B", "glob")] },
      { role: "tool", content: [result("B", "from B", "glob")] },
      { role: "tool", content: [result("A", "from A", "read")] },
    ]),
  );
  const tools = seen[0].body.messages.filter((m) => m.role === "tool");
  assert.deepEqual(
    tools.map((m) => [m.tool_call_id, m.content]),
    [
      ["B", "from B"],
      ["A", "from A"],
    ],
  );
});

test("image_bytes_are_never_sent", async () => {
  fakeFetch(ok(goodBody));
  const e = fixture("image-attached.json");
  const media = e.messages[0].content.find((p) => p.type === "media");
  const bytes = media.media.source.data;
  assert.ok(bytes.length > 20);
  await hookFor()(e);
  assert.ok(!seen[0].init.body.includes(bytes));
  assert.equal(seen[0].body.messages[0].content.split("\n")[1], "[image or file attached here: probe.png]");
  // No file name: the line without one.
  fakeFetch(ok(goodBody));
  const nameless = { type: "media", media: { source: { type: "base64", data: bytes, mediaType: "image/png" } } };
  await hookFor()(event([{ role: "user", content: [{ type: "text", text: "see" }, nameless] }]));
  assert.equal(seen[0].body.messages[0].content, "see\n[image or file attached here]");
  assert.ok(!seen[0].init.body.includes(bytes));
});

test("reasoning_is_left_out", async () => {
  fakeFetch(ok(goodBody));
  const e = fixture("reasoning.json");
  const thought = e.messages[1].content.find((p) => p.type === "reasoning").text;
  await hookFor()(e);
  assert.ok(!seen[0].init.body.includes(thought));
  // With text beside it: only the text is the content.
  fakeFetch(ok(goodBody));
  await hookFor()(
    event([
      user("q"),
      { role: "assistant", content: [{ type: "reasoning", text: "secret thought" }, { type: "text", text: "the answer" }] },
    ]),
  );
  assert.deepEqual(seen[0].body.messages[1], { role: "assistant", content: "the answer" });
});

test("what_it_does_not_know_gives_no_result", async () => {
  const cases = {
    "unknown role": [user("q"), { role: "developer", content: [{ type: "text", text: "x" }] }],
    "unknown part type": [{ role: "user", content: [{ type: "sticker", text: "x" }] }],
    "text part in a tool message": [
      user("q"),
      { role: "assistant", content: [call("A")] },
      { role: "tool", content: [{ type: "text", text: "x" }] },
    ],
    "input that is not an object": [user("q"), { role: "assistant", content: [call("A", "shell", "ls -la")] }],
    "input that is an array": [user("q"), { role: "assistant", content: [call("A", "shell", ["ls"])] }],
    "result with no earlier call": [user("q"), { role: "tool", content: [result("Z")] }],
    "id answered twice": [
      user("q"),
      { role: "assistant", content: [call("A")] },
      { role: "tool", content: [result("A")] },
      { role: "tool", content: [result("A")] },
    ],
    "call id used twice": [
      user("q"),
      { role: "assistant", content: [call("A")] },
      { role: "tool", content: [result("A")] },
      { role: "assistant", content: [call("A")] },
    ],
    "unknown part inside content": [
      user("q"),
      { role: "assistant", content: [call("A")] },
      {
        role: "tool",
        content: [{ type: "tool-result", id: "A", name: "shell", result: { type: "content", value: [{ type: "video" }] } }],
      },
    ],
    "result value missing": [
      user("q"),
      { role: "assistant", content: [call("A")] },
      { role: "tool", content: [{ type: "tool-result", id: "A", name: "shell", result: { type: "text" } }] },
    ],
  };
  for (const [label, messages] of Object.entries(cases)) {
    fakeFetch(ok(goodBody));
    const e = event(messages);
    await hookFor()(e);
    assert.equal(seen.length, 0, `${label}: nothing posted`);
    assert.equal(e.result, undefined, `${label}: no result`);
  }
});

test("only_a_good_answer_is_taken", async () => {
  const bad = {
    "a 400": new Response(JSON.stringify(goodBody), { status: 400 }),
    "a 501": new Response(JSON.stringify(goodBody), { status: 501 }),
    "a 201": new Response(JSON.stringify(goodBody), { status: 201 }),
    "an empty summary": ok({ ...goodBody, summary: "   \n " }),
    "a summary that is not a string": ok({ ...goodBody, summary: 42 }),
    "another finish_reason": ok({ ...goodBody, finish_reason: "tool_calls" }),
    "no finish_reason": ok({ summary: goodBody.summary }),
    "a body that is not JSON": new Response("summary: yes", { status: 200 }),
  };
  for (const [label, answer] of Object.entries(bad)) {
    fakeFetch(answer);
    const e = fixture("overflow.json");
    await hookFor()(e);
    assert.equal(seen.length, 1, label);
    assert.equal(e.result, undefined, label);
  }
  fakeFetch(ok(goodBody));
  const e = fixture("overflow.json");
  await hookFor()(e);
  assert.equal(e.result.summary, goodBody.summary);
});

test("a_summary_cut_at_the_limit_ends_on_a_whole_line_or_sentence", async () => {
  const cut = async (summary) => {
    fakeFetch(ok({ ...goodBody, summary, finish_reason: "length" }));
    const e = fixture("overflow.json");
    await hookFor()(e);
    return e.result?.summary;
  };
  assert.equal(await cut("First point. Second point is cut mid"), "First point.");
  assert.equal(await cut("- one\n- two\n- thr"), "- one\n- two");
  assert.equal(await cut("Whole sentence."), "Whole sentence.");
  assert.equal(await cut("nothing whole here"), undefined);
  assert.equal(await cut("   "), undefined);
  // `stop` is kept as written.
  fakeFetch(ok({ ...goodBody, summary: "Ends mid", finish_reason: "stop" }));
  const e = fixture("overflow.json");
  await hookFor()(e);
  assert.equal(e.result.summary, "Ends mid");
});

test("the_plugin_never_throws", async () => {
  globalThis.fetch = async () => {
    throw new TypeError("fetch failed");
  };
  const e = fixture("overflow.json");
  await assert.doesNotReject(hookFor()(e));
  assert.equal(e.result, undefined);
  // fetch throwing synchronously
  delete globalThis[PAUSE_KEY];
  globalThis.fetch = () => {
    throw new Error("sync");
  };
  await assert.doesNotReject(hookFor()(fixture("overflow.json")));
  // A hook input that is not an object at all.
  await assert.doesNotReject(hookFor()(undefined));
  await assert.doesNotReject(hookFor()(null));
  // setup with nothing, or with options missing: nothing registered, no throw.
  assert.doesNotThrow(() => plugin.setup(undefined));
  assert.doesNotThrow(() => plugin.setup({}));
  assert.equal(load({}).length, 0);
  assert.equal(load({ baseURL: BASE }).length, 0);
  assert.equal(load({ providerID: "fabstir" }).length, 0);
  assert.equal(load(undefined).length, 0);
  // session.hook itself throwing
  assert.doesNotThrow(() =>
    plugin.setup({
      options: { baseURL: BASE, providerID: "fabstir" },
      session: {
        hook() {
          throw new Error("x");
        },
      },
    }),
  );
});

test("the_time_limit_aborts_and_gives_no_result", async () => {
  let signal;
  fakeFetch((url, init) => {
    signal = init.signal;
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  });
  const e = fixture("overflow.json");
  await hookFor({ baseURL: BASE, providerID: "fabstir", timeoutMs: 30 })(e);
  assert.ok(signal.aborted, "the request was aborted");
  assert.equal(e.result, undefined);
  // The default and the bad values (each used as it is would differ).
  assert.equal(DEFAULT_TIMEOUT_MS, 300_000);
  for (const bad of [undefined, "1000", 0, -5, NaN, Infinity, 2 ** 31, 1e12]) {
    assert.equal(timeoutFrom({ timeoutMs: bad }), 300_000, String(bad));
  }
  assert.equal(timeoutFrom(undefined), 300_000);
  assert.equal(timeoutFrom({ timeoutMs: 1234 }), 1234);
});

test("after_a_failure_the_host_is_not_asked_for_a_while", async () => {
  let now = 1_000_000;
  Date.now = () => now;
  // A 503: a pause.
  fakeFetch(new Response("{}", { status: 503 }));
  const hook = hookFor();
  await hook(fixture("overflow.json"));
  assert.equal(seen.length, 1);
  fakeFetch(ok(goodBody));
  now += PAUSE_MS - 1;
  const e = fixture("overflow.json");
  await hook(e);
  assert.equal(seen.length, 0, "paused");
  assert.equal(e.result, undefined);
  // A second loaded copy shares the pause.
  await hookFor()(fixture("overflow.json"));
  assert.equal(seen.length, 0, "paused for the other copy too");
  // After 15 minutes it asks again.
  now += 1;
  const later = fixture("overflow.json");
  await hook(later);
  assert.equal(seen.length, 1);
  assert.equal(later.result.summary, goodBody.summary);
  // A network failure: a pause.
  delete globalThis[PAUSE_KEY];
  globalThis.fetch = async () => {
    throw new TypeError("fetch failed");
  };
  await hook(fixture("overflow.json"));
  fakeFetch(ok(goodBody));
  await hook(fixture("overflow.json"));
  assert.equal(seen.length, 0, "paused after a network failure");
  // A 400 and a 501 start no pause.
  for (const status of [400, 501, 404]) {
    delete globalThis[PAUSE_KEY];
    fakeFetch(new Response("{}", { status }));
    await hook(fixture("overflow.json"));
    fakeFetch(ok(goodBody));
    await hook(fixture("overflow.json"));
    assert.equal(seen.length, 1, `asked again after a ${status}`);
  }
});

test("a_result_already_set_is_left_alone", async () => {
  fakeFetch(ok(goodBody));
  const e = fixture("overflow.json");
  e.result = { summary: "from the first copy" };
  await hookFor()(e);
  assert.equal(seen.length, 0);
  assert.equal(e.result.summary, "from the first copy");
});

test("tokens_are_set_only_from_whole_numbers", async () => {
  fakeFetch(ok(goodBody));
  const e = fixture("overflow.json");
  await hookFor()(e);
  assert.deepEqual(e.result.tokens, { input: 120, output: 30, reasoning: 0, cache: { read: 0, write: 0 } });
  for (const bad of [1.5, "3", -1, NaN, null, undefined]) {
    for (const usage of [
      { prompt_tokens: bad, completion_tokens: 30 },
      { prompt_tokens: 120, completion_tokens: bad },
    ]) {
      fakeFetch(ok({ ...goodBody, usage }));
      const x = fixture("overflow.json");
      await hookFor()(x);
      assert.equal(x.result.summary, goodBody.summary);
      assert.equal(x.result.tokens, undefined, JSON.stringify(usage));
    }
  }
});

test("nothing_is_sent_anywhere_but_the_daemons_base_url", async () => {
  for (const base of [BASE, `${BASE}/`, `${BASE}//`]) {
    fakeFetch(ok(goodBody));
    await hookFor({ baseURL: base, providerID: "fabstir" })(fixture("manual.json"));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, `${BASE}/conversation/summary`);
    assert.equal(seen[0].init.method, "POST");
    assert.deepEqual(Object.keys(seen[0].body), ["model", "messages"]);
  }
});

test("the_log_line_holds_no_content", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cs1-plugin-"));
  const logFile = path.join(dir, "summary.log");
  const options = { baseURL: BASE, providerID: "fabstir", logFile };
  const secretSummary = "SECRET-SUMMARY-TEXT about the user's work.";
  const e = fixture("manual.json");
  const someText = e.messages[0].content[0].text;
  fakeFetch(ok({ ...goodBody, summary: secretSummary }));
  await hookFor(options)(e);
  globalThis.fetch = async () => {
    throw new Error("SECRET-ERROR-TEXT");
  };
  await hookFor(options)(fixture("manual.json"));
  fakeFetch(new Response("{}", { status: 400 }));
  await hookFor(options)(fixture("manual.json"));
  const log = fs.readFileSync(logFile, "utf8");
  const lines = log.trim().split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\S+ used messages=16 ms=\d+$/);
  assert.match(lines[1], /^\S+ failed messages=16 ms=\d+$/);
  assert.match(lines[2], /^\S+ paused messages=16 ms=\d+$/);
  for (const secret of [secretSummary, someText, "SECRET-ERROR-TEXT", "SECRET"]) {
    assert.ok(!log.includes(secret), secret);
  }
  // A log file that cannot be written is skipped.
  fakeFetch(ok(goodBody));
  delete globalThis[PAUSE_KEY];
  const x = fixture("manual.json");
  await hookFor({ ...options, logFile: path.join(dir, "no", "such", "dir", "x.log") })(x);
  assert.equal(x.result.summary, goodBody.summary);
  fs.rmSync(dir, { recursive: true });
});

test("a_failure_inside_the_plugin_is_caught_and_starts_no_pause", async () => {
  // A message whose content cannot be read, and an input JSON cannot write.
  const throwing = { role: "user" };
  Object.defineProperty(throwing, "content", {
    get() {
      throw new Error("SECRET-GETTER");
    },
  });
  const big = { role: "assistant", content: [{ type: "tool-call", id: "A", name: "x", input: { n: 1n } }] };
  for (const messages of [[throwing], [user("q"), big]]) {
    fakeFetch(ok(goodBody));
    const e = event(messages);
    await assert.doesNotReject(hookFor()(e));
    assert.equal(e.result, undefined);
    assert.equal(seen.length, 0);
    // A local failure is not the host's: the next call asks it.
    fakeFetch(ok(goodBody));
    await hookFor()(fixture("overflow.json"));
    assert.equal(seen.length, 1, "no pause after a local failure");
  }
});

test("every_outcome_has_its_word", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cs1-plugin-"));
  const logFile = path.join(dir, "o.log");
  const options = { baseURL: BASE, providerID: "fabstir", logFile, timeoutMs: 30 };
  const last = () => fs.readFileSync(logFile, "utf8").trim().split("\n").at(-1).split(" ")[1];
  const cases = [
    ["used", ok(goodBody)],
    ["unavailable", new Response("{}", { status: 501 })],
    ["unavailable", new Response("{}", { status: 404 })],
    ["refused", new Response("{}", { status: 400 })],
    ["bad-answer", ok({ ...goodBody, summary: "" })],
    ["failed", new Response("{}", { status: 500 })],
  ];
  for (const [word, answer] of cases) {
    delete globalThis[PAUSE_KEY];
    fakeFetch(answer);
    await hookFor(options)(fixture("overflow.json"));
    assert.equal(last(), word, word);
  }
  await hookFor(options)(fixture("overflow.json"));
  assert.equal(last(), "paused");
  delete globalThis[PAUSE_KEY];
  fakeFetch((url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))));
  await hookFor(options)(fixture("overflow.json"));
  assert.equal(last(), "timeout");
  delete globalThis[PAUSE_KEY];
  const noModel = fixture("overflow.json");
  delete noModel.model.id;
  await hookFor(options)(noModel);
  assert.equal(last(), "unknown-shape");
  const set = fixture("overflow.json");
  set.result = { summary: "x" };
  await hookFor(options)(set);
  assert.equal(last(), "already-set");
  fs.rmSync(dir, { recursive: true });
});

test("result_and_text_shapes_are_written_as_the_plan_says", async () => {
  fakeFetch(ok(goodBody));
  const result = (id, r) => ({ role: "tool", content: [{ type: "tool-result", id, name: "x", result: r }] });
  await hookFor()(
    event([
      user("q"),
      { role: "assistant", content: [{ type: "text", text: "one" }, { type: "text", text: "two" }, call("A"), call("B"), call("C")] },
      result("A", { type: "content", value: [{ type: "text", text: "t" }, { type: "file", mime: "image/png" }, { type: "file" }] }),
      result("B", { type: "json", value: { ok: true, n: [1, 2] } }),
      result("C", { type: "error-text", value: "plain" }),
    ]),
  );
  const m = seen[0].body.messages;
  assert.equal(m[1].content, "one\ntwo");
  assert.equal(m[2].content, "t\n[file: image/png]\n[file]");
  assert.equal(m[3].content, '{"ok":true,"n":[1,2]}');
  assert.equal(m[4].content, "plain");
});

test("the_time_limit_covers_a_body_that_never_ends", async () => {
  fakeFetch((url, init) => {
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"summary":'));
        init.signal.addEventListener("abort", () => c.error(init.signal.reason));
      },
    });
    return new Response(stream, { status: 200 });
  });
  const e = fixture("overflow.json");
  const done = hookFor({ baseURL: BASE, providerID: "fabstir", timeoutMs: 50 })(e);
  const winner = await Promise.race([done.then(() => "returned"), new Promise((r) => setTimeout(() => r("stalled"), 3000))]);
  assert.equal(winner, "returned", "the abort reached the body");
  assert.equal(e.result, undefined);
  fakeFetch(ok(goodBody));
  await hookFor()(fixture("overflow.json"));
  assert.equal(seen.length, 0, "a pause after a time limit");
});

test("an_answer_of_500_starts_the_pause_and_no_redirect_is_followed", async () => {
  fakeFetch(new Response("{}", { status: 500 }));
  await hookFor()(fixture("overflow.json"));
  assert.equal(seen[0].init.redirect, "error");
  fakeFetch(ok(goodBody));
  await hookFor()(fixture("overflow.json"));
  assert.equal(seen.length, 0, "paused after a 500");
});
