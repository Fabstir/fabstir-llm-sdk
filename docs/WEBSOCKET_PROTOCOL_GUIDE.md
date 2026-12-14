# WebSocket Protocol Guide

## Overview

This guide documents the WebSocket protocol used for real-time communication between the Fabstir SDK and LLM host nodes. The protocol enables streaming token generation, session management, and bidirectional communication at the `/v1/ws` endpoint.

> ### Encryption is the default (Phase 6.2+)
>
> Since Phase 6.2, the SDK opens every session with end-to-end XChaCha20-Poly1305 encryption by default. The production wire format is:
>
> 1. `encrypted_init` (client → host) — ECDH session-key handshake, plus an encrypted `session_init` payload.
> 2. `encrypted_message` (client → host) — every prompt / image-gen / transcode request is wrapped in this envelope; the action (`inference`, `image_generation`, `transcode`) lives inside the encrypted JSON payload.
> 3. `encrypted_chunk` (host → client) — per-token streamed output, encrypted.
> 4. `encrypted_response` (host → client) — terminal response carrying `finish_reason`, encrypted.
> 5. `stream_end` (host → client) — **plaintext** trailer carrying usage / billing metadata; sent after `encrypted_response`.
>
> The plaintext-shaped `inference` / `session_init` / `auth` / etc. examples in §"Client -> Host Messages" describe either (a) the JSON contents *inside* an `encrypted_message` payload, or (b) the legacy plaintext fallback that older nodes still accept (`sendPlaintextInit` in `SessionManager.ts`). New integrations should treat encryption as mandatory and only consult the plaintext shapes to understand what goes into the encrypted payload.
>
> See `docs/ENCRYPTION_GUIDE.md` and `docs/development/NODE_ENCRYPTION_GUIDE.md` for the cryptographic details.

## Connection Establishment

### Endpoint

```
ws://[host]:[port]/v1/ws
wss://[host]/v1/ws  (for secure connections)
```

### Connection Flow

```mermaid
sequenceDiagram
    Client->>Host: WebSocket Handshake
    Host->>Client: 101 Switching Protocols
    Host->>Client: {"type": "connected", "message": "WebSocket connected successfully"}
    Client->>Host: {"type": "auth", "token": "optional_jwt"}
    Host->>Client: {"type": "auth_success"}
    Client->>Host: {"type": "inference", "request": {...}}
    Host->>Client: {"type": "stream_chunk", "content": "token1"}
    Host->>Client: {"type": "stream_chunk", "content": "token2"}
    Host->>Client: {"type": "stream_end", "usage": {...}}
```

## Message Protocol

All messages are JSON-encoded and follow a type-based structure.

### Base Message Structure

```typescript
interface WebSocketMessage {
  type: string;           // Message type identifier
  timestamp?: number;     // Unix timestamp (optional)
  messageId?: string;     // Unique message ID (optional)
  [key: string]: any;     // Type-specific fields
}
```

## Client -> Host Messages

### 1. Authentication (Optional)

```json
{
  "type": "auth",
  "token": "jwt_token_here",
  "sessionId": "optional_session_id"
}
```

### 2. Inference Request

```json
{
  "type": "inference",
  "request": {
    "prompt": "Explain quantum computing",
    "model": "llama-2-7b",
    "max_tokens": 500,
    "temperature": 0.7,
    "top_p": 0.9,
    "stream": true,
    "stop_sequences": ["\\n\\n", "###"]
  },
  "sessionId": "optional_session_id",
  "messageId": "unique_request_id"
}
```

### 3. Session Initialization

```json
{
  "type": "session_init",
  "sessionId": "uuid_v4",
  "jobId": 12345,
  "model": "llama-2-13b-chat",
  "conversationContext": [
    {"role": "system", "content": "You are a helpful assistant"},
    {"role": "user", "content": "Previous question"},
    {"role": "assistant", "content": "Previous response"}
  ]
}
```

### 4. Session Resume

```json
{
  "type": "session_resume",
  "sessionId": "existing_session_id",
  "lastCheckpoint": 5,
  "conversationContext": []
}
```

### 5. Ping/Keep-Alive

```json
{
  "type": "ping",
  "timestamp": 1699123456789
}
```

### 6. Cancel Request (v8.19.0+)

```json
{
  "type": "stream_cancel",
  "session_id": "session_123",
  "reason": "user_cancelled"
}
```

Sent **plaintext** (not wrapped in `encrypted_message`) so the host can cancel the in-flight inference even if the session key is mid-rotation. The host responds with a `stream_end` carrying `reason: "cancelled"` and the accurate `tokens_used` so the SDK can settle billing correctly. (Legacy: older SDK builds used `{"type": "cancel", "requestId": "..."}` — node still accepts this for backward compatibility but the v8.19.0+ shape above is what `SessionManager.sendPromptStreaming` emits today, see `SessionManager.ts:1033`.)

### 7. Encrypted Session Init (Default flow, Phase 6.2+)

