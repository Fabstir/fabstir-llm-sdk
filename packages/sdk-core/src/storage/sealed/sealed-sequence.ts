// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * The sealed sequence (storage size V2, plan §2.1): a list of items stored as a small sealed HEAD at a path and sealed
 * PARTS of about `PART_TARGET_BYTES` with no path, which the head names by hash. It knows nothing about chats or logs.
 *
 *   head  { v: 1, incarnation, revision, record, parts: [{ hash, digest, count, plain }], count }
 *
 * - `hash`: BLAKE3 of the sealed part, S5's blob id, by which it is read. `digest`: SHA-256 of the part's plain bytes
 *   (its items' CBOR), by which an unchanged part is recognised: sealing uses a fresh nonce, so two seals of the same
 *   content never share a hash. `count`: its number of items. `plain`: its plain size.
 * - `incarnation` is random, set when the head is first written, and in every part's sealing context; the position is
 *   not (the head, which is authenticated, gives the order).
 * - The head is the only commit point: parts are written first, the head last, so a part no head names does not exist
 *   for any reader.
 */

import { sha256 } from '@noble/hashes/sha256';
import { decode } from 'cbor-x';
import { SDKError } from '../../types';
import { bytesToHex } from '../../crypto/utilities';
import { mapWithConcurrency } from '../../utils/concurrency';
import { cborBytes, type StorageSealer } from './StorageSealer';
import { sealedBlobHash } from './sealed-io';

/** The writer's policy for a part's plain size. A reader takes parts of any size, so it can change in any release. */
export const PART_TARGET_BYTES = 128 * 1024;
/**
 * One NEW item's largest CBOR size (plan D12): a quarter of the portal's 32 MiB, in time within s5js's 120 s. Checked
 * where an item enters (SessionGroupManager.addMessage), before anything changes.
 */
export const ITEM_MAX_BYTES = 8 * 1024 * 1024;
/**
 * The largest item a write takes: one that still uploads as a part of its own under the portal's 32 MiB (plan P1), with
 * room for the part's CBOR header and the seal. An item already stored by an older SDK (a 1.39.55 group file held up
 * to 32 MiB) is under it, so no stored chat becomes unsaveable.
 */
export const STORE_ITEM_MAX_BYTES = 32 * 1024 * 1024 - 1024;
/** Parts downloaded at once, per sequence. */
const READ_CONCURRENCY = 4;

export interface PartRef { hash: string; digest: string; count: number; plain: number }

export interface SequenceHead<R = unknown> {
  v: 1;
  incarnation: string;
  revision: number;
  record: R;
  parts: PartRef[];
  count: number;
}

/** Where one sequence lives: the identity's sealer, the head's context, and its parts' context per incarnation. */
export interface SequenceSpec {
  sealer: StorageSealer;
  headContext: string;
  partContext: (incarnation: string) => string;
}

/** The storage a sequence needs: parts with no path, by hash; the head at its one path. */
export interface SequenceStore {
  /** @returns the BLAKE3 hash (hex) the portal holds the blob by. */
  uploadPart(sealed: Uint8Array): Promise<string>;
  downloadPart(hash: string): Promise<Uint8Array>;
  writeHead(sealed: Uint8Array): Promise<void>;
}

const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const isCount = (n: unknown, min: number) => Number.isSafeInteger(n) && (n as number) >= min;

function openFailed(reason: string, cause?: unknown): SDKError {
  return new SDKError(`Sealed sequence: cannot open (${reason})`, 'SEALED_OPEN_FAILED', { reason, cause, retryable: false });
}

/** An item's size, as the division and the limit measure it: its CBOR bytes. */
export function itemSize(item: unknown): number {
  return cborBytes(item).length;
}

/**
 * Refuse, before anything is written, an item over `ITEM_MAX_BYTES`. @returns every item's size, in order.
 * @throws SDKError STORAGE_ITEM_TOO_LARGE { bytes, limit, where }, not retryable
 */
export function checkItems(items: readonly unknown[], where: string, limit = ITEM_MAX_BYTES): number[] {
  return items.map((item) => {
    const bytes = itemSize(item);
    if (bytes > limit) {
      throw new SDKError(`One item is ${bytes} bytes, over the ${limit} that ${where} can store`, 'STORAGE_ITEM_TOO_LARGE',
        { bytes, limit, where, retryable: false });
    }
    return bytes;
  });
}

/**
 * The parts' item counts for items of these sizes: in order, a part takes items until the next would take it over
 * `PART_TARGET_BYTES`; an item larger than that is a part by itself. The same whether items came one at a time or all
 * at once, so an append and a replace divide alike.
 */
export function divide(sizes: readonly number[]): number[] {
  const counts: number[] = [];
  let count = 0;
  let bytes = 0;
  for (const size of sizes) {
    if (count > 0 && bytes + size > PART_TARGET_BYTES) {
      counts.push(count);
      count = 0;
      bytes = 0;
    }
    count += 1;
    bytes += size;
  }
  if (count > 0) counts.push(count);
  return counts;
}

/** One part: its items sealed under the incarnation's context, and the ref the head will hold. */
export function sealPart(spec: SequenceSpec, incarnation: string, items: readonly unknown[]): { sealed: Uint8Array; ref: PartRef } {
  const plain = cborBytes(items);
  const sealed = spec.sealer.seal({ kind: 'bytes', value: plain }, spec.partContext(incarnation));
  return { sealed, ref: { hash: sealedBlobHash(sealed), digest: bytesToHex(sha256(plain)), count: items.length, plain: plain.length } };
}

export function sealHead<R>(spec: SequenceSpec, head: SequenceHead<R>): Uint8Array {
  return spec.sealer.seal({ kind: 'cbor', value: head }, spec.headContext);
}

/** @throws SDKError SEALED_OPEN_FAILED — not this head (context), or not a well-formed one */
export function openHead<R = unknown>(spec: SequenceSpec, bytes: Uint8Array): SequenceHead<R> {
  const payload = spec.sealer.open(bytes, spec.headContext);
  const h = payload.value as SequenceHead<R>;
  const partOk = (p: PartRef) => !!p && typeof p === 'object' && HEX64.test(p.hash) && HEX64.test(p.digest) && isCount(p.count, 1) && isCount(p.plain, 0);
  if (payload.kind !== 'cbor' || !h || typeof h !== 'object' || h.v !== 1 || typeof h.incarnation !== 'string' || !HEX32.test(h.incarnation) ||
      !isCount(h.revision, 1) || !Array.isArray(h.parts) || !h.parts.every(partOk) ||
      h.count !== h.parts.reduce((n, p) => n + p.count, 0)) {
    throw openFailed('malformed head');
  }
  return h;
}

/** One part, checked: the bytes are the hash's, they open under the incarnation, and they are the digest's items. */
function openPart(spec: SequenceSpec, incarnation: string, ref: PartRef, sealed: Uint8Array): unknown[] {
  if (sealedBlobHash(sealed) !== ref.hash) throw openFailed('a part is not the bytes its hash names');
  const payload = spec.sealer.open(sealed, spec.partContext(incarnation));
  const plain = payload.value as Uint8Array;
  if (payload.kind !== 'bytes' || plain.length !== ref.plain || bytesToHex(sha256(plain)) !== ref.digest) throw openFailed('a part is not the one its head names');
  let items: unknown;
  try {
    items = decode(plain);
  } catch (cause) {
    throw openFailed('a part did not decode', cause);
  }
  if (!Array.isArray(items) || items.length !== ref.count) throw openFailed('a part does not hold the count its head names');
  return items;
}

/** Every item, in the head's order. A part that cannot be read or does not check rejects the whole read. */
export async function readItems<T = unknown>(spec: SequenceSpec, store: SequenceStore, head: SequenceHead): Promise<T[]> {
  const parts = await mapWithConcurrency(head.parts, READ_CONCURRENCY,
    async (ref) => openPart(spec, head.incarnation, ref, await store.downloadPart(ref.hash)));
  return parts.flat() as T[];
}

/** Parts uploaded at once, per write. */
const WRITE_CONCURRENCY = 4;

export interface SequenceWrite<R> {
  /** The head this write replaces, if there is one. */
  base?: SequenceHead<R>;
  items: readonly unknown[];
  record: R;
  /**
   * The caller knows the base's items are `items`' first `base.count` (plan D21: for a chat, only the head that the same
   * chat object was loaded from or last saved as). Its parts before the last are then kept unread and undigested. A
   * base with more items than given cannot be appended to: the write is a replace.
   */
  append?: boolean;
  /** Whether the base's record counts as unchanged (default: equal CBOR). Nothing else changed then means no write. */
  sameRecord?: (base: R, next: R) => boolean;
}

/**
 * Write a sequence: parts first, the head last — the head is the only commit point, so a failure at any step leaves the
 * base as every reader sees it, and a second run completes. Kept parts: an append's parts before the base's last; then,
 * by digest, the leading planned parts the base already holds. From the first that differs, every part is uploaded,
 * under the base's incarnation (a new one for a first write). Nothing differs, record included: nothing is written.
 *
 * @returns the head written, or `base` itself when nothing was
 * `items` is copied at entry: nothing the caller changes during the write (a message pushed meanwhile) reaches the head.
 *
 * @throws SDKError STORAGE_ITEM_TOO_LARGE (over STORE_ITEM_MAX_BYTES) before anything is uploaded; S5_IO_ERROR when an
 *   upload returns another hash; else the store's own error
 */
export async function writeSequence<R>(spec: SequenceSpec, store: SequenceStore, w: SequenceWrite<R>): Promise<SequenceHead<R>> {
  const { base } = w;
  const items = w.items.slice();
  const append = !!w.append && !!base && base.count <= items.length;
  const trusted = append ? base!.parts.slice(0, -1) : [];
  const from = trusted.reduce((n, p) => n + p.count, 0);
  const tail = items.slice(from);
  const counts = divide(checkItems(tail, 'this store', STORE_ITEM_MAX_BYTES));
  const incarnation = base?.incarnation ?? bytesToHex(crypto.getRandomValues(new Uint8Array(16)));

  const parts: PartRef[] = [...trusted];
  const pending: Array<{ index: number; sealed: Uint8Array }> = [];
  let offset = 0;
  for (const count of counts) {
    const { sealed, ref } = sealPart(spec, incarnation, tail.slice(offset, offset + count));
    offset += count;
    const held = base?.parts[parts.length];
    if (pending.length === 0 && held && held.digest === ref.digest && held.count === ref.count) {
      parts.push(held);
    } else {
      pending.push({ index: parts.length, sealed });
      parts.push(ref);
    }
  }
  const same = w.sameRecord ?? ((a: R, b: R) => bytesToHex(cborBytes(a)) === bytesToHex(cborBytes(b)));
  if (base && pending.length === 0 && parts.length === base.parts.length && same(base.record, w.record)) {
    return base;
  }

  await mapWithConcurrency(pending, WRITE_CONCURRENCY, async ({ index, sealed }) => {
    const hash = await store.uploadPart(sealed);
    if (hash !== parts[index].hash) {
      throw new SDKError(`A part upload returned ${hash}, not the ${parts[index].hash} it was sealed as`, 'S5_IO_ERROR',
        { op: 'upload', expected: parts[index].hash, got: hash, retryable: true });
    }
  });
  const head: SequenceHead<R> = { v: 1, incarnation, revision: (base?.revision ?? 0) + 1, record: w.record, parts, count: items.length };
  await store.writeHead(sealHead(spec, head));
  return head;
}
