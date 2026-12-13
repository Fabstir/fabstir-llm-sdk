// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.47 (docs/development/IMPLEMENTATION-QWEN4-HOST2.md T1–T3): a qwen4 host (node 8.70.0) refuses a conversation
 * that carries tools with TOOL_CALLING_UNAVAILABLE — an error frame then stream_end tokens_used 0 on the WebSocket,
 * 400 {error, message} on REST; nothing billed. The SDK passes the host's code through instead of WS_PROMPT_ERROR.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionManager } from '../../src/managers/SessionManager';
import { SDKError } from '../../src/types';
import { SDK_CAPABILITIES } from '../../src/capabilities';
import { toolCallingRefusal } from '../../src/utils/host-tool-calling';
import { FakeWs, makeFakeEncryptionManager, fakeHostManager } from '../helpers/session-doubles';

const HOST = '0x' + '4'.repeat(40);
const MODEL = '0x' + 'ab'.repeat(32);
const ENDPOINT = 'https://host.example.invalid';
const A = 1433n;
const KEY = new Uint8Array(32).fill(1);
const CODE = 'TOOL_CALLING_UNAVAILABLE';
const SENTENCE = "This host's model does not take tools yet, so a conversation that carries tool definitions, tool calls or tool results was not run. Nothing was billed.";
const AGENT = '<|im_start|>system\n<tools>[]</tools><|im_end|>\n<|im_start|>user\nhi<|im_end|>\n<|im_start|>assistant\n';

type Inference = () => any;
const ok: Inference = () => ({ ok: true, status: 200, json: async () => ({ content: 'hi' }), text: async () => '' });
const http = (status: number, body: any): Inference => () => ({ ok: false, status, statusText: 'x', json: async () => body, text: async () => JSON.stringify(body) });

function stubHttp(inference: Inference = ok) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).endsWith('/v1/version')) return { ok: true, status: 200, json: async () => ({ features: [] }) } as any;
    if (String(url).endsWith('/v1/inference')) return inference();
    throw new Error(`unexpected fetch ${url}`);
  }));
}

function manager(inference?: Inference) {
  stubHttp(inference);
  const storage = { storeConversation: vi.fn(), updateConversationMetadata: vi.fn(async () => {}), appendMessages: vi.fn(async () => {}), loadConversation: vi.fn(async () => null) };
  const payment = { completeSession: vi.fn(async () => '0xtx'), signer: { getAddress: async () => HOST } };
  const mgr: any = new SessionManager(payment as any, storage as any);
  mgr.initialized = true;
  mgr.encryptionManager = makeFakeEncryptionManager();
  mgr.hostManager = fakeHostManager();
  mgr.setSessionJobReader(() => ({ getSessionJobOnChain: async () => ({ status: 0, startTime: BigInt(Math.floor(Date.now() / 1000)), maxDuration: 3600n }) }));
  mgr.registerExternalSession({ sessionId: A, jobId: 1799n, endpoint: ENDPOINT, hostAddress: HOST, model: MODEL, chainId: 84532 });
  const ws: any = new FakeWs();
  ws.disconnect = vi.fn(async () => {});
  ws.sendMessage = vi.fn(async () => 'ok');
  mgr.wsClient = ws; mgr.wsSessionId = A.toString(); mgr.sessionKey = KEY;
  mgr.watchConnectionIdentity(ws);
  mgr.sessionKeyGeneration = 1; mgr.sessionKeyClient = ws;
  mgr.sessionCrypto.set(A.toString(), { key: KEY, messageIndex: 0 });
  vi.spyOn(mgr, 'sendEncryptedInit').mockResolvedValue(KEY);
  return { mgr, ws, storage };
}

/**
 * The host's two frames for a refused encrypted prompt (node image_input.rs error_frame + stream_end_frame), naming the
 * request id the SDK sent (sendEncryptedMessage's last argument). `gapMs`: the stream_end can come in a later packet.
 */
const refuse = (ws: any, id: unknown, code = CODE, gapMs = 0) => {
  setTimeout(() => ws.emit({ type: 'error', code, message: SENTENCE, session_id: '1433', id }), 0);
  setTimeout(() => ws.emit({ type: 'stream_end', reason: 'error', tokens_used: 0, id }), gapMs);
};
/** A served encrypted prompt: one chunk (the fake decrypts every chunk to "plain") then, in a later turn as on the
 *  wire, stream_end naming its id. */
