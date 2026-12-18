// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Storage size V2, review round 1 (EXECUTION-STORAGE-SIZE-V2.md). Two classes, each written as a rule:
 *
 * R1. A piece of a group that memory holds unsaved — after a failed save, or a chat memory kept over a stored copy in a
 *     merge — goes out with the group's NEXT save, whatever that save is (the promise of 1.39.25/26/31, which a
 *     whole-group save kept by itself until 1.39.56).
 * R2. A chat passed to updateSessionGroup whose content is what this tab last loaded or saved writes nothing and reads
 *     nothing: no bulk copy of an old group's chats, and another tab's newer copy of that chat is not overwritten.
 *
 * And: the 8 MiB limit applies where a message enters; the store refuses only what no upload can carry; a disposal is
 * rethrown as it is; a part download that fails once is tried again.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import 'fake-indexeddb/auto';

vi.mock('../../src/contracts/ContractManager', () => ({ ContractManager: class { async setSigner() {} } }));
import { StorageManager } from '../../src/managers/StorageManager';
import { SessionGroupManager } from '../../src/managers/SessionGroupManager';
import { SessionGroupStorage } from '../../src/storage/SessionGroupStorage';
import { ITEM_MAX_BYTES, STORE_ITEM_MAX_BYTES } from '../../src/storage/sealed/sealed-sequence';
import { chatNameOf, chatPathOf } from '../../src/storage/session-group-layout';
import { SDKError } from '../../src/types';
import { FakeS5Network, FakeS5Tab } from '../helpers/fake-s5';
import { oldSdkSave } from '../helpers/old-sdk-groups';
import { SEED, ADDR, sealer, encryptionManager as em } from '../helpers/sealed-fixtures';
import { __resetInProcessCoherenceForTests } from '../../src/storage/sealed/rag-coherence';
import type { SessionGroup, ChatSession, ChatMessage } from '../../src/types/session-groups.types';

const S = sealer();
const op = (id: string) => S.deriveId('group', id);
const headPath = (g: string, s: string) => chatPathOf(S, op(g), chatNameOf(S, g, s));
const msg = (c: string, size = 0): ChatMessage => ({ role: 'user', content: c.padEnd(size, '.'), timestamp: 1 });

let net: FakeS5Network;
function sm(t: FakeS5Tab): StorageManager {
  const s = new StorageManager();
  Object.assign(s as any, { initialized: true, s5Client: t, userAddress: ADDR, connectionStatus: 'connected', sealer: S });
  return s;
}
const store = (t = net.tab()) => new SessionGroupStorage(t, SEED, ADDR, em(), sm(t));
const manager = () => new SessionGroupManager(store());
const reload = async () => (await manager().listSessionGroups(ADDR));
function chat(g: string, s: string, n: number, stamp: number): ChatSession {
  return { sessionId: s, groupId: g, title: `t ${s}`, created: stamp, updated: stamp, revision: stamp, metadata: {},
    messages: Array.from({ length: n }, (_, i) => msg(`${s}#${i}`, 2000)) };
}
const oldGroup = (id: string, chats: ChatSession[]): SessionGroup => ({
  id, name: `N ${id}`, createdAt: new Date(1000), updatedAt: new Date(2000), owner: ADDR, linkedDatabases: [], metadata: {},
  deleted: false, documents: [], chatSessions: chats.map((c) => c.sessionId), chatSessionsData: Object.fromEntries(chats.map((c) => [c.sessionId, c])),
});
const contents = (c: ChatSession) => c.messages.map((x) => x.content.replace(/\.+$/, ''));

beforeEach(() => {
  __resetInProcessCoherenceForTests();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  net = new FakeS5Network();
});

