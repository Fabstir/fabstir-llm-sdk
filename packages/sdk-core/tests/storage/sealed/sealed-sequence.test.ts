// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Storage size V2, the building block (plan §2.1): a sealed head at a path and sealed parts with no path, named in the
 * head by their hash. 1.1: the format and the read. 1.2: append, replace, the commit order and the item limit.
 */

import { describe, test, expect, beforeEach } from 'vitest';
import { sha256 } from '@noble/hashes/sha256';
import {
  PART_TARGET_BYTES, ITEM_MAX_BYTES, STORE_ITEM_MAX_BYTES, divide, itemSize, checkItems, sealPart, sealHead, openHead, readItems, writeSequence,
  type SequenceSpec, type SequenceStore, type SequenceHead,
} from '../../../src/storage/sealed/sealed-sequence';
import { cborBytes } from '../../../src/storage/sealed/StorageSealer';
import { sealedBlobHash } from '../../../src/storage/sealed/sealed-io';
import { FakeS5Network, FakeS5Tab, hex } from '../../helpers/fake-s5';
import { sealer } from '../../helpers/sealed-fixtures';

const INC = 'a'.repeat(32);
const spec: SequenceSpec = { sealer: sealer(), headContext: 'test/v1/head', partContext: (inc) => `test/v1/${inc}/part` };
const HEAD_PATH = 'home/test/head';

let net: FakeS5Network;
let tab: FakeS5Tab;
/** The block's storage over the fake: parts with no path, the head at one path. */
function storeOf(t: FakeS5Tab): SequenceStore {
  return {
    uploadPart: async (sealed) => hex((await t.fs.uploadBlobWithoutEncryption(new Blob([sealed]))).hash),
    downloadPart: async (hash) => t.downloadByCID(Uint8Array.from(Buffer.from(hash, 'hex'))),
    writeHead: async (sealed) => { await t.fs.put(HEAD_PATH, sealed, { mediaType: 'application/octet-stream' }); },
  };
}
let store: SequenceStore;

beforeEach(() => {
  net = new FakeS5Network();
  tab = net.tab();
  store = storeOf(tab);
});

const msg = (i: number, size = 10) => ({ role: 'user', content: `${i}:`.padEnd(size, 'x'), timestamp: i });

/** A head over parts sealed and uploaded by hand (1.1 has no writer yet). */
async function headOver(groups: unknown[][], incarnation = INC, record: unknown = { title: 't' }): Promise<SequenceHead> {
  const parts = [];
  for (const items of groups) {
    const { sealed, ref } = sealPart(spec, incarnation, items);
    expect(await store.uploadPart(sealed)).toBe(ref.hash);
    parts.push(ref);
  }
  return { v: 1, incarnation, revision: 1, record, parts, count: groups.reduce((n, g) => n + g.length, 0) };
}

describe('1.1 the division of items into parts', () => {
  test('a part takes items until the next would take it over the target; an item over the target is a part by itself', () => {
    const T = PART_TARGET_BYTES;
    expect(divide([])).toEqual([]);
    expect(divide([10, 20, 30])).toEqual([3]);
    expect(divide([T - 10, 10])).toEqual([2]);
    expect(divide([T - 10, 11])).toEqual([1, 1]);
    expect(divide([10, T + 1, 10])).toEqual([1, 1, 1]);
    expect(divide([T * 3])).toEqual([1]);
    expect(divide([T / 2, T / 2, T / 2, T / 2, 1])).toEqual([2, 2, 1]);
  });

  test('itemSize is the item\'s CBOR size, the measure the division and the limit use', () => {
    const m = msg(1, 1000);
    expect(itemSize(m)).toBe(cborBytes(m).length);
    expect(itemSize(m)).toBeGreaterThan(1000);
  });

  test('checkItems refuses an item over ITEM_MAX_BYTES: STORAGE_ITEM_TOO_LARGE, not retryable, with bytes, limit, where', () => {
    expect(ITEM_MAX_BYTES).toBe(8 * 1024 * 1024);
    const big = { content: 'x'.repeat(ITEM_MAX_BYTES) };
    let err: any;
    try { checkItems([msg(1), big], 'a chat'); } catch (e) { err = e; }
    expect(err).toMatchObject({ code: 'STORAGE_ITEM_TOO_LARGE', details: { bytes: itemSize(big), limit: ITEM_MAX_BYTES, where: 'a chat', retryable: false } });
    const overhead = itemSize({ content: 'x'.repeat(70_000) }) - 70_000;
    const exact = { content: 'x'.repeat(ITEM_MAX_BYTES - overhead) };
    expect(itemSize(exact)).toBe(ITEM_MAX_BYTES);
    expect(checkItems([msg(1), exact], 'a chat')).toEqual([itemSize(msg(1)), ITEM_MAX_BYTES]);
  });
});

