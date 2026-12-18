// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Storage size V2, review round 3 (EXECUTION-STORAGE-SIZE-V2.md): a load that overlaps ANY part of a save does not
 * record what it read for the keys that save writes (the reviewer's test, kept as written); the store's hard delete
 * forgets what it had recorded for the group.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import 'fake-indexeddb/auto';

vi.mock('../../src/contracts/ContractManager', () => ({ ContractManager: class { async setSigner() {} } }));
import { StorageManager } from '../../src/managers/StorageManager';
import { SessionGroupManager } from '../../src/managers/SessionGroupManager';
import { SessionGroupStorage } from '../../src/storage/SessionGroupStorage';
import { FakeS5Network, FakeS5Tab } from '../helpers/fake-s5';
import { SEED, ADDR, sealer, encryptionManager as em } from '../helpers/sealed-fixtures';
import { __resetInProcessCoherenceForTests } from '../../src/storage/sealed/rag-coherence';
import type { ChatMessage } from '../../src/types/session-groups.types';

const S = sealer();
const msg = (c: string): ChatMessage => ({ role: 'user', content: c, timestamp: 1 });
let net: FakeS5Network;
function sm(t: FakeS5Tab): StorageManager {
  const s = new StorageManager();
  Object.assign(s as any, { initialized: true, s5Client: t, userAddress: ADDR, connectionStatus: 'connected', sealer: S });
  return s;
}
const storeOn = (t: FakeS5Tab) => new SessionGroupStorage(t, SEED, ADDR, em(), sm(t));
const manager = () => new SessionGroupManager(storeOn(net.tab()));
const contents = (xs: ChatMessage[]) => xs.map((x) => x.content);

beforeEach(() => {
  __resetInProcessCoherenceForTests();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  net = new FakeS5Network();
});

describe('round 3: a list that begins while a save is in flight', () => {
  for (const withList of [false, true]) test(`whole-map update does not overwrite another tab's message (list during save: ${withList})`, async () => {
    const t = net.tab();
    const s = storeOn(t);
    const m = new SessionGroupManager(s);
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const c = await m.startChatSession(g.id, 'a');
    await m.addMessage(g.id, c.sessionId, msg('one'));
    // Gate this tab's next chat-head put.
    const chatHead = new RegExp(`/${g.id ? '' : ''}[0-9a-f]{32}/[0-9a-f]{32}$`);
    const realPut = t.fs.put;
    let hit!: () => void; const reached = new Promise<void>((r) => (hit = r));
    let release!: () => void; const gate = new Promise<void>((r) => (release = r));
    let armed = true;
    (t.fs as any).put = async (p: string, d: unknown, o?: any) => {
      if (armed && chatHead.test(p) && !p.endsWith('/record')) { armed = false; hit(); await gate; }
      return realPut(p, d, o);
    };
    const saving = m.addMessage(g.id, c.sessionId, msg('two'));
    await reached;                                            // the save has begun, its head not yet written
    let listing: Promise<unknown> | undefined;
    let release2!: () => void; const gate2 = new Promise<void>((r) => (release2 = r));
    let read!: () => void; const wasRead = new Promise<void>((r) => (read = r));
    if (withList) {
      const realGet = t.fs.get;
      let armedGet = true;
      (t.fs as any).get = async (p: string, o?: any) => {
        const v = await realGet(p, o);
        if (armedGet && chatHead.test(p) && !p.endsWith('/record')) { armedGet = false; read(); await gate2; }
        return v;
      };
      listing = m.listSessionGroups(ADDR);                    // the page lists meanwhile: reads the chat head as ['one']
      await wasRead;
    }
    release();
    await saving;                                             // the save writes ['one','two'] and records it
    if (withList) { release2(); await listing; }              // the list finishes after the save
    // Tab B adds a message to the same chat.
    const b = manager();
    await b.listSessionGroups(ADDR);
    await b.addMessage(g.id, c.sessionId, msg('from-B'));
    // Tab A passes its whole map, chat unchanged since its own save (the page lineage on a metadata change).
    const mine = (await m.getChatSession(g.id, c.sessionId))!;
    expect(contents(mine.messages)).toEqual(['one', 'two']);
    await m.updateSessionGroup(g.id, ADDR, { name: 'renamed', chatSessionsData: { [c.sessionId]: mine } });
    const back = (await manager().listSessionGroups(ADDR))[0];
    expect(contents(back.chatSessionsData![c.sessionId].messages)).toEqual(['one', 'two', 'from-B']);
  });
});

describe('round 3: the hard delete forgets the group', () => {
  test('a save of the same group object after delete(groupId) writes its record again: the group is readable', async () => {
    const s = storeOn(net.tab());
    const g: any = { id: 'g', name: 'g', createdAt: new Date(1), updatedAt: new Date(2), owner: ADDR, linkedDatabases: [], metadata: {},
      deleted: false, chatSessions: ['c'], chatSessionsData: { c: { sessionId: 'c', groupId: 'g', title: 't', created: 1, updated: 1, metadata: {}, messages: [msg('x')] } } };
    await s.save(g);
    await s.delete('g');
    g.chatSessionsData.c.messages.push(msg('y'));
    await s.save(g, { scope: { chats: [{ sessionId: 'c', append: true }] } });
    expect(contents((await storeOn(net.tab()).load('g')).chatSessionsData!.c.messages)).toEqual(['x', 'y']);
  });
});
