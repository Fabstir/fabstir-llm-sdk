# @fabstir/orchestrator

Multi-agent orchestration and an OpenAI-compatible delegate daemon for the Platformless AI (Fabstir) P2P LLM
marketplace. Sessions run on decentralised GPU hosts, are paid in USDC on chain and settle with proofs.

Licence: BUSL-1.1 (see `LICENSE` and `NOTICE`). Not yet published to npm — install from the release tarballs.

## Install (tarballs)

The orchestrator depends on `@fabstir/sdk-core`, which is also distributed as a tarball. Put both tarballs in your
project and point the dependency at the sdk-core one:

```jsonc
// package.json
{
  "dependencies": {
    "@fabstir/sdk-core": "file:./fabstir-sdk-core-1.39.10.tgz",
    "@fabstir/orchestrator": "file:./fabstir-orchestrator-0.8.0.tgz"
  },
  "pnpm": { "overrides": { "@fabstir/sdk-core": "file:./fabstir-sdk-core-1.39.10.tgz" } }
}
```

then `pnpm install` (pnpm is required: the packed orchestrator names the exact sdk-core version, which only the
override can resolve while sdk-core is not on a registry). Node 18+.

The CLI is `fabstir-orchestrator` (`pnpm exec fabstir-orchestrator …`), or run it directly:
`node node_modules/@fabstir/orchestrator/dist/cli/orchestrate.js …` (in an unpacked folder: `node dist/cli/orchestrate.js …`).

## The delegate daemon (OpenAI-compatible)

With `FABSTIR_PAYER` set and no goal argument, the CLI runs a local OpenAI-compatible server. It holds a
**delegate** key; the **payer** account authorises that delegate on chain with a capped USDC allowance, so the daemon
can spend at most the allowance and can never move the payer's other funds.

| Route | Purpose |
|---|---|
| `GET /v1/models` | the models the daemon can serve |
| `POST /v1/chat/completions` | chat (streaming, tool calls) |
| `POST /v1/responses` | the Responses API |
| `POST /v1/images/generations` | image generation |
| `GET /v1/delegate/status`, `POST /v1/delegate/payer` | control plane: delegate address, payer, authorisation, allowance |

Until the delegate is authorised with allowance remaining, the inference routes answer `402` with
`FABSTIR_AUTHORIZE_URL`. The control plane has **no authentication**: keep the daemon on loopback.

### First run

1. Start the daemon (`FABSTIR_PAYER`, `FABSTIR_PAYMENT_TOKEN` and a model set). It prints its delegate address, and
   `GET /v1/delegate/status` returns it with the authorisation state.
2. Give the delegate gas: Base Sepolia ETH on that address — or run `FABSTIR_GASLESS=1` (sponsored ERC-4337, USDC
   only), which needs the SimpleAccount factory and EntryPoint addresses (below) and prints a different address to
   authorise.
3. From the payer account, authorise the delegate with a USDC cap: the page at your `FABSTIR_AUTHORIZE_URL`, or the
   SDK's `paymentManager.createDelegateAuthorization({ delegate, allowanceCap })` (approve + `authorizeDelegate`).
4. `/v1/delegate/status` now shows `authorized: true` and the remaining allowance; `/v1/*` stops answering `402`.

### Configuration

