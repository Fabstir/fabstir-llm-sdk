// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Storage region (1.39.27) T2 + T3: construction refusals, and the one seed entry point on every sign-in path.
 * Plan: docs/development/IMPLEMENTATION-STORAGE-REGION.md §0 S1–S5, R2–R4, R6, R15; owner acceptance (c).
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { ethers } from 'ethers';

vi.mock('../../src/contracts/ContractManager', () => ({ ContractManager: class { async setSigner() {} } }));
vi.mock('../../src/wallet', async (orig) => ({
  ...(await orig<any>()),
  ensureSubAccount: vi.fn(async () => ({ address: SUB, isNew: false })),
  createSubAccountSigner: vi.fn(() => ({ getAddress: async () => SUB })),
}));

import { FabstirSDKCore } from '../../src/FabstirSDKCore';
import { AuthManager } from '../../src/managers/AuthManager';
import { ChainRegistry } from '../../src/config/ChainRegistry';
import { ChainId } from '../../src/types/chain.types';
import { STORAGE_REGIONS } from '../../src/config/storage-regions';
import {
  deriveRegionalS5Seed, generateS5SeedFromAddress, generateS5SeedFromPrivateKey, entropyToS5Phrase,
  addressSeedBytes, privateKeySeedBytes, deriveEntropyFromAddress, deriveEntropyFromPrivateKey,
} from '../../src/utils/s5-seed-derivation';
import { EncryptionManager } from '../../src/managers/EncryptionManager';
import { SDK_CAPABILITIES } from '../../src/capabilities';
import { ensureSubAccount } from '../../src/wallet';
import { RegionHostDirectory, regionHostDirectory, replaceRegionHostDirectory } from '../../src/utils/region-host-directory';

const PK = '0x' + '11'.repeat(32);
const WALLET = new ethers.Wallet(PK);
const ADDR = WALLET.address;
const PRIMARY = ethers.getAddress('0x' + '2b'.repeat(20));
const SUB = ethers.getAddress('0x' + '3c'.repeat(20));
const BASE = 'abandon adjust boy rush advice believe inform achieve alter club rural educate address peace myself';
const AUTH_API = 'https://app.invalid/api/s5';

const cfg = (extra: any = {}) => ({
  mode: 'production' as const, chainId: ChainId.BASE_SEPOLIA, rpcUrl: 'https://rpc.invalid',
  contractAddresses: { ...ChainRegistry.getChain(ChainId.BASE_SEPOLIA).contracts }, ...extra,
});
const uk = (s5Config: any = {}, extra: any = {}) => cfg({ storageRegion: 'uk', s5Config: { authApiUrl: AUTH_API, ...s5Config }, ...extra });
const signer = (address: string) => ({ getAddress: async () => address, signMessage: vi.fn(async () => { throw new Error('never asked to sign'); }) }) as any;

function fakeLocalStorage() {
  const m = new Map<string, string>();
  return {
    getItem: vi.fn((k: string) => (m.has(k) ? m.get(k)! : null)),
    setItem: vi.fn((k: string, v: string) => { m.set(k, v); }),
    removeItem: vi.fn((k: string) => { m.delete(k); }),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() { return m.size; },
    map: m,
  };
}

let ls: ReturnType<typeof fakeLocalStorage>;
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  ls = fakeLocalStorage();
  (globalThis as any).window = { localStorage: ls };
  (globalThis as any).localStorage = ls;
});
afterEach(() => { delete (globalThis as any).window; delete (globalThis as any).localStorage; vi.restoreAllMocks(); });

