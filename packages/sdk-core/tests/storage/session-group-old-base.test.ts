// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Storage size V2, 2.4 (plan §4.1, D17, D18, §11): a project's old file — `home/session-groups/v2/{owner}/{group}`, the
 * whole group as 1.39.24-1.39.55 saved it — is a READ-ONLY base. The new SDK reads it and lays layout v3 over it by the
 * stamps, every time; it never writes it and never deletes it. A chat gets its own files when it is next changed.
 *
 * The pin of the whole design: across every test in this file, no put and no delete reaches a v2 path (the only
 * exception is the hard `delete(groupId)` test, which says so).
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';

vi.mock('../../src/contracts/ContractManager', () => ({ ContractManager: class { async setSigner() {} } }));
import { StorageManager } from '../../src/managers/StorageManager';
import { SessionGroupManager } from '../../src/managers/SessionGroupManager';
import { SessionGroupStorage } from '../../src/storage/SessionGroupStorage';
import { chatNameOf, chatPathOf, recordPathOf } from '../../src/storage/session-group-layout';
import { FakeS5Network, FakeS5Tab } from '../helpers/fake-s5';
import { oldSdkSave, oldPathOf } from '../helpers/old-sdk-groups';
import { SEED, ADDR, sealer, encryptionManager as em } from '../helpers/sealed-fixtures';
import { __resetInProcessCoherenceForTests } from '../../src/storage/sealed/rag-coherence';
import type { SessionGroup, ChatSession, ChatMessage } from '../../src/types/session-groups.types';

const S = sealer();
const op = (id: string) => S.deriveId('group', id);
const V2 = `home/session-groups/v2/${S.deriveId('owner', 'storage')}`;
const headPath = (g: string, s: string) => chatPathOf(S, op(g), chatNameOf(S, g, s));

let net: FakeS5Network;
let v2Deletes: string[];
let allowV2Delete = false;

/** A tab whose deletes are logged: the pin reads them. */
function tab(): FakeS5Tab {
  const t = net.tab();
  const del = t.fs.delete;
  t.fs.delete = async (path: string) => { if (path.startsWith(V2)) v2Deletes.push(path); return del(path); };
  return t;
}
function sm(t: FakeS5Tab): StorageManager {
  const s = new StorageManager();
  Object.assign(s as any, { initialized: true, s5Client: t, userAddress: ADDR, connectionStatus: 'connected', sealer: S });
  return s;
}
const store = (t = tab()) => new SessionGroupStorage(t, SEED, ADDR, em(), sm(t));
const manager = () => new SessionGroupManager(store());

const m = (c: string, size = 50): ChatMessage => ({ role: 'user', content: c.padEnd(size, '.'), timestamp: 1 });
function chat(g: string, s: string, n: number, stamp: number, extra: Partial<ChatSession> = {}): ChatSession {
  return { sessionId: s, groupId: g, title: `t ${s}`, created: stamp, updated: stamp, revision: stamp, metadata: {},
    messages: Array.from({ length: n }, (_, i) => m(`${s}#${i}`)), ...extra };
}
function group(id: string, chats: ChatSession[], at: number, extra: Partial<SessionGroup> = {}): SessionGroup {
  return { id, name: `N ${id}`, createdAt: new Date(1000), updatedAt: new Date(at), owner: ADDR, linkedDatabases: [], metadata: {},
    deleted: false, documents: [], chatSessions: chats.map((c) => c.sessionId),
    chatSessionsData: Object.fromEntries(chats.map((c) => [c.sessionId, c])), ...extra };
}
/** Every v2 write in this file is the OLD SDK's, made here and counted: the pin compares the count with the v2 writes. */
let oldWrites = 0;
async function oldPut(path: string, bytes: Uint8Array) { oldWrites += 1; await tab().fs.put(path, bytes, { mediaType: 'application/octet-stream' }); }
async function saveOld(g: SessionGroup) { oldWrites += 1; await oldSdkSave(tab().fs, S, g); }
/** The old SDK reads its file (it never sees v3), changes it in memory, and saves the whole group. */
async function oldSdkEdit(id: string, change: (g: SessionGroup) => void): Promise<void> {
  const bytes = (await tab().fs.get(oldPathOf(S, id))) as Uint8Array;
  const g = S.open(bytes, `group/v1/${op(id)}`).value as SessionGroup;
  change(g);
  await saveOld(g);
}
const oldHash = async (id: string) => Buffer.from(await tab().pathToHash(oldPathOf(S, id))).toString('hex');
const titles = (g: SessionGroup) => Object.fromEntries(Object.values(g.chatSessionsData!).map((c) => [c.sessionId, c.title]));

