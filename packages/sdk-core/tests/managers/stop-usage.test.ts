// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.49 (docs/development/IMPLEMENTATION-STOP-USAGE.md K1–K3): on Stop the chat paths read the host's cancelled
 * stream_end for up to 3 s, so the turn's own usage is reported; a turn that reports none never shows the previous
 * reply's usage (the UI developer's finding: the page added the previous reply's usage to its total).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionManager } from '../../src/managers/SessionManager';
import { SDK_CAPABILITIES } from '../../src/capabilities';
import { FakeWs, makeFakeEncryptionManager, fakeHostManager } from '../helpers/session-doubles';

const HOST = '0x' + '4'.repeat(40);
const MODEL = '0x' + 'ab'.repeat(32);
const ENDPOINT = 'https://host.example.invalid';
const A = 1433n;
const KEY = new Uint8Array(32).fill(1);
const flush = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function manager() {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ features: [] }) })));
  const storage = { storeConversation: vi.fn(), updateConversationMetadata: vi.fn(async () => {}), appendMessages: vi.fn(async () => {}), loadConversation: vi.fn(async () => null) };
  const payment = { completeSession: vi.fn(async () => '0xtx'), signer: { getAddress: async () => HOST } };
  const mgr: any = new SessionManager(payment as any, storage as any);
  mgr.initialized = true;
  mgr.encryptionManager = makeFakeEncryptionManager();
  mgr.hostManager = fakeHostManager();
  mgr.setSessionJobReader(() => ({ getSessionJobOnChain: async () => ({ status: 0, startTime: BigInt(Math.floor(Date.now() / 1000)), maxDuration: 3600n }) }));
  mgr.registerExternalSession({ sessionId: A, jobId: 1820n, endpoint: ENDPOINT, hostAddress: HOST, model: MODEL, chainId: 84532, conversationLog: false });
  const ws: any = new FakeWs();
  ws.disconnect = vi.fn(async () => {});
  ws.cancels = [] as any[];
  const send = ws.sendWithoutResponse.bind(ws);
  ws.sendWithoutResponse = vi.fn(async (m: any) => { if (m.type === 'stream_cancel') ws.cancels.push(m); return send(m); });
  mgr.wsClient = ws; mgr.wsSessionId = A.toString(); mgr.sessionKey = KEY;
  mgr.watchConnectionIdentity(ws);
  mgr.sessionKeyGeneration = 1; mgr.sessionKeyClient = ws;
  mgr.sessionCrypto.set(A.toString(), { key: KEY, messageIndex: 0 });
  vi.spyOn(mgr, 'sendEncryptedInit').mockResolvedValue(KEY);
  return { mgr, ws };
}

const chunk = (id: unknown) => ({ type: 'encrypted_chunk', session_id: '1433', id, payload: { ciphertextHex: 'c', nonceHex: 'n', aadHex: 'a' } });
const end = (id: unknown, tokens: number, reason = 'complete') => ({ type: 'stream_end', id, reason, finish_reason: reason === 'cancelled' ? 'cancelled' : 'stop', tokens_used: tokens });