describe('T2 — construction', () => {
  test('default and global construct as today; getStorageRegion', () => {
    expect((new FabstirSDKCore(cfg()) as any).getStorageRegion()).toBe('global');
    expect((new FabstirSDKCore(cfg({ storageRegion: 'global', s5Config: { masterToken: 't', portalUrl: 'wss://x@y/s5/p2p' } })) as any).getStorageRegion()).toBe('global');
    expect((new FabstirSDKCore(uk()) as any).getStorageRegion()).toBe('uk');
  });
  test("'eu' is unavailable; anything else is invalid", () => {
    expect(() => new FabstirSDKCore(cfg({ storageRegion: 'eu' }))).toThrow(expect.objectContaining({ code: 'STORAGE_REGION_UNAVAILABLE' }));
    expect(() => new FabstirSDKCore(cfg({ storageRegion: 'UK' }))).toThrow(expect.objectContaining({ code: 'STORAGE_REGION_INVALID' }));
  });
  test('a regional session refuses masterToken, a portalUrl of another region, and a missing authApiUrl', () => {
    const refused = (c: any, field: string) => expect(() => new FabstirSDKCore(c)).toThrow(expect.objectContaining({ code: 'STORAGE_REGION_CONFIG_REFUSED', details: expect.objectContaining({ field }) }));
    refused(uk({ masterToken: 'tok' }), 'masterToken');
    refused(uk({ portalUrl: STORAGE_REGIONS.global.peer }), 'portalUrl');
    refused(uk({ portalUrl: 'https://s5.platformlessai.ai' }), 'portalUrl');
    refused(cfg({ storageRegion: 'uk' }), 'authApiUrl');
    refused(cfg({ storageRegion: 'uk', s5Config: { authApiUrl: '' } }), 'authApiUrl');
  });
  test("the region's own peer or portal URL as portalUrl is accepted; skipS5 and hostOnly need no authApiUrl", () => {
    expect(() => new FabstirSDKCore(uk({ portalUrl: STORAGE_REGIONS.uk.peer }))).not.toThrow();
    expect(() => new FabstirSDKCore(uk({ portalUrl: STORAGE_REGIONS.uk.portalUrl }))).not.toThrow();
    expect(() => new FabstirSDKCore(cfg({ storageRegion: 'uk', skipS5: true }))).not.toThrow();
    expect(() => new FabstirSDKCore(cfg({ storageRegion: 'uk', hostOnly: true }))).not.toThrow();
  });
  test('the capability flag', () => {
    expect((SDK_CAPABILITIES as any).storageRegion).toBe(true);
  });
});

