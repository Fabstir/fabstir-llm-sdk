// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Storage size V2, 2.1 (plan §2.2): session groups in layout v3 — a sealed group record and one sealed chat head per
 * chat in the group's directory, the chat's messages in parts with no path. Load and list.
 *
 *   home/session-groups/v3/{owner}/{gg}/{group}/record
 *   home/session-groups/v3/{owner}/{gg}/{group}/{chat}      {chat} = deriveId('chat', groupId + NUL + sessionId)
 *
 * The data here is put on the fake with the layout's own sealing and the block's writer (the store's scoped save is
 * 2.2), so these tests pin what a load reads, independently of how the store writes.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import 'fake-indexeddb/auto';

vi.mock('../../src/contracts/ContractManager', () => ({ ContractManager: class { async setSigner() {} } }));
import { StorageManager } from '../../src/managers/StorageManager';
import { SessionGroupStorage } from '../../src/storage/SessionGroupStorage';
import {
  V3_ROOT, groupDirOf, recordPathOf, chatNameOf, chatPathOf, recordContext, chatSpecOf, sealRecord, chatHeadRecord,
} from '../../src/storage/session-group-layout';
import { writeSequence, type SequenceStore } from '../../src/storage/sealed/sealed-sequence';
import { storageSealerFromSeed } from '../../src/storage/sealed/StorageSealer';
import { FakeS5Network, FakeS5Tab, hex } from '../helpers/fake-s5';
import { SEED, ADDR, sealer, encryptionManager as em } from '../helpers/sealed-fixtures';
import type { SessionGroup, ChatSession } from '../../src/types/session-groups.types';

const S = sealer();
const OWNER = S.deriveId('owner', 'storage');
const opaque = (id: string) => S.deriveId('group', id);

let net: FakeS5Network;
let tab: FakeS5Tab;

function sm(t: FakeS5Tab, address = ADDR, sl = S): StorageManager {
  const s = new StorageManager();
  Object.assign(s as any, { initialized: true, s5Client: t, userAddress: address, connectionStatus: 'connected', sealer: sl });
  return s;
}
const store = (t = tab) => new SessionGroupStorage(t, SEED, ADDR, em(), sm(t));

const chat = (groupId: string, sessionId: string, created: number, messages: number, extra: Partial<ChatSession> = {}): ChatSession => ({
  sessionId, groupId, title: `title of ${sessionId}`, created, updated: created + 5, revision: created + 6,
  metadata: { model: 'm' }, messages: Array.from({ length: messages }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${sessionId} #${i}`, timestamp: created + i })),
  ...extra,
});

function group(id: string, chats: ChatSession[], extra: Partial<SessionGroup> = {}): SessionGroup {
  return {
    id, name: `Name of ${id}`, description: 'secret plans', createdAt: new Date('2026-01-02T03:04:05Z'),
    updatedAt: new Date('2026-03-01T00:00:00Z'), owner: ADDR, linkedDatabases: ['db-1'], metadata: { color: 'blue' }, deleted: false,
    documents: [], chatSessions: chats.map((c) => c.sessionId),
    chatSessionsData: Object.fromEntries(chats.map((c) => [c.sessionId, c])), ...extra,
  };
}

/** The parts' store over a tab, and a head written at `path`. */
function seqStore(t: FakeS5Tab, path: string): SequenceStore {
  return {
    uploadPart: async (b) => hex((await t.fs.uploadBlobWithoutEncryption(new Blob([b]))).hash),
    downloadPart: (h) => t.downloadByCID(Uint8Array.from(Buffer.from(h, 'hex'))),
    writeHead: async (b) => { await t.fs.put(path, b, { mediaType: 'application/octet-stream' }); },
  };
}

/** Put a group in v3 as the layout defines it: its record, and a head (and parts) per chat; markers for `deleted`. */
async function putV3(g: SessionGroup, opts: { record?: boolean; deleted?: Array<[string, number]>; headStamp?: number } = {}) {
  const op = opaque(g.id);
  if (opts.record !== false) await tab.fs.put(recordPathOf(S, op), sealRecord(S, g), { mediaType: 'application/octet-stream' });
  const stamp = opts.headStamp ?? new Date(g.updatedAt).getTime();
  for (const c of Object.values(g.chatSessionsData ?? {})) {
    const name = chatNameOf(S, g.id, c.sessionId);
    await writeSequence(chatSpecOf(S, op, name), seqStore(tab, chatPathOf(S, op, name)),
      { items: c.messages, record: chatHeadRecord(g.id, c.sessionId, stamp, c) });
  }
  for (const [sessionId, deletedAt] of opts.deleted ?? []) {
    const name = chatNameOf(S, g.id, sessionId);
    await writeSequence(chatSpecOf(S, op, name), seqStore(tab, chatPathOf(S, op, name)),
      { items: [], record: chatHeadRecord(g.id, sessionId, stamp, undefined, deletedAt) });
  }
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  net = new FakeS5Network();
  tab = net.tab();
});