beforeEach(() => {
  __resetInProcessCoherenceForTests();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  net = new FakeS5Network();
  v2Deletes = [];
  allowV2Delete = false;
  oldWrites = 0;
});

afterEach(() => {
  // THE PIN (invariant 1): every v2 write is one the old SDK made here; the new SDK made none, and deleted none.
  expect(net.writes.filter((w) => w.path.startsWith(V2)).length, 'a v2 file was written by the new SDK').toBe(oldWrites);
  if (!allowV2Delete) expect(v2Deletes).toEqual([]);
});

describe('2.4 reading: the table of plan §4.1', () => {
  test('the group\'s own fields: the later of the record and the old file by updatedAt; the record on a tie', async () => {
    await saveOld(group('g', [], 2000, { name: 'old name' }));
    const s = store();
    expect((await s.load('g')).name).toBe('old name');
    await store().save(group('g', [], 3000, { name: 'v3 name' }), { scope: { record: true } });
    expect((await store().load('g')).name).toBe('v3 name');
    await oldSdkEdit('g', (g) => { g.name = 'old SDK renamed later'; g.updatedAt = new Date(4000); });
    expect((await store().load('g')).name).toBe('old SDK renamed later');
    await store().save(group('g', [], 4000, { name: 'tie goes to the record' }), { scope: { record: true } });
    expect((await store().load('g')).name).toBe('tie goes to the record');
  });

  test('a chat with a v3 head: the later of the head and the old copy by the chat\'s stamp; the head on a tie', async () => {
    const old = group('g', [chat('g', 'a', 2, 100), chat('g', 'b', 2, 100), chat('g', 'c', 2, 100)], 2000);
    await saveOld(old);
    const g = await store().load('g');
    g.chatSessionsData!.a = { ...g.chatSessionsData!.a, title: 'head later', revision: 200 };
    g.chatSessionsData!.b = { ...g.chatSessionsData!.b, title: 'head older', revision: 50, updated: 50 };
    g.chatSessionsData!.c = { ...g.chatSessionsData!.c, title: 'head tie' };
    await store().save(g, { scope: { chats: ['a', 'b', 'c'].map((sessionId) => ({ sessionId })) } });
    expect(titles(await store().load('g'))).toEqual({ a: 'head later', b: 't b', c: 'head tie' });
  });

  test('a marker: the chat is gone, unless the old copy\'s stamp is later than the marker', async () => {
    await saveOld(group('g', [chat('g', 'a', 1, 100), chat('g', 'b', 1, 900), chat('g', 'tie', 1, 500)], 2000));
    const s = store();
    const g = await s.load('g');
    await s.save(g, { scope: { deleted: ['a', 'b', 'tie'].map((sessionId) => ({ sessionId, stamp: 500 })) } });
    const back = await store().load('g');
    expect(Object.keys(back.chatSessionsData!)).toEqual(['b']);
    expect(back.chatSessions).toEqual(['b']);
  });

  test('a chat only in the old file is the old copy; a chat only in v3 is its head; chatSessions = the old list without the deleted, then v3-only by creation, then the record\'s bare ids', async () => {
    await saveOld(group('g', [chat('g', 'o1', 1, 100), chat('g', 'gone', 1, 100), chat('g', 'o2', 1, 100)], 2000, { chatSessions: ['o1', 'paid-old', 'gone', 'o2'] }));
    const s = store();
    const g = await s.load('g');
    const fresh = ['n6', 'n5', 'n4', 'n3', 'n2', 'n1'];   // created in reverse of their names
    fresh.forEach((id, i) => { g.chatSessionsData![id] = chat('g', id, 3, 2500 + (fresh.length - i) * 10); });
    g.chatSessions.push(...fresh, 'paid-new');
    await s.save(g, { scope: { record: true, chats: fresh.map((sessionId) => ({ sessionId })), deleted: [{ sessionId: 'gone', stamp: 5000 }] } });
    const back = await store().load('g');
    expect(back.chatSessions).toEqual(['o1', 'paid-old', 'o2', ...[...fresh].reverse(), 'paid-new']);
    expect(back.chatSessionsData!.o1).toEqual(chat('g', 'o1', 1, 100));
    expect(back.chatSessionsData!.n1.messages).toHaveLength(3);
  });

  test('updatedAt is the latest of the old file\'s, the record\'s and the heads\'; a group with heads and an old file but no record exists', async () => {
    await saveOld(group('g', [chat('g', 'a', 1, 100)], 2000));
    const s = store();
    const g = await s.load('g');
    g.chatSessionsData!.a.messages.push(m('new'));
    g.updatedAt = new Date(7000);
    await s.save(g, { scope: { chats: [{ sessionId: 'a', append: true }] } });
    expect(net.filePaths()).not.toContain(recordPathOf(S, op('g')));
    const back = await store().load('g');
    expect(back.updatedAt).toEqual(new Date(7000));
    expect(back.chatSessionsData!.a.messages).toHaveLength(2);
    expect((await store().loadAll()).map((x) => x.id)).toEqual(['g']);
    await oldSdkEdit('g', (x) => { x.updatedAt = new Date(9000); });
    expect((await store().load('g')).updatedAt).toEqual(new Date(9000));
  });

  test('an old file that does not open: reported and left alone; the v3 pieces alone are not shown as the group', async () => {
    await saveOld(group('g', [chat('g', 'a', 1, 100)], 2000));
    await store().save(group('g', [chat('g', 'b', 1, 3000)], 3000));
    const other = (await tab().fs.get(oldPathOf(S, 'g'))) as Uint8Array;
    const bent = new Uint8Array(other); bent[bent.length - 1] ^= 1;
    await oldPut(oldPathOf(S, 'g'), bent);
    const err = vi.spyOn(console, 'error');
    expect(await store().loadAll()).toEqual([]);
    expect(err.mock.calls.some((c) => String(c[0]).includes('cannot be read'))).toBe(true);
    await expect(store().load('g')).rejects.toMatchObject({ code: 'SEALED_OPEN_FAILED' });
    expect(Buffer.from((await tab().fs.get(oldPathOf(S, 'g'))) as Uint8Array).equals(Buffer.from(bent))).toBe(true);
  });
});

