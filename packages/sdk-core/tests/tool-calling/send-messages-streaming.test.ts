// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * SessionManager.sendMessagesStreaming (1.39.48; docs/development/IMPLEMENTATION-TOOL-CALLING-V1.md S1–S6): a `messages`
 * turn on a host that does tool calling (contract v1, node 8.71.0). Every vector of the node (the template set and the
 * live Qwen4 set) is replayed as real encrypted frames under the four AADs of contract 4.3.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { Wallet } from 'ethers';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { SessionManager } from '../../src/managers/SessionManager';
import { EncryptionManager } from '../../src/managers/EncryptionManager';
import { SDKError } from '../../src/types';
import { ContextLimitError } from '../../src/errors/context-errors';
import { aadChunk, aadResponse, aadParsed, aadMessage } from '../../src/utils/tool-calling';
import { FakeWs, fakeHostManager } from '../helpers/session-doubles';
import { readToolCallingSupport } from '../../src/utils/host-tool-calling';

vi.mock('../../src/utils/host-tool-calling', async (o) => {
  const actual: any = await o();
  return { ...actual, readToolCallingSupport: vi.fn(actual.readToolCallingSupport) };
});

const DIR = join(__dirname, '../fixtures/tool-calling-vectors');
const json = (f: string) => JSON.parse(readFileSync(join(DIR, f), 'utf8'));
const TEMPLATE = readdirSync(DIR).filter((f) => f.endsWith('.json') && f.includes('--')).map((f) => [f, json(f)] as const);
const LIVE = readdirSync(join(DIR, 'live-qwen4-35b-a3b')).map((f) => [f, json(`live-qwen4-35b-a3b/${f}`)] as const)
  .filter(([, v]) => v.request?.payload?.messages);   // plain.json is a prompt turn: not this path

const HOST = '0x' + '4'.repeat(40);
const MODEL = '0x' + 'ab'.repeat(32);
const ENDPOINT = 'https://host.example.invalid';
const A = 1433n;
const SID = '1433';
const KEY = new Uint8Array(32).fill(7);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
let nonceSeq = 0;

/** Seal like the node (wire.rs seal): XChaCha20-Poly1305 with the session key under `aad`. */
function seal(plaintext: string, aad: string) {
  const nonce = new Uint8Array(24).fill(++nonceSeq % 250);
  const ct = xchacha20poly1305(KEY, nonce, new TextEncoder().encode(aad)).encrypt(new TextEncoder().encode(plaintext));
  return { ciphertextHex: hex(ct), nonceHex: hex(nonce), aadHex: hex(new TextEncoder().encode('ignored')) };
}

function stubVersion(capabilities: unknown) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (!String(url).endsWith('/v1/version')) throw new Error(`unexpected fetch ${url}`);
    if (capabilities === 'network') throw new TypeError('fetch failed');
    return { ok: true, status: 200, json: async () => ({ features: [], capabilities }) } as any;
  }));
}

function manager(capabilities: unknown = { toolCalling: true, imageInput: true }) {
  stubVersion(capabilities);
  const storage = { storeConversation: vi.fn(), updateConversationMetadata: vi.fn(async () => {}), appendMessages: vi.fn(async () => {}), loadConversation: vi.fn(async () => null) };
  const payment = { completeSession: vi.fn(async () => '0xtx'), signer: { getAddress: async () => HOST } };
  const mgr: any = new SessionManager(payment as any, storage as any);
  mgr.initialized = true;
  mgr.encryptionManager = new EncryptionManager(Wallet.createRandom() as any);
  mgr.hostManager = fakeHostManager();
  mgr.setSessionJobReader(() => ({ getSessionJobOnChain: async () => ({ status: 0, startTime: BigInt(Math.floor(Date.now() / 1000)), maxDuration: 3600n }) }));
  mgr.registerExternalSession({ sessionId: A, jobId: 1808n, endpoint: ENDPOINT, hostAddress: HOST, model: MODEL, chainId: 84532, conversationLog: false });
  const ws: any = new FakeWs();
  ws.disconnect = vi.fn(async () => {});
  ws.messages = [] as any[];
  ws.cancels = [] as any[];
  mgr.wsClient = ws; mgr.wsSessionId = SID; mgr.sessionKey = KEY;
  mgr.watchConnectionIdentity(ws);
  mgr.sessionKeyGeneration = 1; mgr.sessionKeyClient = ws;
  mgr.sessionCrypto.set(SID, { key: KEY, messageIndex: 0 });
  vi.spyOn(mgr, 'sendEncryptedInit').mockResolvedValue(KEY);
  return { mgr, ws, storage };
}