describe('R1: what memory holds unsaved goes out with the group\'s next save', () => {
  test('a create whose record failed (not "saved nothing"): the next save, a chat start, writes the record too', async () => {
    const m = manager();
    net.fail('put', /\/record$/, 'network', 1);
    await expect(m.createSessionGroup({ name: 'P', owner: ADDR } as any)).rejects.toMatchObject({ code: 'S5_IO_ERROR' });
    const g = m.getCachedSessionGroups(ADDR)[0];
    const c = await m.startChatSession(g.id, 'hi');
    await m.addMessage(g.id, c.sessionId, msg('q'));
    const back = await reload();
    expect(back.map((x) => x.name)).toEqual(['P']);
    expect(contents(back[0].chatSessionsData![c.sessionId])).toEqual(['q']);
  });

  test('a rename whose save failed is written by the next message\'s save', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'old name', owner: ADDR } as any);
    const c = await m.startChatSession(g.id);
    net.fail('put', /\/record$/, 'network', 1);
    await expect(m.updateSessionGroup(g.id, ADDR, { name: 'new name' })).rejects.toThrow();
    await m.addMessage(g.id, c.sessionId, msg('q'));
    expect((await reload())[0].name).toBe('new name');
  });

  test('a chat whose start or change failed is written by the next save of the group, and only once', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const a = await m.startChatSession(g.id, 'a');
    net.fail('upload', /.*/, 'network', 1);
    await expect(m.updateChatSession(g.id, a.sessionId, ADDR, (c) => { c.messages.push(msg('edited')); })).rejects.toThrow();
    await m.updateSessionGroup(g.id, ADDR, { name: 'renamed' });
    expect(contents((await reload())[0].chatSessionsData![a.sessionId])).toEqual(['edited']);
    const w = net.writes.length;
    await m.updateSessionGroup(g.id, ADDR, { name: 'again' });
    expect(net.writes.slice(w).map((x) => x.path)).toEqual([expect.stringMatching(/\/record$/)]);
  });

  test('a failed chat delete whose marker landed: the chat is back in memory, and the next save writes it again', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const a = await m.startChatSession(g.id, 'a');
    await m.addMessage(g.id, a.sessionId, msg('keep'));
    net.failAfterLanding('put', headPath(g.id, a.sessionId), 'network');
    await expect(m.deleteChatSession(g.id, a.sessionId)).rejects.toThrow();
    await m.updateSessionGroup(g.id, ADDR, { name: 'renamed' });
    const back = (await reload())[0];
    expect(contents(back.chatSessionsData![a.sessionId])).toEqual(['keep']);
  });

  test('a chat memory kept over an older stored copy in a merge is written by the next save of the group', async () => {
    const m1 = manager();
    const g = await m1.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const a = await m1.startChatSession(g.id, 'a');
    const b = await m1.startChatSession(g.id, 'b');
    await m1.addMessage(g.id, a.sessionId, msg('a1'));
    const m2 = manager();
    await m2.listSessionGroups(ADDR);            // tab 2 holds the group as it is now
    net.fail('upload', /.*/, 'network', 1);
    await expect(m1.addMessage(g.id, a.sessionId, msg('a2'))).rejects.toMatchObject({ details: { kept: true } });
    await new Promise((r) => setTimeout(r, 5));        // a later millisecond: on a tie memory wins (1.39.25), and b1 would be the other tab's lost write (D10)
    await m2.addMessage(g.id, b.sessionId, msg('b1'));   // tab 2 writes: the group's stamp is now later than tab 1's memory
    await m1.listSessionGroups(ADDR);            // tab 1 adopts it, keeping its own later chat a
    await m1.addMessage(g.id, b.sessionId, msg('b2'));   // a save of chat b: chat a goes out with it
    const back = (await reload())[0];
    expect(contents(back.chatSessionsData![a.sessionId])).toEqual(['a1', 'a2']);
    expect(contents(back.chatSessionsData![b.sessionId])).toEqual(['b1', 'b2']);
  });
});