const answer = (ws: any, id: unknown, delayMs = 0) => {
  setTimeout(() => {
    ws.emit({ type: 'encrypted_chunk', session_id: '1433', payload: { ciphertextHex: 'c', nonceHex: 'n', aadHex: 'a' } });
    setTimeout(() => ws.emit({ type: 'stream_end', tokens_used: 3, id }), 1);   // after the chunk, always
  }, delayMs);
};
/** The request id the SDK passed to sendEncryptedMessage (its 7th argument, 1.39.47 R1). */
const idOf = (args: any[]) => args[6];

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('T1: the host\'s tools refusal reaches the caller as itself', () => {
  it('encrypted, streamed and not: own code, the host\'s sentence, nodeCode, retryable false; the session stays active', async () => {
    for (const onToken of [() => {}, undefined]) {
      const { mgr, ws } = manager();
      vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementation(async (...a: any[]) => { refuse(ws, idOf(a)); });
      const err: any = await mgr.sendPromptStreaming(A, AGENT, onToken).catch((e: any) => e);
      expect(err).toBeInstanceOf(SDKError);
      expect(err).toMatchObject({ code: CODE, details: expect.objectContaining({ nodeCode: CODE, retryable: false }) });
      expect(err.message).toBe(SENTENCE);
      expect(mgr.getSession('1433').status).toBe('active');
    }
  });

  it('plaintext: the WS_REQUEST_ERROR carrying the frame becomes the typed refusal', async () => {
    const { mgr, ws } = manager();
    mgr.getSession('1433').encryption = false;
    vi.spyOn(mgr, 'sendPlaintextInit').mockResolvedValue(undefined);
    const frame = { type: 'error', code: CODE, session_id: '1433', message: SENTENCE, id: 'msg-1' };
    for (const onToken of [() => {}, undefined]) {
      ws.sendMessage = vi.fn(async () => { throw new SDKError(SENTENCE, 'WS_REQUEST_ERROR', { originalError: frame }); });
      const err: any = await mgr.sendPromptStreaming(A, AGENT, onToken).catch((e: any) => e);
      expect(err).toMatchObject({ code: CODE, details: expect.objectContaining({ nodeCode: CODE, retryable: false }) });
      expect(err.message).toBe(SENTENCE);
    }
  });

  it('the frame\'s error_code form is read too; an SDKError already coded passes through as itself', () => {
    const typed = toolCallingRefusal(new SDKError('x', 'WS_REQUEST_ERROR', { originalError: { type: 'error', error_code: CODE, message: SENTENCE } }));
    expect(typed).toMatchObject({ code: CODE, message: SENTENCE, details: { nodeCode: CODE, retryable: false } });
    const own = new SDKError(SENTENCE, CODE, { nodeCode: CODE, retryable: false });
    expect(toolCallingRefusal(own)).toBe(own);
    expect(toolCallingRefusal(new SDKError('x', 'REQUEST_ERROR', { nodeCode: 'IMAGE_INPUT_BUSY' }))).toBeUndefined();
    expect(toolCallingRefusal(undefined)).toBeUndefined();
  });

  it('other host codes are unchanged (still WS_PROMPT_ERROR)', async () => {
    const { mgr, ws } = manager();
    vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementation(async (...a: any[]) => { refuse(ws, idOf(a), 'SOMETHING_ELSE'); });
    await expect(mgr.sendPromptStreaming(A, 'hi', () => {})).rejects.toMatchObject({ code: 'WS_PROMPT_ERROR' });
  });
});

describe('T2: nothing ran, so the session is as it was', () => {
  it('the next prompt on the same session gets its own answer', async () => {
    const { mgr, ws } = manager();
    const send = vi.spyOn(mgr, 'sendEncryptedMessage')
      .mockImplementationOnce(async (...a: any[]) => { refuse(ws, idOf(a)); })
      .mockImplementationOnce(async (...a: any[]) => { answer(ws, idOf(a)); });
    await expect(mgr.sendPromptStreaming(A, AGENT, () => {})).rejects.toMatchObject({ code: CODE });
    await expect(mgr.sendPromptStreaming(A, 'hello', () => {})).resolves.toBe('plain');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a refusal stores no exchange and keeps no reply', async () => {
    const { mgr, ws, storage } = manager();
    vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementation(async (...a: any[]) => { refuse(ws, idOf(a)); });
    await mgr.sendPromptStreaming(A, AGENT, () => {}).catch(() => {});
    expect(mgr.getSession('1433').responses).toEqual([]);
    expect(storage.appendMessages).not.toHaveBeenCalled();
    expect(storage.storeConversation).not.toHaveBeenCalled();
  });
});