/** One earlier turn that reported 40 tokens, so a stale figure would show. */
async function earlierTurn(mgr: any, ws: any) {
  vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementationOnce(async (...a: any[]) => {
    setTimeout(() => { ws.emit(chunk(a[6])); setTimeout(() => ws.emit(end(a[6], 40)), 1); }, 0);   // the end after the chunk, always
  });
  await mgr.sendPromptStreaming(A, 'first', () => {});
  expect(mgr.getLastTokenUsage(A).llmTokens).toBe(40);
}

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('K1 encrypted chat: Stop reads the cancelled turn\'s usage', () => {
  it('the cancelled stream_end\'s usage reaches onTokenUsage and getLastTokenUsage; the reply is as it stood at Stop', async () => {
    const { mgr, ws } = manager();
    await earlierTurn(mgr, ws);
    const ac = new AbortController();
    const tokens: string[] = [];
    const onTokenUsage = vi.fn();
    vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementationOnce(async (...a: any[]) => {
      setTimeout(() => ws.emit(chunk(a[6])), 0);
      setTimeout(() => ws.emit(chunk(a[6])), 30);          // after Stop: not part of the reply
      setTimeout(() => ws.emit(end(a[6], 5, 'cancelled')), 60);
    });
    const reply = await mgr.sendPromptStreaming(A, 'second', (t: string) => { tokens.push(t); if (!ac.signal.aborted) ac.abort(); }, { signal: ac.signal, onTokenUsage });
    expect(reply).toBe('plain');
    expect(tokens).toEqual(['plain']);
    expect(ws.cancels).toHaveLength(1);
    expect(onTokenUsage).toHaveBeenCalledWith(expect.objectContaining({ llmTokens: 5 }));
    expect(mgr.getLastTokenUsage(A).llmTokens).toBe(5);
  });

  it('K2 no stream_end after Stop: resolves within ~3 s, and the previous reply\'s usage is not reported as this one\'s', async () => {
    const { mgr, ws } = manager();
    await earlierTurn(mgr, ws);
    const ac = new AbortController();
    vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementationOnce(async (...a: any[]) => { setTimeout(() => ws.emit(chunk(a[6])), 0); });
    const t0 = Date.now();
    await mgr.sendPromptStreaming(A, 'second', () => { if (!ac.signal.aborted) ac.abort(); }, { signal: ac.signal });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(mgr.getLastTokenUsage(A)).toBeUndefined();
  }, 15000);

  it('K3 already aborted: nothing sent, nothing waited for', async () => {
    const { mgr, ws } = manager();
    const ac = new AbortController(); ac.abort();
    const send = vi.spyOn(mgr, 'sendEncryptedMessage');
    const t0 = Date.now();
    await mgr.sendPromptStreaming(A, 'x', () => {}, { signal: ac.signal });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(ws.cancels).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('an abort after the reply ended cancels nothing', async () => {
    const { mgr, ws } = manager();
    const ac = new AbortController();
    vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementationOnce(async (...a: any[]) => {
      setTimeout(() => { ws.emit(chunk(a[6])); setTimeout(() => ws.emit(end(a[6], 7)), 1); }, 0);
    });
    await mgr.sendPromptStreaming(A, 'x', () => {}, { signal: ac.signal });
    ac.abort();
    await flush(5);
    expect(ws.cancels).toHaveLength(0);
  });
});

describe('K1 plaintext chat: Stop reads the cancelled turn\'s usage', () => {
  it('the cancelled stream_end is read; the reply is as it stood at Stop', async () => {
    const { mgr, ws } = manager();
    mgr.getSession('1433').encryption = false;
    vi.spyOn(mgr, 'sendPlaintextInit').mockResolvedValue(undefined);
    const ac = new AbortController();
    const onTokenUsage = vi.fn();
    ws.sendMessage = vi.fn(() => {
      setTimeout(() => ws.emit({ type: 'stream_chunk', content: 'Hel' }), 0);
      setTimeout(() => ws.emit({ type: 'stream_chunk', content: 'lo' }), 30);   // after Stop
      setTimeout(() => ws.emit({ type: 'stream_end', reason: 'cancelled', finish_reason: 'cancelled', tokens_used: 3 }), 60);
      return new Promise(() => {});   // no response frame for a cancelled turn
    });
    const tokens: string[] = [];
    const t0 = Date.now();
    const reply = await mgr.sendPromptStreaming(A, 'x', (t: string) => { tokens.push(t); if (!ac.signal.aborted) ac.abort(); }, { signal: ac.signal, onTokenUsage, maxTokens: 100 });
    expect(Date.now() - t0).toBeLessThan(1500);   // ends when the cancelled stream_end arrives, not at the 3 s limit
    expect(reply).toBe('Hel');
    expect(tokens).toEqual(['Hel']);
    expect(onTokenUsage).toHaveBeenCalledWith(expect.objectContaining({ llmTokens: 3 }));
  });
});

it('capability flag stopReadsCancelledUsage', () => {
  expect((SDK_CAPABILITIES as any).stopReadsCancelledUsage).toBe(true);
});

describe('Review: a stopped call resolves with the reply as it stood, never rejects', () => {
  it('the connection replaced during the 3 s wait (encrypted)', async () => {
    const { mgr, ws } = manager();
    const ac = new AbortController();
    vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementationOnce(async (...a: any[]) => {
      setTimeout(() => ws.emit(chunk(a[6])), 0);
      setTimeout(() => { mgr.sessionKeyClient = {}; mgr.handleConnectionChange(2); }, 50);
    });
    await expect(mgr.sendPromptStreaming(A, 'x', () => { if (!ac.signal.aborted) ac.abort(); }, { signal: ac.signal })).resolves.toBe('plain');
  });

  it('a host error frame during the wait (encrypted)', async () => {
    const { mgr, ws } = manager();
    const ac = new AbortController();
    vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementationOnce(async (...a: any[]) => {
      setTimeout(() => ws.emit(chunk(a[6])), 0);
      setTimeout(() => ws.emit({ type: 'error', id: a[6], session_id: '1433', code: 'TOKEN_LIMIT_EXCEEDED', message: 'too long', prompt_tokens: 9, context_window_size: 8 }), 40);
    });
    await expect(mgr.sendPromptStreaming(A, 'x', () => { if (!ac.signal.aborted) ac.abort(); }, { signal: ac.signal })).resolves.toBe('plain');
  });
});

it('Review: plaintext, the send failing during the wait (e.g. its 30 s limit): the reply as it stood', async () => {
  const { mgr, ws } = manager();
  mgr.getSession('1433').encryption = false;
  vi.spyOn(mgr, 'sendPlaintextInit').mockResolvedValue(undefined);
  const ac = new AbortController();
  ws.sendMessage = vi.fn(() => {
    setTimeout(() => ws.emit({ type: 'stream_chunk', content: 'Hel' }), 0);
    return new Promise((_r, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'WS_TIMEOUT' })), 40));
  });
  await expect(mgr.sendPromptStreaming(A, 'x', () => { if (!ac.signal.aborted) ac.abort(); }, { signal: ac.signal, maxTokens: 100 })).resolves.toBe('Hel');
});