describe('R1 (adversarial): group fields changed with no save of their own, appends, and saves in flight', () => {
  test('a paid session\'s bare id (addChatSession, no save) goes out with the next message\'s save', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const c = await m.startChatSession(g.id);
    await m.addChatSession(g.id, ADDR, 'paid-1');
    await m.addMessage(g.id, c.sessionId, msg('q'));
    expect((await reload())[0].chatSessions).toEqual([c.sessionId, 'paid-1']);
  });

  test('a message removed in place whose save failed: the next message does not append onto the old parts (no mix)', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const c = await m.startChatSession(g.id);
    for (let i = 0; i < 6; i++) await m.addMessage(g.id, c.sessionId, msg(`m${i}`, 60_000));
    net.fail('put', headPath(g.id, c.sessionId), 'network', 1);
    await expect(m.updateChatSession(g.id, c.sessionId, ADDR, (s) => { s.messages.splice(1, 1); })).rejects.toThrow();
    await m.addMessage(g.id, c.sessionId, msg('m6', 60_000));
    expect(contents((await reload())[0].chatSessionsData![c.sessionId])).toEqual(['m0', 'm2', 'm3', 'm4', 'm5', 'm6']);
  });

  test('a mutate that throws part way: its change goes out with the next save', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const c = await m.startChatSession(g.id);
    for (let i = 0; i < 3; i++) await m.addMessage(g.id, c.sessionId, msg(`m${i}`, 60_000));
    await expect(m.updateChatSession(g.id, c.sessionId, ADDR, (s) => { s.messages[0].content = 'edited'; throw new Error('mutate failed'); })).rejects.toThrow('mutate failed');
    await m.addMessage(g.id, c.sessionId, msg('m3'));
    expect(contents((await reload())[0].chatSessionsData![c.sessionId])).toEqual(['edited', 'm1', 'm2', 'm3']);
  });

  test('a message pushed onto the chat object while its save is in flight: the stored head is whole and the group loads', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const c = await m.startChatSession(g.id);
    net.latencyMs = 20;
    const saving = m.addMessage(g.id, c.sessionId, msg('m1'));
    await new Promise((r) => setTimeout(r, 8));
    c.messages.push(msg('pushed by the page'));
    await saving;
    net.latencyMs = 0;
    const back = (await reload())[0];
    expect(contents(back.chatSessionsData![c.sessionId])[0]).toBe('m1');
  });

  test('a bare id that later gets a chat of its own is listed once', async () => {
    const old = oldGroup('g', [chat('g', 'a', 1, 100)]);
    old.chatSessions.push('later-chat');
    await oldSdkSave(net.tab().fs, S, old);
    const m = manager();
    const g = (await m.listSessionGroups(ADDR))[0];
    await m.updateSessionGroup(g.id, ADDR, { chatSessionsData: { 'later-chat': chat('g', 'later-chat', 1, 5000) } });
    expect((await reload())[0].chatSessions).toEqual(['a', 'later-chat']);
  });
});

describe('R1 (mutation round): the rule holds without a failed save of the chat itself', () => {
  test('memory keeps its chat over an OLDER copy another writer stored with a later group stamp: the next save writes memory\'s', async () => {
    const m1 = manager();
    const g = await m1.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const a = await m1.startChatSession(g.id, 'a');
    await m1.addMessage(g.id, a.sessionId, msg('a1'));
    await m1.addMessage(g.id, a.sessionId, msg('a2'));
    // another writer (an older SDK's tab, a stale copy) stores chat a as it was before a2, with an old chat stamp but a later group stamp
    const stale = { ...(await store().load(g.id)) };
    stale.chatSessionsData = { [a.sessionId]: { ...stale.chatSessionsData![a.sessionId], messages: [msg('a1')], revision: 1, updated: 1 } };
    stale.updatedAt = new Date(Date.now() + 60_000);
    await store().save(stale, { scope: { chats: [{ sessionId: a.sessionId }] } });
    await m1.listSessionGroups(ADDR);          // adopts the stored group; memory's chat a is later, so it is kept
    await m1.updateSessionGroup(g.id, ADDR, { name: 'renamed' });
    expect(contents((await reload())[0].chatSessionsData![a.sessionId])).toEqual(['a1', 'a2']);
  });

  test('a failed soft delete whose record landed: the group is restored in memory, and the next save stores it not deleted', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const c = await m.startChatSession(g.id);
    net.failAfterLanding('put', /\/record$/, 'network');
    await expect(m.deleteSessionGroup(g.id, ADDR)).rejects.toThrow();
    await m.addMessage(g.id, c.sessionId, msg('q'));
    expect((await reload()).map((x) => x.id)).toEqual([g.id]);
  });

  test('the page removes a message from the array itself (no SDK call), then adds one: what is stored is memory, not a mix', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const c = await m.startChatSession(g.id);
    for (let i = 0; i < 6; i++) await m.addMessage(g.id, c.sessionId, msg(`m${i}`, 60_000));
    c.messages.splice(1, 1);
    await m.addMessage(g.id, c.sessionId, msg('m6', 60_000));
    expect(contents((await reload())[0].chatSessionsData![c.sessionId])).toEqual(['m0', 'm2', 'm3', 'm4', 'm5', 'm6']);
  });
});