The encrypted handshake replaces the plaintext `session_init` above. The client generates an ephemeral X25519 keypair, sends its public key plus an encrypted inner `session_init` payload, and the host replies with its own public key — both sides derive the shared session key via ECDH. After this point all inference / image-gen / transcode requests go through `encrypted_message`.

**Correlation rules (required of clients, enforced by sdk-core 1.38.3+).** The node keeps one
key **per session**, and frames in both directions carry `session_id`:

- `session_init_ack` names the session it acknowledges. A client with an init in flight MUST
  match the ack's `session_id` against its own — on a shared socket, someone else's ack
  arriving first is otherwise indistinguishable from success.
- `encrypted_chunk` / `encrypted_response` name their session. Decrypt with **that session's**
  key; a frame for another session on the same socket is not yours to decrypt or to fail on.
  (`stream_end` carries no `session_id` and cannot be attributed this way.)
- A client serving several sessions therefore holds a key **map**, not a single key, and
  encrypts each outgoing `encrypted_message` — including its replay-protection AAD counter,
  `message_${index}` per session — under the key of the session stamped on the envelope.

```json
{
  "type": "encrypted_init",
  "session_id": "session_123",
  "client_public_key": "<base64 X25519 public key>",
  "payload": {
    "ciphertextHex": "...",
    "nonceHex": "...",
    "aadHex": "encrypted_session_init"
  }
}
```

The decrypted payload inside is the same `session_init` shape shown in §3 (chain_id, session_id, jobId, user_address). A vector database is no longer named in the init (sdk-core 1.39.54): hosts do not read users' sealed databases. Implemented in `SessionManager.sendEncryptedInit` (`SessionManager.ts:1847`).

### 8. Encrypted Inference / Action Request

Every prompt, image-generation, or transcode request is wrapped in this envelope. The `payload` is XChaCha20-Poly1305-encrypted JSON whose `action` field tells the host which sidecar to route to (default action when omitted: text inference).

```json
{
  "type": "encrypted_message",
  "session_id": "session_123",
  "id": "msg-1739612345678-abc",
  "payload": {
    "ciphertextHex": "...",
    "nonceHex": "...",
    "aadHex": ""
  }
}
```

**Encrypted payload (plaintext before encryption) — text inference:**

```json
{
  "prompt": "Explain quantum computing",
  "max_tokens": 500,
  "temperature": 0.7,
  "stream": true,
  "thinking": "medium",
  "chain_id": 84532
}
```

Implemented in `SessionManager.sendEncryptedMessage` (`SessionManager.ts:1997`). The structured payload may also include `web_search`, `max_searches`, `search_queries`, and sampler controls (`repeat_penalty`, `frequency_penalty`, `presence_penalty`, `min_p`) per the `/v1/inference` field set in `docs/node-reference/API.md`.

### 9. Image Generation Request (Encrypted)

Send an image generation request via the encrypted WebSocket channel (node v8.16.0+). The request is sent as an `encrypted_message` with `action: "image_generation"` in the encrypted payload.

```json
{
  "type": "encrypted_message",
  "session_id": "session_123",
  "id": "img-1739612345678-abc",
  "payload": {
    "ciphertextHex": "...",
    "nonceHex": "...",
    "aadHex": ""
  }
}
```

**Encrypted payload (plaintext before encryption):**

```json
{
  "action": "image_generation",
  "prompt": "A cat astronaut floating in space",
  "size": "512x512",
  "steps": 4,
  "model": "flux-1-schnell",
  "safetyLevel": "strict",
  "chainId": 84532
}
```

**Fields:**
- `action` (string, required): Must be `"image_generation"` — routes to diffusion sidecar instead of LLM
- `prompt` (string, required): Text description (1-2000 characters)
- `size` (string): Image dimensions. Allowed: `256x256`, `512x512`, `768x768`, `1024x1024`, `1024x768`, `768x1024`. Default: `1024x1024`
- `steps` (number): Diffusion steps (1-100). Default: `4`
- `model` (string, optional): Model override
- `seed` (number, optional): Seed for reproducibility
- `negativePrompt` (string, optional): Negative prompt
- `safetyLevel` (string): `"strict"` | `"moderate"` | `"permissive"`. Default: `"strict"`

### 10. Transcode Request (Encrypted)

Send a transcode request via the encrypted WebSocket channel. The request is sent as an `encrypted_message` with `action: "transcode"` in the encrypted payload.

```json
{
  "type": "encrypted_message",
  "session_id": "session_123",
  "id": "tc-1739612345678-abc",
  "payload": {
    "ciphertextHex": "...",
    "nonceHex": "...",
    "aadHex": ""
  }
}
```

**Encrypted payload (plaintext before encryption):**