/** The frames a node sends for a vector's reply, under the request id the SDK sent. */
function framesFor(v: any, id: string): any[] {
  const g = v.generation;
  const texts: string[] = g.pieces ? g.pieces.map((p: any) => p.text) : (g.raw_text.match(/[\s\S]{1,5}/g) ?? []);
  if (g.pieces && g.think_opener && texts.length) texts[0] = g.think_opener + texts[0];
  const changes: any[] = v.changes?.list ?? [];
  const frames: any[] = [];
  const chunk = (index: number, text: string, tokens: number, extra: Record<string, unknown> = {}, parsed?: any[]) => ({
    type: 'encrypted_chunk', session_id: SID, id, tokens, ...extra,
    payload: { ...seal(text, aadChunk(index, id)), index, ...(parsed ? { parsed: seal(JSON.stringify(parsed), aadParsed(index, id)) } : {}) },
  });
  const rest = changes.slice(texts.length);
  // A cancelled turn has no last empty chunk: its remaining changes ride on the last chunk sent
  const last = g.ended === 'cancelled' ? texts.length - 1 : -1;
  texts.forEach((t, i) => {
    const mine = [...(changes[i] !== undefined ? [changes[i]] : []), ...(i === last ? rest : [])];
    frames.push(chunk(i, t, 1, {}, mine.length ? mine : undefined));
  });
  if (g.ended === 'cancelled') return [...frames, { type: 'stream_end', id, reason: 'cancelled', finish_reason: 'cancelled', tokens_used: texts.length }];
  frames.push(chunk(texts.length, '', 0, { final: true }, rest.length ? rest : undefined));
  frames.push({
    type: 'encrypted_response', session_id: SID, id,
    payload: { ...seal('stop', aadResponse(id)), ...(v.message ? { message: seal(JSON.stringify(v.message), aadMessage(id)) } : {}) },
  });
  frames.push({ type: 'stream_end', id, reason: 'complete', finish_reason: g.ended, tokens_used: texts.length, usage: { prompt_tokens: 10, completion_tokens: texts.length, total_tokens: 10 + texts.length, context_window_size: 131072 } });
  return frames;
}

/** The host answers each encrypted_message with `reply(id)`'s frames, one per task as on a socket. */
function hostAnswers(ws: any, reply: (id: string, msg: any) => any[]) {
  ws.sendWithoutResponse = vi.fn(async (m: any) => {
    if (m.type === 'stream_cancel') { ws.cancels.push(m); return; }
    if (m.type !== 'encrypted_message') return;
    ws.messages.push(m);
    // In order, one per task, as a socket delivers them: each frame is scheduled only after the one before was emitted
    // (timers of different delays are not ordered against each other)
    const frames = reply(m.id, m);
    const next = (i: number) => { if (i < frames.length) setTimeout(() => { ws.emit(frames[i]); next(i + 1); }, 1); };
    next(0);
  });
}

const requestOf = (v: any) => {
  const p = v.request.payload;
  return { messages: p.messages, tools: p.tools, ...(p.tool_choice ? { toolChoice: p.tool_choice } : {}), ...(typeof p.parallel_tool_calls === 'boolean' ? { parallelToolCalls: p.parallel_tool_calls } : {}) };
};