describe('R2: an unchanged chat passed to updateSessionGroup writes nothing and reads nothing', () => {
  test('an old group of ten chats, the whole map passed with one chat changed: only that chat and the record are written', async () => {
    await oldSdkSave(net.tab().fs, S, oldGroup('g', Array.from({ length: 10 }, (_, i) => chat('g', `c${i}`, 20, 100 + i))));
    const m = manager();
    const g = (await m.listSessionGroups(ADDR))[0];
    const [w, u] = [net.writes.length, net.uploads.length];
    const changed = { ...g.chatSessionsData!.c3, title: 'renamed chat' };
    await m.updateSessionGroup(g.id, ADDR, { chatSessionsData: { ...g.chatSessionsData!, c3: changed } });
    const puts = net.writes.slice(w).map((x) => x.path);
    expect(puts).toHaveLength(2);
    expect(puts).toEqual(expect.arrayContaining([headPath('g', 'c3'), expect.stringMatching(/\/record$/)]));
    expect(net.uploads.length - u).toBeLessThanOrEqual(1);
    const reads = vi.spyOn((m as any).storage.storageManager, 'getWithRetry');
    await m.updateSessionGroup(g.id, ADDR, { chatSessionsData: m.getCachedSessionGroups(ADDR)[0].chatSessionsData });
    expect(reads.mock.calls.filter((c) => String(c[0]).includes(op('g')) && !String(c[0]).endsWith('/record'))).toEqual([]);
    expect((await reload())[0].chatSessionsData!.c3.title).toBe('renamed chat');
  });

  test('two tabs: B adds to chat y; A passes the whole map to rename chat x; y keeps B\'s message', async () => {
    const a = manager();
    const g = await a.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const x = await a.startChatSession(g.id, 'x');
    const y = await a.startChatSession(g.id, 'y');
    await a.addMessage(g.id, y.sessionId, msg('y1'));
    const b = manager();
    await b.listSessionGroups(ADDR);
    await b.addMessage(g.id, y.sessionId, msg('y2 from B'));
    const map = a.getCachedSessionGroups(ADDR)[0].chatSessionsData!;
    await a.updateSessionGroup(g.id, ADDR, { chatSessionsData: { ...map, [x.sessionId]: { ...map[x.sessionId], title: 'x renamed' } } });
    const back = (await reload())[0];
    expect(contents(back.chatSessionsData![y.sessionId])).toEqual(['y1', 'y2 from B']);
    expect(back.chatSessionsData![x.sessionId].title).toBe('x renamed');
  });
});

describe('limits, disposal, downloads', () => {
  test('an old chat holding a 9 MiB message still takes new messages (8 MiB is checked where a message enters)', async () => {
    const c = chat('g', 'c', 1, 100);
    c.messages.push(msg('big', 9 * 1024 * 1024));
    await oldSdkSave(net.tab().fs, S, oldGroup('g', [c]));
    const m = manager();
    await m.listSessionGroups(ADDR);
    await m.addMessage('g', 'c', msg('small'));
    expect(contents((await reload())[0].chatSessionsData!.c).slice(-1)).toEqual(['small']);
    await expect(m.addMessage('g', 'c', msg('x', ITEM_MAX_BYTES))).rejects.toMatchObject({ code: 'STORAGE_ITEM_TOO_LARGE' });
  }, 60_000);

  test('the store refuses only an item no upload can carry: STORAGE_ITEM_TOO_LARGE at its ceiling, nothing written', async () => {
    expect(STORE_ITEM_MAX_BYTES).toBeLessThan(32 * 1024 * 1024);
    expect(STORE_ITEM_MAX_BYTES).toBeGreaterThan(32 * 1024 * 1024 - 4096);
    const c = chat('g', 'c', 0, 1);
    c.messages.push(msg('x', STORE_ITEM_MAX_BYTES + 1));
    const [w, u] = [net.writes.length, net.uploads.length];
    await expect(store().save(oldGroup('g', [c]))).rejects.toMatchObject({ code: 'STORAGE_ITEM_TOO_LARGE', details: { limit: STORE_ITEM_MAX_BYTES } });
    expect([net.writes.length, net.uploads.length]).toEqual([w, u]);
  }, 60_000);

  test('a disposal during addMessage comes out as it is, without kept', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const c = await m.startChatSession(g.id);
    (m as any).storage.storageManager.dispose();
    const err: any = await m.addMessage(g.id, c.sessionId, msg('q')).catch((e) => e);
    expect(err).toBeInstanceOf(SDKError);
    expect(err.code).toBe('STORAGE_MANAGER_DISPOSED');
    expect(err.details?.kept).toBeUndefined();
  });

  test('a part download that fails once is tried again: the group loads', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const c = await m.startChatSession(g.id);
    await m.addMessage(g.id, c.sessionId, msg('q'));
    net.fail('download', /.*/, 'network', 1);
    expect(contents((await reload())[0].chatSessionsData![c.sessionId])).toEqual(['q']);
  });
});
