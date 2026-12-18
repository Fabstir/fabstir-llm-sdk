// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Storage size V2, 2.3 (plan §2.2, D8, D11, D12): SessionGroupManager tells the store what changed, and two calls stop
 * hiding a failed save.
 *
 * - Each change names its scope (the table of §2.2); the memory-first rules of 1.39.25/26/31 are unchanged.
 * - `addMessage` rejects when its save fails, with `details.kept: true`: the message stays in memory and goes out with
 *   the chat's next save. The same message object passed again is not added twice: it only saves again.
 * - A message over 8 MiB is refused `STORAGE_ITEM_TOO_LARGE` before it is added.
 * - `deleteChatSession` rejects when its save fails, and the chat is put back in memory: a second call finishes it.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import 'fake-indexeddb/auto';

vi.mock('../../src/contracts/ContractManager', () => ({ ContractManager: class { async setSigner() {} } }));
import { StorageManager } from '../../src/managers/StorageManager';
import { SessionGroupManager } from '../../src/managers/SessionGroupManager';
import { SessionGroupStorage } from '../../src/storage/SessionGroupStorage';
import { ITEM_MAX_BYTES } from '../../src/storage/sealed/sealed-sequence';
import { chatStamp } from '../../src/storage/session-group-layout';
import { SDKError } from '../../src/types';
import { FakeS5Network, FakeS5Tab } from '../helpers/fake-s5';
import { SEED, ADDR, sealer, encryptionManager as em } from '../helpers/sealed-fixtures';
import { __resetInProcessCoherenceForTests } from '../../src/storage/sealed/rag-coherence';
import type { ChatMessage } from '../../src/types/session-groups.types';

const msg = (content: string, size = 0): ChatMessage => ({ role: 'user', content: content.padEnd(size, '.'), timestamp: Date.now() });

/** A store double that records each save's scope, and fails while `fail` holds an error. */
function recordingStore() {
  const calls: Array<{ id: string; scope: any }> = [];
  const state: { fail?: unknown } = {};
  const storage = {
    save: vi.fn(async (g: any, o?: any) => { calls.push({ id: g.id, scope: o?.scope }); if (state.fail) throw state.fail; }),
    load: async () => { throw new Error('not found'); }, loadAll: async () => [], delete: async () => {},
  };
  return { storage, calls, state };
}

let net: FakeS5Network;
function sm(t: FakeS5Tab): StorageManager {
  const s = new StorageManager();
  Object.assign(s as any, { initialized: true, s5Client: t, userAddress: ADDR, connectionStatus: 'connected', sealer: sealer() });
  return s;
}
const realStore = (t = net.tab()) => new SessionGroupStorage(t, SEED, ADDR, em(), sm(t));

beforeEach(() => {
  __resetInProcessCoherenceForTests();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  net = new FakeS5Network();
});

describe('2.3 each change names its scope (plan §2.2 table)', () => {
  test('group fields write the record; chats write themselves; a message appends; a chat delete writes the record and a marker', async () => {
    const { storage, calls } = recordingStore();
    const m = new SessionGroupManager(storage as any);
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    await m.updateSessionGroup(g.id, ADDR, { name: 'renamed' });
    await m.linkVectorDatabase(g.id, ADDR, 'db-1');
    await m.setDefaultDatabase(g.id, ADDR, 'db-1');
    await m.unlinkVectorDatabase(g.id, ADDR, 'db-1');
    await m.addGroupDocument(g.id, { id: 'd', name: 'd', size: 1, uploaded: 1 });
    await m.removeGroupDocument(g.id, 'd');
    const chat = await m.startChatSession(g.id, 'hello');
    await m.addMessage(g.id, chat.sessionId, msg('q'));
    await m.updateChatSession(g.id, chat.sessionId, ADDR, (c) => { c.title = 't'; });
    await m.updateSessionGroup(g.id, ADDR, { chatSessionsData: { [chat.sessionId]: { ...chat, title: 'x' } } });
    const stampBefore = chatStamp(m['chatInMemory' as keyof SessionGroupManager] ? (m as any).chatInMemory(g.id, chat.sessionId) : chat);
    await m.deleteChatSession(g.id, chat.sessionId);
    await m.deleteSessionGroup(g.id, ADDR);
    const R = { record: true };
    expect(calls.map((c) => c.scope).slice(0, -2)).toEqual([
      R, { record: true, chats: [] }, R, R, R, R, R,
      { chats: [{ sessionId: chat.sessionId }] },
      { chats: [{ sessionId: chat.sessionId, append: true }] },
      { chats: [{ sessionId: chat.sessionId }] },
      { record: true, chats: [{ sessionId: chat.sessionId, ifChanged: true }] },
    ]);
    const del = calls.at(-2)!.scope;
    expect(del).toEqual({ record: true, deleted: [{ sessionId: chat.sessionId, stamp: expect.any(Number) }] });
    expect(del.deleted[0].stamp).toBeGreaterThan(stampBefore);
    expect(calls.at(-1)!.scope).toEqual(R);
  });

  test('a chat passed to updateSessionGroup and then deleted before its save\'s turn is not named in that save', async () => {
    const { storage, calls } = recordingStore();
    const m = new SessionGroupManager(storage as any);
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const chat = await m.startChatSession(g.id);
    let open!: () => void;
    storage.save.mockImplementationOnce(async (x: any, o?: any) => { calls.push({ id: x.id, scope: o?.scope }); await new Promise<void>((r) => { open = r; }); });
    const blocker = m.updateChatSession(g.id, chat.sessionId, ADDR, () => {});
    await new Promise((r) => setTimeout(r, 0));
    const del = m.deleteChatSession(g.id, chat.sessionId);   // queued on the lock first: it runs before the update's save
    await new Promise((r) => setTimeout(r, 0));
    const upd = m.updateSessionGroup(g.id, ADDR, { chatSessionsData: { [chat.sessionId]: { ...chat, title: 'x' } } });
    await new Promise((r) => setTimeout(r, 0));
    open();
    await Promise.all([blocker, upd, del]);
    expect(calls.slice(3).map((c) => Object.keys(c.scope).sort())).toEqual([['deleted', 'record'], ['chats', 'record']]);
    for (const c of calls.slice(3)) expect(c.scope.chats ?? []).not.toContainEqual(expect.objectContaining({ sessionId: chat.sessionId }));
  });
});