beforeEach(() => { nonceSeq = 0; vi.mocked(readToolCallingSupport).mockClear(); for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('S1/S3: every vector, replayed as real encrypted frames', () => {
  it.each([...TEMPLATE, ...LIVE].filter(([, v]) => !v.error))('%s', async (_f, v) => {
    const { mgr, ws, storage } = manager();
    hostAnswers(ws, (id) => framesFor(v, id));
    const deltas: any[] = [];
    const raw: string[] = [];
    const turn = await mgr.sendMessagesStreaming(A, requestOf(v), { onDelta: (c: any) => deltas.push(c), onToken: (t: string) => raw.push(t) });
    expect(turn.rawText).toBe(v.generation.raw_text);
    expect(raw.join('')).toBe(v.generation.raw_text);
    expect(deltas).toEqual(v.changes?.list ?? []);
    if (v.message) {
      expect(turn.message).toEqual(v.message);
      expect(turn.cancelled).toBe(false);
    } else {
      expect(turn.message).toBeUndefined();
    }
    expect(storage.appendMessages).not.toHaveBeenCalled();   // S5: the client holds the conversation
    expect(storage.storeConversation).not.toHaveBeenCalled();
  });
});

describe('S4: what is sent', () => {
  it('one encrypted_message: messages and tools in the payload, no prompt, no search fields, a fresh string id', async () => {
    const { mgr, ws } = manager();
    const v = json('qwen4-35b-a3b--single-call.json');
    hostAnswers(ws, (id) => framesFor(v, id));
    await mgr.sendMessagesStreaming(A, { ...requestOf(v), images: [{ data: 'iVBORw0KGgo=', format: 'png', message: 0 }] }, {}, { maxTokens: 512, thinking: 'high', seed: 3 });
    expect(ws.messages).toHaveLength(1);
    const m = ws.messages[0];
    expect(typeof m.id).toBe('string');
    expect(m.id.length).toBeGreaterThan(8);
    for (const k of ['web_search', 'max_searches', 'search_queries']) expect(k in m).toBe(false);
    const payload = JSON.parse(mgr.encryptionManager.decryptMessage(KEY, m.payload));
    expect(payload).toMatchObject({ messages: v.request.payload.messages, tools: v.request.payload.tools, model: MODEL, max_tokens: 512, thinking: 'high', seed: 3, stream: true });
    expect(payload.images).toEqual([{ data: 'iVBORw0KGgo=', format: 'png', message: 0 }]);
    expect('prompt' in payload).toBe(false);
    expect(mgr.sessionCrypto.get(SID).messageIndex).toBe(1);
  });
});

describe('S2: refused before anything is sent where the host has not said it does tool calling', () => {
  it.each([
    ['capability false', { toolCalling: false }],
    ['capability absent (a node before 8.71.0)', { imageInput: true }],
    ['no capabilities at all', null],
    ['/v1/version unreadable', 'network'],
  ])('%s: TOOL_CALLING_UNAVAILABLE, source sdk; no frame, index unchanged', async (_n, caps) => {
    const { mgr, ws } = manager(caps);
    hostAnswers(ws, () => []);
    const err: any = await mgr.sendMessagesStreaming(A, { messages: [{ role: 'user', content: 'hi' }] }).catch((e: any) => e);
    expect(err).toBeInstanceOf(SDKError);
    expect(err).toMatchObject({ code: 'TOOL_CALLING_UNAVAILABLE', details: expect.objectContaining({ source: 'sdk', retryable: false }) });
    expect(ws.messages).toHaveLength(0);
    expect(mgr.sessionCrypto.get(SID).messageIndex).toBe(0);
  });

  it('an unencrypted session and a LoRA session are refused the same way', async () => {
    for (const set of [(m: any) => { m.getSession(SID).encryption = false; }, (m: any) => { m.getSession(SID).lora = { id: 'x' }; }]) {
      const { mgr, ws } = manager();
      set(mgr);
      hostAnswers(ws, () => []);
      await expect(mgr.sendMessagesStreaming(A, { messages: [{ role: 'user', content: 'hi' }] })).rejects.toMatchObject({ code: 'TOOL_CALLING_UNAVAILABLE' });
      expect(ws.messages).toHaveLength(0);
    }
  });

  it('a host that answered is asked once per session; a failed read is asked again', async () => {
    const { mgr, ws } = manager();
    const v = json('qwen4-35b-a3b--messages-without-tools.json');
    hostAnswers(ws, (id) => framesFor(v, id));
    await mgr.sendMessagesStreaming(A, requestOf(v));
    await mgr.sendMessagesStreaming(A, requestOf(v));
    expect(vi.mocked(readToolCallingSupport)).toHaveBeenCalledTimes(1);
    expect(await mgr.getToolCallingSupport(A)).toBe('supported');
  });

  it('a failed read is not kept: the next turn asks again', async () => {
    const { mgr, ws } = manager('network');
    hostAnswers(ws, () => []);
    await mgr.sendMessagesStreaming(A, { messages: [{ role: 'user', content: 'hi' }] }).catch(() => {});
    await mgr.sendMessagesStreaming(A, { messages: [{ role: 'user', content: 'hi' }] }).catch(() => {});
    expect(vi.mocked(readToolCallingSupport)).toHaveBeenCalledTimes(2);
  });
});

describe('S3: an object bound to another request or place is never taken', () => {
  const v = json('qwen4-35b-a3b--single-call.json');
  it.each([
    ['a raw chunk sealed under the prompt path\'s AAD', (f: any[], id: string) => { f[0].payload = { ...seal('x', 'chunk_0'), index: 0 }; return f; }],
    ['a raw chunk of another request', (f: any[]) => { f[0].payload = { ...seal('x', aadChunk(0, 'other')), index: 0 }; return f; }],
    ['a raw chunk moved to another index', (f: any[], id: string) => { f[1].payload = { ...seal('x', aadChunk(0, id)), index: 1 }; return f; }],
    ['changes of another request', (f: any[]) => { f[0].payload.parsed = seal('[]', aadParsed(0, 'other')); return f; }],
    ['a final message of another request', (f: any[]) => { const r = f.find((x) => x.type === 'encrypted_response'); r.payload.message = seal(JSON.stringify(v.message), aadMessage('other')); return f; }],
    ['an encrypted_response word of another request', (f: any[]) => { const r = f.find((x) => x.type === 'encrypted_response'); Object.assign(r.payload, seal('stop', aadResponse('other'))); return f; }],
  ])('%s: DECRYPTION_FAILED, the turn ends', async (_n, tamper) => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => tamper(framesFor(v, id), id));
    await expect(mgr.sendMessagesStreaming(A, requestOf(v))).rejects.toMatchObject({ code: 'DECRYPTION_FAILED' });
  });

  it('frames naming another request (a late refusal, another reply\'s end) are not taken by this turn', async () => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => [
      { type: 'error', id: 'another-request', session_id: SID, code: 'TOOL_CALLING_INVALID_REQUEST', message: 'late' },
      { type: 'stream_end', id: 'another-request', reason: 'error', tokens_used: 0 },
      ...framesFor(v, id),
    ]);
    await expect(mgr.sendMessagesStreaming(A, requestOf(v))).resolves.toMatchObject({ message: v.message });
  });

  it('a message that does not follow the contract: TOOL_CALLING_PROTOCOL_ERROR', async () => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => { const f = framesFor(v, id); const r = f.find((x) => x.type === 'encrypted_response'); r.payload.message = seal('{"role":"assistant"}', aadMessage(id)); return f; });
    await expect(mgr.sendMessagesStreaming(A, requestOf(v))).rejects.toMatchObject({ code: 'TOOL_CALLING_PROTOCOL_ERROR' });
  });
});