describe('1.1 the format', () => {
  test('a part: sealed bytes under the incarnation\'s context; its ref names the BLAKE3 hash, the SHA-256 of the plain bytes, the count and the plain size', () => {
    const items = [msg(1), msg(2)];
    const { sealed, ref } = sealPart(spec, INC, items);
    const plain = cborBytes(items);
    expect(ref).toEqual({ hash: sealedBlobHash(sealed), digest: hex(sha256(plain)), count: 2, plain: plain.length });
    expect(spec.sealer.open(sealed, `test/v1/${INC}/part`)).toEqual({ kind: 'bytes', value: plain });
    expect(() => spec.sealer.open(sealed, `test/v1/${'b'.repeat(32)}/part`)).toThrow();
  });

  test('a head round-trips through its context; another context does not open it', async () => {
    const head = await headOver([[msg(1)], [msg(2), msg(3)]]);
    const bytes = sealHead(spec, head);
    expect(spec.sealer.isSealed(bytes)).toBe(true);
    expect(openHead(spec, bytes)).toEqual(head);
    expect(() => openHead({ ...spec, headContext: 'test/v1/other' }, bytes)).toThrow(expect.objectContaining({ code: 'SEALED_OPEN_FAILED' }));
  });

  test('a head with no parts (a marker) is valid', () => {
    const head: SequenceHead = { v: 1, incarnation: INC, revision: 3, record: { deleted: true }, parts: [], count: 0 };
    expect(openHead(spec, sealHead(spec, head))).toEqual(head);
  });

  test.each([
    ['another version', (h: any) => ({ ...h, v: 2 })],
    ['a count that is not the parts\' sum', (h: any) => ({ ...h, count: h.count + 1 })],
    ['a part with a bad hash', (h: any) => ({ ...h, parts: [{ ...h.parts[0], hash: 'zz' }] })],
    ['a part with no items', (h: any) => ({ ...h, parts: [{ ...h.parts[0], count: 0 }], count: 0 })],
    ['no incarnation', (h: any) => ({ ...h, incarnation: undefined })],
    ['a revision that is not a positive integer', (h: any) => ({ ...h, revision: 0 })],
    ['parts that are not a list', (h: any) => ({ ...h, parts: {} })],
  ])('a malformed head (%s) is refused: SEALED_OPEN_FAILED, not retryable', async (_what, bend) => {
    const head = await headOver([[msg(1)]]);
    const bytes = spec.sealer.seal({ kind: 'cbor', value: bend(head) }, spec.headContext);
    expect(() => openHead(spec, bytes)).toThrow(expect.objectContaining({ code: 'SEALED_OPEN_FAILED', details: expect.objectContaining({ retryable: false }) }));
  });
});

