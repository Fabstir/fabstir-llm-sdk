// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.51 E1 (docs/development/IMPLEMENTATION-COMBINED-1-39-51.md): sessionManager.onSessionSettled tells the page the
 * moment the SDK learns a session is settled, so it can switch to Continue Chat at once: the node's session_settled
 * notice (with the node's reason), its SESSION_SETTLED refusal ('refused'), or the SDK's own chain read ('chain').
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionManager } from '../../src/managers/SessionManager';
import { SDK_CAPABILITIES } from '../../src/capabilities';
import { FakeWs, makeFakeEncryptionManager, fakeHostManager } from '../helpers/session-doubles';

const HOST = '0x' + '4'.repeat(40);
const MODEL = '0x' + 'ab'.repeat(32);
const A = 1433n;
const KEY = new Uint8Array(32).fill(1);
const flush = () => new Promise((r) => setTimeout(r, 5));

function manager(chainStatus = 0) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ features: ['session-settled-notice'] }) })));
  const storage = { storeConversation: vi.fn(), updateConversationMetadata: vi.fn(async () => {}), appendMessages: vi.fn(async () => {}), loadConversation: vi.fn(async () => null) };
  const mgr: any = new SessionManager({ completeSession: vi.fn(), signer: { getAddress: async () => HOST } } as any, storage as any);
  mgr.initialized = true;
  mgr.encryptionManager = makeFakeEncryptionManager();
  mgr.hostManager = fakeHostManager();
  mgr.setSessionJobReader(() => ({ getSessionJobOnChain: async () => ({ status: chainStatus, startTime: BigInt(Math.floor(Date.now() / 1000)), maxDuration: 14400n }) }));
  mgr.registerExternalSession({ sessionId: A, jobId: 1839n, endpoint: 'https://host.example.invalid', hostAddress: HOST, model: MODEL, chainId: 84532, conversationLog: false });
  const ws: any = new FakeWs();
  ws.disconnect = vi.fn(async () => {});
  mgr.wsClient = ws; mgr.wsSessionId = '1433'; mgr.sessionKey = KEY;
  mgr.watchConnectionIdentity(ws);
  mgr.sessionKeyGeneration = 1; mgr.sessionKeyClient = ws;
  mgr.sessionCrypto.set('1433', { key: KEY, messageIndex: 0 });
  vi.spyOn(mgr, 'sendEncryptedInit').mockResolvedValue(KEY);
  return { mgr, ws };
}

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('E1 onSessionSettled', () => {
  it.each(['expired', 'last_connection_closed', 'settled_on_chain'])('the node\'s notice (%s): fired at once, with the job and the node\'s reason', async (reason) => {
    const { mgr, ws } = manager();
    const seen: any[] = [];
    mgr.onSessionSettled((e: any) => seen.push(e));
    ws.emit({ type: 'session_settled', session_id: '1433', job_id: '1839', reason });
    expect(seen).toEqual([{ sessionId: A, jobId: 1839n, reason }]);
    expect(mgr.getSession('1433').status).toBe('completed');
  });

  it('once per session: a second notice, then a refusal, fire nothing more', async () => {
    const { mgr, ws } = manager();
    const listener = vi.fn();
    mgr.onSessionSettled(listener);
    ws.emit({ type: 'session_settled', session_id: '1433', job_id: '1839', reason: 'expired' });
    ws.emit({ type: 'session_settled', session_id: '1433', job_id: '1839', reason: 'expired' });
    ws.emit({ type: 'error', code: 'SESSION_SETTLED', session_id: '1433', message: 'settled' });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('the node\'s SESSION_SETTLED refusal: reason "refused"', async () => {
    const { mgr, ws } = manager();
    const seen: any[] = [];
    mgr.onSessionSettled((e: any) => seen.push(e));
    ws.emit({ type: 'error', code: 'SESSION_SETTLED', session_id: '1433', message: 'session 1433 has been settled' });
    expect(seen).toEqual([{ sessionId: A, jobId: 1839n, reason: 'refused' }]);
  });

  it('the SDK\'s own chain read finding it ended: reason "chain"', async () => {
    const { mgr } = manager(1);
    const seen: any[] = [];
    mgr.onSessionSettled((e: any) => seen.push(e));
    mgr.markMaySettle('1433');
    await expect(mgr.sendPromptStreaming(A, 'hi', () => {})).rejects.toMatchObject({ code: 'SESSION_NOT_ACTIVE' });
    expect(seen).toEqual([{ sessionId: A, jobId: 1839n, reason: 'chain' }]);
  });

  it('a notice for another job under the same id, or an unknown session, fires nothing', async () => {
    const { mgr, ws } = manager();
    const listener = vi.fn();
    mgr.onSessionSettled(listener);
    ws.emit({ type: 'session_settled', session_id: '1433', job_id: '999', reason: 'expired' });
    ws.emit({ type: 'session_settled', session_id: '7', job_id: '7', reason: 'expired' });
    expect(listener).not.toHaveBeenCalled();
  });

  it('unsubscribe stops it; a listener that throws stops neither the SDK nor the others', async () => {
    const { mgr, ws } = manager();
    const second = vi.fn();
    const off = mgr.onSessionSettled(() => { throw new Error('page bug'); });
    mgr.onSessionSettled(second);
    const third = vi.fn();
    const offThird = mgr.onSessionSettled(third);
    offThird();
    ws.emit({ type: 'session_settled', session_id: '1433', job_id: '1839', reason: 'expired' });
    expect(second).toHaveBeenCalledTimes(1);
    expect(third).not.toHaveBeenCalled();
    expect(mgr.getSession('1433').status).toBe('completed');
    off();
  });
});

it('capability flag sessionSettledEvent', () => {
  expect((SDK_CAPABILITIES as any).sessionSettledEvent).toBe(true);
});

it('1.39.51 review: an async listener that rejects is caught too', async () => {
  const { mgr, ws } = manager();
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  mgr.onSessionSettled(async () => { throw new Error('async page bug'); });
  ws.emit({ type: 'session_settled', session_id: '1433', job_id: '1839', reason: 'expired' });
  await new Promise((r) => setTimeout(r, 20));
  process.off('unhandledRejection', unhandled);
  expect(unhandled).not.toHaveBeenCalled();
});

it('1.39.54: a storage manager that throws at once does not stop onSessionSettled', async () => {
  const { mgr, ws } = manager();
  mgr.storageManager = {};   // no updateConversationMetadata: throws TypeError if called directly
  const settled = vi.fn();
  mgr.onSessionSettled(settled);
  ws.emit({ type: 'session_settled', session_id: '1433', job_id: '1839', reason: 'expired' });
  await new Promise((r) => setTimeout(r, 10));
  expect(settled).toHaveBeenCalledTimes(1);
});
