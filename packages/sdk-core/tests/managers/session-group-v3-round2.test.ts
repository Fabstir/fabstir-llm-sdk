// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Storage size V2, review round 2 (EXECUTION-STORAGE-SIZE-V2.md). The rule: the store records that it holds a chat's
 * content only when it has compared or read the WHOLE chat (a load, or a replace). An append compares nothing before
 * the last part, so it forgets the record, and the next "only if changed" save compares the parts. And two timing rules:
 * a load that began before a save does not record what that save wrote; a save clears only the unsaved marks that were
 * there when it began.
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
const msg = (c: string, size = 0): ChatMessage => ({ role: 'user', content: c.padEnd(size, '.'), timestamp: 1 });
let net: FakeS5Network;
function sm(t: FakeS5Tab): StorageManager {
  const s = new StorageManager();
  Object.assign(s as any, { initialized: true, s5Client: t, userAddress: ADDR, connectionStatus: 'connected', sealer: S });
  return s;
}
const store = () => { const t = net.tab(); return new SessionGroupStorage(t, SEED, ADDR, em(), sm(t)); };
const manager = () => new SessionGroupManager(store());
const contents = (xs: ChatMessage[]) => xs.map((x) => x.content.replace(/\.+$/, ''));

beforeEach(() => {
  __resetInProcessCoherenceForTests();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  net = new FakeS5Network();
});

describe('round 2: an append does not vouch for the parts it kept', () => {
  test('an earlier message edited in place, then addMessage, then updateSessionGroup: the edit is stored', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const c = await m.startChatSession(g.id, 'a');
    await m.addMessage(g.id, c.sessionId, msg('m1', 100_000));
    await m.addMessage(g.id, c.sessionId, msg('m2', 100_000));
    const chat = (await m.getChatSession(g.id, c.sessionId))!;
    chat.messages[0].content = 'EDITED'.padEnd(100_000, '.');
    await m.addMessage(g.id, c.sessionId, msg('m3'));
    await m.updateSessionGroup(g.id, ADDR, { chatSessionsData: { [c.sessionId]: chat } });
    const back = (await manager().listSessionGroups(ADDR))[0];
    expect(contents(back.chatSessionsData![c.sessionId].messages)).toEqual(['EDITED', 'm2', 'm3']);
  });

  test('the "only if changed" save after an append that changed nothing else uploads nothing (it compares, then keeps)', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const c = await m.startChatSession(g.id, 'a');
    for (let i = 0; i < 4; i++) await m.addMessage(g.id, c.sessionId, msg(`m${i}`, 60_000));
    const u = net.uploads.length;
    await m.updateSessionGroup(g.id, ADDR, { chatSessionsData: { [c.sessionId]: (await m.getChatSession(g.id, c.sessionId))! } });
    expect(net.uploads.length - u).toBe(0);
  });
});

describe('round 2: a mutate that throws, then a save of something else', () => {
  test('the chat it changed goes out with the group\'s next save, even a rename', async () => {
    const m = manager();
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const c = await m.startChatSession(g.id);
    await m.addMessage(g.id, c.sessionId, msg('m0'));
    await expect(m.updateChatSession(g.id, c.sessionId, ADDR, (x) => { x.messages[0].content = 'edited'; throw new Error('mutate failed'); })).rejects.toThrow('mutate failed');
    await m.updateSessionGroup(g.id, ADDR, { name: 'renamed' });
    expect(contents((await manager().listSessionGroups(ADDR))[0].chatSessionsData![c.sessionId].messages)).toEqual(['edited']);
  });
});

describe('round 2: timing', () => {
  test('a load that began before a save does not record what that save wrote over it', async () => {
    const s = store();
    const m = new SessionGroupManager(s);
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const c = await m.startChatSession(g.id, 'a');
    await m.addMessage(g.id, c.sessionId, msg('one'));
    const since = (s as any).epoch;                               // a load begins here ...
    const stale = await store().load(g.id);                       // ... and reads the chat as ['one']
    const y = { ...(await store().load(g.id)) };                  // meanwhile this store writes ['one', 'two'] over it
    y.chatSessionsData = { [c.sessionId]: { ...y.chatSessionsData![c.sessionId], messages: [msg('one'), msg('two')] } };
    await s.save(y, { scope: { chats: [{ sessionId: c.sessionId }] } });
    (s as any).remember(stale, since);                            // ... and the load finishes now: it must not vouch for ['one']
    await s.save(stale, { scope: { chats: [{ sessionId: c.sessionId, ifChanged: true }] } });
    expect(contents((await store().load(g.id)).chatSessionsData![c.sessionId].messages)).toEqual(['one']);
  });

  test('a save clears only the unsaved marks that were there when it began', async () => {
    const saves: any[] = [];
    let mark: (() => void) | undefined;
    const storage = {
      save: vi.fn(async (_g: any, o: any) => { saves.push(o.scope); mark?.(); }),
      load: async () => { throw new Error('not found'); }, loadAll: async () => [], delete: async () => {},
    };
    const m = new SessionGroupManager(storage as any);
    const g = await m.createSessionGroup({ name: 'g', owner: ADDR } as any);
    const a = await m.startChatSession(g.id, 'a');
    const b = await m.startChatSession(g.id, 'b');
    (m as any).markUnsaved(g.id, b.sessionId);                     // unsaved before the save: it is carried, then cleared
    mark = () => (m as any).markUnsaved(g.id, a.sessionId);        // a merge marks chat a while this save is in flight
    await m.addMessage(g.id, a.sessionId, msg('q'));
    mark = undefined;
    expect(saves.at(-1)).toEqual({ chats: [{ sessionId: a.sessionId, append: true }, { sessionId: b.sessionId }] });
    await m.updateSessionGroup(g.id, ADDR, { name: 'renamed' });
    expect(saves.at(-1)).toEqual({ record: true, chats: [{ sessionId: a.sessionId }] });
  });
});