```json
{
  "action": "transcode",
  "sourceCid": "s5://zEY8K2Yzj74oaLPdytdyfbcqW6UuGv3bE96HEhEV7s74W9p2gU5Bt",
  "mediaFormats": [
    { "id": 1, "ext": "mp4", "vcodec": "h264_nvenc", "acodec": "aac", "preset": "fast", "vf": "scale=1920x1080", "b_v": "5M", "ar": "48k", "ch": 2, "dest": "s5", "encrypt": true },
    { "id": 2, "ext": "mp4", "vcodec": "h264_nvenc", "acodec": "aac", "preset": "fast", "vf": "scale=1920x1080", "b_v": "5M", "ar": "48k", "ch": 2, "dest": "s5", "encrypt": false, "trim_percent": 15 }
  ],
  "isEncrypted": false,
  "isGpu": true,
  "jobId": 289,
  "chainId": 84532
}
```

**Fields:**
- `action` (string, required): Must be `"transcode"` — routes to transcoder sidecar
- `sourceCid` (string, required): S5 CID of the source video (with `s5://` prefix). Use `z`-prefix (base58) for unencrypted, `u`-prefix (base64url) for encrypted CIDs
- `mediaFormats` (array, required): Output format specs matching ffmpeg parameters. Each format supports:
  - `encrypt` (boolean, optional): Per-format output encryption. When `true`, the transcoded output is encrypted on S5. Enables producing encrypted full-length outputs alongside unencrypted previews in a single job.
  - `trim_percent` (number, optional): Transcode only the first N% of the source duration. The sidecar computes `-t <duration * trim_percent / 100>` for ffmpeg. Used to produce free preview clips.
- `isEncrypted` (boolean): Whether source video is encrypted on S5 (default: `true`)
- `isGpu` (boolean): Use GPU acceleration (default: `true`)
- `jobId` (number, optional): For billing integration
- `chainId` (number, optional): Blockchain context (default: `84532`)
- `previewPercent` (number, optional): HLS only — first N% of segments uploaded unencrypted. When `0` or absent, all segments use the encryption mode from `isEncrypted`. See [HLS Integration Guide](node-reference/SDK_HLS_INTEGRATION.md)

**HLS format fields** (added to any format in `mediaFormats`):
- `hls` (boolean, optional): When `true`, output fMP4 segments instead of a single file. `encrypt` and `trim_percent` are ignored for HLS formats.
- `hls_time` (number, optional): Target segment duration in seconds (default: `6`)

### 11. LTX Video Generation Request (Encrypted)

Send an LTX video-generation job (text-to-video / image-to-video / first-last-frame) via the
encrypted channel. Sent as an `encrypted_message` with `action: "ltx_generate"` in the encrypted
payload (AAD `message_<index>`, mirroring transcode/image).

**Encrypted payload (plaintext before encryption):**

```json
{
  "action": "ltx_generate",
  "requestId": "optional-uuid",
  "templateId": "ltx-i2v-hdr",
  "templateHash": "0x…",
  "prompt": "the scene comes alive with gentle motion, cinematic",
  "seed": "10149559525267700669",
  "frames": 121,
  "fps": 24,
  "resolution": { "w": 1920, "h": 1080 },
  "lora": "ltx-iclora-hdr@v1",
  "output": "exr-sequence",
  "images": ["u<capabilityCID0>", "u<capabilityCID1>"]
}
```

**Fields:**
- `templateId` / `templateHash` (required): must match an entry in the host's published allow-list
  bundle (versioned; advertised in NodeRegistry metadata). The node hard-rejects unknown templates.
- `seed` (string, required): decimal integer in **[0, 2^64−1]** (the sampler is u64); encoded as
  `uint256` inside the provenance commitment.
- `frames`/`fps`/`resolution`: validated against the bundle's bounds. Delivered length is pinned by
  the template (`5×fps+1` frames); billing binds the **requested** values.
- `images` (array, optional): S5 **capability CIDs** (u-prefix, key-bearing) of encrypted input
  stills — count must equal the template's `imageInputs`, order matches its `imageSemantics`
  (e.g. `["firstFrame","lastFrame"]`). Omitted for text-to-video.

**Responses** (all on the `encrypted_response` envelope with fixed AAD `encrypted_ltx_response`):
- `ltx_accepted` — `{ type, status: "processing", sessionId, requestId?, allowListVersion }`
- `ltx_progress` — `{ type, stage: "generating"|"encrypting"|"uploading"|"finalising", pct }`
- `ltx_complete` — `{ type, outputCID, proofCID, frames: ["u…"], manifest, billing, requestId? }`
  — `frames` are PRIVATE key-bearing capability CIDs; the public manifest/attestation are key-less.
  `proofCID` is always present, whether or not the host's on-chain proof submission landed.
- `ltx_error` — `{ type, error: { code, message } }` with codes `VALIDATION_FAILED`,
  `SIDECAR_UNAVAILABLE`, `CAPACITY` (also returned, retryably, while a session settles),
  `GENERATION_FAILED`, `TIMEOUT`. No proof on error — no settlement.

**Session lifecycle:** one clip per session (exact USDC escrow up front). After `ltx_complete` the
client closes the socket; the node submits its proof of work, waits the dispute window (~30 s), and
completes the session on-chain (host paid per token, remainder refunded).

## Host -> Client Messages

### 1. Connection Confirmation

