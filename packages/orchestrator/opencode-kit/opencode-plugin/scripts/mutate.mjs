// The plugin's mutation runs (skill prove-test-can-fail; plan CS1.3a names
// each mutation). For each: replace text in index.mjs, run the tests, require
// the named test RED, restore. Run: node scripts/mutate.mjs
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const file = path.join(root, "index.mjs");
const original = fs.readFileSync(file, "utf8");

const mutations = [
  ["every_fixture_becomes_its_golden_body", "a call's input sent as a string",
    "arguments: JSON.stringify(p.input) }", "arguments: p.input }"],
  ["every_fixture_becomes_its_golden_body", "tool_calls: [] sent",
    "if (calls.length) message.tool_calls = calls;", "message.tool_calls = calls;"],
  ["messages_that_are_class_instances_are_read", "a message must be a plain object",
    "    if (!isObject(m) || !Array.isArray(m.content)) return null;", "    if (!isPlainObject(m) || !Array.isArray(m.content)) return null;"],
  ["a_result_is_tied_by_its_id", "tied by position",
    "out.push({ role: \"tool\", tool_call_id: p.id, content });",
    "out.push({ role: \"tool\", tool_call_id: [...callIds][answered.size - 1], content });"],
  ["image_bytes_are_never_sent", "the media part passed on",
    "lines.push(\n            nonEmptyString(p.filename)",
    "lines.push(JSON.stringify(p), \n            nonEmptyString(p.filename)"],
  ["reasoning_is_left_out", "the reasoning part's text joined into content",
    "else if (p.type === \"reasoning\") continue;",
    "else if (p.type === \"reasoning\") texts.push(p.text);"],
  ["what_it_does_not_know_gives_no_result", "an unknown role guessed as user",
    "if (m.role === \"user\") {", "if (m.role === \"user\" || m.role === \"developer\") {"],
  ["what_it_does_not_know_gives_no_result", "an unknown part type skipped",
    "        );\n        else return null;\n      }\n      out.push({ role: \"user\"", "        );\n        else continue;\n      }\n      out.push({ role: \"user\""],
  ["what_it_does_not_know_gives_no_result", "a text part in a tool message taken",
    "if (!isObject(p) || p.type !== \"tool-result\") return null;",
    "if (!isObject(p)) return null; if (p.type !== \"tool-result\") continue;"],
  ["what_it_does_not_know_gives_no_result", "an input that is not an object",
    "|| !isPlainObject(p.input)) return null;", ") return null;"],
  ["what_it_does_not_know_gives_no_result", "a result with no earlier call",
    "!callIds.has(p.id) || ", ""],
  ["what_it_does_not_know_gives_no_result", "an id answered twice",
    " || answered.has(p.id)) return null;", ") return null;"],
  ["what_it_does_not_know_gives_no_result", "a call id used twice",
    "if (callIds.has(p.id)) return null;", ""],
  ["only_a_good_answer_is_taken", "a non-200 taken",
    "if (status === 200) {", "if (status >= 200) {"],
  ["only_a_good_answer_is_taken", "an empty summary taken",
    "if (!summary) return null;", "if (summary === undefined) return null;"],
  ["only_a_good_answer_is_taken", "another finish_reason taken",
    "else return null;\n  if (!summary)", "else summary = body.summary;\n  if (!summary)"],
  ["only_a_good_answer_is_taken", "a body that is not JSON taken",
    "    body = JSON.parse(bodyText);\n  } catch {\n    return null;\n  }",
    "    body = JSON.parse(bodyText);\n  } catch {\n    body = { summary: bodyText, finish_reason: \"stop\" };\n  }"],
  ["a_summary_cut_at_the_limit_ends_on_a_whole_line_or_sentence", "kept as cut",
    "else if (body.finish_reason === \"length\") summary = trimCut(body.summary);",
    "else if (body.finish_reason === \"length\") summary = body.summary.trim();"],
  ["a_summary_cut_at_the_limit_ends_on_a_whole_line_or_sentence", "nothing left kept whole",
    "text = cut >= 0 ? text.slice(0, cut).trim() : \"\";", "if (cut >= 0) text = text.slice(0, cut).trim();"],
  ["the_plugin_never_throws", "an exception let through (fetch rejects, no outer catch)",
    "      } catch {\n        outcome = timedOut ? \"timeout\" : \"failed\";\n        startPause();\n        return;\n      } finally",
    "      } catch (e) {\n        throw e;\n      } finally", "    } catch {\n      outcome = \"failed\";\n    } finally {", "    } finally {"],
  ["the_plugin_never_throws", "setup outside the catch",
    "    try {\n      const options = ctx?.options;", "    {\n      const options = ctx.options;"],
  ["the_plugin_never_throws", "options missing still registers",
    "if (!nonEmptyString(options?.baseURL) || !nonEmptyString(options?.providerID)) return;", ""],
  ["the_time_limit_aborts_and_gives_no_result", "no abort",
    "        timedOut = true;\n        controller.abort();", "        timedOut = true;"],
  ["the_time_limit_aborts_and_gives_no_result", "a bad value used as it is",
    "if (typeof t === \"number\" && Number.isFinite(t) && t > 0 && t <= MAX_TIMER_MS) return t;",
    "if (t !== undefined) return t;"],
  ["after_a_failure_the_host_is_not_asked_for_a_while", "no pause",
    "  globalThis[PAUSE_KEY] = Date.now() + PAUSE_MS;", "  void 0;"],
  ["after_a_failure_the_host_is_not_asked_for_a_while", "a pause after a 400 or a 501",
    "      outcome = \"refused\";", "      outcome = \"refused\"; startPause();"],
  ["after_a_failure_the_host_is_not_asked_for_a_while", "a pause that never ends",
    "  globalThis[PAUSE_KEY] = Date.now() + PAUSE_MS;", "  globalThis[PAUSE_KEY] = Infinity;"],
  ["a_result_already_set_is_left_alone", "posted again",
    "if (event?.result !== undefined && event?.result !== null) {", "if (false) {"],
  ["tokens_are_set_only_from_whole_numbers", "1.5, \"3\", -1, NaN each set",
    "const wholeCount = (n) => Number.isInteger(n) && n >= 0;", "const wholeCount = (n) => n !== undefined && n !== null;"],
  ["nothing_is_sent_anywhere_but_the_daemons_base_url", "a trailing slash kept",
    "const base = String(options.baseURL).replace(/\\/+$/, \"\");", "const base = String(options.baseURL);"],
  ["the_log_line_holds_no_content", "the summary written",
    "writeLog(logFile, outcome, count, Date.now() - started);",
    "writeLog(logFile, outcome + (event?.result?.summary ?? \"\"), count, Date.now() - started);"],
  ["the_log_line_holds_no_content", "an error's text written",
    "      } catch {\n        outcome = timedOut ? \"timeout\" : \"failed\";",
    "      } catch (e) {\n        outcome = (timedOut ? \"timeout\" : \"failed\") + \" \" + e.message;"],
  ["a_failure_inside_the_plugin_is_caught_and_starts_no_pause", "the outer catch removed",
    "    } catch {\n      outcome = \"failed\";\n    } finally {", "    } finally {"],
  ["a_failure_inside_the_plugin_is_caught_and_starts_no_pause", "a pause after a local failure",
    "    } catch {\n      outcome = \"failed\";\n    } finally {", "    } catch {\n      outcome = \"failed\";\n      startPause();\n    } finally {"],
  ["every_outcome_has_its_word", "a 404 reported as refused",
    "if (status === 501 || status === 404) {", "if (status === 501) {"],
  ["every_outcome_has_its_word", "a time limit reported as a failure",
    "outcome = timedOut ? \"timeout\" : \"failed\";", "outcome = \"failed\";"],
  ["every_outcome_has_its_word", "a bad answer reported as a failure",
    "          outcome = \"bad-answer\";", "          outcome = \"failed\";"],
  ["result_and_text_shapes_are_written_as_the_plan_says", "a file with no type written as undefined",
    "nonEmptyString(q.mime) ? `[file: ${q.mime}]` : \"[file]\"", "`[file: ${q.mime}]`"],
  ["result_and_text_shapes_are_written_as_the_plan_says", "a value that is not text written with String()",
    "return typeof result.value === \"string\" ? result.value : JSON.stringify(result.value);", "return String(result.value);"],
  ["result_and_text_shapes_are_written_as_the_plan_says", "an assistant's text parts run together",
    "content: texts.length ? texts.join(\"\\n\") : null", "content: texts.length ? texts.join(\"\") : null"],
  ["the_time_limit_covers_a_body_that_never_ends", "the timer cleared before the body is read",
    "        status = response.status;\n", "        status = response.status;\n        clearTimeout(timer);\n"],
  ["an_answer_of_500_starts_the_pause_and_no_redirect_is_followed", "500 not counted",
    "      if (status >= 500) {", "      if (status > 500) {"],
  ["an_answer_of_500_starts_the_pause_and_no_redirect_is_followed", "redirects followed",
    "          redirect: \"error\",\n", ""],
];