| Variable | Meaning | Default |
|---|---|---|
| `FABSTIR_PAYER` | payer address; with no goal argument it selects daemon mode (with a goal, the payer funds the orchestration) | — |
| `FABSTIR_PAYMENT_TOKEN` | USDC address — **required** in daemon mode (delegated sessions are USDC only) | — |
| `FABSTIR_DELEGATE_KEY` | delegate private key (not persisted) | `~/.fabstir/delegate.key`, created on first run |
| `FABSTIR_GASLESS` | `1` = sponsored ERC-4337 delegate (USDC only, no ETH) | off (the delegate EOA needs ETH for gas) |
| `FABSTIR_ACCOUNT_FACTORY`, `ENTRY_POINT_ADDRESS` | SimpleAccount factory and EntryPoint, required with `FABSTIR_GASLESS=1` (`NEXT_PUBLIC_…` names are accepted too) | — |
| `FABSTIR_BUNDLER_URL`, `FABSTIR_PAYMASTER_URL` | gasless bundler / paymaster | the CDP Base Sepolia endpoint |
| `FABSTIR_FAST_MODEL`, `FABSTIR_DEEP_MODEL` | model ids (`repo:file`); each must have a host. The deep one (else the fast one) is the default for `/v1/responses` and images. Clients may send `fast` / `deep` as the model name (0.9.0) | — |
| `FABSTIR_HOST` | **pin every session to one host address** (0.8.0) | AUTO selection |
| `FABSTIR_OPENAI_PORT` | daemon port | `3457` |
| `FABSTIR_BIND` | bind address; `0.0.0.0` also needs `FABSTIR_BIND_CONFIRM=1` | `127.0.0.1` |
| `FABSTIR_SESSION_DEPOSIT` | USDC per session | `0.001` |
| `FABSTIR_MAX_TOTAL_DEPOSIT` | USDC committed across open sessions | `0.01` |
| `FABSTIR_MAX_SESSIONS` | concurrent sessions | `3` |
| `FABSTIR_CHAIN_ID`, `FABSTIR_RPC_URL` | chain (84532 Base Sepolia) and RPC | `84532`, the chain's RPC |
| `FABSTIR_AUTHORIZE_URL` | the URL a `402` points to | — |
| `FABSTIR_PROOF_GRACE_MS` | wait for the host's proof before settling | `30000` |
| `FABSTIR_TOOL_FORMAT` | the tool-call format the model is told to use. `auto` (0.9.3): the Qwen template's own `<function=…><parameter=…>` form for Qwen3.8 models, JSON (`<tool_call>{"name": …, "arguments": {…}}</tool_call>`) for others. `json` / `function` force one format for every model. Earlier calls are replayed in the same format. Any other value is refused at start-up. Does not apply on a host that does tool calling itself (0.10.0, below) | `auto` |
| `FABSTIR_OPENAI_TRACE` | a folder: each completion's raw model output (before reasoning and tool calls are separated) is written there, one `0600` file per reply. Prompts are never written. For diagnosing a model's output; off in normal use | off |

Contract addresses come from the SDK's chain registry. Without `FABSTIR_PAYER` the CLI is self-funded from
`FABSTIR_PRIVATE_KEY` (orchestration / A2A, below).

### Choosing the host

- **Pinned** — `FABSTIR_HOST=0x…`. The daemon refuses to start unless it is an address. Each session reads the host's
  endpoint from the on-chain registry and checks that `GET /v1/health` answers **before** anything is funded; an
  inactive host, a host that does not serve the model, a host without an endpoint, or one that does not answer is
  refused with no session opened. It needs sdk-core ≥ 1.39.10: on an older sdk-core the daemon refuses to start.
- **AUTO** (unset) — the SDK picks a host for the model, and skips any whose endpoint does not answer within 3 s,
  before funding (sdk-core 1.39.10).
- "Answers" means `GET /v1/health` returns a 2xx with a status, as nodes ≥ 8.39.0 do; an older node reads as not
  answering.

## Using a coding agent (OpenCode)

Print a ready `opencode.json` for the daemon. Run it where the daemon's environment is set, since it reads the models
from `FABSTIR_DEEP_MODEL` / `FABSTIR_FAST_MODEL`:

```bash
fabstir-orchestrator opencode-config --context 131072 > opencode.json                # OpenCode 2.x
fabstir-orchestrator opencode-config --context 131072 --opencode-v1 > opencode.json  # OpenCode 1.x
```

| Flag | Meaning | Default |
|---|---|---|
| `--port N` | the daemon's port as OpenCode reaches it (the published port if the daemon runs in a container) | `FABSTIR_OPENAI_PORT` (3457) |
| `--host H` | the daemon's host as OpenCode sees it (`host.openshell.internal` inside an OpenShell sandbox) | `127.0.0.1` |
| `--context N` | the host's context window in tokens (the UK host: 131072), so OpenCode manages its context | not declared (a note on stderr) |
| `--output N` | the output limit, which OpenCode sends as its `max_tokens` | `32768` |
| `--opencode-v1` | the `provider` / `npm` / `options` shape that OpenCode 1.x reads (it needs `--context` for any limit) | the current `providers` shape |