```json
{
  "type": "connected",
  "message": "WebSocket connected successfully",
  "version": "1.0.0",
  "capabilities": ["streaming", "checkpoints", "compression"],
  "models": ["llama-2-7b", "tiny-vicuna-1b"]
}
```

### 2. Authentication Success

```json
{
  "type": "auth_success",
  "sessionId": "assigned_session_id",
  "expiresAt": 1699127056789
}
```

### 3. Stream Chunk

Two shapes — encrypted is the default (Phase 6.2+), plaintext is the legacy fallback.

**Encrypted (default):**

```json
{
  "type": "encrypted_chunk",
  "session_id": "session_123",
  "payload": {
    "ciphertextHex": "...",
    "nonceHex": "...",
    "aadHex": ""
  }
}
```

Decrypted payload is the same shape as the plaintext `stream_chunk` below — `{ content, index, finish_reason }`. The SDK decrypts each chunk and dispatches `content` to the caller's `onToken` callback. Handled in `SessionManager.ts:967, 1293`.

**Plaintext (legacy fallback, older nodes / unencrypted sessions):**

```json
{
  "type": "stream_chunk",
  "content": "The next token",
  "index": 42,
  "finish_reason": null
}
```

### 4. Stream End

`stream_end` is sent **plaintext** (not encrypted), so the SDK can read billing metadata even if the encrypted channel has been torn down. It arrives *after* the terminal `encrypted_response` in the encrypted flow.

```json
{
  "type": "stream_end",
  "reason": "complete",
  "finish_reason": "stop",
  "tokens_used": 150,
  "usage": {
    "prompt_tokens": 25,
    "completion_tokens": 150,
    "total_tokens": 175,
    "context_window_size": 32768,
    "vlm_tokens": 0
  },
  "duration_ms": 2340
}
```

**Fields (v8.19.1+, v8.21.0+):**
- `reason` (v8.19.1+) — `"complete"`, `"cancelled"`, `"error"`. Source of truth for cancellation accounting; `finish_reason` mirrors this for OpenAI-shaped consumers.
- `finish_reason` — `"stop"` (natural end), `"length"` (max_tokens hit), `"cancelled"` (user aborted via `stream_cancel`).
- `tokens_used` (v8.19.1+) — Total tokens generated this turn. Same value as `usage.completion_tokens` in the steady state, but emitted even when `usage` is unavailable (e.g. early-cancel paths).
- `usage.prompt_tokens` — Number of tokens in the prompt
- `usage.completion_tokens` — Number of tokens generated
- `usage.total_tokens` — Sum of prompt + completion tokens
- `usage.context_window_size` (v8.21.0+) — Model's maximum context window size
- `usage.vlm_tokens` — Vision-language tokens charged (image inputs in chat). Tracked separately from text tokens for billing.
- `duration_ms` — Inference duration in milliseconds

The SDK computes `contextUtilization = (prompt_tokens + completion_tokens) / context_window_size` and fires the `onContextWarning` callback when this exceeds the configured threshold (default 0.8).

### 5. Error Message

```json
{
  "type": "error",
  "error": {
    "code": "MODEL_NOT_AVAILABLE",
    "message": "The requested model is not available",
    "details": {
      "requested_model": "gpt-4",
      "available_models": ["llama-2-7b", "tiny-vicuna-1b"]
    }
  },
  "requestId": "failed_request_id"
}
```

**Context limit error (v8.21.0+):**
```json
{
  "type": "error",
  "code": "TOKEN_LIMIT_EXCEEDED",
  "message": "Prompt exceeds context window",
  "prompt_tokens": 33500,
  "context_window_size": 32768
}
```

### 6. Checkpoint Proof

```json
{
  "type": "checkpoint",
  "checkpoint": {
    "number": 3,
    "tokenCount": 1000,
    "conversationHash": "0xabc123...",
    "timestamp": 1699123456789,
    "signature": "0xdef456..."
  }
}
```

### 7. Pong Response

```json
{
  "type": "pong",
  "timestamp": 1699123456790,
  "latency": 1
}
```

### 8. Image Generation Result (Encrypted)

Returned when the host successfully generates an image (node v8.16.0+). The response arrives as an `encrypted_response` containing the result in the encrypted payload.

```json
{
  "type": "encrypted_response",
  "session_id": "session_123",
  "payload": {
    "ciphertextHex": "...",
    "nonceHex": "...",
    "aadHex": "encrypted_image_response"
  }
}
```

**Decrypted payload:**

```json
{
  "type": "image_generation_result",
  "image": "<base64-encoded PNG>",
  "model": "stable-diffusion-xl",
  "size": "512x512",
  "steps": 4,
  "seed": 99999,
  "processingTimeMs": 3200,
  "safety": {
    "promptSafe": true,
    "outputSafe": true,
    "safetyLevel": "strict"
  },
  "billing": {
    "generationUnits": 0.05,
    "modelMultiplier": 1.0,
    "megapixels": 0.26,
    "steps": 4
  },
  "provider": "0x1234...",
  "chainId": 84532,
  "chainName": "Base Sepolia",
  "nativeToken": "ETH"
}
```

