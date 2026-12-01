// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.34: pauseSession and resumeSession refuse (docs/development/IMPLEMENTATION-PAUSE-RESUME.md R1–R4). The host
 * protocol has no pause: closing the connection makes the host settle the session. resumeSession dialled
 * wss://<host wallet address>/ws, which never connects.
 */
import { describe, it, expect, vi } from 'vitest';
import { SessionManager } from '../../src/managers/SessionManager';
import { RegionPolicy } from '../../src/utils/region-policy';
import { FakeWs, makeFakeEncryptionManager, fakeHostManager, stubNodeVersion } from '../helpers/session-doubles';

const HOST = '0x' + '4'.repeat(40);
const MODEL = '0x' + 'ab'.repeat(32);
const ENDPOINT = 'https://host.example.invalid';
const A = 1433n, B = 1434n;

function manager() {
  stubNodeVersion([]);
  const storage = { storeConversation: vi.fn(), updateConversationMetadata: vi.fn(async () => {}), appendMessages: vi.fn(async () => {}), loadConversation: vi.fn(async () => null) };
  const payment = { completeSession: vi.fn(async () => '0xtx'), signer: { getAddress: async () => HOST } };
  const mgr: any = new SessionManager(payment as any, storage as any);
  mgr.initialized = true;
  mgr.encryptionManager = makeFakeEncryptionManager();
  mgr.hostManager = fakeHostManager();
  for (const [sid, jid] of [[A, 2866n], [B, 2868n]] as const) {
    mgr.registerExternalSession({ sessionId: sid, jobId: jid, endpoint: ENDPOINT, hostAddress: HOST, model: MODEL, chainId: 84532 });
  }
  const ws: any = new FakeWs();
  ws.disconnect = vi.fn(async () => {});
  ws.isConnected = () => true;
  mgr.wsClient = ws; mgr.wsSessionId = A.toString();
  mgr.maySettle.clear();
  return { mgr, ws };
}

const REFUSED = { code: 'SESSION_PAUSE_UNSUPPORTED', details: expect.objectContaining({ retryable: false }) };

describe('pauseSession refuses (1.39.34 R1, R2)', () => {
  it('an active session: refused; status, socket and marks untouched', async () => {
    const { mgr, ws } = manager();
    await expect(mgr.pauseSession(A)).rejects.toMatchObject(REFUSED);
    expect(mgr.getSession(A.toString()).status).toBe('active');
    expect(ws.disconnect).not.toHaveBeenCalled();
    expect(mgr.wsClient).toBe(ws);
    expect(mgr.maySettle.size).toBe(0);
  });

  it('P3: pausing another session never closes the socket the first one uses', async () => {
    const { mgr, ws } = manager();
    await expect(mgr.pauseSession(B)).rejects.toMatchObject(REFUSED);
    expect(ws.disconnect).not.toHaveBeenCalled();
    expect(mgr.getSession(B.toString()).status).toBe('active');
  });

  it('the message says why and what to do instead', async () => {
    const { mgr } = manager();
    const err = await mgr.pauseSession(A).catch((e: any) => e);
    expect(err.message).toMatch(/settle/i);
    expect(err.message).toMatch(/endSession/);
  });

  it('R2: refused for an unknown session too, before anything else', async () => {
    const { mgr } = manager();
    await expect(mgr.pauseSession(999n)).rejects.toMatchObject(REFUSED);
  });
});

describe('resumeSession refuses (1.39.34 R1, R2)', () => {
  it('a paused session: refused; status stays paused; no WebSocket is built', async () => {
    const { mgr, ws } = manager();
    mgr.getSession(B.toString()).status = 'paused';
    const before = mgr.wsClient;
    await expect(mgr.resumeSession(B)).rejects.toMatchObject(REFUSED);
    expect(mgr.getSession(B.toString()).status).toBe('paused');
    expect(mgr.wsClient).toBe(before);
    expect(mgr.wsSessionId).toBe(A.toString());
    expect(ws.disconnect).not.toHaveBeenCalled();
  });

  it('P1: it never dials wss://<host address>/ws', async () => {
    const { mgr } = manager();
    mgr.wsClient = undefined;
    mgr.getSession(B.toString()).status = 'paused';
    await expect(mgr.resumeSession(B)).rejects.toMatchObject(REFUSED);
    expect(mgr.wsClient).toBeUndefined();
  });

  it('R2: refused for an unknown session, and in a region without the region code', async () => {
    const { mgr } = manager();
    await expect(mgr.resumeSession(999n)).rejects.toMatchObject(REFUSED);
    mgr.setRegionPolicy(new RegionPolicy('uk', []));
    mgr.getSession(A.toString()).status = 'paused';
    await expect(mgr.resumeSession(A)).rejects.toMatchObject(REFUSED);
  });
});
