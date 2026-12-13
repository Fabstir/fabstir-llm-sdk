// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.53 CS1 S1/S2/S4 and CL1 L1 on the messages path (docs/development/IMPLEMENTATION-CONVERSATION-SUMMARY-CS1.md;
 * contract v1.2 section 3a, node 8.79.0): a summary request carries exactly `history_compaction: {summary: true}` in the
 * encrypted payload, with no tools, images or sampling fields, and is never sent to a host that has not said
 * capabilities.conversationSummary true (an older host would bill the payload as a prompt). The node's worked example
 * (tests/fixtures/summary/summary-request.json, copied from docs/tool-calling-vectors) is the payload sent.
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


const VECTOR = JSON.parse(readFileSync(join(__dirname, '../fixtures/summary/summary-request.json'), 'utf8'));
const CONVERSATION = VECTOR.payload.messages;
const SUMMARY = 'The user asked to fix the parser build. Done: declared `tokens` before use in src/lexer.rs. Next: run the tests.';
const SUMMARY_HOST = { toolCalling: true, conversationSummary: true };

/** The node's answer to a summary request: the summary as an ordinary messages turn (contract 3a). */
function summaryFrames(id: string, o: { finish?: string; parse?: string; message?: boolean; depositExhausted?: boolean; left?: number } = {}): any[] {
  const texts = SUMMARY.match(/[\s\S]{1,20}/g)!;
  const frames: any[] = texts.map((t, i) => ({ type: 'encrypted_chunk', session_id: SID, id, tokens: 1, payload: { ...seal(t, aadChunk(i, id)), index: i } }));
  frames.push({ type: 'encrypted_chunk', session_id: SID, id, tokens: 0, final: true, payload: { ...seal('', aadChunk(texts.length, id)), index: texts.length } });
  const message = { role: 'assistant', content: SUMMARY, reasoning_content: '', tool_calls: [], finish_reason: o.finish ?? 'stop', parse: o.parse ?? 'ok', deltas_match: true };
  frames.push({ type: 'encrypted_response', session_id: SID, id, payload: { ...seal('stop', aadResponse(id)), ...(o.message === false ? {} : { message: seal(JSON.stringify(message), aadMessage(id)) }) } });
  frames.push({ type: 'stream_end', id, reason: 'complete', finish_reason: o.finish ?? 'stop', tokens_used: texts.length,
    usage: { prompt_tokens: 1812, completion_tokens: texts.length, total_tokens: 1812 + texts.length, context_window_size: 131072 },
    ...(o.depositExhausted ? { deposit_exhausted: true } : {}), ...(o.left !== undefined ? { deposit_tokens_left: o.left } : {}) });
  return frames;
}