describe('2.1 the layout', () => {
  test('paths: v3/{owner}/{first two of group}/{group}/record and /{chat}; nothing names the address, an id or a title', async () => {
    const g = group('sg-alpha', [chat('sg-alpha', 'sess-1', 1000, 3)]);
    await putV3(g);
    const op = opaque('sg-alpha');
    const name = S.deriveId('chat', 'sg-alpha\u0000sess-1');
    expect(V3_ROOT).toBe('home/session-groups/v3');
    expect(groupDirOf(S, op)).toBe(`home/session-groups/v3/${OWNER}/${op.slice(0, 2)}/${op}`);
    expect(recordPathOf(S, op)).toBe(`${groupDirOf(S, op)}/record`);
    expect(chatNameOf(S, 'sg-alpha', 'sess-1')).toBe(name);
    expect(chatPathOf(S, op, name)).toBe(`${groupDirOf(S, op)}/${name}`);
    expect(net.filePaths()).toEqual([chatPathOf(S, op, name), recordPathOf(S, op)].sort());
    const text = new TextDecoder('latin1');
    for (const b of [...net.writes.map((w) => w.bytes), ...net.uploads.map((u) => u.bytes)]) {
      expect(S.isSealed(b)).toBe(true);
      for (const leak of ['sg-alpha', 'sess-1', 'Name of', 'title of', 'secret plans', ADDR, ADDR.toLowerCase()]) expect(text.decode(b)).not.toContain(leak);
    }
    for (const p of [...net.filePaths(), ...net.dirPaths()]) for (const leak of ['sg-alpha', 'sess-1', ADDR.toLowerCase()]) expect(p.toLowerCase()).not.toContain(leak.toLowerCase());
  });

  test('contexts: the record under group/v3/{group}/record, a head under group/v3/{group}/chat/{chat}, parts under …/{incarnation}/part', async () => {
    const op = opaque('g');
    const name = chatNameOf(S, 'g', 's');
    expect(recordContext(op)).toBe(`group/v3/${op}/record`);
    const spec = chatSpecOf(S, op, name);
    expect(spec.headContext).toBe(`group/v3/${op}/chat/${name}`);
    expect(spec.partContext('ab'.repeat(16))).toBe(`group/v3/${op}/chat/${name}/${'ab'.repeat(16)}/part`);
  });

  test('the record holds the group\'s own fields and the bare session ids, no chat; a head holds the chat without messages', async () => {
    const g = group('g', [chat('g', 's1', 1, 2)], { chatSessions: ['s1', 'paid-1'] });
    const rec = S.open(sealRecord(S, g), recordContext(opaque('g'))).value as any;
    expect(rec).toMatchObject({ v: 1, group: { id: 'g', name: 'Name of g', chatSessions: ['paid-1'] } });
    expect(rec.group.chatSessionsData).toBeUndefined();
    const head = chatHeadRecord('g', 's1', 77, g.chatSessionsData!.s1);
    expect(head).toEqual({ groupId: 'g', sessionId: 's1', groupUpdatedAt: 77, chat: { ...g.chatSessionsData!.s1, messages: undefined } });
    expect('messages' in head.chat!).toBe(false);
  });
});

