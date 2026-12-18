// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Storage size V2, 0.2 (plan §6 Phase 0): what the design rests on, pinned on the REAL s5js 0.9.0-beta.56, in process.
 * `FS5` runs over an in-memory portal (a blob map) and registry (newest revision wins), so every byte of the
 * directory logic, the HAMT sharding included, is the library's own. Only the network is replaced.
 */

import { describe, test, expect, vi } from 'vitest';
import { FS5, JSCryptoImplementation } from '@julesl23/s5js';
import { BlobIdentifier } from '@julesl23/s5js/dist/src/identifier/blob.js';
import { S5APIWithIdentity } from '@julesl23/s5js/dist/src/identity/api.js';
import { S5Portal } from '@julesl23/s5js/dist/src/account/portal.js';
import { blake3 } from '@noble/hashes/blake3';
import { sealer } from '../../helpers/sealed-fixtures';
import { S5_UPLOAD_FAILED } from '../../helpers/fake-s5';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** The portal and registry: shared by every FS5 instance made on it, as one account's portal is. */
function memoryPortal() {
  const blobs = new Map<string, Uint8Array>();
  const registry = new Map<string, any>();
  const api = {
    crypto: new JSCryptoImplementation(),
    async uploadBlob(blob: Blob) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const h = blake3(bytes);
      blobs.set(hex(h), bytes);
      return new BlobIdentifier(new Uint8Array([0x1e, ...h]), bytes.length);
    },
    async downloadBlobAsBytes(hash: Uint8Array) {
      const b = blobs.get(hex(hash.subarray(1)));
      if (!b) throw new Error('blob 404');
      return new Uint8Array(b);
    },
    async registryGet(pk: Uint8Array) { return registry.get(hex(pk)); },
    async registrySet(e: any) {
      const cur = registry.get(hex(e.pk));
      if (cur && cur.revision >= e.revision) throw new Error('Revision number too low');
      registry.set(hex(e.pk), e);
    },
  };
  const identity = { fsRootKey: new Uint8Array(32).fill(7) } as any;
  /** A fresh FS5: no directory cache, no blob cache — what a new page load sees. */
  const fresh = () => new FS5(api as any, identity);
  return { api, blobs, registry, fresh };
}

describe('the real s5js (beta.56), in process', () => {
  test('S10: a blob with no path comes back by hash, byte for byte, through the real downloadByCID; no directory moves', async () => {
    const p = memoryPortal();
    const fs = p.fresh();
    await fs.ensureIdentityInitialized();
    const registryBefore = [...p.registry.entries()].map(([k, e]) => `${k}:${e.revision}`);
    const bytes = sealer().seal({ kind: 'bytes', value: new Uint8Array(128 * 1024).fill(3) }, 'pin/part');
    const r = await fs.uploadBlobWithoutEncryption(new Blob([bytes]));
    expect(r.hash.length).toBe(32);
    expect(hex(r.hash)).toBe(hex(blake3(bytes)));
    expect(r.size).toBe(bytes.length);
    const back: Uint8Array = await (S5APIWithIdentity.prototype as any).downloadByCID.call(p.api, r.hash);
    expect(hex(back)).toBe(hex(bytes));
    expect([...p.registry.entries()].map(([k, e]) => `${k}:${e.revision}`)).toEqual(registryBefore);
  });

  test('S2: a portal refusal (the 32 MiB one, P1) comes out of the real uploadBlob as its one generic error, after 3 tries', async () => {
    const tries: string[] = [];
    const api = Object.create(S5APIWithIdentity.prototype);
    Object.assign(api, {
      node: { crypto: new JSCryptoImplementation() },
      accountConfigs: { portal: new S5Portal('https', 'portal.invalid', { Authorization: 'Bearer x' }) },
      getHttpClient: async () => ({
        FormData,
        fetch: async (url: string) => { tries.push(url); return { ok: false, status: 500, text: async () => 'This API only supports a maximum size of 32 MiB' }; },
      }),
    });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = await api.uploadBlob(new Blob([new Uint8Array([1, 2, 3])])).catch((e: Error) => e);
    quiet.mockRestore(); log.mockRestore();
    expect(err.message).toBe(S5_UPLOAD_FAILED);
    expect(tries).toEqual(Array(3).fill('https://portal.invalid/s5/upload'));
  });

  test('S7 (decides the 900-chat cap): a files-only directory of 1,100 sealed files reads back by path from a fresh instance; its listing gives sizes', async () => {
    const p = memoryPortal();
    const fs = p.fresh();
    await fs.ensureIdentityInitialized();
    const dir = 'home/session-groups/v3/o/gg/group';
    const N = 1100;
    const files = new Map<string, Uint8Array>();
    for (let i = 0; i < N; i++) {
      const name = sealer().deriveId('chat', `g\u0000s${i}`);
      const bytes = sealer().seal({ kind: 'cbor', value: { i, title: `chat ${i}` } }, `pin/${name}`);
      files.set(name, bytes);
      await fs.put(`${dir}/${name}`, bytes, { mediaType: 'application/octet-stream' });
    }
    const reader = p.fresh();
    // The pin is about a SHARDED directory (s5js shards at 1000 entries): prove this one is.
    expect((await (reader as any)._loadDirectory(dir))?.header?.sharding?.root?.totalEntries).toBe(N);
    const listed: Array<{ name: string; type: string; size?: number }> = [];
    for await (const e of reader.list(dir)) listed.push(e as any);
    expect(listed.length).toBe(N);
    expect(listed.every((e) => e.type === 'file' && e.size === files.get(e.name)!.length)).toBe(true);
    for (const [name, bytes] of files) {
      const got = await reader.get(`${dir}/${name}`) as Uint8Array;
      expect(hex(got)).toBe(hex(bytes));
    }
  }, 600_000);
});