### 9. Image Generation Error (Encrypted)

Returned when image generation fails:

```json
{
  "type": "encrypted_response",
  "session_id": "session_123",
  "payload": {
    "ciphertextHex": "...",
    "nonceHex": "...",
    "aadHex": ""
  }
}
```

**Decrypted payload:**

```json
{
  "type": "image_generation_error",
  "error_code": "PROMPT_BLOCKED",
  "error": "Prompt blocked by safety classifier"
}
```

**Error codes:**
- `PROMPT_BLOCKED` — Safety classifier rejected the prompt
- `DIFFUSION_SERVICE_UNAVAILABLE` — Diffusion sidecar not running
- `IMAGE_GENERATION_FAILED` — Generation failed (retryable)

### 10. Transcode Accepted (Encrypted)

Acknowledgment after a transcode request is received:

```json
{
  "type": "encrypted_response",
  "payload": { "ciphertextHex": "...", "nonceHex": "...", "aadHex": "" }
}
```

**Decrypted payload:**

```json
{
  "type": "transcode_accepted",
  "taskId": "5ffb76fd-6d9c-44f8-aaf9-757f28445a79"
}
```

### 11. Transcode Progress (Encrypted)

Streamed during transcoding with 0-100% progress and GOP info:

**Decrypted payload:**

```json
{
  "type": "transcode_progress",
  "progress": 60,
  "gopInfo": {
    "currentGop": 3,
    "totalGops": 5,
    "elapsedSeconds": 2.5
  }
}
```

### 12. Transcode Complete (Encrypted)

Returned when transcoding finishes successfully.

**Decrypted payload (standard / Phase 1):**

```json
{
  "type": "transcode_complete",
  "taskId": "5ffb76fd-6d9c-44f8-aaf9-757f28445a79",
  "outputs": [
    { "id": 1, "ext": "mp4", "cid": "s5://uFullEncrypted...", "vcodec": "h264_nvenc", "vf": "scale=1920x1080" },
    { "id": 2, "ext": "mp4", "cid": "s5://zPreviewUnencrypted...", "vcodec": "h264_nvenc", "vf": "scale=1920x1080" }
  ],
  "billing": { "units": 11, "tokens": 11000 },
  "duration": 10,
  "qualityMetrics": null,
  "proofTreeCID": "blobb5pi5sfjl...",
  "proofTreeRootHash": "0x3328225..."
}
```

**Decrypted payload (HLS / Phase 2):**

When any format has `hls: true`, the `outputs` array contains HLS output objects with `segments` arrays instead of a single `cid`:

```json
{
  "type": "transcode_complete",
  "taskId": "5ffb76fd-6d9c-44f8-aaf9-757f28445a79",
  "outputs": [
    {
      "id": 1,
      "hls": true,
      "initSegmentCid": "zInitSeg1080p...",
      "segments": [
        { "index": 0, "cid": "zSeg0Plain...", "duration": 6.006, "encrypted": false },
        { "index": 1, "cid": "uSeg1Enc...", "duration": 6.006, "encrypted": true }
      ],
      "previewSegments": 1,
      "totalSegments": 100,
      "totalDuration": 598.764
    }
  ],
  "billing": { "units": 2376, "tokens": 2376000 },
  "duration": 598.764,
  "qualityMetrics": null,
  "proofTreeCID": null,
  "proofTreeRootHash": null
}
```

### 13. Transcode Error (Encrypted)

Returned when transcoding fails:

**Decrypted payload:**

```json
{
  "type": "transcode_error",
  "error": {
    "code": "TRANSCODE_FAILED",
    "message": "Source CID not found on S5 network"
  }
}
```

**Error codes**: `TRANSCODE_FAILED` (generic), `TRANSCODE_CAPACITY_FULL` (sidecar queue full — SDK maps to `CAPACITY_FULL`, retryable).

### 14. Transcode Capacity (HTTP, not WebSocket)

The host exposes `GET /v1/transcode/capacity` as an HTTP endpoint (not over WebSocket). The SDK calls this before submitting a transcode job to check slot availability.

```json
{
  "active": 2,
  "max": 3,
  "queued": 1,
  "available": 1,
  "sidecarConnected": true
}
```

- `queued` (number): Jobs waiting in the sidecar queue (node v8.27.0+)
- HTTP 429 response: Returned when the sidecar is completely full. The SDK maps this to `CAPACITY_FULL` error, triggering load balancer overflow to the next host.

### Concurrent Transcode Sessions

Each `submitTranscode` call creates its own WebSocket connection and performs an independent encrypted session init (ECDH key exchange). This allows multiple concurrent transcode jobs to run simultaneously without message clobbering. The SDK tracks per-job WebSocket lifecycle — connections are cleaned up when the transcode completes or fails.

## Advanced Features

### Compression

The WebSocket connection supports per-message compression using the `permessage-deflate` extension.