describe('2.1 load and list', () => {
  test('load assembles the group that was stored, every chat with its messages, dates as Dates', async () => {
    const chats = [chat('g1', 's-a', 1000, 3), chat('g1', 's-b', 2000, 0), chat('g1', 's-c', 3000, 40)];
    const g = group('g1', chats);
    await putV3(g);
    const loaded = await store().load('g1');
    expect(loaded).toEqual(g);
    expect(loaded.createdAt).toBeInstanceOf(Date);
    expect(loaded.updatedAt).toBeInstanceOf(Date);
  });

  test('loadAll finds every v3 group across the {gg} directories, each assembled whole', async () => {
    const groups = Array.from({ length: 6 }, (_, i) => group(`g${i}`, [chat(`g${i}`, `s${i}`, 100 + i, i)]));
    for (const g of groups) await putV3(g);
    expect(new Set(groups.map((g) => opaque(g.id).slice(0, 2))).size).toBeGreaterThan(1);
    const all = await store(net.tab()).loadAll();
    expect(all.sort((a, b) => a.id.localeCompare(b.id))).toEqual(groups);
  });

  test('chatSessions: the chats by creation time, then the record\'s bare session ids', async () => {
    const ids = ['f', 'e', 'd', 'c', 'b', 'a'];   // created in reverse of their names; the listing is by hashed name
    const g = group('g', ids.map((id, i) => chat('g', id, 1000 + i, 1)), { chatSessions: [...ids, 'paid-7'] });
    await putV3(g);
    expect((await store().load('g')).chatSessions).toEqual([...ids, 'paid-7']);
    const h = group('h', ids.map((id, i) => chat('h', id, 9000 - i, 1)), { chatSessions: ['paid-7', ...ids] });
    await putV3(h);
    expect((await store().load('h')).chatSessions).toEqual([...[...ids].reverse(), 'paid-7']);
  });

  test('updatedAt is the latest of the record\'s and the heads\'', async () => {
    const g = group('g', [chat('g', 's', 1, 1)]);
    await putV3(g, { headStamp: new Date('2026-05-05T00:00:00Z').getTime() });
    expect((await store().load('g')).updatedAt).toEqual(new Date('2026-05-05T00:00:00Z'));
  });

  test('a chat whose head is a deleted marker is not in the group', async () => {
    const g = group('g', [chat('g', 'kept', 1, 1)]);
    await putV3(g, { deleted: [['gone', 5000]] });
    const loaded = await store().load('g');
    expect(Object.keys(loaded.chatSessionsData!)).toEqual(['kept']);
    expect(loaded.chatSessions).toEqual(['kept']);
  });

  test('two identities on one seed see only their own groups', async () => {
    const OTHER = '0x' + 'c'.repeat(40);
    await putV3(group('mine', []));
    const theirs = new SessionGroupStorage(tab, SEED, OTHER, em(), sm(tab, OTHER, storageSealerFromSeed(SEED, OTHER)));
    expect((await store().loadAll()).map((g) => g.id)).toEqual(['mine']);
    expect(await theirs.loadAll()).toEqual([]);
  });

  test('exists: a v3 record is a group; heads alone are not', async () => {
    await putV3(group('g', []));
    await putV3(group('h', [chat('h', 's', 1, 1)]), { record: false });
    expect([await store().exists('g'), await store().exists('h'), await store().exists('none')]).toEqual([true, false, false]);
  });

  test('a group directory with heads and no record (and no old file) is not a group', async () => {
    await putV3(group('g', [chat('g', 's', 1, 1)]), { record: false });
    expect(await store().loadAll()).toEqual([]);
    await expect(store().load('g')).rejects.toThrow('Session group not found: g');
  });
});