describe('S1 what is sent', () => {
  it('the payload: exactly history_compaction {summary: true}, the messages, the model, stream; nothing the host does not read', async () => {
    const { mgr, ws } = manager(SUMMARY_HOST);
    hostAnswers(ws, (id) => summaryFrames(id));
    const turn = await mgr.sendMessagesStreaming(A, { messages: CONVERSATION, summary: true }, {}, { maxTokens: 512, temperature: 0.9, seed: 3, thinking: 'high' });
    expect(ws.messages).toHaveLength(1);
    const payload = JSON.parse(mgr.encryptionManager.decryptMessage(KEY, ws.messages[0].payload));
    expect(payload).toEqual({ history_compaction: { summary: true }, messages: VECTOR.payload.messages, model: MODEL, stream: true });
    expect(turn.message.content).toBe(SUMMARY);
    expect(turn.message.tool_calls).toEqual([]);
    expect(turn.finishReason).toBe('stop');
  });

  it('a conversation that ends with an assistant message is sent (a user compacts after the model answered)', async () => {
    const { mgr, ws } = manager(SUMMARY_HOST);
    hostAnswers(ws, (id) => summaryFrames(id));
    expect(CONVERSATION[CONVERSATION.length - 1].role).toBe('assistant');
    await expect(mgr.sendMessagesStreaming(A, { messages: CONVERSATION, summary: true })).resolves.toBeTruthy();
  });

  it.each([
    ['tools', { tools: [{ type: 'function', function: { name: 'shell', parameters: { type: 'object' } } }] }, 'tools'],
    ['images', { images: [{ data: 'iVBORw0KGgo=', format: 'png', message: 1 }] }, 'images'],
  ])('%s on a summary request: refused here, typed, before any contact', async (_l, extra, field) => {
    const { mgr, ws } = manager(SUMMARY_HOST);
    hostAnswers(ws, (id) => summaryFrames(id));
    const err: any = await mgr.sendMessagesStreaming(A, { messages: CONVERSATION, summary: true, ...extra }).catch((e: any) => e);
    expect(err).toMatchObject({ code: 'TOOL_CALLING_INVALID_REQUEST', details: expect.objectContaining({ source: 'sdk', field }) });
    expect(ws.messages).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('an empty tools list or no images is fine', async () => {
    const { mgr, ws } = manager(SUMMARY_HOST);
    hostAnswers(ws, (id) => summaryFrames(id));
    await mgr.sendMessagesStreaming(A, { messages: CONVERSATION, summary: true, tools: [], images: [] });
    const payload = JSON.parse(mgr.encryptionManager.decryptMessage(KEY, ws.messages[0].payload));
    expect('tools' in payload || 'images' in payload).toBe(false);
  });
});

describe('review round 1', () => {
  it.each([['a string', 'true'], ['a number', 1], ['false', false]])('summary %s: refused here (only true asks for a summary), nothing sent', async (_l, v) => {
    const { mgr, ws } = manager(SUMMARY_HOST);
    hostAnswers(ws, (id) => summaryFrames(id));
    const err: any = await mgr.sendMessagesStreaming(A, { messages: CONVERSATION, summary: v } as any).catch((e: any) => e);
    expect(err).toMatchObject({ code: 'TOOL_CALLING_INVALID_REQUEST', details: expect.objectContaining({ source: 'sdk', field: 'summary' }) });
    expect(ws.messages).toHaveLength(0);
  });
});

describe('S2 never to a host that has not said conversationSummary', () => {
  it.each([
    ['tool calling, no summary field (8.71.0 to 8.78.0)', { toolCalling: true }],
    ['said false', { toolCalling: true, conversationSummary: false }],
    ['not a boolean', { toolCalling: true, conversationSummary: 'true' }],
    ['no capabilities (before 8.67.2)', undefined],
    ['no answer', 'network'],
  ])('%s: CONVERSATION_SUMMARY_UNAVAILABLE, nothing sent', async (_l, caps) => {
    const { mgr, ws } = manager(caps);
    hostAnswers(ws, (id) => summaryFrames(id));
    const err: any = await mgr.sendMessagesStreaming(A, { messages: CONVERSATION, summary: true }).catch((e: any) => e);
    expect(err).toBeInstanceOf(SDKError);
    expect(err).toMatchObject({ code: 'CONVERSATION_SUMMARY_UNAVAILABLE', details: expect.objectContaining({ source: 'sdk', retryable: false }) });
    expect(ws.messages).toHaveLength(0);
  });

  it('an unencrypted session or a LoRA session: refused the same way', async () => {
    for (const change of [(s: any) => { s.encryption = false; }, (s: any) => { s.lora = 'adapter'; }]) {
      const { mgr, ws } = manager(SUMMARY_HOST);
      change(mgr.getSession(SID));
      const err: any = await mgr.sendMessagesStreaming(A, { messages: CONVERSATION, summary: true }).catch((e: any) => e);
      expect(err.code).toBe('CONVERSATION_SUMMARY_UNAVAILABLE');
      expect(ws.messages).toHaveLength(0);
    }
  });

  it('getConversationSummarySupport: supported / unsupported / unknown; asked once per session once the host answered', async () => {
    const { mgr } = manager(SUMMARY_HOST);
    expect(await mgr.getConversationSummarySupport(A)).toBe('supported');
    expect(await mgr.getConversationSummarySupport(A)).toBe('supported');
    expect((fetch as any).mock.calls.length).toBe(1);
    expect(await manager({ toolCalling: true, conversationSummary: false }).mgr.getConversationSummarySupport(A)).toBe('unsupported');
    expect(await manager({ toolCalling: true }).mgr.getConversationSummarySupport(A)).toBe('unknown');
  });

  it('a failed read is not kept: the next request asks again', async () => {
    const { mgr } = manager('network');
    expect(await mgr.getConversationSummarySupport(A)).toBe('unknown');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ features: [], capabilities: SUMMARY_HOST }) })));
    expect(await mgr.getConversationSummarySupport(A)).toBe('supported');
  });

  it('an ordinary messages turn is not affected by the summary capability: a host without tool calling still refuses it', async () => {
    const { mgr, ws } = manager({ toolCalling: false, conversationSummary: true });
    const err: any = await mgr.sendMessagesStreaming(A, { messages: [{ role: 'user', content: 'hi' }] }).catch((e: any) => e);
    expect(err.code).toBe('TOOL_CALLING_UNAVAILABLE');
    expect(ws.messages).toHaveLength(0);
  });
});

describe('CL1 L1 and S3 on the messages path', () => {
  it('depositTokensLeft and the host\'s two counts reach onTokenUsage on a summary turn', async () => {
    const { mgr, ws } = manager(SUMMARY_HOST);
    hostAnswers(ws, (id) => summaryFrames(id, { left: 0 }));
    const onTokenUsage = vi.fn();
    await mgr.sendMessagesStreaming(A, { messages: CONVERSATION, summary: true }, {}, { onTokenUsage });
    expect(onTokenUsage.mock.calls[0][0]).toMatchObject({ depositTokensLeft: 0, promptTokens: 1812, completionTokens: SUMMARY.match(/[\s\S]{1,20}/g)!.length });
  });
});