describe('T3 — the regional seed on every sign-in path (S1, S2, S4)', () => {
  test('the sync seed bytes equal the async derivations they mirror', async () => {
    for (const a of [ADDR, PRIMARY, SUB]) for (const c of [84532, 5611]) {
      expect(Buffer.from(addressSeedBytes(a, c))).toEqual(Buffer.from(await deriveEntropyFromAddress(a, c)));
    }
    for (const k of [PK, '22'.repeat(32), '0x' + 'ab'.repeat(32)]) {
      expect(Buffer.from(privateKeySeedBytes(k))).toEqual(Buffer.from(await deriveEntropyFromPrivateKey(k)));
    }
  });

  test('privatekey, no supplied seed: derived from the private-key seed', async () => {
    const sdk: any = new FabstirSDKCore(uk());
    await sdk.authenticateWithPrivateKey(PK);
    expect(sdk.s5Seed).toBe(deriveRegionalS5Seed(await generateS5SeedFromPrivateKey(PK), 'uk'));
  });
  test('privatekey with a supplied seed: derived from the supplied seed', async () => {
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    await sdk.authenticateWithPrivateKey(PK);
    expect(sdk.s5Seed).toBe(deriveRegionalS5Seed(BASE, 'uk'));
  });
  test('aa-signer: derived from the EOA key, or from the supplied seed', async () => {
    const opts = { smartAccountAddress: PRIMARY, eoaPrivateKey: PK, sendUserOp: async () => '0x', rpcUrl: 'https://rpc.invalid', chainId: 84532 };
    const a: any = new FabstirSDKCore(uk());
    await a.authenticateWithAASigner(opts);
    expect(a.s5Seed).toBe(deriveRegionalS5Seed(await generateS5SeedFromPrivateKey(PK), 'uk'));
    const b: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    await b.authenticateWithAASigner(opts);
    expect(b.s5Seed).toBe(deriveRegionalS5Seed(BASE, 'uk'));
  });
  test('signer with a supplied seed: derived; with none: refused, never address-derived or cached', async () => {
    const ok: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    await ok.authenticateWithSigner(signer(ADDR));
    expect(ok.s5Seed).toBe(deriveRegionalS5Seed(BASE, 'uk'));
    // A Global seed already in the cache for this address is not reused (acceptance c).
    ls.map.set(`fabstir_s5_seed_${ADDR.toLowerCase()}_v4`, JSON.stringify({ version: 'v4', seed: BASE }));
    ls.getItem.mockClear();
    const none: any = new FabstirSDKCore(uk());
    await expect(none.authenticateWithSigner(signer(ADDR))).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_REQUIRED' });
    expect(none.s5Seed).toBeUndefined();
    expect(ls.getItem).not.toHaveBeenCalled();
  });
  test('metamask with no supplied seed: refused; with one: derived', async () => {
    (globalThis as any).window.ethereum = {
      request: async ({ method }: any) => method === 'eth_chainId' ? '0x14a34' : ['eth_accounts', 'eth_requestAccounts'].includes(method) ? [ADDR] : null,
    };
    const none: any = new FabstirSDKCore(uk());
    await expect(none.authenticateWithMetaMask()).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_REQUIRED' });
    const ok: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    await ok.authenticateWithMetaMask();
    expect(ok.s5Seed).toBe(deriveRegionalS5Seed(BASE, 'uk'));
  });
  test('a supplied seed equal to the address-derived one is refused, on any supported chain (S4)', async () => {
    for (const chain of ChainRegistry.getSupportedChains()) {
      const pub = await generateS5SeedFromAddress(ADDR, chain);
      const sdk: any = new FabstirSDKCore(uk({ seedPhrase: pub }));
      await expect(sdk.authenticateWithSigner(signer(ADDR))).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_REFUSED', details: expect.objectContaining({ reason: 'ADDRESS_DERIVED' }) });
      const pk: any = new FabstirSDKCore(uk({ seedPhrase: pub.toUpperCase() })); // the same seed, written differently
      await expect(pk.authenticateWithPrivateKey(PK)).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_REFUSED' });
    }
  });
  test('M06: the address-derived seed of a chain this build has not configured is refused too (every known chain id)', async () => {
    for (const chain of [84532, 8453, 5611]) {
      const sdk: any = new FabstirSDKCore(uk({ seedPhrase: await generateS5SeedFromAddress(ADDR, chain) }));
      await expect(sdk.authenticateWithSigner(signer(ADDR))).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_REFUSED' });
    }
  });
  test('M15: Base Account in a region with no supplied seed: refused, the cache never read, nothing derived from the primary', async () => {
    const sdk: any = new FabstirSDKCore(uk());
    const seen: any[] = [];
    sdk._authenticate = vi.fn(async (...args: any[]) => { seen.push(args); return sdk.authenticateWithSigner(args[1].signer, args[3], args[4]); });
    ls.getItem.mockClear();
    await expect(sdk._authenticateWithBaseAccount({ provider: {}, primaryAccount: PRIMARY }, sdk.identityEpoch)).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_REQUIRED' });
    expect(ls.getItem).not.toHaveBeenCalled();
    expect(seen).toHaveLength(0);   // refused before the sub-account step, so nothing derived from the primary
  });
  test('an unreadable supplied seed is refused, not derived', async () => {
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: 'not a phrase' }));
    await expect(sdk.authenticateWithPrivateKey(PK)).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_REFUSED', details: expect.objectContaining({ reason: 'INVALID_PHRASE' }) });
  });
  test('Base Account: no pre-derivation from the primary, and the primary-derived seed is refused (S4)', async () => {
    const pub = await generateS5SeedFromAddress(PRIMARY, 84532);
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: pub }));
    const seen: any[] = [];
    sdk._authenticate = vi.fn(async (...args: any[]) => { seen.push(args); return sdk.authenticateWithSigner(args[1].signer, args[3], args[4]); });
    await expect(sdk._authenticateWithBaseAccount({ provider: {}, primaryAccount: PRIMARY }, sdk.identityEpoch))
      .rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_REFUSED', details: expect.objectContaining({ reason: 'ADDRESS_DERIVED' }) });
    expect(seen).toHaveLength(0);                    // refused before any wallet step (review round 1, m3)
    const fine: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    fine._authenticate = vi.fn(async (...args: any[]) => { seen.push(args); throw new Error('stop'); });
    await expect(fine._authenticateWithBaseAccount({ provider: {}, primaryAccount: PRIMARY }, fine.identityEpoch)).rejects.toThrow('stop');
    expect(seen[0][3]).toBeUndefined();              // no derivedSeed handed on in a region
    expect(seen[0][4]).toEqual([PRIMARY]);           // the primary is checked at the signer step too
    const ok: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    await ok.authenticateWithSigner(signer(SUB), undefined, [PRIMARY]);
    expect(ok.s5Seed).toBe(deriveRegionalS5Seed(BASE, 'uk'));
    expect(ls.getItem).not.toHaveBeenCalled();
  });
});