describe('1.1 the read', () => {
  test('readItems gives every item back, in the head\'s order', async () => {
    const head = await headOver([[msg(1), msg(2)], [msg(3)], [msg(4), msg(5), msg(6)]]);
    expect(await readItems(spec, store, head)).toEqual([1, 2, 3, 4, 5, 6].map((i) => msg(i)));
  });

  test('a marker reads as no items, and downloads nothing', async () => {
    const head: SequenceHead = { v: 1, incarnation: INC, revision: 1, record: {}, parts: [], count: 0 };
    net.fail('download', /.*/, 'network', 99);
    expect(await readItems(spec, store, head)).toEqual([]);
  });

  test('two parts swapped in the head fail to read (the digest is checked, the position comes from the head)', async () => {
    const head = await headOver([[msg(1)], [msg(2), msg(3)]]);
    const swapped = { ...head, parts: [head.parts[1], head.parts[0]] };
    // counts swapped with them still sum; the refs are each other's
    await expect(readItems(spec, store, { ...swapped, parts: swapped.parts.map((p, i) => ({ ...p, count: head.parts[i].count, digest: head.parts[i].digest })) }))
      .rejects.toMatchObject({ code: 'SEALED_OPEN_FAILED' });
  });

  test('a part cut short, or other bytes under its hash, fail: the hash of what came back is checked', async () => {
    const head = await headOver([[msg(1), msg(2)]]);
    const cut: SequenceStore = { ...store, downloadPart: async (h) => (await store.downloadPart(h)).subarray(0, 60) };
    await expect(readItems(spec, cut, head)).rejects.toMatchObject({ code: 'SEALED_OPEN_FAILED' });
  });

  test('a part from another incarnation (same items, same digest) fails to open', async () => {
    const head = await headOver([[msg(1)]], INC);
    await expect(readItems(spec, store, { ...head, incarnation: 'b'.repeat(32) })).rejects.toMatchObject({ code: 'SEALED_OPEN_FAILED' });
  });

  test('two parts of the same size swapped by hash fail: the digest names the content, not the position', async () => {
    const head = await headOver([[msg(1)], [msg(2)]]);
    const [a, b] = head.parts;
    await expect(readItems(spec, store, { ...head, parts: [{ ...a, hash: b.hash }, { ...b, hash: a.hash }] })).rejects.toMatchObject({ code: 'SEALED_OPEN_FAILED' });
  });

  test('the same items sealed again (same digest, another hash) are not the part the head names', async () => {
    const head = await headOver([[msg(1)]]);
    const again = sealPart(spec, INC, [msg(1)]).sealed;
    await expect(readItems(spec, { ...store, downloadPart: async () => again }, head)).rejects.toMatchObject({ code: 'SEALED_OPEN_FAILED' });
  });

  test('a wrong plain size in the head fails', async () => {
    const head = await headOver([[msg(1)]]);
    await expect(readItems(spec, store, { ...head, parts: [{ ...head.parts[0], plain: head.parts[0].plain + 1 }] })).rejects.toMatchObject({ code: 'SEALED_OPEN_FAILED' });
  });

  test('a wrong count in the head fails, even with the right digest', async () => {
    const head = await headOver([[msg(1), msg(2)]]);
    await expect(readItems(spec, store, { ...head, parts: [{ ...head.parts[0], count: 3 }], count: 3 })).rejects.toMatchObject({ code: 'SEALED_OPEN_FAILED' });
  });

  test('a part that cannot be downloaded rejects with the store\'s own error, nothing in its place', async () => {
    const head = await headOver([[msg(1)], [msg(2)]]);
    net.fail('download', head.parts[1].hash, 'network');
    await expect(readItems(spec, store, head)).rejects.toThrow('WebSocket connection closed');
  });
});

// ── 1.2 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** What one write did on the portal: path-less uploads and head writes, in order. */
function traced(base: SequenceStore) {
  const log: string[] = [];
  const store: SequenceStore = {
    uploadPart: async (b) => { const h = await base.uploadPart(b); log.push(`part:${h}`); return h; },
    downloadPart: (h) => base.downloadPart(h),
    writeHead: async (b) => { await base.writeHead(b); log.push('head'); },
  };
  return { store, log, parts: () => log.filter((l) => l.startsWith('part:')).length, heads: () => log.filter((l) => l === 'head').length };
}
async function storedHead(): Promise<SequenceHead | undefined> {
  const v = await net.tab().fs.get(HEAD_PATH).catch((e) => { if (e.code === 'S5_PATH_NOT_FOUND') return undefined; throw e; });
  return v === undefined ? undefined : openHead(spec, v as Uint8Array);
}
const big = (i: number) => msg(i, 40 * 1024);   // three fit a part, the fourth starts the next

describe('1.2 the first write and the read back', () => {
  test('a first write uploads every part, then the head: revision 1, a new 32-hex incarnation, every item back', async () => {
    const t = traced(store);
    const items = [1, 2, 3, 4, 5, 6, 7].map(big);
    const head = await writeSequence(spec, t.store, { items, record: { title: 'x' } });
    expect(head).toMatchObject({ v: 1, revision: 1, count: 7, record: { title: 'x' } });
    expect(head.incarnation).toMatch(/^[0-9a-f]{32}$/);
    expect(head.parts.map((p) => p.count)).toEqual([3, 3, 1]);
    expect(t.log).toEqual([...head.parts.map((p) => `part:${p.hash}`), 'head']);
    expect(await storedHead()).toEqual(head);
    expect(await readItems(spec, store, head)).toEqual(items);
    expect(net.filePaths()).toEqual([HEAD_PATH]);
  });

  test('two first writes have different incarnations', async () => {
    const a = await writeSequence(spec, store, { items: [msg(1)], record: {} });
    const b = await writeSequence(spec, store, { items: [msg(1)], record: {} });
    expect(a.incarnation).not.toBe(b.incarnation);
  });
});