let bad = 0;
try {
  for (const [name, what, from, to, from2, to2] of mutations) {
    if (original.split(from).length !== 2 || (from2 && original.split(from2).length !== 2)) {
      console.log(`SKIP-ANCHOR ${name} (${what}): anchor not found exactly once`);
      bad++;
      continue;
    }
    let mutated = original.replace(from, () => to);
    if (from2) mutated = mutated.replace(from2, () => to2);
    fs.writeFileSync(file, mutated);
    const run = spawnSync(process.execPath, ["--test", "--test-name-pattern", `^${name}$`, "test/plugin.test.mjs"], {
      cwd: root,
      encoding: "utf8",
      timeout: 60_000,
    });
    const red = /# fail [1-9]/.test(run.stdout) || run.status !== 0;
    const ran = /# pass \d+/.test(run.stdout) && /# tests 1\b/.test(run.stdout);
    console.log(`${red && ran ? "RED  " : "GREEN"} ${name}: ${what}`);
    if (!(red && ran)) bad++;
  }
} finally {
  fs.writeFileSync(file, original);
}
const after = spawnSync(process.execPath, ["--test", "test/plugin.test.mjs"], { cwd: root, encoding: "utf8" });
console.log(`restored; suite ${after.status === 0 ? "green" : "RED"}`);
process.exit(bad || after.status ? 1 : 0);