describe('T3 — cache, hand-backs and setS5Seed (S3, S5)', () => {
  test('after a regional sign-in nothing is written to the cache', async () => {
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    await sdk.authenticateWithSigner(signer(ADDR));
    sdk.userAddress = ADDR;
    sdk.cacheDerivedSeed();
    expect(ls.setItem).not.toHaveBeenCalled();
    expect(ls.length).toBe(0);
  });
  test('getS5Seed refuses in a region; global hands it back as before', async () => {
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    await sdk.authenticateWithPrivateKey(PK);
    expect(() => sdk.getS5Seed()).toThrow(expect.objectContaining({ code: 'STORAGE_REGION_SEED_SEALED' }));
    const g: any = new FabstirSDKCore(cfg());
    await g.authenticateWithPrivateKey(PK);
    expect(g.getS5Seed()).toBe(await generateS5SeedFromPrivateKey(PK));
  });
  test('setS5Seed derives in a region (the same entry point), and refuses an unreadable or address-derived seed', async () => {
    const sdk: any = new FabstirSDKCore(uk());
    sdk.userAddress = ADDR;
    sdk.setS5Seed(BASE);
    expect(sdk.s5Seed).toBe(deriveRegionalS5Seed(BASE, 'uk'));
    expect(() => sdk.setS5Seed('nope')).toThrow(expect.objectContaining({ code: 'STORAGE_REGION_SEED_REFUSED' }));
    expect(() => sdk.setS5Seed(entropyToS5Phrase(addressSeedBytes(ADDR, 84532)))).toThrow(expect.objectContaining({ code: 'STORAGE_REGION_SEED_REFUSED' }));
    const g: any = new FabstirSDKCore(cfg());
    g.setS5Seed(BASE);
    expect(g.s5Seed).toBe(BASE);
  });
  test('AuthManager in a region: no seed hand-back, no legacy seed path, no S5 of its own (R6)', async () => {
    const am = new AuthManager(WALLET, undefined, ADDR, deriveRegionalS5Seed(BASE, 'uk'), 'uk');
    expect(() => am.getS5Seed()).toThrow(expect.objectContaining({ code: 'STORAGE_REGION_SEED_SEALED' }));
    await expect(am.authenticate('privatekey' as any, { privateKey: PK } as any)).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_SEALED' });
    await expect(am.initializeS5()).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_SEALED' });
    expect(new AuthManager(WALLET, undefined, ADDR, BASE).getS5Seed()).toBe(BASE);
  });
});

describe("T3 — 'global' is 1.39.26 on every path (acceptance f)", () => {
  test('privatekey: the same seed and the same sealing key', async () => {
    const sdk: any = new FabstirSDKCore(cfg());
    await sdk.authenticateWithPrivateKey(PK);
    const seed = await generateS5SeedFromPrivateKey(PK);
    expect(sdk.s5Seed).toBe(seed);
    expect(EncryptionManager.fromSeed(sdk.s5Seed, ADDR).getPublicKey()).toBe(EncryptionManager.fromSeed(seed, ADDR).getPublicKey());
  });
  test('signer: the cached seed first, then the address-derived one, and caching after sign-in', async () => {
    const g: any = new FabstirSDKCore(cfg());
    await g.authenticateWithSigner(signer(ADDR));
    expect(g.s5Seed).toBe(await generateS5SeedFromAddress(ADDR, 84532));
    g.userAddress = ADDR;
    g.cacheDerivedSeed();
    expect(ls.setItem).toHaveBeenCalledTimes(1);
    ls.map.set(`fabstir_s5_seed_${ADDR.toLowerCase()}_v4`, JSON.stringify({ version: 'v4', seed: BASE }));
    const c: any = new FabstirSDKCore(cfg());
    await c.authenticateWithSigner(signer(ADDR));
    expect(c.s5Seed).toBe(BASE);
  });
  test('a supplied seed is used as given and never cached', async () => {
    const g: any = new FabstirSDKCore(cfg({ s5Config: { seedPhrase: BASE } }));
    await g.authenticateWithSigner(signer(ADDR));
    expect(g.s5Seed).toBe(BASE);
    g.userAddress = ADDR;
    g.cacheDerivedSeed();
    expect(ls.setItem).not.toHaveBeenCalled();
  });
});