describe('S1: a turn that ends without a message', () => {
  it('cancelled by the caller: stream_cancel sent, cancelled true, the raw text so far, no message', async () => {
    const { mgr, ws } = manager();
    const v = json('qwen4-35b-a3b--single-call.json');
    const ac = new AbortController();
    hostAnswers(ws, (id) => framesFor(v, id).slice(0, 3));
    const turn = mgr.sendMessagesStreaming(A, requestOf(v), { onToken: () => { if (!ac.signal.aborted) ac.abort(); } }, { signal: ac.signal });
    await expect(turn).resolves.toMatchObject({ cancelled: true, message: undefined });
    expect(ws.cancels).toEqual([{ type: 'stream_cancel', session_id: SID, reason: 'user_cancelled' }]);
  });

  it('the engine failed: the node\'s "Error: …" last chunk is left out of the raw text; no message', async () => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => [
      { type: 'encrypted_chunk', session_id: SID, id, tokens: 1, payload: { ...seal('Hel', aadChunk(0, id)), index: 0 } },
      { type: 'encrypted_chunk', session_id: SID, id, tokens: 0, final: true, payload: { ...seal('Error: decode failed', aadChunk(1, id)), index: 1 } },
      { type: 'encrypted_response', session_id: SID, id, payload: seal('error', aadResponse(id)) },
      { type: 'stream_end', id, reason: 'error', tokens_used: 1 },
    ]);
    const turn = await mgr.sendMessagesStreaming(A, { messages: [{ role: 'user', content: 'hi' }] });
    expect(turn).toMatchObject({ rawText: 'Hel', cancelled: false });
    expect(turn.message).toBeUndefined();
  });
});