describe('2.1 a group is assembled whole or not at all', () => {
  test('one part that cannot be read fails that group only: loadAll leaves it out (reported), load rejects with a retryable code', async () => {
    await putV3(group('ok', [chat('ok', 's', 1, 2)]));
    const before = net.uploads.length;
    await putV3(group('bad', [chat('bad', 's', 1, 2)]));
    const part = net.uploads[before].hash;
    net.fail('download', part, 'network', 6);   // 3 tries per read (review round 1), for loadAll and then load
    const err = vi.spyOn(console, 'error');
    expect((await store(net.tab()).loadAll()).map((g) => g.id)).toEqual(['ok']);
    expect(err.mock.calls.some((c) => String(c[0]).includes('cannot be read'))).toBe(true);
    await expect(store(net.tab()).load('bad')).rejects.toMatchObject({ code: 'S5_IO_ERROR', details: { retryable: true } });
    expect(net.writes.length + net.uploads.length).toBeGreaterThan(0);
  });

  test('a head moved to another chat\'s name does not open as that chat: the group fails SEALED_OPEN_FAILED', async () => {
    const g = group('g', [chat('g', 's1', 1, 1), chat('g', 's2', 2, 1)]);
    await putV3(g);
    const op = opaque('g');
    const b1 = await tab.fs.get(chatPathOf(S, op, chatNameOf(S, 'g', 's1')));
    await tab.fs.put(chatPathOf(S, op, chatNameOf(S, 'g', 's2')), b1, { mediaType: 'application/octet-stream' });
    await expect(store(net.tab()).load('g')).rejects.toMatchObject({ code: 'SEALED_OPEN_FAILED' });
  });

  test('sealed under the right context but naming another group or chat: SEALED_OPEN_FAILED (the payload is checked too)', async () => {
    await putV3(group('g2', [chat('g2', 's2', 1, 1)]));
    const op = opaque('g2');
    const recordOfG1 = S.seal({ kind: 'cbor', value: { v: 1, group: { ...group('g1', []), chatSessionsData: undefined } } }, recordContext(op));
    await tab.fs.put(recordPathOf(S, op), recordOfG1, { mediaType: 'application/octet-stream' });
    await expect(store(net.tab()).load('g2')).rejects.toMatchObject({ code: 'SEALED_OPEN_FAILED' });
    await putV3(group('g2', [chat('g2', 's2', 1, 1)]));
    const name2 = chatNameOf(S, 'g2', 's2');
    const headOfS1 = { v: 1, incarnation: 'a'.repeat(32), revision: 9, parts: [], count: 0, record: chatHeadRecord('g2', 's1', 1, { ...chat('g2', 's1', 1, 0) }) };
    await tab.fs.put(chatPathOf(S, op, name2), S.seal({ kind: 'cbor', value: headOfS1 }, chatSpecOf(S, op, name2).headContext), { mediaType: 'application/octet-stream' });
    await expect(store(net.tab()).load('g2')).rejects.toMatchObject({ code: 'SEALED_OPEN_FAILED' });
  });

  test('a deleted marker that names parts is not a marker: SEALED_OPEN_FAILED', async () => {
    await putV3(group('g', [chat('g', 's', 1, 1)]));
    const op = opaque('g');
    const name = chatNameOf(S, 'g', 's');
    const spec = chatSpecOf(S, op, name);
    const head = (await import('../../src/storage/sealed/sealed-sequence')).openHead(spec, (await tab.fs.get(chatPathOf(S, op, name))) as Uint8Array);
    const bent = { ...head, revision: 2, record: chatHeadRecord('g', 's', 1, undefined, 99) };
    await tab.fs.put(chatPathOf(S, op, name), S.seal({ kind: 'cbor', value: bent }, spec.headContext), { mediaType: 'application/octet-stream' });
    await expect(store(net.tab()).load('g')).rejects.toMatchObject({ code: 'SEALED_OPEN_FAILED' });
  });

  test('a record from another group (swapped) fails to open', async () => {
    await putV3(group('g1', []));
    await putV3(group('g2', []));
    const bytes = await tab.fs.get(recordPathOf(S, opaque('g1')));
    await tab.fs.put(recordPathOf(S, opaque('g2')), bytes, { mediaType: 'application/octet-stream' });
    await expect(store(net.tab()).load('g2')).rejects.toMatchObject({ code: 'SEALED_OPEN_FAILED' });
  });

  test('a read of a v3 group writes nothing and deletes nothing', async () => {
    await putV3(group('g', [chat('g', 's', 1, 3)]));
    const [w, u, files] = [net.writes.length, net.uploads.length, net.filePaths()];
    await store(net.tab()).load('g');
    await store(net.tab()).loadAll();
    expect([net.writes.length, net.uploads.length, net.filePaths()]).toEqual([w, u, files]);
  });
});