describe('review round 1 (adversarial m3 m4; plan 6 7; the public entry point)', () => {
  /** The public sign-in, with its post-seed steps (managers, bridge) stubbed: what a consumer calls. */
  const signIn = async (sdk: any, method: string, options: any) => {
    sdk.initializeManagers = async () => {};
    sdk.buildBridge = async () => {};
    return sdk.authenticate(method, options);
  };
  test('the region refusals reach a consumer of authenticate() with their own codes, not AUTH_FAILED', async () => {
    await expect(signIn(new FabstirSDKCore(uk()), 'signer', { signer: signer(ADDR) })).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_REQUIRED' });
    await expect(signIn(new FabstirSDKCore(uk({ seedPhrase: 'not a phrase' })), 'privatekey', { privateKey: PK })).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_REFUSED' });
  });
  test('a full regional sign-in (authenticate) reads and writes no seed in localStorage (plan 7)', async () => {
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    ls.getItem.mockClear();
    await signIn(sdk, 'privatekey', { privateKey: PK });
    expect(sdk.s5Seed).toBe(deriveRegionalS5Seed(BASE, 'uk'));
    // 1.39.37 (plan H14): the one key a regional sign-in touches is the public, signed host list's — never a seed.
    const LIST_KEY = 'fabstir-region-hosts:uk';
    expect(ls.getItem.mock.calls.filter((c) => c[0] !== LIST_KEY)).toEqual([]);
    expect(ls.setItem.mock.calls.filter((c) => c[0] !== LIST_KEY)).toEqual([]);
    expect([...ls.map.values()].some((v) => v.includes(sdk.s5Seed) || v.includes(BASE))).toBe(false);
    ls.getItem.mockClear();
    ls.setItem.mockClear();
    const g: any = new FabstirSDKCore(cfg());
    await signIn(g, 'signer', { signer: signer(ADDR) });
    expect(ls.setItem).toHaveBeenCalledTimes(1);   // Global still caches its derived seed after sign-in
    expect([...ls.getItem.mock.calls, ...ls.setItem.mock.calls].some((c) => c[0] === LIST_KEY)).toBe(false);   // …and touches no host list
  });
  test('Global sealing key equals the frozen 1.39.26 value (plan 6)', async () => {
    const sdk: any = new FabstirSDKCore(cfg());
    await sdk.authenticateWithPrivateKey(PK);
    expect(EncryptionManager.fromSeed(sdk.s5Seed, ADDR).getPublicKey()).toBe('0x' + '02bcaa294cec36e66df6744f1959399ab684136b03827258a628a236ac9190dbac');
  });
  test('m3: Base Account in a region is refused before any wallet step (no seed, or the primary-derived one)', async () => {
    (ensureSubAccount as any).mockClear();
    const none: any = new FabstirSDKCore(uk());
    await expect(none._authenticateWithBaseAccount({ provider: {}, primaryAccount: PRIMARY }, none.identityEpoch)).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_REQUIRED' });
    const pub: any = new FabstirSDKCore(uk({ seedPhrase: await generateS5SeedFromAddress(PRIMARY, 84532) }));
    await expect(pub._authenticateWithBaseAccount({ provider: {}, primaryAccount: PRIMARY }, pub.identityEpoch)).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_REFUSED' });
    expect(ensureSubAccount).not.toHaveBeenCalled();
  });
  test('m4: setS5Seed after a Base Account sign-in still refuses the primary-derived seed', async () => {
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    await sdk.authenticateWithSigner(signer(SUB), undefined, [PRIMARY]);
    expect(() => sdk.setS5Seed(entropyToS5Phrase(addressSeedBytes(PRIMARY, 84532)))).toThrow(expect.objectContaining({ code: 'STORAGE_REGION_SEED_REFUSED' }));
  });
});

test('an SDK whose config names no region is Global (the default), e.g. a config built without validateConfig', async () => {
  const stub: any = Object.create(FabstirSDKCore.prototype);
  stub.config = { chainId: 84532, rpcUrl: 'https://rpc.invalid' };
  expect(stub.isRegional()).toBe(false);
  stub.userAddress = ADDR;
  await stub.authenticateWithSigner(signer(ADDR));
  expect(stub.s5Seed).toBe(await generateS5SeedFromAddress(ADDR, 84532));
});

