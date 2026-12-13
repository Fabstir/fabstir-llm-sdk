# OpenCode plugin: the host writes the compaction's summary (plan CS1, D2 and D2a)

A folder of its own, no dependencies, nothing to install. Declared in `opencode.json` by its FOLDER (a file path,
or a `package.json` with only `main`, is silently not loaded):

```json
"plugins": [ { "package": "<absolute path of this folder>",
               "options": { "baseURL": "<the provider's base URL>", "providerID": "fabstir", "logFile": "<file>" } } ],
"compaction": { "background": false }
```

- `index.mjs`: the plugin. On OpenCode's `compaction` hook it posts `{ model, messages }` to
  `<baseURL>/conversation/summary` and sets `event.result` only from a whole summary; on anything else OpenCode
  compacts by its own route. It never throws. Options: `baseURL`, `providerID` (both required, else nothing is
  registered), `timeoutMs` (default 300000), `logFile` (one line per call: time, outcome, counts; no content).
- `golden/`: the body it posts for each of CS1.1's seven hook inputs (`../fixtures/`); the node's copy is
  `tests/cs1/plugin_bodies/` (run through `validate_summary` by `cs1_tests`). Regenerate only on purpose:
  `node scripts/write-golden.mjs`, read every file, copy to the node.
- `test/plugin.test.mjs`: `npm test` (`node --test`). `scripts/mutate.mjs`: each test's named mutation must turn it red.
- What ships is `package.json` and `index.mjs` alone (`"files"`); the rest is for its tests here, and the paths
  below are of this repository's `temp/cs1/`.
- Run inside OpenCode itself: `../probe/run.sh` with `PLUGIN=real`; results in `../evidence/cs1.3a/`.

Tested with OpenCode 2.4.3. OpenCode hands the hook instances of its own classes, not plain objects: only a
call's `input` must be a plain object.
