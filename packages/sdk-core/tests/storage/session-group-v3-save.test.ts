// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Storage size V2, 2.2 (plan §2.2, §2.5, D9, D21): the store writes only what the manager says changed.
 *
 *   scope.record                 the group record
 *   scope.chats[{ sessionId }]   that chat, replaced: parts compared by digest, an unchanged chat writes nothing
 *   scope.chats[{ append }]      that chat, appended onto the head its own object came from (D21), else replaced
 *   scope.deleted[{ sessionId }] that chat's head becomes a marker: never inferred from a chat's absence (D9)
 *
 * No scope: the record and every chat the group holds, replaced; never a marker.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import 'fake-indexeddb/auto';

vi.mock('../../src/contracts/ContractManager', () => ({ ContractManager: class { async setSigner() {} } }));
import { StorageManager } from '../../src/managers/StorageManager';
import { SessionGroupStorage } from '../../src/storage/SessionGroupStorage';
import { recordPathOf, chatNameOf, chatPathOf, chatSpecOf } from '../../src/storage/session-group-layout';
import { openHead, STORE_ITEM_MAX_BYTES } from '../../src/storage/sealed/sealed-sequence';
import { FakeS5Network, FakeS5Tab } from '../helpers/fake-s5';
import { __resetInProcessCoherenceForTests } from '../../src/storage/sealed/rag-coherence';
import { SEED, ADDR, sealer, encryptionManager as em } from '../helpers/sealed-fixtures';
import type { SessionGroup, ChatSession, ChatMessage } from '../../src/types/session-groups.types';

const S = sealer();
const op = (id: string) => S.deriveId('group', id);
const V2 = `home/session-groups/v2/${S.deriveId('owner', 'storage')}`;
const headPath = (g: string, s: string) => chatPathOf(S, op(g), chatNameOf(S, g, s));

let net: FakeS5Network;

function sm(t: FakeS5Tab): StorageManager {
  const s = new StorageManager();
  Object.assign(s as any, { initialized: true, s5Client: t, userAddress: ADDR, connectionStatus: 'connected', sealer: S });
  return s;
}
const store = (t = net.tab()) => new SessionGroupStorage(t, SEED, ADDR, em(), sm(t));