describe('R1 (review rounds 1-2): a frame naming another request is never taken by this one', () => {
  it.each([['streamed', () => {}], ['not streamed', undefined]] as const)('%s: the refused prompt\'s late stream_end does not end the next prompt', async (_n, onToken) => {
    const { mgr, ws } = manager();
    const ids: unknown[] = [];
    vi.spyOn(mgr, 'sendEncryptedMessage')
      .mockImplementationOnce(async (...a: any[]) => { ids.push(idOf(a)); refuse(ws, idOf(a), CODE, 15); })
      .mockImplementationOnce(async (...a: any[]) => { ids.push(idOf(a)); answer(ws, idOf(a), 30); });
    await expect(mgr.sendPromptStreaming(A, AGENT, onToken)).rejects.toMatchObject({ code: CODE });
    await expect(mgr.sendPromptStreaming(A, 'hello', onToken)).resolves.toBe('plain');
    expect(typeof ids[0]).toBe('string');
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('an error frame naming another request does not reject this one', async () => {
    const { mgr, ws } = manager();
    vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementation(async (...a: any[]) => {
      setTimeout(() => ws.emit({ type: 'error', code: 'IMAGE_INPUT_BUSY', message: 'late', session_id: '1433', id: 'another-request' }), 0);
      answer(ws, idOf(a), 10);
    });
    await expect(mgr.sendPromptStreaming(A, 'hello', () => {})).resolves.toBe('plain');
  });

  it.each([['streamed', () => {}], ['not streamed', undefined]] as const)('%s (round 2): no frame of another request is taken — chunk, encrypted_response, compaction', async (_n, onToken) => {
    const { mgr, ws } = manager();
    const tokens: string[] = [];
    vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementation(async (...a: any[]) => {
      const late = { session_id: '1433', id: 'aborted-earlier-request', payload: { ciphertextHex: 'x', nonceHex: 'n', aadHex: 'a' } };
      setTimeout(() => ws.emit({ type: 'encrypted_chunk', ...late }), 0);
      setTimeout(() => ws.emit({ type: 'encrypted_response', ...late }), 1);
      setTimeout(() => ws.emit({ type: 'history_compaction', state: 'started', session_id: '1433', id: 'aborted-earlier-request', limit_secs: 1 }), 2);
      answer(ws, idOf(a), 10);
    });
    const reply = await mgr.sendPromptStreaming(A, 'hello', onToken ? (t: string) => tokens.push(t) : undefined);
    expect(reply).toBe('plain');
    if (onToken) expect(tokens).toEqual(['plain']);
  });

  it('frames without an id (older nodes) still settle the prompt', async () => {
    const { mgr, ws } = manager();
    vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementation(async () => { answer(ws, undefined); });
    await expect(mgr.sendPromptStreaming(A, 'hello', () => {})).resolves.toBe('plain');
  });

  it('the id the SDK sends is the one on the wire', async () => {
    const { mgr, ws } = manager();
    const sent: any[] = [];
    ws.sendWithoutResponse = vi.fn(async (m: any) => { sent.push(m); if (m.type === 'encrypted_message') answer(ws, m.id); });
    await expect(mgr.sendPromptStreaming(A, 'hello', () => {})).resolves.toBe('plain');
    const msg = sent.find((m) => m.type === 'encrypted_message');
    expect(typeof msg.id).toBe('string');
    expect(msg.id.length).toBeGreaterThan(8);
  });
});

describe('T1 REST: 400 {error: TOOL_CALLING_UNAVAILABLE, message}', () => {
  for (const [name, call] of [
    ['sendPrompt', (m: any) => m.sendPrompt(A, AGENT)],
    ['streamResponse', (m: any) => m.streamResponse(A, AGENT, () => {})],
  ] as const) {
    it(`${name}: typed, with the host's sentence and httpStatus 400; the session stays active`, async () => {
      const { mgr } = manager(http(400, { error: CODE, message: SENTENCE }));
      const err: any = await call(mgr).catch((e: any) => e);
      expect(err).toBeInstanceOf(SDKError);
      expect(err).toMatchObject({ code: CODE, details: expect.objectContaining({ nodeCode: CODE, retryable: false, httpStatus: 400 }) });
      expect(err.message).toBe(SENTENCE);
      expect(mgr.getSession('1433').status).toBe('active');
    });

    it(`${name}: another 400 is unchanged`, async () => {
      const { mgr } = manager(http(400, { error: 'MAX_TOKENS_REQUIRED', message: 'no' }));
      await expect(call(mgr)).rejects.toMatchObject({ code: name === 'sendPrompt' ? 'PROMPT_SEND_ERROR' : 'STREAM_ERROR' });
    });

    it(`${name}: the code on another status is not read as the refusal`, async () => {
      const { mgr } = manager(http(500, { error: CODE, message: SENTENCE }));
      await expect(call(mgr)).rejects.toMatchObject({ code: name === 'sendPrompt' ? 'PROMPT_SEND_ERROR' : 'STREAM_ERROR' });
    });
  }
});

it('T3 capability flag toolCallingRefusalTyped', () => {
  expect((SDK_CAPABILITIES as any).toolCallingRefusalTyped).toBe(true);
});