describe('2.3 addMessage', () => {
  test('a failed save rejects with its own code and details.kept; the message stays in memory; the same object again is not added twice', async () => {
    const { storage, state } = recordingStore();
    const m = new SessionGroupManager(storage as any);
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const chat = await m.startChatSession(g.id);
    const q = msg('q');
    state.fail = new SDKError('offline', 'STORAGE_OFFLINE', { retryable: true });
    await expect(m.addMessage(g.id, chat.sessionId, q)).rejects.toMatchObject({ code: 'STORAGE_OFFLINE', details: { kept: true, retryable: true } });
    expect((await m.getChatSession(g.id, chat.sessionId))!.messages).toEqual([q]);
    state.fail = undefined;
    await m.addMessage(g.id, chat.sessionId, q);
    expect((await m.getChatSession(g.id, chat.sessionId))!.messages).toEqual([q]);
    await m.addMessage(g.id, chat.sessionId, { ...q });
    expect((await m.getChatSession(g.id, chat.sessionId))!.messages).toHaveLength(2);
  });

  test('a failure that is not an SDKError comes out typed, with kept and a retryable verdict', async () => {
    const { storage, state } = recordingStore();
    const m = new SessionGroupManager(storage as any);
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const chat = await m.startChatSession(g.id);
    state.fail = new Error('socket hang up');
    await expect(m.addMessage(g.id, chat.sessionId, msg('q'))).rejects.toMatchObject({ code: 'S5_IO_ERROR', message: expect.stringContaining('socket hang up'), details: { kept: true, retryable: true } });
  });

  test('a message over 8 MiB is refused STORAGE_ITEM_TOO_LARGE before it is added: no change, no save', async () => {
    const { storage, calls } = recordingStore();
    const m = new SessionGroupManager(storage as any);
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const chat = await m.startChatSession(g.id);
    const before = { saves: calls.length, revision: chat.revision, updated: g.updatedAt };
    await expect(m.addMessage(g.id, chat.sessionId, msg('x', ITEM_MAX_BYTES))).rejects.toMatchObject({ code: 'STORAGE_ITEM_TOO_LARGE', details: { limit: ITEM_MAX_BYTES, retryable: false } });
    const now = (await m.getChatSession(g.id, chat.sessionId))!;
    expect([now.messages.length, calls.length, now.revision, m.getCachedSessionGroups(ADDR)[0].updatedAt]).toEqual([0, before.saves, before.revision, before.updated]);
  });

  test('on the real store: one part and one head per message, whatever the size of the group (the original problem)', async () => {
    const m = new SessionGroupManager(realStore());
    const g = await m.createSessionGroup({ name: 'big', owner: ADDR } as any);
    const chats = [];
    for (let i = 0; i < 12; i++) chats.push(await m.startChatSession(g.id, `chat ${i}`));
    for (const c of chats) for (let k = 0; k < 20; k++) await m.addMessage(g.id, c.sessionId, msg(`${c.sessionId} ${k}`, 4000));
    for (let k = 0; k < 3; k++) {
      const [w, u] = [net.writes.length, net.uploads.length];
      await m.addMessage(g.id, chats[5].sessionId, msg(`more ${k}`, 4000));
      expect([net.writes.length - w, net.uploads.length - u]).toEqual([1, 1]);
    }
    const back = await new SessionGroupManager(realStore()).getSessionGroup(g.id, ADDR);
    expect(back.chatSessionsData![chats[5].sessionId].messages).toHaveLength(23);
    expect(Object.keys(back.chatSessionsData!)).toHaveLength(12);
  });

  test('D21 on the real store: after memory wins a merge over another tab\'s newer chat, the next message stores memory\'s chat exactly', async () => {
    const t1 = net.tab();
    const s1 = realStore(t1);
    const m1 = new SessionGroupManager(s1);
    const g = await m1.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const chat = await m1.startChatSession(g.id);
    for (let k = 0; k < 30; k++) await m1.addMessage(g.id, chat.sessionId, msg(`a${k}`, 3000));
    const m2 = new SessionGroupManager(realStore());
    await m2.listSessionGroups(ADDR);
    await m2.addMessage(g.id, chat.sessionId, msg('from tab 2', 3000));
    // tab 1 adds a message whose save fails: memory's chat is now stamped later than tab 2's stored one
    net.fail('upload', /.*/, 'network');
    await expect(m1.addMessage(g.id, chat.sessionId, msg('kept in tab 1', 3000))).rejects.toMatchObject({ details: { kept: true } });
    await m1.listSessionGroups(ADDR);   // adopts the stored group; memory's chat is kept (its stamp is later)
    await m1.addMessage(g.id, chat.sessionId, msg('next in tab 1', 3000));
    const mine = (await m1.getChatSession(g.id, chat.sessionId))!.messages;
    expect(mine.map((x) => x.content.replace(/\.+$/, '')).slice(-2)).toEqual(['kept in tab 1', 'next in tab 1']);
    const stored = (await new SessionGroupManager(realStore()).getSessionGroup(g.id, ADDR)).chatSessionsData![chat.sessionId].messages;
    expect(stored).toEqual(mine);
  });
});

