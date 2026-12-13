// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.50 (docs/development/IMPLEMENTATION-CLIENT-HELD-MARK.md M1): PromptOptions.clientHeldConversation puts
 * `client_held_conversation: true` in the encrypted payload (node 8.72.0, feature client-held-conversation-mark): the
 * prompt is the whole conversation, the host adds no stored history and stores nothing. Off by default: the UI's chat,
 * whose history the host holds, is unchanged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionManager } from '../../src/managers/SessionManager';
import { SDK_CAPABILITIES } from '../../src/capabilities';
import { FakeWs, makeFakeEncryptionManager, fakeHostManager } from '../helpers/session-doubles';

const HOST = '0x' + '4'.repeat(40);
const MODEL = '0x' + 'ab'.repeat(32);
const A = 1433n;
const KEY = new Uint8Array(32).fill(1);

function manager() {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ features: [] }) })));
  const storage = { storeConversation: vi.fn(), updateConversationMetadata: vi.fn(async () => {}), appendMessages: vi.fn(async () => {}), loadConversation: vi.fn(async () => null) };
  const mgr: any = new SessionManager({ completeSession: vi.fn(), signer: { getAddress: async () => HOST } } as any, storage as any);
  mgr.initialized = true;
  mgr.encryptionManager = makeFakeEncryptionManager();
  mgr.hostManager = fakeHostManager();
  mgr.setSessionJobReader(() => ({ getSessionJobOnChain: async () => ({ status: 0, startTime: BigInt(Math.floor(Date.now() / 1000)), maxDuration: 3600n }) }));
  mgr.registerExternalSession({ sessionId: A, jobId: 1823n, endpoint: 'https://host.example.invalid', hostAddress: HOST, model: MODEL, chainId: 84532, conversationLog: false });
  const ws: any = new FakeWs();
  ws.disconnect = vi.fn(async () => {});
  ws.frames = [] as any[];
  ws.sendWithoutResponse = vi.fn(async (m: any) => {
    ws.frames.push(m);
    if (m.type === 'encrypted_message') {
      // In order: the end is scheduled only after the chunk was emitted (timers of different delays are not ordered)
      setTimeout(() => { ws.emit({ type: 'encrypted_chunk', session_id: '1433', id: m.id, payload: { ciphertextHex: 'c', nonceHex: 'n', aadHex: 'a' } }); setTimeout(() => ws.emit({ type: 'stream_end', id: m.id, tokens_used: 1 }), 1); }, 0);
    }
  });
  mgr.wsClient = ws; mgr.wsSessionId = '1433'; mgr.sessionKey = KEY;
  mgr.watchConnectionIdentity(ws);
  mgr.sessionKeyGeneration = 1; mgr.sessionKeyClient = ws;
  mgr.sessionCrypto.set('1433', { key: KEY, messageIndex: 0 });
  vi.spyOn(mgr, 'sendEncryptedInit').mockResolvedValue(KEY);
  return { mgr, ws };
}
/** The JSON payload the SDK encrypted for the last message. */
const payloadOf = (mgr: any) => JSON.parse(mgr.encryptionManager.encryptMessage.mock.calls.at(-1)[1]);

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('M1 clientHeldConversation', () => {
  it.each([['streamed', () => {}], ['not streamed', undefined]] as const)('%s: true puts client_held_conversation: true in the encrypted payload, never on the outer frame', async (_n, onToken) => {
    const { mgr, ws } = manager();
    await mgr.sendPromptStreaming(A, 'Hello', onToken, { clientHeldConversation: true });
    expect(payloadOf(mgr).client_held_conversation).toBe(true);
    expect('client_held_conversation' in ws.frames.find((f: any) => f.type === 'encrypted_message')).toBe(false);
  });

  it.each([['false', false], ['absent', undefined]] as const)('%s: no key at all (today\'s payload)', async (_n, value) => {
    const { mgr } = manager();
    await mgr.sendPromptStreaming(A, 'Hello', () => {}, value === undefined ? {} : { clientHeldConversation: value });
    expect('client_held_conversation' in payloadOf(mgr)).toBe(false);
  });

  it.each([['a string', 'yes'], ['a number', 1], ['null', null]])('%s is refused INVALID_PARAMETER before anything is sent', async (_n, value) => {
    const { mgr, ws } = manager();
    await expect(mgr.sendPromptStreaming(A, 'Hello', () => {}, { clientHeldConversation: value as any })).rejects.toMatchObject({ code: 'INVALID_PARAMETER' });
    expect(ws.frames).toHaveLength(0);
  });
});

it('M4 capability flag clientHeldConversationMark', () => {
  expect((SDK_CAPABILITIES as any).clientHeldConversationMark).toBe(true);
});