describe('review round 2 (m1 m2 m3 m7)', () => {
  test('m1: a Base Account sign-in that fails after the up-front check leaves the previous identity\'s addresses alone', async () => {
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    await sdk.authenticateWithSigner(signer(SUB), undefined, [PRIMARY]);
    (ensureSubAccount as any).mockRejectedValueOnce(new Error('user cancelled'));
    const OTHER = ethers.getAddress('0x' + '9e'.repeat(20));
    await expect(sdk._authenticateWithBaseAccount({ provider: {}, primaryAccount: OTHER }, sdk.identityEpoch)).rejects.toThrow('user cancelled');
    expect(() => sdk.setS5Seed(entropyToS5Phrase(addressSeedBytes(PRIMARY, 84532)))).toThrow(expect.objectContaining({ code: 'STORAGE_REGION_SEED_REFUSED' }));
  });
  test('m2: a hostOnly Base Account sign-in in a region needs no seed', async () => {
    const sdk: any = new FabstirSDKCore(cfg({ storageRegion: 'uk', hostOnly: true }));
    sdk._authenticate = vi.fn(async () => undefined);
    await sdk._authenticateWithBaseAccount({ provider: {}, primaryAccount: PRIMARY }, sdk.identityEpoch).catch(() => undefined);
    expect(sdk._authenticate).toHaveBeenCalled();   // not refused up front
  });
  test('m3: a region refusal from the storage start fails the sign-in with its code (never a degraded store)', async () => {
    const init = (FabstirSDKCore.prototype as any)._initStorage;
    const refusal = Object.assign(new Error('refused'), { code: 'STORAGE_REGION_CONFIG_REFUSED' });
    const self: any = { s5Seed: BASE, userAddress: ADDR, ensureAuthenticated() {}, storageManager: { initialize: async () => { throw refusal; }, isInitialized: () => false, dispose() {} } };
    await expect(init.call(self, false)).rejects.toBe(refusal);
  });
  test('m7: setS5Seed does not grow the remembered addresses', () => {
    const sdk: any = new FabstirSDKCore(uk());
    sdk.userAddress = ADDR;
    for (let i = 0; i < 3; i++) sdk.setS5Seed(BASE);
    expect(sdk.regionIdentityAddresses).toEqual([ADDR]);
  });
});

test('round 3 m4: getStorageRegion reads an absent region as Global, like isRegional', () => {
  const stub: any = Object.create(FabstirSDKCore.prototype);
  stub.config = {};
  expect(stub.getStorageRegion()).toBe('global');
  expect(stub.regionPolicy().restricted).toBe(false);
});