describe('1.2 append', () => {
  test('an append uploads exactly one part and the head, whatever the number of parts before it', async () => {
    let head = await writeSequence(spec, store, { items: [1, 2, 3, 4, 5, 6, 7].map(big), record: {} });
    const t = traced(store);
    const items = [1, 2, 3, 4, 5, 6, 7, 8].map(big);
    const next = await writeSequence(spec, t.store, { base: head, items, record: {}, append: true });
    expect([t.parts(), t.heads()]).toEqual([1, 1]);
    expect(next.parts.slice(0, 2)).toEqual(head.parts.slice(0, 2));
    expect(next).toMatchObject({ revision: 2, incarnation: head.incarnation, count: 8 });
    expect(await readItems(spec, store, next)).toEqual(items);
    head = next;
  });

  test('a full last part is kept as it is, and the new item starts a part: still one upload', async () => {
    const head = await writeSequence(spec, store, { items: [1, 2, 3].map(big), record: {} });
    const t = traced(store);
    const next = await writeSequence(spec, t.store, { base: head, items: [1, 2, 3, 4].map(big), record: {}, append: true });
    expect([t.parts(), t.heads()]).toEqual([1, 1]);
    expect(next.parts[0]).toEqual(head.parts[0]);
    expect(next.parts.map((p) => p.count)).toEqual([3, 1]);
  });

  test('the division is the same item by item as all at once', async () => {
    const items = Array.from({ length: 40 }, (_, i) => msg(i, 1000 + ((i * 7919) % 30_000)));
    let head = await writeSequence(spec, store, { items: items.slice(0, 1), record: {} });
    for (let n = 2; n <= items.length; n++) head = await writeSequence(spec, store, { base: head, items: items.slice(0, n), record: {}, append: true });
    const whole = await writeSequence(spec, store, { items, record: {} });
    expect(head.parts.map((p) => [p.digest, p.count])).toEqual(whole.parts.map((p) => [p.digest, p.count]));
    expect(head.parts.length).toBeGreaterThan(3);
  });

  test('an append trusts the base: its parts before the last are kept unread and undigested (why D21 limits who may append)', async () => {
    const head = await writeSequence(spec, store, { items: [1, 2, 3, 4].map(big), record: {} });
    const t = traced(store);
    const next = await writeSequence(spec, t.store, { base: head, items: [big(9), big(2), big(3), big(4), big(5)], record: {}, append: true });
    expect([t.parts(), t.heads()]).toEqual([1, 1]);
    expect(next.parts[0]).toEqual(head.parts[0]);
    expect(await readItems(spec, store, next)).toEqual([1, 2, 3, 4, 5].map(big));
  });

  test('an append on a base with more items than given is a replace: what is stored is exactly the items', async () => {
    const head = await writeSequence(spec, store, { items: [1, 2, 3, 4].map(big), record: {} });
    const items = [1, 2].map(big);
    const next = await writeSequence(spec, store, { base: head, items, record: {}, append: true });
    expect(await readItems(spec, store, next)).toEqual(items);
  });
});

describe('1.2 replace', () => {
  test('the leading unchanged parts are kept; from the first that differs, the rest are uploaded', async () => {
    const items = [1, 2, 3, 4, 5, 6, 7].map(big);
    const head = await writeSequence(spec, store, { items, record: {} });
    const t = traced(store);
    const changed = [...items.slice(0, 4), big(99), ...items.slice(5)];
    const next = await writeSequence(spec, t.store, { base: head, items: changed, record: {} });
    expect(next.parts[0]).toEqual(head.parts[0]);
    expect([t.parts(), t.heads()]).toEqual([2, 1]);
    expect(await readItems(spec, store, next)).toEqual(changed);
  });

  test('nothing differs: nothing is written, and the base comes back as it is', async () => {
    const head = await writeSequence(spec, store, { items: [1, 2, 3, 4].map(big), record: { title: 'a', n: [1] } });
    const t = traced(store);
    expect(await writeSequence(spec, t.store, { base: head, items: [1, 2, 3, 4].map(big), record: { title: 'a', n: [1] } })).toBe(head);
    expect(t.log).toEqual([]);
  });

  test('only the record differs (record only): the head is written with the same parts', async () => {
    const head = await writeSequence(spec, store, { items: [1, 2, 3, 4].map(big), record: { title: 'a' } });
    const t = traced(store);
    const next = await writeSequence(spec, t.store, { base: head, items: [1, 2, 3, 4].map(big), record: { title: 'b' } });
    expect(t.log).toEqual(['head']);
    expect(next).toMatchObject({ parts: head.parts, record: { title: 'b' }, revision: 2 });
  });

  test('a replace that drops the whole last part (every kept part unchanged) still writes the head', async () => {
    const head = await writeSequence(spec, store, { items: [1, 2, 3, 4].map(big), record: {} });
    const t = traced(store);
    const next = await writeSequence(spec, t.store, { base: head, items: [1, 2, 3].map(big), record: {} });
    expect(t.log).toEqual(['head']);
    expect(await readItems(spec, store, (await storedHead())!)).toEqual([1, 2, 3].map(big));
    expect(next.parts).toEqual([head.parts[0]]);
  });

  test('a replace down to no items writes a head with no parts', async () => {
    const head = await writeSequence(spec, store, { items: [msg(1)], record: {} });
    const next = await writeSequence(spec, store, { base: head, items: [], record: { deleted: true } });
    expect(next).toMatchObject({ parts: [], count: 0, revision: 2 });
    expect(await storedHead()).toEqual(next);
  });
});

