// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.35: closeUnsubmittedSession resolves 'deferred' when the host will not complete on this close
 * (docs/development/IMPLEMENTATION-CLOSE-DEFERRED.md C1–C6). Node 8.67.1 puts other_connections and work_in_flight on
 * every session_init_ack; a node without them keeps today's 'closed'.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionManager } from '../../src/managers/SessionManager';
import { FakeWebSocket, FakeWs, makeFakeEncryptionManager, fakeHostManager, activeOnChain } from '../helpers/session-doubles';
import { SDK_CAPABILITIES } from '../../src/capabilities';

const BASE = {
  hostUrl: 'https://host2.fabstir.net', hostAddress: `0x${'20'.repeat(20)}`, model: 'base-model', chainId: 84532,
  depositAmount: '1', pricePerToken: 904, proofInterval: 1000, duration: 3600,
};
const SID = '1145';

async function manager() {
  const storage = { storeConversation: vi.fn(async () => undefined), updateConversationMetadata: vi.fn(async () => undefined) };
  const mgr: any = new SessionManager({} as any, storage as any);
  mgr.encryptionManager = makeFakeEncryptionManager({ clientAddress: `0x${'ab'.repeat(20)}` });
  mgr.hostManager = fakeHostManager();
  activeOnChain(mgr);
  await mgr.registerDelegatedSession({ ...BASE, sessionId: 1145n, jobId: 2290n });
  await mgr.registerDelegatedSession({ ...BASE, sessionId: 1146n, jobId: 2291n });
  return mgr;
}

/** Run a close whose ack carries `extra`; returns the outcome and the dedicated socket. */
async function closeWithAck(mgr: any, extra: Record<string, unknown>) {
  const pending = mgr.closeUnsubmittedSession(1145n);
  await vi.waitFor(() => expect(FakeWebSocket.instances.at(-1)?.sent.length).toBe(1));
  const ws = FakeWebSocket.instances.at(-1)!;
  const init = JSON.parse(ws.sent[0]);
  ws.onmessage?.({ data: JSON.stringify({ type: 'session_init_ack', status: 'success', session_id: init.session_id, ...extra }) });
  return { outcome: await pending, ws };
}

/** This instance's own shared, inited connection to `sid`. */
function ownShared(mgr: any, sid: string) {
  const ws: any = new FakeWs();
  ws.isConnected = () => true;
  ws.disconnect = vi.fn(async () => {});
  mgr.wsClient = ws; mgr.wsSessionId = sid; mgr.sessionKey = new Uint8Array(32).fill(1);
  mgr.sessionKeyClient = ws; mgr.sessionKeyGeneration = 1;
  return ws;
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network is forbidden in unit tests'); }));
  FakeWebSocket.reset();
  FakeWebSocket.autoAckInit = false;
  vi.stubGlobal('WebSocket', FakeWebSocket);
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); FakeWebSocket.reset(); });

describe('closeUnsubmittedSession: deferred (1.39.35)', () => {
  it('0 and 0: closed', async () => {
    const mgr = await manager();
    const { outcome, ws } = await closeWithAck(mgr, { other_connections: 0, work_in_flight: 0 });
    expect(outcome).toBe('closed');
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
  });

  it('another connection holds the job: deferred; still ended locally and its own socket closed', async () => {
    const mgr = await manager();
    const { outcome, ws } = await closeWithAck(mgr, { other_connections: 1, work_in_flight: 0 });
    expect(outcome).toBe('deferred');
    expect(mgr.sessions.get(SID).status).toBe('ended');
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
    expect(mgr.jobsInFlight.has(SID)).toBe(false);
  });

  it('work in flight on the job: deferred', async () => {
    const mgr = await manager();
    expect((await closeWithAck(mgr, { other_connections: 0, work_in_flight: 2 })).outcome).toBe('deferred');
  });

  it('C3: the one other connection is this instance\'s own shared, inited socket to the session (closed by the same call): closed', async () => {
    const mgr = await manager();
    const shared = ownShared(mgr, SID);
    const { outcome } = await closeWithAck(mgr, { other_connections: 1, work_in_flight: 0 });
    expect(outcome).toBe('closed');
    expect(shared.disconnect).toHaveBeenCalled();
  });

  it('C3: our own socket counts only once; a second other connection still defers', async () => {
    const mgr = await manager();
    ownShared(mgr, SID);
    expect((await closeWithAck(mgr, { other_connections: 2, work_in_flight: 0 })).outcome).toBe('deferred');
  });

  it('C3: our own shared socket for ANOTHER session is not subtracted', async () => {
    const mgr = await manager();
    ownShared(mgr, '1146');
    expect((await closeWithAck(mgr, { other_connections: 1, work_in_flight: 0 })).outcome).toBe('deferred');
  });

  it('C3: our own shared socket to the session that was never inited (no key on it) is not subtracted', async () => {
    const mgr = await manager();
    const ws = ownShared(mgr, SID);
    mgr.sessionKeyClient = undefined;
    expect((await closeWithAck(mgr, { other_connections: 1, work_in_flight: 0 })).outcome).toBe('deferred');
    expect(ws.disconnect).toHaveBeenCalled();
  });

  it('C3: our own shared socket to the session that has already dropped is not subtracted (the host no longer counts it)', async () => {
    const mgr = await manager();
    const ws = ownShared(mgr, SID);
    ws.isConnected = () => false;
    expect((await closeWithAck(mgr, { other_connections: 1, work_in_flight: 0 })).outcome).toBe('deferred');
  });

  it('C1/C2: an old node (no fields), or values that are not integers: closed, as before', async () => {
    for (const extra of [{}, { other_connections: '1' }, { other_connections: 1.5, work_in_flight: 0 }, { other_connections: 1, work_in_flight: '0' }, { work_in_flight: 3 }, { other_connections: 2 }]) {
      FakeWebSocket.reset();
      const mgr = await manager();
      expect((await closeWithAck(mgr, extra)).outcome).toBe('closed');
    }
  });

  it('C4: already-settled still wins', async () => {
    const mgr = await manager();
    mgr.settledByNode.set(SID, 'last_connection_closed');
    const pending = mgr.closeUnsubmittedSession(1145n).catch((e: any) => e);
    // The guard may refuse before any socket; or the ack comes and the settled check after it wins.
    await new Promise((r) => setTimeout(r, 5));
    const ws = FakeWebSocket.instances.at(-1);
    if (ws?.sent.length) {
      const init = JSON.parse(ws.sent[0]);
      ws.onmessage?.({ data: JSON.stringify({ type: 'session_init_ack', session_id: init.session_id, other_connections: 3, work_in_flight: 1 }) });
    }
    expect(await pending).toBe('already-settled');
  });

  it('C5: capability flag', () => {
    expect((SDK_CAPABILITIES as any).closeUnsubmittedDeferred).toBe(true);
  });
});