The config names the provider `fabstir` ("Platformless AI"), lists the models as `deep` and/or `fast` with readable
names, turns tools and reasoning on, declares the limits, makes `fabstir/deep` (else `fabstir/fast`) the default and
sets `"share": "disabled"`. It holds no key.

What the daemon does for an agent (0.9.0 / 0.9.1):

- **Model names.** `deep` and `fast` stand for `FABSTIR_DEEP_MODEL` and `FABSTIR_FAST_MODEL` in the `model` field.
  `/v1/models` lists them after the full ids. A reply names the full id, and an alias shares one session with its
  full id.
- **Tool definitions.** The model is given each tool's full JSON definition (description and every parameter with its
  type) inside `<tools>…</tools>`, as the Qwen and Hermes templates list them, on chat and Responses alike (0.9.2).
- **Tool calls.** Inside `<tool_call>`, the daemon accepts three shapes: JSON (what it asks for), the
  `<function=NAME><parameter=KEY>…</parameter></function>` form that Qwen models use, and the older
  `<arg_key>`/`<arg_value>` form. A parameter value may be a whole source file. Values are typed from the tool's
  schema: a `string` parameter stays text.
  - A `<function=…>` call without the `<tool_call>` wrapper counts only when its name is one of the request's tools.
  - A reply that ends inside `<tool_call>` without the closing tag still makes a call when what it holds is complete:
    strictly valid JSON naming one of the request's tools, or a function form whose `</function>` arrived (0.9.1).
- **Reasoning** (`<think>…</think>`) never reaches the reply text, however long it runs. When a client sends an earlier
  turn's reasoning back (`reasoning_content`, or `reasoning`), it is replayed at the start of that turn, as the model's
  template does (0.9.3).
  - Chat completions sends it as `reasoning_content` (streaming deltas and the final message).
  - `/v1/responses` leaves it out.
  - A reply cut off inside its reasoning has empty text.
- **Web search** is requested only when the client asks: chat `web_search_options`, or a Responses `web_search` tool
  (0.9.3). Otherwise every prompt goes with web search off.
- **Seed.** Chat completions' `seed` (a whole number 0–4294967294) is passed to the host, so a retry can reproduce a
  reply (0.9.4; hosts on node 8.67.11+). Without one the host draws a random seed.
- **Output limit.** The client's `max_tokens` (or OpenAI's newer `max_completion_tokens`) is passed through. With
  neither, the SDK's default applies: 32768 from sdk-core 1.39.40 (`LLM_MAX_TOKENS` overrides it); the host clamps it
  to its context window.
- **`finish_reason`** is `length` when the host stopped at `max_tokens`, and `tool_calls` when the reply made a tool
  call. `/v1/responses` reports `incomplete` with `max_output_tokens` when cut off.
- **Long silences.** During a long silence (a session being funded, a long tool call being assembled), a stream sends
  an SSE comment every 15 s so that clients do not time out.
- **Disconnects and failures.** A streaming client that disconnects stops the prompt, so nothing more is spent on it.
  That session is then ended rather than reused, because the host may still send the cancelled reply's last tokens;
  the next request opens a new one. A stream that fails ends with an error event (chat) or `response.failed`
  (Responses), never as an empty reply.
- **Limits (0.9.2).**
  - At most 8 requests per model are in flight; the next answers `429` (clients retry).
  - Images: at most 10 per request, and 20 MB in all. A URL is fetched with a 15 s timeout.
  - `n` for images is 1–10.
  - A malformed request answers `400 invalid_request_error`. No request can stop the daemon.
  - Tools other than function tools (e.g. Responses built-ins) are ignored.
- **Tool calling done by the host (0.10.0).**
  - Where a session's host says `capabilities.toolCalling` true (node 8.71.0; host2 with Qwen4 since
    2026-12-05), the daemon sends the conversation to it as OpenAI-shaped messages and tools (sdk-core
    `sendMessagesStreaming`). The host renders them with its model's own chat template and returns the reply parsed.
  - On such a host no ChatML is written and `FABSTIR_TOOL_FORMAT` does not apply. Everywhere else, nothing changes.
  - New sessions prefer such a host when the pool chooses one.
  - Chat completions and the Responses API both use it, streamed and not. Text and reasoning stream from the host's
    own reading of the reply, never its markup. Tool calls come from its final message, with the host's call ids,
    whole and after the text.
  - When the host could not read a reply, the daemon's own parser reads the raw text. With
    `parallel_tool_calls: false` it keeps only the first call.
  - On this path:
    - a conversation that ends with an assistant message is refused `400`;
    - so is a request with web search;
    - a conversation that no longer fits the model is `400` with code `context_length_exceeded`, and the counts in the
      message.
  - Images keep their order and their message, so a host that keeps context does not read them again.