describe('2.4 writing: v3 only, a chat when it is next changed', () => {
  test('the first change to an old chat writes that chat\'s parts and head and nothing else; the second is an append', async () => {
    await saveOld(group('g', [chat('g', 'a', 40, 100), chat('g', 'b', 40, 100)], 2000));
    const before = await oldHash('g');
    const mgr = manager();
    await mgr.listSessionGroups(ADDR);
    let [w, u] = [net.writes.length, net.uploads.length];
    await mgr.addMessage('g', 'a', m('first new'));
    expect(net.writes.slice(w).map((x) => x.path)).toEqual([headPath('g', 'a')]);
    expect(net.uploads.length - u).toBeGreaterThanOrEqual(1);
    [w, u] = [net.writes.length, net.uploads.length];
    await mgr.addMessage('g', 'a', m('second new'));
    expect([net.writes.slice(w).map((x) => x.path), net.uploads.length - u]).toEqual([[headPath('g', 'a')], 1]);
    expect(await oldHash('g')).toBe(before);
  });

  test('a chat deleted under the new SDK stays deleted at the next load, though the old file still holds it', async () => {
    await saveOld(group('g', [chat('g', 'a', 2, 100), chat('g', 'b', 2, 100)], 2000));
    const mgr = manager();
    await mgr.listSessionGroups(ADDR);
    await mgr.deleteChatSession('g', 'a');
    const back = (await manager().listSessionGroups(ADDR))[0];
    expect(back.chatSessions).toEqual(['b']);
    expect(Object.keys(back.chatSessionsData!)).toEqual(['b']);
  });

  test('a group of 30 MiB in an old file loads, and a message to one of its chats uploads only that chat', async () => {
    const big = Array.from({ length: 10 }, (_, i) => chat('g', `c${i}`, 30, 100, { messages: Array.from({ length: 30 }, (_, k) => m(`c${i}#${k}`, 100_000)) }));
    await saveOld(group('g', big, 2000));
    expect(net.blobs.get(Buffer.from(await tab().pathToHash(oldPathOf(S, 'g'))).toString('hex'))!.length).toBeGreaterThan(30 * 1000 * 1000);
    const mgr = manager();
    await mgr.listSessionGroups(ADDR);
    const u = net.uploads.length;
    await mgr.addMessage('g', 'c4', m('one more'));
    const bytes = net.uploads.slice(u).reduce((n, x) => n + x.bytes.length, 0);
    expect(bytes).toBeGreaterThan(3 * 1000 * 1000);
    expect(bytes).toBeLessThan(3.5 * 1000 * 1000);
    expect((await manager().listSessionGroups(ADDR))[0].chatSessionsData!.c4.messages).toHaveLength(31);
  }, 60_000);
});