describe('2.3 deleteChatSession', () => {
  test('a failed save rejects; the chat is back in memory, in its place; a second call finishes the delete', async () => {
    const { storage, state } = recordingStore();
    const m = new SessionGroupManager(storage as any);
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const a = await m.startChatSession(g.id, 'a');
    const b = await m.startChatSession(g.id, 'b');
    await m.addChatSession(g.id, ADDR, 'paid-1');
    state.fail = new Error('network');
    await expect(m.deleteChatSession(g.id, a.sessionId)).rejects.toThrow('network');
    const held = m.getCachedSessionGroups(ADDR)[0];
    expect(held.chatSessions).toEqual([a.sessionId, b.sessionId, 'paid-1']);
    expect(held.chatSessionsData![a.sessionId]).toBe(a);
    expect(await m.getChatSession(g.id, a.sessionId)).toBe(a);
    state.fail = undefined;
    await m.deleteChatSession(g.id, a.sessionId);
    expect(m.getCachedSessionGroups(ADDR)[0].chatSessions).toEqual([b.sessionId, 'paid-1']);
    expect(await m.getChatSession(g.id, a.sessionId)).toBeNull();
  });

  test('on the real store: the deleted chat stays deleted at the next load; the others are as they were', async () => {
    const m = new SessionGroupManager(realStore());
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const a = await m.startChatSession(g.id, 'a');
    const b = await m.startChatSession(g.id, 'b');
    await m.addMessage(g.id, b.sessionId, msg('keep me'));
    await m.deleteChatSession(g.id, a.sessionId);
    const back = (await new SessionGroupManager(realStore()).listSessionGroups(ADDR))[0];
    expect(back.chatSessions).toEqual([b.sessionId]);
    expect(back.chatSessionsData![b.sessionId].messages.map((x) => x.content)).toEqual(['keep me']);
  });
});

describe('release 1.39.56: flags and export', () => {
  test('SDK_CAPABILITIES.sessionGroupPerChatStorage and .sessionGroupSaveRejects; STORAGE_ITEM_MAX_BYTES is the 8 MiB limit', async () => {
    const root = await import('../../src/index');
    expect(root.SDK_CAPABILITIES).toMatchObject({ sessionGroupPerChatStorage: true, sessionGroupSaveRejects: true });
    expect(root.STORAGE_ITEM_MAX_BYTES).toBe(8 * 1024 * 1024);
  });
});