describe('1.2 the commit order and failures', () => {
  test('a failure at each upload or at the head leaves the old state readable, and a second run completes', async () => {
    const base = [1, 2, 3, 4].map(big);
    const items = [...base, ...[5, 6, 7, 8].map(big)];
    for (const at of [0, 1, 2]) {
      net = new FakeS5Network(); tab = net.tab(); store = storeOf(tab);
      const head = await writeSequence(spec, store, { items: base, record: {} });
      if (at < 2) {
        let n = 0;
        net.fail('upload', { test: () => n++ === at } as any, 'network');
      } else net.fail('put', HEAD_PATH, 'network');
      await expect(writeSequence(spec, store, { base: head, items, record: {} })).rejects.toThrow('WebSocket connection closed');
      expect(await storedHead()).toEqual(head);
      expect(await readItems(spec, store, (await storedHead())!)).toEqual(base);
      const done = await writeSequence(spec, store, { base: head, items, record: {} });
      expect(await readItems(spec, store, (await storedHead())!)).toEqual(items);
      expect(done.revision).toBe(2);
    }
  });

  test('a head write that lands and then throws: the new state is stored, and the call rejects', async () => {
    const head = await writeSequence(spec, store, { items: [msg(1)], record: {} });
    net.failAfterLanding('put', HEAD_PATH, 'network');
    await expect(writeSequence(spec, store, { base: head, items: [msg(1), msg(2)], record: {}, append: true })).rejects.toThrow();
    expect(await readItems(spec, store, (await storedHead())!)).toEqual([msg(1), msg(2)]);
  });

  test('the items are taken at entry: one pushed by the caller during the uploads is not in the head (its count is the parts\')', async () => {
    const items = [1, 2, 3, 4].map(big);
    const slow: SequenceStore = { ...store, uploadPart: async (b) => { items.push(big(99)); return store.uploadPart(b); } };
    const head = await writeSequence(spec, slow, { items, record: {} });
    expect(head.count).toBe(4);
    expect(openHead(spec, sealHead(spec, head))).toEqual(head);
    expect(await readItems(spec, store, head)).toEqual([1, 2, 3, 4].map(big));
  });

  test('an upload whose hash is not the one computed is refused before the head: S5_IO_ERROR, retryable', async () => {
    const liar: SequenceStore = { ...store, uploadPart: async (b) => { await store.uploadPart(b); return 'f'.repeat(64); } };
    await expect(writeSequence(spec, liar, { items: [msg(1)], record: {} })).rejects.toMatchObject({ code: 'S5_IO_ERROR', details: { retryable: true } });
    expect(await storedHead()).toBeUndefined();
  });

  test('an item over STORE_ITEM_MAX_BYTES (the 8 MiB limit is the entry\'s) is refused before any upload; so is one in an append', async () => {
    const huge = { content: 'x'.repeat(STORE_ITEM_MAX_BYTES + 1) };
    const t = traced(store);
    await expect(writeSequence(spec, t.store, { items: [msg(1), huge], record: {} })).rejects.toMatchObject({ code: 'STORAGE_ITEM_TOO_LARGE' });
    const head = await writeSequence(spec, store, { items: [msg(1)], record: {} });
    await expect(writeSequence(spec, t.store, { base: head, items: [msg(1), huge], record: {}, append: true })).rejects.toMatchObject({ code: 'STORAGE_ITEM_TOO_LARGE' });
    expect(t.log).toEqual([]);
  });
});