```javascript
const ws = new WebSocket('ws://localhost:8080/v1/ws', {
  perMessageDeflate: {
    zlibDeflateOptions: {
      level: 9,
      memLevel: 8,
      strategy: 0
    },
    zlibInflateOptions: {
      chunkSize: 10 * 1024
    },
    threshold: 1024 // Only compress messages > 1KB
  }
});
```

### Binary Frame Support

For efficient token streaming, binary frames can be used:

```javascript
// Binary frame structure (for high-performance streaming)
// [1 byte: type] [4 bytes: token_id] [variable: token_text]

ws.on('message', (data, isBinary) => {
  if (isBinary) {
    const type = data[0];
    if (type === 0x01) { // Stream token
      const tokenId = data.readUInt32BE(1);
      const token = data.slice(5).toString('utf-8');
      handleToken(token);
    }
  }
});
```

### Multiplexing Sessions

Multiple sessions can be multiplexed over a single WebSocket connection:

```json
{
  "type": "inference",
  "sessionId": "session_1",
  "request": {...}
}

{
  "type": "inference", 
  "sessionId": "session_2",
  "request": {...}
}
```

### Orchestrator Session Pooling

The `@fabstir/orchestrator` package manages multiple concurrent WebSocket sessions for multi-agent workflows. Each subtask gets its own session from a `SessionPool`, with automatic session multiplexing per model.

```
Orchestrator                    Host Nodes
    │
    ├─ Planning Session ──────→ Host A (deep model)
    │     decompose() + synthesise()
    │
    ├─ Subtask 1 Session ─────→ Host B (fast model)  ← cached for reuse
    │     sendPrompt()
    │
    ├─ Subtask 2 Session ─────→ Host C (deep model)
    │     sendPrompt()
    │
    └─ Subtask 3 ─────────────→ Reuses Subtask 1 session (same model)
          sendPrompt()           No new deposit required
```

Key behaviors:
- Sessions are acquired from the pool with concurrency limits (semaphore)
- Released sessions are cached per model for reuse by subsequent subtasks
- All sessions use end-to-end encryption by default
- `SessionPool.destroy()` cleans up all cached and active sessions

#### Delegate-pays mode (settlement on disconnect)