describe('S6: the host\'s refusals, typed', () => {
  it.each(json('refusals.json').map((r: any) => [r.name, r] as const))('%s', async (_n, r: any) => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => r.frames.map((f: any) => ({ ...f, id, session_id: SID })));
    const err: any = await mgr.sendMessagesStreaming(A, { messages: [{ role: 'user', content: 'hi' }] }).catch((e: any) => e);
    expect(err).toBeInstanceOf(SDKError);
    expect(err).toMatchObject({ code: r.frames[0].code, details: expect.objectContaining({ nodeCode: r.frames[0].code, retryable: false }) });
    expect(err.message).toBe(r.frames[0].message);
    expect(mgr.getSession(SID).status).toBe('active');
  });

  it('a conversation that no longer fits: ContextLimitError with the two counts', async () => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => [
      { type: 'error', id, session_id: SID, code: 'TOKEN_LIMIT_EXCEEDED', message: 'too long', prompt_tokens: 140000, context_window_size: 131072 },
      { type: 'stream_end', id, reason: 'error', tokens_used: 0 },
    ]);
    const err: any = await mgr.sendMessagesStreaming(A, { messages: [{ role: 'user', content: 'hi' }] }).catch((e: any) => e);
    expect(err).toBeInstanceOf(ContextLimitError);
    expect(err).toMatchObject({ code: 'TOKEN_LIMIT_EXCEEDED', promptTokens: 140000, contextWindowSize: 131072 });
  });
});

describe('Review round 1: a turn that ends here leaves nothing running or listening', () => {
  const v = json('qwen4-35b-a3b--single-call.json');

  it('R1 a failure of ours mid-stream (a frame that does not decrypt) cancels the host\'s generation', async () => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => { const f = framesFor(v, id); f[1].payload = { ...seal('x', aadChunk(1, 'other')), index: 1 }; return f; });
    await expect(mgr.sendMessagesStreaming(A, requestOf(v))).rejects.toMatchObject({ code: 'DECRYPTION_FAILED' });
    expect(ws.cancels).toEqual([{ type: 'stream_cancel', session_id: SID, reason: 'user_cancelled' }]);
  });

  it('R1 a host refusal ended the turn itself: nothing to cancel', async () => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => [{ type: 'error', id, session_id: SID, code: 'TOOL_CALLING_INVALID_REQUEST', message: 'no' }, { type: 'stream_end', id, reason: 'error', tokens_used: 0 }]);
    await expect(mgr.sendMessagesStreaming(A, requestOf(v))).rejects.toMatchObject({ code: 'TOOL_CALLING_INVALID_REQUEST' });
    expect(ws.cancels).toEqual([]);
  });

  it('R2 a stream_end that never comes does not cost the finished message (3 s after encrypted_response)', async () => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => framesFor(v, id).filter((f) => f.type !== 'stream_end'));
    const t0 = Date.now();
    await expect(mgr.sendMessagesStreaming(A, requestOf(v))).resolves.toMatchObject({ message: v.message, cancelled: false });
    expect(Date.now() - t0).toBeLessThan(10000);
  }, 20000);

  it('R3 a signal already aborted: nothing is sent at all, not even a cancel', async () => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => framesFor(v, id));
    const ac = new AbortController(); ac.abort();
    await expect(mgr.sendMessagesStreaming(A, requestOf(v), {}, { signal: ac.signal })).resolves.toMatchObject({ cancelled: true });
    expect(ws.messages).toHaveLength(0);
    expect(ws.cancels).toHaveLength(0);
  });

  it('R3 an abort after the turn ended cancels nothing', async () => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => framesFor(v, id));
    const ac = new AbortController();
    await mgr.sendMessagesStreaming(A, requestOf(v), {}, { signal: ac.signal });
    ac.abort();
    expect(ws.cancels).toHaveLength(0);
  });

  it.each([
    ['a chunk repeated', (f: any[]) => [f[0], f[1], f[1], ...f.slice(2)]],
    ['a chunk skipped', (f: any[]) => [f[0], ...f.slice(2)]],
  ])('R4 %s: TOOL_CALLING_PROTOCOL_ERROR, and the host is told to stop', async (_n, mangle) => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => mangle(framesFor(v, id)));
    await expect(mgr.sendMessagesStreaming(A, requestOf(v))).rejects.toMatchObject({ code: 'TOOL_CALLING_PROTOCOL_ERROR' });
    expect(ws.cancels).toHaveLength(1);
  });

  it('N1 clearSessions forgets what hosts said about tool calling', async () => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => framesFor(v, id));
    await mgr.sendMessagesStreaming(A, requestOf(v));
    mgr.clearSessions();
    expect(mgr.toolCallingBySession.size).toBe(0);
  });

  it('N2 the host refusing TOOL_CALLING_UNAVAILABLE drops the kept answer: the next call asks the host again', async () => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => [{ type: 'error', id, session_id: SID, code: 'TOOL_CALLING_UNAVAILABLE', message: 'model changed' }, { type: 'stream_end', id, reason: 'error', tokens_used: 0 }]);
    await expect(mgr.sendMessagesStreaming(A, requestOf(v))).rejects.toMatchObject({ code: 'TOOL_CALLING_UNAVAILABLE' });
    await mgr.getToolCallingSupport(A);
    expect(vi.mocked(readToolCallingSupport)).toHaveBeenCalledTimes(2);
  });

  it('N3 an onTokenUsage that throws does not fail a finished turn', async () => {
    const { mgr, ws } = manager();
    hostAnswers(ws, (id) => framesFor(v, id));
    await expect(mgr.sendMessagesStreaming(A, requestOf(v), {}, { onTokenUsage: () => { throw new Error('page bug'); } })).resolves.toMatchObject({ message: v.message });
  });
});