- **Single-message requests on hosts without tool calling (fixed in 0.10.1, on node 8.72.0+).**
  - On such a host the daemon sends a ChatML prompt.
  - A request that is ONE user message with no system message is taken by the node as the next turn of a chat whose
    history the host holds: the node puts that session's earlier such requests in front of it, then stores it.
  - The daemon keeps one session per model, so independent one-message requests (a plain client, API checks) are
    answered as one conversation.
  - OpenCode is not affected: it always sends a system message and its own history.
  - Hosts that do tool calling are not affected: their requests are held by the client by contract.
  - **Fixed in 0.10.1** on hosts with node 8.72.0 or later (marker `client-held-conversation-mark`): every old-path
    prompt is marked as a conversation the daemon holds. Older hosts ignore the mark and still behave as above.
- **A session's deposit (0.10.2, node 8.75.0).**
  - A pooled session whose deposit is used up takes no more turns. A refusal `DEPOSIT_EXHAUSTED` answers `503` and
    retires the session, so the client's retry opens a new one. A reply cut by the deposit (`finish_reason:
    "length"`) also retires its session after the turn.
  - `DEPOSIT_CHECK_FAILED` (the host could not read the deposit) answers `503` and keeps the session.
  - `DEPOSIT_BELOW_MINIMUM` (the daemon's configured deposit is too small for a first charge) answers `500`: raise the
    deposit.
- **OpenCode's Compact session written by the host (0.10.4, node 8.79.0).**
  - `POST /v1/conversation/summary`, body `{ model, messages }` (OpenAI chat messages, no tools, not streamed). The
    host summarises the conversation with its own summariser. The route is behind the same gate and waits in the same
    queue as chat completions of that model.
    - `200 { summary, finish_reason, usage: { prompt_tokens, completion_tokens } }`, only for a whole summary, with the
      host's own figures.
    - `501 conversation_summary_unavailable` when the host does not offer it: never the prompt path.
    - Otherwise the host's refusals as on chat (`400 context_length_exceeded` for a conversation too long to
      summarise), `503` for a reply cut by the deposit, else `502`.
    - Nothing of the conversation or the summary is written to the trace or any log. Each request leaves one line
      with counts only (`conversation.summary model=… messages=… status=… prompt_tokens=… completion_tokens=… ms=…`).
  - `opencode-config` now writes two keys:
    - `plugins`: the host-summary plugin, declared by its folder inside the installed orchestrator. It logs to
      `~/.fabstir/opencode-host-summary.log`, counts only.
    - `compaction: { background: false }`. Turning background compaction back on costs summaries that may be thrown
      away: each is a billed turn, and it pushes the conversation you are in out of the host's kept context.
  - `--no-host-summary` writes neither key, and neither does `--opencode-v1` (OpenCode 1.x has another plugin
    system).
  - **After an upgrade, run `opencode-config` again**: the plugin's folder moves with the installed package.
  - On any failure the plugin leaves OpenCode to compact as before: a host without it, an older daemon (404), a time
    limit, or a sandbox that does not allow the route.
  - OpenShell: the route is opt-in. Use `openshell-profile --summary`; the default profile is unchanged.
- **Private hosts and the allowance (0.10.3, node 8.76.0).**
  - The account a host's access rule is compared with is the session's depositor: the payer in delegate mode, not
    the daemon's own key.
  - With `FABSTIR_HOST` set, start-up checks that host itself: it is registered and active, it serves the configured
    models, and its rule admits the payer. A private host that does not list the payer stops the daemon with a message
    naming the host and the account.
  - `HOST_PRIVATE` and `SESSION_WRONG_HOST` answer `403 permission_error` and retire the session. sdk-core ends it.
    Only the payer or the host can complete it on chain, so its deposit stays locked until the payer completes it.
  - The gate: once the payer's allowance is 0, a request that a live session of its model can serve still goes
    through. The allowance is spent when a session opens. A request that needs a new session the allowance cannot
    fund answers `402 authorization_required`, on every route.
  - Fixed: the pool counted open sessions' deposits twice against the allowance, so it refused a second session the
    allowance could fund.
- **Too many images (0.10.3).** A chat request with more than 10 images, or more than 20 MB of inline (`data:`)
    images, keeps the newest that fit and drops the oldest instead of answering 400. Each dropped image is replaced by
    a short text note, and the reply says how many in the `x-fabstir-images-dropped` header. A downloaded image is
    sized only when fetched, so the 20 MB check still answers 400 for those. A request body over 64 MB is refused 413.
- **Host refusals (0.9.5).** Some refusals mean the host ran nothing and billed nothing, and they are answered as
  client errors instead of 500, which clients would retry:
  - `TOOL_CALLING_UNAVAILABLE` answers `400 invalid_request_error`. It comes from a host whose model does not take
    tools (node 8.70.0 with Qwen4, e.g. host2), and coding agents must use a host that does (the UK host).
  - `IMAGE_INPUT_UNAVAILABLE`, `IMAGE_INPUT_FAILED` and `IMAGE_INPUT_TOO_MANY` answer `400 invalid_request_error`.
  - `IMAGE_INPUT_BUSY` answers `429 rate_limit_error`, so try again in a moment.
  - A stream gets the same `type` and code in its error event; `response.failed` carries the code and the message.
  - The session is kept for the next request. Every other failure still ends it.
- **Why a request failed.** A failure answers with the error's code and its causes (e.g. "Session setup failed after
  funding — caused by: …"), in the error body (500, or 400 / 429 for the host refusals above), the stream's error
  event or `response.failed`. Each failure is also written as one line on stderr, with any session or job id, so an
  operator can see money committed (0.9.2). Prompts and keys are never logged.

## Running an agent in an NVIDIA OpenShell sandbox

[OpenShell](https://github.com/NVIDIA/OpenShell) lets a sandboxed agent reach a model provider only through a provider
profile. Run the daemon **outside** the sandbox, then print a profile that matches this release's routes:

```bash
fabstir-orchestrator openshell-profile --port 23457 > fabstir-openai.yaml
```

| Flag | Meaning | Default |
|---|---|---|
| `--port N` | the port the sandbox gateway reaches the daemon on — the **published host port** if the daemon runs in a container | `FABSTIR_OPENAI_PORT` (3457) |
| `--host H` | the daemon's host as the sandbox sees it | `host.openshell.internal` |
| `--binary PATH` | a program allowed to call the daemon (repeatable) | `/usr/local/bin/opencode`, `/usr/bin/curl` |
| `--images` | also allow `POST /v1/images/generations` | off |

The profile allows `GET /v1/models`, `POST /v1/chat/completions` and `POST /v1/responses`, and always denies
`/v1/delegate/**`, so an agent can never reach the control plane. It needs no key or network.

The sandbox holds no secret, but anything that can reach the daemon can spend the allowance, so publish the daemon's
port as narrowly as the sandboxes allow. If the daemon runs in a container, bind `0.0.0.0` inside it
(`FABSTIR_BIND=0.0.0.0`, `FABSTIR_BIND_CONFIRM=1`) and publish:

- **Docker Desktop**: on loopback, `-p 127.0.0.1:23457:3457` — sandboxes reach it through Desktop's host networking;
- **native Docker (Linux)**: on the bridge gateway, `-p 172.17.0.1:23457:3457`
  (`docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}'`) — sandbox containers reach
  `host.openshell.internal` through it, and a loopback-only port is unreachable to them;
- never on `0.0.0.0` of a machine on a shared network.

Pass the **published** port to `openshell-profile --port`; the daemon's own port inside the container (3457) is not
what the sandbox dials.

## Orchestration and A2A

Without `FABSTIR_PAYER` the CLI orchestrates a goal (`fabstir-orchestrator "your goal"`) or, with no goal, serves the
A2A protocol on `FABSTIR_A2A_PORT` (3100). See `docs/PLATFORMLESS_AI_ORCHESTRATOR_SUMMARY.md` in the SDK repository.