When the orchestrator runs in **delegate-pays** mode (its OpenAI daemon, funded by a payer's capped USDC allowance — see `docs/AGENT_BRIDGES_GUIDE.md` §4a), session teardown over the WebSocket differs in one important way:

- The pool ends the WS session normally (`endSession`), but the **delegate never settles the on-chain job** — only the payer or host may complete a delegated session. The **host settles on WebSocket disconnect**.
- So a host serving a delegated session MUST finalize/settle the job when the client WS closes, rather than waiting for a client-initiated `completeSessionJob`.
- This only affects settlement; the on-the-wire message protocol (inference, streaming, image, transcode) is unchanged.

## Connection Management

### Reconnection Strategy

**The protocol rule first: a session key does not survive a reconnect.** The node registers
the key against the connection that carried the `encrypted_session_init`; a new socket — even
to the same host, milliseconds later — has **no session state**, and every encrypted frame
sent under the old key fails authentication (`aead::Error`) on one side or the other. Any
reconnecting client MUST therefore treat reconnection as a session-crypto event, not just a
transport event:

1. Track **connection identity** (a generation counter incremented per successful open) —
   `readyState === OPEN` cannot distinguish the connection you initialized from a silent
   replacement.
2. On a generation change: drop the session key, fail any in-flight encrypted request
   immediately (sdk-core rejects with `SESSION_KEY_INVALIDATED`, `retryable: true`) rather
   than letting it wait out a response timeout, and **discard** frames queued while the old
   socket was down — replayed onto the new connection they are wrong requests, not late ones.
3. Send a fresh `encrypted_session_init` — and wait for its correlated ack — before the next
   encrypted frame.

`@fabstir/sdk-core` 1.38.2+ implements all three (`WebSocketClient.getConnectionGeneration()`
/ `onConnectionChange()`); the sketch below shows the transport half for implementors writing
their own client — pair it with the rule above.

```javascript
class WebSocketManager {
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 5;
  private reconnectDelay = 1000;
  
  async connect(url: string) {
    try {
      this.ws = new WebSocket(url);
      this.setupEventHandlers();
    } catch (error) {
      await this.handleReconnect();
    }
  }
  
  private async handleReconnect() {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      throw new Error('Max reconnection attempts exceeded');
    }
    
    this.reconnectAttempts++;
    const delay = this.reconnectDelay * Math.pow(2, this.reconnectAttempts - 1);
    
    await new Promise(resolve => setTimeout(resolve, delay));
    await this.connect(this.url);
  }
  
  private setupEventHandlers() {
    this.ws.on('close', (code, reason) => {
      if (code !== 1000) { // Abnormal closure
        this.handleReconnect();
      }
    });
    
    this.ws.on('error', (error) => {
      console.error('WebSocket error:', error);
      this.handleReconnect();
    });
  }
}
```

### Health Monitoring

```javascript
class HealthMonitor {
  private pingInterval: NodeJS.Timer;
  private lastPong: number;
  private timeout = 30000; // 30 seconds
  
  startMonitoring(ws: WebSocket) {
    this.pingInterval = setInterval(() => {
      if (Date.now() - this.lastPong > this.timeout) {
        console.error('Connection timeout - no pong received');
        ws.close();
        return;
      }
      
      ws.send(JSON.stringify({
        type: 'ping',
        timestamp: Date.now()
      }));
    }, 10000); // Ping every 10 seconds
    
    ws.on('message', (data) => {
      const msg = JSON.parse(data);
      if (msg.type === 'pong') {
        this.lastPong = Date.now();
      }
    });
  }
  
  stopMonitoring() {
    clearInterval(this.pingInterval);
  }
}
```

## Implementation Examples

### Basic Client Implementation

```typescript
class FabstirWebSocketClient {
  private ws: WebSocket;
  private messageQueue: Map<string, Function> = new Map();
  
  async connect(hostUrl: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`${hostUrl}/v1/ws`);
      
      this.ws.on('open', () => {
        console.log('WebSocket connected');
      });
      
      this.ws.on('message', (data) => {
        const message = JSON.parse(data.toString());
        
        if (message.type === 'connected') {
          resolve();
        } else {
          this.handleMessage(message);
        }
      });
      
      this.ws.on('error', reject);
    });
  }
  
  async *streamInference(prompt: string, options = {}): AsyncGenerator<string> {
    const requestId = crypto.randomUUID();
    
    // Send inference request
    this.ws.send(JSON.stringify({
      type: 'inference',
      messageId: requestId,
      request: {
        prompt,
        stream: true,
        ...options
      }
    }));
    
    // Stream tokens
    const tokenBuffer: string[] = [];
    let ended = false;
    
    const tokenPromise = new Promise<void>((resolve) => {
      this.messageQueue.set(requestId, (message) => {
        if (message.type === 'stream_chunk') {
          tokenBuffer.push(message.content);
        } else if (message.type === 'stream_end') {
          ended = true;
          resolve();
        }
      });
    });
    
    // Yield tokens as they arrive
    while (!ended) {
      if (tokenBuffer.length > 0) {
        yield tokenBuffer.shift()!;
      } else {
        await new Promise(r => setTimeout(r, 10));
      }
    }
    
    await tokenPromise;
    
    // Yield any remaining tokens
    while (tokenBuffer.length > 0) {
      yield tokenBuffer.shift()!;
    }
  }
  
  private handleMessage(message: any) {
    if (message.messageId && this.messageQueue.has(message.messageId)) {
      this.messageQueue.get(message.messageId)!(message);
    }
  }
  
  close() {
    this.ws.close();
  }
}
```

### React Hook for WebSocket Streaming

```typescript
import { useState, useEffect, useCallback } from 'react';

function useWebSocketInference(hostUrl: string) {
  const [client, setClient] = useState<FabstirWebSocketClient | null>(null);
  const [connected, setConnected] = useState(false);
  const [streaming, setStreaming] = useState(false);
  
  useEffect(() => {
    const wsClient = new FabstirWebSocketClient();
    
    wsClient.connect(hostUrl)
      .then(() => {
        setClient(wsClient);
        setConnected(true);
      })
      .catch(console.error);
    
    return () => {
      wsClient.close();
    };
  }, [hostUrl]);
  
  const streamInference = useCallback(async function* (
    prompt: string,
    options = {}
  ) {
    if (!client || !connected) {
      throw new Error('WebSocket not connected');
    }
    
    setStreaming(true);
    
    try {
      for await (const token of client.streamInference(prompt, options)) {
        yield token;
      }
    } finally {
      setStreaming(false);
    }
  }, [client, connected]);
  
  return {
    connected,
    streaming,
    streamInference
  };
}

// Usage in component
function ChatComponent() {
  const { connected, streaming, streamInference } = useWebSocketInference(
    'ws://localhost:8080'
  );
  const [response, setResponse] = useState('');
  
  const handleSubmit = async (prompt: string) => {
    setResponse('');
    
    for await (const token of streamInference(prompt)) {
      setResponse(prev => prev + token);
    }
  };
  
  return (
    <div>
      {connected ? 'Connected' : 'Connecting...'}
      {streaming && 'Generating...'}
      <div>{response}</div>
    </div>
  );
}
```

## Error Handling

### Error Codes

| Code | Description | Recovery Action |
|------|-------------|-----------------|
| `AUTH_FAILED` | Authentication failed | Refresh token and retry |
| `MODEL_NOT_AVAILABLE` | Requested model not found | Use different model |
| `RATE_LIMIT_EXCEEDED` | Too many requests | Implement backoff |
| `SESSION_EXPIRED` | Session timed out | Create new session |
| `INVALID_REQUEST` | Malformed request | Check request format |
| `SERVER_ERROR` | Internal server error | Retry with backoff |
| `QUOTA_EXCEEDED` | Token quota exceeded | Wait or upgrade plan |
| `TOKEN_LIMIT_EXCEEDED` | Prompt exceeds context window | Trim history and retry (see `ContextLimitError`) |
| `CAPACITY_FULL` | Host transcode slots full (HTTP 429) | Load balancer retries on next host automatically |
| `TRANSCODE_FAILED` | Transcode operation failed | Check source CID and format parameters |
| `NO_AVAILABLE_HOSTS` | All hosts exhausted during load balancing | Retry later or add more hosts |

### Error Recovery Example

```typescript
async function robustInference(client: FabstirWebSocketClient, prompt: string) {
  const maxRetries = 3;
  let lastError;
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const tokens = [];
      for await (const token of client.streamInference(prompt)) {
        tokens.push(token);
      }
      return tokens.join('');
      
    } catch (error: any) {
      lastError = error;
      
      if (error.code === 'RATE_LIMIT_EXCEEDED') {
        // Exponential backoff
        await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt)));
        
      } else if (error.code === 'SESSION_EXPIRED') {
        // Reconnect
        await client.connect(client.url);
        
      } else if (error.code === 'MODEL_NOT_AVAILABLE') {
        // Can't recover from this
        throw error;
      }
    }
  }
  
  throw lastError;
}
```

## Performance Considerations

### Message Batching

```typescript
class BatchedWebSocketClient {
  private messageBuffer: any[] = [];
  private batchInterval: NodeJS.Timer;
  
  constructor(private ws: WebSocket) {
    this.batchInterval = setInterval(() => this.flushBatch(), 50);
  }
  
  send(message: any) {
    this.messageBuffer.push(message);
    
    if (this.messageBuffer.length >= 10) {
      this.flushBatch();
    }
  }
  
  private flushBatch() {
    if (this.messageBuffer.length === 0) return;
    
    if (this.messageBuffer.length === 1) {
      this.ws.send(JSON.stringify(this.messageBuffer[0]));
    } else {
      this.ws.send(JSON.stringify({
        type: 'batch',
        messages: this.messageBuffer
      }));
    }
    
    this.messageBuffer = [];
  }
}
```

### Token Buffering

```typescript
class TokenBuffer {
  private buffer: string[] = [];
  private bufferSize: number;
  
  constructor(size = 10) {
    this.bufferSize = size;
  }
  
  add(token: string): string | null {
    this.buffer.push(token);
    
    if (this.buffer.length >= this.bufferSize) {
      const result = this.buffer.join('');
      this.buffer = [];
      return result;
    }
    
    return null;
  }
  
  flush(): string {
    const result = this.buffer.join('');
    this.buffer = [];
    return result;
  }
}
```

## Security Best Practices

1. **Always use WSS in production** for encrypted connections
2. **Implement authentication** using JWT tokens or API keys
3. **Validate all inputs** on both client and server
4. **Rate limit connections** per IP/user
5. **Set maximum message sizes** to prevent memory exhaustion
6. **Implement connection timeouts** for idle connections
7. **Use origin validation** to prevent CSRF attacks
8. **Monitor for abnormal patterns** (e.g., rapid reconnections)

## Testing

### Mock WebSocket Server

```typescript
import { WebSocketServer } from 'ws';

class MockLLMServer {
  private wss: WebSocketServer;
  
  constructor(port = 8080) {
    this.wss = new WebSocketServer({ port, path: '/v1/ws' });
    
    this.wss.on('connection', (ws) => {
      // Send welcome message
      ws.send(JSON.stringify({
        type: 'connected',
        message: 'Mock server connected'
      }));
      
      ws.on('message', (data) => {
        const message = JSON.parse(data.toString());
        
        if (message.type === 'inference') {
          this.handleInference(ws, message);
        }
      });
    });
  }
  
  private async handleInference(ws: WebSocket, message: any) {
    const tokens = 'This is a mock response'.split(' ');
    
    for (const token of tokens) {
      ws.send(JSON.stringify({
        type: 'stream_chunk',
        content: token + ' '
      }));
      
      await new Promise(r => setTimeout(r, 100));
    }
    
    ws.send(JSON.stringify({
      type: 'stream_end',
      usage: {
        prompt_tokens: 10,
        completion_tokens: tokens.length,
        total_tokens: 10 + tokens.length
      }
    }));
  }
}
```

## Related Documentation

- [SDK API Reference](./SDK_API.md)
- [Encryption Guide](./ENCRYPTION_GUIDE.md)
- [WebSocket API & SDK Integration Guide](./node-reference/WEBSOCKET_API_SDK_GUIDE.md)
- [Node API Reference](./node-reference/API.md)
- [Session Multiplexing](./development/IMPLEMENTATION-SESSION-MULTIPLEXING.md) - Session reuse optimization
- [Orchestrator Implementation](./development/IMPLEMENTATION-ORCHESTRATOR.md) - Multi-agent orchestration design
- [Platformless AI Orchestrator Summary](./PLATFORMLESS_AI_ORCHESTRATOR_SUMMARY.md) - High-level orchestrator overview
- [Agent Bridges Guide](./AGENT_BRIDGES_GUIDE.md) - OpenAI/Anthropic-compatible HTTP bridges that sit in front of this WebSocket protocol