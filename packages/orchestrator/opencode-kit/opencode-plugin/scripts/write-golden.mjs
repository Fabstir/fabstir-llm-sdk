// Writes golden/<fixture>.json: the body the plugin posts for each of CS1.1's
// hook inputs (../fixtures). Run once, read every file by eye, then keep them:
// `every_fixture_becomes_its_golden_body` compares against them, and the node's
// `the_plugins_bodies_pass_validate_summary` reads its copy in
// tests/cs1/plugin_bodies/.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { convert } from "../index.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "..", "..", "fixtures");
const golden = path.join(here, "..", "golden");
fs.mkdirSync(golden, { recursive: true });
for (const name of fs.readdirSync(fixtures).filter((f) => f.endsWith(".json")).sort()) {
  const event = JSON.parse(fs.readFileSync(path.join(fixtures, name), "utf8"));
  const messages = convert(event.messages);
  if (messages === null) throw new Error(`${name}: no body`);
  const body = { model: event.model.id, messages };
  fs.writeFileSync(path.join(golden, name), JSON.stringify(body, null, 2) + "\n");
  console.log(name, messages.length);
}