const m = (i: number, size = 100): ChatMessage => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}:`.padEnd(size, 'x'), timestamp: i });
const chat = (g: string, s: string, n: number, size = 100, created = 1): ChatSession => ({
  sessionId: s, groupId: g, title: `t ${s}`, created, updated: created, revision: created, metadata: {},
  messages: Array.from({ length: n }, (_, i) => m(i, size)),
});
function group(id: string, chats: ChatSession[], at = '2026-04-01T00:00:00Z'): SessionGroup {
  return {
    id, name: `N ${id}`, createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date(at), owner: ADDR,
    linkedDatabases: [], metadata: {}, deleted: false, documents: [],
    chatSessions: chats.map((c) => c.sessionId), chatSessionsData: Object.fromEntries(chats.map((c) => [c.sessionId, c])),
  };
}
const bump = (g: SessionGroup) => { g.updatedAt = new Date(g.updatedAt.getTime() + 1000); };

/** What the next call writes: path puts and path-less uploads. */
function watch() {
  const [w, u] = [net.writes.length, net.uploads.length];
  return () => ({ puts: net.writes.slice(w).map((x) => x.path), uploads: net.uploads.length - u });
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  __resetInProcessCoherenceForTests();
  net = new FakeS5Network();
});

describe('2.2 a save with no scope', () => {
  test('a new group: the record and each chat (parts, then its head); a fresh store loads exactly that group', async () => {
    const g = group('g', [chat('g', 's1', 3, 100, 1), chat('g', 's2', 0, 100, 2)]);
    const seen = watch();
    await store().save(g);
    expect(seen().puts.sort()).toEqual([recordPathOf(S, op('g')), headPath('g', 's1'), headPath('g', 's2')].sort());
    expect(await store().load('g')).toEqual(g);
  });

  test('a chat the object lacks is not marked deleted (D9): it is still there at the next load', async () => {
    const g = group('g', [chat('g', 's1', 2), chat('g', 's2', 2)]);
    await store().save(g);
    const partial = { ...g, chatSessions: ['s1'], chatSessionsData: { s1: g.chatSessionsData!.s1 } };
    bump(partial);
    await store().save(partial);
    expect(Object.keys((await store().load('g')).chatSessionsData!).sort()).toEqual(['s1', 's2']);
  });

  test('no put and no delete at any v2 path', async () => {
    const t = net.tab();
    const del = vi.spyOn(t.fs, 'delete');
    const s = store(t);
    const g = group('g', [chat('g', 's', 2)]);
    await s.save(g);
    await s.save(g, { scope: { deleted: [{ sessionId: 's', stamp: 5 }] } });
    expect(net.writes.some((w) => w.path.startsWith(V2))).toBe(false);
    expect(del).not.toHaveBeenCalled();
  });
});

describe('2.2 scope', () => {
  test('addMessage\'s scope (append) writes one part and one head, whatever the size of the group', async () => {
    const chats = Array.from({ length: 30 }, (_, i) => chat('g', `s${i}`, i === 7 ? 200 : 5, 2000, i));
    await store().save(group('g', chats));
    const s = store();
    const loaded = await s.load('g');
    loaded.chatSessionsData!.s7.messages.push(m(999));
    bump(loaded);
    const seen = watch();
    await s.save(loaded, { scope: { chats: [{ sessionId: 's7', append: true }] } });
    expect(seen()).toEqual({ puts: [headPath('g', 's7')], uploads: 1 });
    const back = await store().load('g');
    expect(back.chatSessionsData!.s7.messages).toEqual(loaded.chatSessionsData!.s7.messages);
    expect(back.updatedAt).toEqual(loaded.updatedAt);
  });

  test('an append after a save appends again: the head the object was saved as is trusted, none is read', async () => {
    const s = store();
    const g = group('g', [chat('g', 's', 50, 2000)]);
    await s.save(g);
    const reads = vi.spyOn((s as any).storageManager, 'getWithRetry');
    for (let i = 0; i < 3; i++) {
      g.chatSessionsData!.s.messages.push(m(100 + i));
      const seen = watch();
      await s.save(g, { scope: { chats: [{ sessionId: 's', append: true }] } });
      expect(seen()).toEqual({ puts: [headPath('g', 's')], uploads: 1 });
    }
    expect(reads.mock.calls.some((c) => c[0] === headPath('g', 's'))).toBe(false);
  });

  test('a replace of a chat whose object the store holds compares with the stored head: a change to an early message is saved', async () => {
    const s = store();
    const g = group('g', [chat('g', 's', 120, 2000)]);
    await s.save(g);
    g.chatSessionsData!.s.messages[3] = m(3333);   // in place, as updateChatSession's mutate may (a regenerate drop, an edit)
    g.chatSessionsData!.s.messages.push(m(121));
    await s.save(g, { scope: { chats: [{ sessionId: 's' }] } });
    expect((await store().load('g')).chatSessionsData!.s.messages).toEqual(g.chatSessionsData!.s.messages);
  });

  test('a rename (scope record) writes the record only', async () => {
    const s = store();
    const g = group('g', [chat('g', 's', 5)]);
    await s.save(g);
    g.name = 'Renamed';
    bump(g);
    const seen = watch();
    await s.save(g, { scope: { record: true } });
    expect(seen()).toEqual({ puts: [recordPathOf(S, op('g'))], uploads: 0 });
    expect((await store().load('g')).name).toBe('Renamed');
  });

  test('a whole group passed (record and every chat): an unchanged chat writes nothing, a changed one only its own', async () => {
    const s = store();
    const g = group('g', [chat('g', 'a', 5), chat('g', 'b', 5), chat('g', 'c', 5)]);
    await s.save(g);
    g.chatSessionsData!.b = { ...g.chatSessionsData!.b, title: 'new title' };
    bump(g);
    const seen = watch();
    await s.save(g, { scope: { record: true, chats: ['a', 'b', 'c'].map((sessionId) => ({ sessionId })) } });
    expect(seen()).toEqual({ puts: [headPath('g', 'b'), recordPathOf(S, op('g'))], uploads: 0 });
    expect((await store().load('g')).chatSessionsData!.b.title).toBe('new title');
  });

  test('a deleted marker only when named: the head becomes a marker, the other chats are untouched', async () => {
    const s = store();
    const g = group('g', [chat('g', 'a', 5), chat('g', 'b', 5)]);
    await s.save(g);
    const seen = watch();
    await s.save(g, { scope: { deleted: [{ sessionId: 'b', stamp: 12345 }] } });
    expect(seen()).toEqual({ puts: [headPath('g', 'b')], uploads: 0 });
    const head = openHead(chatSpecOf(S, op('g'), chatNameOf(S, 'g', 'b')), (await net.tab().fs.get(headPath('g', 'b'))) as Uint8Array) as any;
    expect(head).toMatchObject({ parts: [], count: 0, record: { deleted: 12345, sessionId: 'b' } });
    expect(Object.keys((await store().load('g')).chatSessionsData!)).toEqual(['a']);
  });

  test('a marker for a chat never stored is written all the same (the chat may be in an old file)', async () => {
    const s = store();
    await s.save(group('g', []));
    await s.save(group('g', []), { scope: { deleted: [{ sessionId: 'only-old', stamp: 9 }] } });
    expect(net.filePaths()).toContain(headPath('g', 'only-old'));
  });

  test('a scope naming a chat the group does not hold is refused, typed, and nothing is written', async () => {
    const seen = watch();
    await expect(store().save(group('g', []), { scope: { chats: [{ sessionId: 'ghost' }] } }))
      .rejects.toMatchObject({ code: 'SESSION_GROUP_SCOPE_INVALID', details: { retryable: false } });
    expect(seen()).toEqual({ puts: [], uploads: 0 });
  });

  test('a message over STORE_ITEM_MAX_BYTES (no upload carries it) is refused before anything is written, in any chat of the save', async () => {
    const g = group('g', [chat('g', 'first', 1), chat('g', 's', 1)]);
    g.chatSessionsData!.s.messages.push({ role: 'user', content: 'x'.repeat(STORE_ITEM_MAX_BYTES), timestamp: 2 });
    const seen = watch();
    await expect(store().save(g)).rejects.toMatchObject({ code: 'STORAGE_ITEM_TOO_LARGE' });
    expect(seen()).toEqual({ puts: [], uploads: 0 });
  });
});

describe('2.2 D21: an append trusts only the head its own object came from', () => {
  test('two tabs in one chat: each append stores that tab\'s whole chat, never a mix; the later wins', async () => {
    await store().save(group('g', [chat('g', 's', 4, 2000)]));
    const a = store();
    const b = store();
    const ga = await a.load('g');
    const gb = await b.load('g');
    gb.chatSessionsData!.s.messages.push(m(200), m(201));
    await b.save(gb, { scope: { chats: [{ sessionId: 's', append: true }] } });
    ga.chatSessionsData!.s.messages.push(m(100));
    await a.save(ga, { scope: { chats: [{ sessionId: 's', append: true }] } });
    expect((await store().load('g')).chatSessionsData!.s.messages).toEqual(ga.chatSessionsData!.s.messages);
  });

  test('an object the store never loaded or saved (memory won a merge) is replaced, not appended onto another tab\'s head', async () => {
    await store().save(group('g', [chat('g', 's', 300, 2000)]));
    const other = store();
    const theirs = await other.load('g');
    theirs.chatSessionsData!.s.messages.splice(10, 5, m(777));
    await other.save(theirs, { scope: { chats: [{ sessionId: 's', append: true }] } });
    const s = store();
    await s.load('g');
    const mine = { ...chat('g', 's', 300, 2000), messages: [...chat('g', 's', 300, 2000).messages, m(888)] };
    const g = group('g', [mine]);
    await s.save(g, { scope: { chats: [{ sessionId: 's', append: true }] } });
    expect((await store().load('g')).chatSessionsData!.s.messages).toEqual(mine.messages);
  });

  test('a head another device wrote between this save\'s read and its write: the later save wins, whole', async () => {
    await store().save(group('g', [chat('g', 's', 100, 2000)]));
    const t = net.tab();
    const s = store(t);
    const g = await store().load('g');
    g.chatSessionsData!.s.messages[3] = m(333);   // a replace (no append), so the head is read fresh
    const up = t.fs.uploadBlobWithoutEncryption.bind(t.fs);
    let raced = false;
    vi.spyOn(t.fs, 'uploadBlobWithoutEncryption').mockImplementation(async (blob: Blob) => {
      if (!raced) {
        raced = true;
        const o = store();   // another DEVICE: it shares no lock with this one
        (o as any).storageManager.withStorageLock = (_key: string, fn: () => Promise<unknown>) => fn();
        const og = await o.load('g');
        og.chatSessionsData!.s.messages.push(m(444));
        await o.save(og, { scope: { chats: [{ sessionId: 's', append: true }] } });
      }
      return up(blob);
    });
    await s.save(g, { scope: { chats: [{ sessionId: 's' }] } });
    expect(raced).toBe(true);
    expect((await store().load('g')).chatSessionsData!.s.messages).toEqual(g.chatSessionsData!.s.messages);
  });
});

describe('2.2 failures and verification', () => {
  test('two tabs in different chats of one group: both survive', async () => {
    await store().save(group('g', [chat('g', 'a', 2), chat('g', 'b', 2)]));
    const [a, b] = [store(), store()];
    const [ga, gb] = [await a.load('g'), await b.load('g')];
    ga.chatSessionsData!.a.messages.push(m(10));
    gb.chatSessionsData!.b.messages.push(m(20));
    await Promise.all([
      a.save(ga, { scope: { chats: [{ sessionId: 'a', append: true }] } }),
      b.save(gb, { scope: { chats: [{ sessionId: 'b', append: true }] } }),
    ]);
    const back = await store().load('g');
    expect(back.chatSessionsData!.a.messages).toEqual(ga.chatSessionsData!.a.messages);
    expect(back.chatSessionsData!.b.messages).toEqual(gb.chatSessionsData!.b.messages);
  });

  test('a failed part upload: the call rejects with a typed retryable error, the old chat is read, and a retry completes', async () => {
    const s = store();
    const g = group('g', [chat('g', 's', 5)]);
    await s.save(g);
    g.chatSessionsData!.s.messages.push(m(50));
    net.fail('upload', /.*/, 'network');
    await expect(s.save(g, { scope: { chats: [{ sessionId: 's', append: true }] } })).rejects.toMatchObject({ code: 'S5_IO_ERROR', details: { retryable: true } });
    expect((await store().load('g')).chatSessionsData!.s.messages).toHaveLength(5);
    await s.save(g, { scope: { chats: [{ sessionId: 's', append: true }] } });
    expect((await store().load('g')).chatSessionsData!.s.messages).toHaveLength(6);
  });

  test('a head write that lands and then throws: the call rejects, the new chat is stored', async () => {
    const s = store();
    const g = group('g', [chat('g', 's', 5)]);
    await s.save(g);
    g.chatSessionsData!.s.messages.push(m(50));
    net.failAfterLanding('put', headPath('g', 's'), 'network');
    await expect(s.save(g, { scope: { chats: [{ sessionId: 's', append: true }] } })).rejects.toThrow();
    expect((await store().load('g')).chatSessionsData!.s.messages).toHaveLength(6);
  });

  test('the gate\'s STORAGE_OFFLINE comes out as it is (the manager rolls back only on it)', async () => {
    const t = net.tab();
    const offline = Object.assign(new Error('offline'), { code: 'STORAGE_OFFLINE' });
    const { SDKError } = await import('../../src/types');
    vi.spyOn(t.fs, 'uploadBlobWithoutEncryption').mockRejectedValue(new SDKError('offline', 'STORAGE_OFFLINE', { retryable: true }));
    await expect(store(t).save(group('g', [chat('g', 's', 1)]))).rejects.toMatchObject({ code: 'STORAGE_OFFLINE' });
    expect(offline.code).toBe('STORAGE_OFFLINE');
  });

  test('verification: a head the directory does not show after its write rejects (retryable); waitForNetwork: false does not look', async () => {
    const t = net.tab();
    const put = t.fs.put.bind(t.fs);
    vi.spyOn(t.fs, 'put').mockImplementation(async (path: string, data: unknown, o?: any) => { if (path !== headPath('g', 's')) await put(path, data, o); });
    await expect(store(t).save(group('g', [chat('g', 's', 1)]))).rejects.toMatchObject({ code: 'S5_IO_ERROR', details: { retryable: true } });
    await expect(store(t).save(group('g', [chat('g', 's', 1)]), { waitForNetwork: false })).resolves.toBeUndefined();
  });

  test('the hard delete(groupId) removes the v3 directory too (record last), and the group no longer loads', async () => {
    const s = store();
    await s.save(group('g', [chat('g', 'a', 3), chat('g', 'b', 1)]));
    await s.save(group('keep', [chat('keep', 'k', 1)]));
    await s.delete('g');
    expect(net.filePaths().filter((p) => p.includes(op('g')))).toEqual([]);
    await expect(store().load('g')).rejects.toThrow('Session group not found: g');
    expect((await store().loadAll()).map((x) => x.id)).toEqual(['keep']);
  });

  test('a save after the StorageManager is disposed refuses before writing', async () => {
    const t = net.tab();
    const s = store(t);
    (s as any).storageManager.dispose();
    const seen = watch();
    await expect(s.save(group('g', [chat('g', 's', 1)]))).rejects.toMatchObject({ code: 'STORAGE_MANAGER_DISPOSED' });
    expect(seen()).toEqual({ puts: [], uploads: 0 });
  });
});