describe('1.39.49 K1: Stop on a tool-calling turn reads the cancelled stream_end', () => {
  const v = json('qwen4-35b-a3b--single-call.json');
  it('its usage is reported; chunks after Stop are not taken; cancelled true, no message', async () => {
    const { mgr, ws } = manager();
    const ac = new AbortController();
    const onTokenUsage = vi.fn();
    const raw: string[] = [];
    hostAnswers(ws, (id) => {
      const f = framesFor(v, id);
      return [f[0], f[1], { type: 'stream_end', id, reason: 'cancelled', finish_reason: 'cancelled', tokens_used: 2 }];
    });
    const turn = await mgr.sendMessagesStreaming(A, requestOf(v), { onToken: (t: string) => { raw.push(t); if (!ac.signal.aborted) ac.abort(); } }, { signal: ac.signal, onTokenUsage });
    expect(turn).toMatchObject({ cancelled: true, message: undefined });
    expect(raw).toHaveLength(1);
    expect(turn.rawText).toBe(raw[0]);
    expect(onTokenUsage).toHaveBeenCalledWith(expect.objectContaining({ llmTokens: 2 }));
    expect(ws.cancels).toHaveLength(1);
  });
});

it('1.39.49 K2 a tool-calling turn that reports no usage does not show the previous turn\'s', async () => {
  const v = json('qwen4-35b-a3b--single-call.json');
  const { mgr, ws } = manager();
  hostAnswers(ws, (id) => framesFor(v, id));
  await mgr.sendMessagesStreaming(A, requestOf(v));
  expect(mgr.getLastTokenUsage(A)).toBeDefined();
  const ac = new AbortController();
  hostAnswers(ws, (id) => framesFor(v, id).slice(0, 2));   // Stop, and the cancelled stream_end is lost
  await mgr.sendMessagesStreaming(A, requestOf(v), { onToken: () => { if (!ac.signal.aborted) ac.abort(); } }, { signal: ac.signal });
  expect(mgr.getLastTokenUsage(A)).toBeUndefined();
}, 15000);

describe('1.39.49 review: a stopped tool turn resolves, never rejects', () => {
  const v = json('qwen4-35b-a3b--single-call.json');
  it.each([
    ['the connection replaced', (mgr: any) => { mgr.sessionKeyClient = {}; mgr.handleConnectionChange(2); }],
    ['a host error frame', (_mgr: any, ws: any, id: string) => ws.emit({ type: 'error', id, session_id: SID, code: 'INFERENCE_FAILED', message: 'x' })],
  ])('%s during the wait', async (_n, after) => {
    const { mgr, ws } = manager();
    const ac = new AbortController();
    let sentId = '';
    hostAnswers(ws, (id) => { sentId = id; return framesFor(v, id).slice(0, 2); });
    const p = mgr.sendMessagesStreaming(A, requestOf(v), { onToken: () => { if (!ac.signal.aborted) { ac.abort(); setTimeout(() => after(mgr, ws, sentId), 20); } } }, { signal: ac.signal });
    await expect(p).resolves.toMatchObject({ cancelled: true, message: undefined });
  }, 15000);
});