describe('2.4 an old SDK in another tab, on another device, or after going back (plan §4.1, §11)', () => {
  test('the old SDK writes its file after v3 exists: each chat goes to the later stamp; a rename is taken from the later side', async () => {
    await saveOld(group('g', [chat('g', 'a', 1, 100), chat('g', 'b', 1, 100)], 2000));
    const mgr = manager();
    await mgr.listSessionGroups(ADDR);
    await mgr.addMessage('g', 'a', m('new SDK in a'));
    await oldSdkEdit('g', (g) => {
      g.name = 'renamed on the old SDK';
      g.chatSessionsData!.b.messages.push(m('old SDK in b'));
      g.chatSessionsData!.b.revision = Date.now() + 10_000;
      g.updatedAt = new Date(Date.now() + 10_000);
    });
    const back = (await manager().listSessionGroups(ADDR))[0];
    expect(back.name).toBe('renamed on the old SDK');
    expect(back.chatSessionsData!.a.messages.map((x) => x.content.replace(/\.+$/, ''))).toEqual(['a#0', 'new SDK in a']);
    expect(back.chatSessionsData!.b.messages.map((x) => x.content.replace(/\.+$/, ''))).toEqual(['b#0', 'old SDK in b']);
  });

  test('back and forward: new SDK, then the old SDK reads (as it last saved) and saves, then the new SDK again sees both', async () => {
    await saveOld(group('g', [chat('g', 'a', 2, 100), chat('g', 'b', 2, 100)], 2000));
    const before = await oldHash('g');
    const n1 = manager();
    await n1.listSessionGroups(ADDR);
    await n1.addMessage('g', 'a', m('added under the new SDK'));
    await n1.updateSessionGroup('g', ADDR, { name: 'renamed under the new SDK' });
    expect(await oldHash('g')).toBe(before);
    // going back: the old SDK sees every project as it last saved it
    const asOld = S.open((await tab().fs.get(oldPathOf(S, 'g'))) as Uint8Array, `group/v1/${op('g')}`).value as SessionGroup;
    expect(asOld.name).toBe('N g');
    expect(asOld.chatSessionsData!.a.messages).toHaveLength(2);
    // ... and works: a message in b, saved the old way (the whole group, stamped now)
    await oldSdkEdit('g', (g) => {
      g.chatSessionsData!.b.messages.push(m('added under the old SDK'));
      g.chatSessionsData!.b.revision = Date.now() + 1;
      g.updatedAt = new Date(Date.now() + 1);
    });
    // forward again
    const back = (await manager().listSessionGroups(ADDR))[0];
    expect(back.chatSessionsData!.a.messages).toHaveLength(3);
    expect(back.chatSessionsData!.b.messages).toHaveLength(3);
    // and the rename? the old SDK's save is later and carries its own (stale) name: the later side wins (plan §4.1)
    expect(back.name).toBe('N g');
  });

  test('read every time by the stamps: nothing about the old file is remembered between loads', async () => {
    await saveOld(group('g', [chat('g', 'a', 1, 100)], 2000));
    const s = store();
    await s.load('g');
    await oldSdkEdit('g', (g) => { g.chatSessionsData!.a.title = 'changed by the old SDK'; g.chatSessionsData!.a.revision = 5000; g.updatedAt = new Date(5000); });
    expect(titles(await store().load('g'))).toEqual({ a: 'changed by the old SDK' });
    expect(titles((await store().loadAll())[0])).toEqual({ a: 'changed by the old SDK' });
  });
});

describe('2.4 the two exceptions, existing code unchanged', () => {
  test('the hard delete(groupId) removes the old file too (the only v2 delete in this file)', async () => {
    allowV2Delete = true;
    await saveOld(group('g', [chat('g', 'a', 1, 100)], 2000));
    await store().save(group('g', [chat('g', 'b', 1, 3000)], 3000));
    await store().delete('g');
    expect(v2Deletes).toEqual([oldPathOf(S, 'g')]);
    expect(net.filePaths()).toEqual([]);
  });
});