describe('1.39.37 T4 — the signed host list at sign-in (plan H7, H8, H15, H16)', () => {
  const listSigner = new ethers.Wallet(ethers.id('fabstir-test-region-signer'));
  const HOST = new ethers.Wallet(ethers.id('fabstir-test-host-a')).address;
  const HOST_URL = 'https://a.example';
  const listFile = () => {
    const now = Math.floor(Date.now() / 1000);
    const payload = JSON.stringify({ type: 'fabstir-region-hosts', version: 1, region: 'uk', issuedAt: now - 60, expiresAt: now + 30 * 86_400, hosts: [{ address: HOST, apiOrigin: HOST_URL }] });
    return JSON.stringify({ payload, signature: listSigner.signMessageSync(payload) });
  };
  /** The region's shared directory, replaced by one answering from `fetchText`, with its retains and releases counted. */
  const install = (fetchText: (url: string) => Promise<string>) => {
    const fetched = vi.fn(fetchText);
    const d = new RegionHostDirectory({ region: 'uk', url: 'https://lists.example/uk.json', signer: listSigner.address, fetchText: fetched });
    const held = { now: 0, ever: 0 };
    const retain = d.retain.bind(d);
    d.retain = () => { const release = retain(); held.now++; held.ever++; let done = false; return () => { if (!done) { done = true; held.now--; } release(); }; };
    replaceRegionHostDirectory('uk', d);
    return { d, fetched, held };
  };
  const signIn = async (sdk: any, method = 'privatekey', options: any = { privateKey: PK }) => {
    sdk.initializeManagers = async () => {};
    sdk.buildBridge = async () => {};
    return sdk.authenticate(method, options);
  };
  afterEach(() => { replaceRegionHostDirectory('uk', undefined); });

  test('a regional sign-in loads the list once, holds it fresh while signed in, and the gate reads it', async () => {
    const { fetched, held } = install(async () => listFile());
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    expect(sdk.getRegionHostList()).toEqual({ region: 'uk', state: 'unavailable', reason: 'NOT_LOADED' });
    await signIn(sdk);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(sdk.getRegionHostList()).toMatchObject({ region: 'uk', state: 'loaded', hosts: [{ address: HOST, apiOrigin: HOST_URL }] });
    expect(held).toEqual({ now: 1, ever: 1 });
    expect(sdk.regionPolicy().allows({ address: HOST, endpoint: HOST_URL })).toBe(true);
    expect(sdk.regionPolicy().allows({ address: ADDR, endpoint: HOST_URL })).toBe(false);
    expect(ls.map.get('fabstir-region-hosts:uk')).toBe(await fetched.mock.results[0].value);   // the verified file, as fetched
  });
  test('the list is in place before authenticate() resolves', async () => {
    let release!: (text: string) => void;
    install(() => new Promise<string>((r) => { release = r; }));
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    let done = false;
    const signing = signIn(sdk).then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    expect(sdk.isAuthenticated()).toBe(false);
    release(listFile());
    await signing;
    expect(sdk.isAuthenticated()).toBe(true);
    expect(sdk.getRegionHostList().state).toBe('loaded');
  });
  test('a list that cannot be loaded does not fail the sign-in: jobs refuse, and the retries are running', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { held } = install(async () => { throw new Error('HTTP 503'); });
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    await expect(signIn(sdk)).resolves.toBeUndefined();
    expect(sdk.isAuthenticated()).toBe(true);
    expect(sdk.getRegionHostList()).toEqual({ region: 'uk', state: 'unavailable', reason: 'FETCH_FAILED', detail: 'HTTP 503' });
    expect(() => sdk.regionPolicy().assertOpen('session')).toThrow(expect.objectContaining({ code: 'REGION_HOST_LIST_UNAVAILABLE' }));
    expect(held.now).toBe(1);
    expect(warn.mock.calls.some((c) => /storageRegion 'uk'.*host list.*FETCH_FAILED/.test(String(c[0])))).toBe(true);
  });
  test('refreshRegionHostList fetches again and resolves the status; it never rejects', async () => {
    let fail = false;
    const { fetched } = install(async () => { if (fail) throw new Error('down'); return listFile(); });
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    await signIn(sdk);
    expect(await sdk.refreshRegionHostList()).toMatchObject({ state: 'loaded' });
    expect(fetched).toHaveBeenCalledTimes(2);
    fail = true;
    await expect(sdk.refreshRegionHostList()).resolves.toMatchObject({ state: 'loaded' });   // the held list outlives a failed fetch
    expect(fetched).toHaveBeenCalledTimes(3);
  });
  test('disconnect() stops the refresh and keeps the list; a second sign-in holds it once', async () => {
    const { held } = install(async () => listFile());
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    await signIn(sdk);
    await signIn(sdk);                       // signs in again over the first: its hold is released, one remains
    expect(held).toEqual({ now: 1, ever: 2 });
    await sdk.disconnect();
    expect(held.now).toBe(0);
    expect(sdk.getRegionHostList().state).toBe('loaded');
  });
  test('a sign-in that fails, or is superseded while the list loads, leaves nothing held', async () => {
    const failing = install(async () => listFile());
    await expect(signIn(new FabstirSDKCore(uk()), 'signer', { signer: signer(ADDR) })).rejects.toMatchObject({ code: 'STORAGE_REGION_SEED_REQUIRED' });
    expect(failing.held.now).toBe(0);
    let release!: (text: string) => void;
    const { held } = install(() => new Promise<string>((r) => { release = r; }));
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    const signing = signIn(sdk).catch((e: any) => e);
    await new Promise((r) => setTimeout(r, 20));
    await sdk.disconnect();
    release(listFile());
    expect(await signing).toMatchObject({ code: 'AUTH_SUPERSEDED' });
    expect(held.now).toBe(0);
    expect(sdk.isAuthenticated()).toBe(false);
  });
  test('review 3: a sign-out landing in any microtask after the bridge step never leaves an authenticated SDK with no identity (Global and UK)', async () => {
    /** disconnect() called from a promise continuation `ticks` microtasks after the bridge step's own continuation. */
    const race = async (sdk: any, ticks: number, method: string, options: any) => {
      sdk.initializeManagers = async () => {};
      let open!: () => void;
      const bridge = new Promise<void>((r) => { open = r; });
      sdk.buildBridge = () => bridge;
      const signing = sdk.authenticate(method, options).then(() => 'resolved', (e: any) => `rejected ${e.code}`);
      await new Promise((r) => setTimeout(r, 20));           // the sign-in is now waiting on the bridge step
      let p: Promise<void> = bridge;
      for (let i = 0; i < ticks; i++) p = p.then(() => {});
      let disconnected: Promise<void> | undefined;
      void p.then(() => { disconnected = sdk.disconnect(); });
      open();
      const outcome = await signing;
      await new Promise((r) => setTimeout(r, 0));            // the sign-out has been issued by now, whichever came first
      await disconnected;
      return { outcome, authenticated: sdk.isAuthenticated(), hasSigner: sdk.signer !== undefined };
    };
    for (const ticks of [0, 1, 2, 3, 4, 5]) {
      const g = await race(new FabstirSDKCore(cfg()), ticks, 'signer', { signer: signer(ADDR) });
      expect({ ticks, region: 'global', ...g }).toMatchObject({ authenticated: false, hasSigner: false });
      const { held } = install(async () => listFile());
      const r = await race(new FabstirSDKCore(uk({ seedPhrase: BASE })), ticks, 'privatekey', { privateKey: PK });
      expect({ ticks, region: 'uk', ...r }).toMatchObject({ authenticated: false, hasSigner: false });
      expect(held.now).toBe(0);
    }
  });
  test('review 10: the list\'s retries run while the sign-in\'s own steps take their time (a wallet prompt)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls = 0;
    const { fetched, held } = install(async () => { if (++calls === 1) throw new Error('down'); return listFile(); });
    const sdk: any = new FabstirSDKCore(uk({ seedPhrase: BASE }));
    vi.useFakeTimers();
    try {
      sdk.initializeManagers = () => new Promise<void>((r) => setTimeout(r, 6_000));   // the user takes 6 s
      sdk.buildBridge = async () => {};
      const signing = sdk.authenticate('privatekey', { privateKey: PK });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(fetched).toHaveBeenCalledTimes(1);
      expect(held.now).toBe(1);                        // held from the start of the sign-in
      await vi.advanceTimersByTimeAsync(1_001);        // the 5 s retry, then the prompt answers
      await signing;
      expect(fetched).toHaveBeenCalledTimes(2);
      expect(sdk.getRegionHostList().state).toBe('loaded');   // judged as it stands at the end, not by the first fetch
      expect(held.now).toBe(1);
    } finally { vi.useRealTimers(); }
  });
  test('hostOnly and skipS5 regional SDKs load it too; two SDKs share one list and one fetch', async () => {
    const { fetched, held } = install(async () => listFile());
    const a: any = new FabstirSDKCore(uk({}, { hostOnly: true }));
    const b: any = new FabstirSDKCore(uk({ seedPhrase: BASE }, { skipS5: true }));
    await signIn(a);
    await signIn(b);                          // within the reuse window of a's fetch
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(held.now).toBe(2);
    expect(b.getRegionHostList().state).toBe('loaded');
    expect(a.regionPolicy().allows({ address: HOST, endpoint: HOST_URL })).toBe(true);
  });
  test('Global: no list, no fetch, no storage key, nothing held; the status says unrestricted', async () => {
    const { fetched, held } = install(async () => listFile());
    const fetchSpy = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchSpy);
    const g: any = new FabstirSDKCore(cfg());
    expect(g.getRegionHostList()).toEqual({ region: 'global', state: 'unrestricted' });
    await signIn(g, 'signer', { signer: signer(ADDR) });
    expect(await g.refreshRegionHostList()).toEqual({ region: 'global', state: 'unrestricted' });
    expect(fetched).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(held.ever).toBe(0);
    expect(ls.map.has('fabstir-region-hosts:uk')).toBe(false);
    expect(ls.getItem.mock.calls.some((c) => String(c[0]).startsWith('fabstir-region-hosts'))).toBe(false);
    expect(g.regionPolicy().restricted).toBe(false);
    expect(regionHostDirectory('global')).toBeUndefined();
    vi.unstubAllGlobals();
  });
  test('the shared directory of a region is one object, built from the table', () => {
    replaceRegionHostDirectory('uk', undefined);
    const d = regionHostDirectory('uk')!;
    expect(regionHostDirectory('uk')).toBe(d);
    expect(d.region).toBe('uk');
    expect((d as any).options.url).toBe(STORAGE_REGIONS.uk.hostList!.url);
    expect((d as any).options.signer).toBe(STORAGE_REGIONS.uk.hostList!.signer);
  });
  test('public surface: the capability flag and the exports', async () => {
    expect(SDK_CAPABILITIES.signedRegionHostList).toBe(true);
    const index: any = await import('../../src/index');
    expect(typeof index.parseSignedRegionHosts).toBe('function');
    expect(typeof index.RegionHostListError).toBe('function');
    expect('uk' in index.STORAGE_REGIONS && !('hosts' in index.STORAGE_REGIONS.uk)).toBe(true);
  });
});
