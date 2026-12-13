// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.51 P1 (docs/development/IMPLEMENTATION-COMBINED-1-39-51.md): a host may state its own access rule in its
 * NodeRegistry metadata (`access`). Where discovery applies the region list (inRegion: findHostsForModel(s), and so
 * getAvailableModelsWithHosts), a private host whose list does not hold the signed-in account is left out, so the counts
 * and the host choice agree with what the payment service will allow (it stays the authority: 403 HOST_PRIVATE).
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { ethers } from 'ethers';
import { HostManager, hostAdmits } from '../../src/managers/HostManager';
import { RegionPolicy } from '../../src/utils/region-policy';
import { SDK_CAPABILITIES } from '../../src/capabilities';

const M1 = '0x' + 'a1'.repeat(32);
const ME = ethers.getAddress('0x' + 'abcdef0123'.repeat(4));   // has letters: its checksummed and lower-case forms differ
const OTHER = ethers.getAddress('0x' + 'fedcba9876'.repeat(4));
const PUBLIC = ethers.getAddress('0x' + '1'.repeat(40));
const PRIVATE = ethers.getAddress('0x' + '7'.repeat(40));

function manager(access: unknown, account: string | undefined) {
  const meta = (a: string) => (a === PRIVATE ? JSON.stringify({ hardware: { gpu: 'L40S', vram: 48, ram: 64 }, ...(access === undefined ? {} : { access }) }) : '{}');
  const hm: any = new HostManager(ethers.Wallet.createRandom(), ethers.getAddress('0x' + '2'.repeat(40)), { isValidModelId: () => true } as any, ethers.getAddress('0x' + '3'.repeat(40)));
  const reg = {
    getAllActiveNodes: vi.fn(async () => [PUBLIC, PRIVATE]),
    getNodesForModel: vi.fn(async () => [PUBLIC, PRIVATE]),
    getNodeFullInfo: vi.fn(async (a: string) => [a, 1000n, true, meta(a), `https://${a.slice(2, 8)}.example`, [M1], 3000n, 2000n]),
    getHostModelPrices: vi.fn(async () => [[M1], [10n]]),
    getModelPricing: vi.fn(async () => 10n),
  };
  Object.assign(hm, { nodeRegistry: reg, nodeRegistryRead: reg, initialized: true, contractManager: { getContractAddress: async () => undefined } });
  hm.setRegionPolicy(new RegionPolicy('global'));
  hm.setAccessAccount(() => account);
  return hm;
}
const discovered = async (hm: any) => ({
  many: (await hm.findHostsForModels([M1], { inRegion: true })).get(M1).map((h: any) => h.address),
  one: (await hm.findHostsForModel(M1, { inRegion: true })).map((h: any) => h.address),
});

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });

describe('P1 the rule', () => {
  test.each([
    ['no access key', undefined, ME, true],
    ['mode public', { mode: 'public' }, ME, true],
    ['private, the account listed', { mode: 'private', accounts: [ME] }, ME, true],
    ['private, the account listed in another case', { mode: 'private', accounts: [ME.toLowerCase()] }, ME, true],
    ['private, another account', { mode: 'private', accounts: [OTHER] }, ME, false],
    ['private, nobody signed in', { mode: 'private', accounts: [ME] }, undefined, false],
    ['private, accounts missing', { mode: 'private' }, ME, false],
    ['private, accounts not an array', { mode: 'private', accounts: ME }, ME, false],
    ['an unknown mode', { mode: 'friends' }, ME, false],
    ['an unknown mode that lists the account', { mode: 'friends', accounts: [ME] }, ME, false],
    ['private, the account listed upper-case, signed in lower-case', { mode: 'private', accounts: [ME.toUpperCase().replace('0X', '0x')] }, ME.toLowerCase(), true],
    ['access not an object', 'private', ME, false],
    ['access null', null, ME, false],
  ])('%s → admitted %s', (_n, access, account, admitted) => {
    const metadata = access === undefined ? {} : { access };
    expect(hostAdmits(metadata as any, account)).toBe(admitted);
  });
});

describe('P1 discovery (inRegion): counts and the host choice agree', () => {
  test('a private host that lists the account is found; one that does not is left out', async () => {
    expect(await discovered(manager({ mode: 'private', accounts: [ME] }, ME))).toEqual({ many: [PUBLIC, PRIVATE], one: [PUBLIC, PRIVATE] });
    expect(await discovered(manager({ mode: 'private', accounts: [OTHER] }, ME))).toEqual({ many: [PUBLIC], one: [PUBLIC] });
  });

  test('without inRegion (the job managers\' own ranking) nothing is left out: the payment service decides there', async () => {
    const hm = manager({ mode: 'private', accounts: [OTHER] }, ME);
    expect((await hm.findHostsForModel(M1)).map((h: any) => h.address)).toEqual([PUBLIC, PRIVATE]);
  });

  test('the account is read when discovery runs (a later sign-in counts)', async () => {
    let account: string | undefined;
    const hm = manager({ mode: 'private', accounts: [ME] }, undefined);
    hm.setAccessAccount(() => account);
    expect((await discovered(hm)).one).toEqual([PUBLIC]);
    account = ME;
    expect((await discovered(hm)).one).toEqual([PUBLIC, PRIVATE]);
  });

  test('the access rule is kept on the host\'s metadata as read', async () => {
    const hm = manager({ mode: 'private', accounts: [ME] }, ME);
    const host = (await hm.findHostsForModel(M1, { inRegion: true })).find((h: any) => h.address === PRIVATE);
    expect(host.metadata.access).toEqual({ mode: 'private', accounts: [ME] });
  });
});

test('capability flag privateHostDiscovery', () => {
  expect((SDK_CAPABILITIES as any).privateHostDiscovery).toBe(true);
});

test('1.39.51 review round 2: metadata that is not an object (a number, a string) is public, never a crash', () => {
  expect(hostAdmits(42 as any, ME)).toBe(true);
  expect(hostAdmits('text' as any, ME)).toBe(true);
  expect(hostAdmits(null as any, ME)).toBe(true);
});

describe('1.39.52 P2: the account compared is the session\'s depositor', () => {
  it('signed in normally: the signed-in account', async () => {
    const { FabstirSDKCore } = await import('../../src/FabstirSDKCore');
    const sdk: any = Object.create(FabstirSDKCore.prototype);
    sdk.userAddress = ME; sdk.delegatePayer = undefined;
    expect(sdk.getAccessAccount()).toBe(ME);
  });
  it('a delegate (authenticateAsDelegate or enableDelegatePayments): the payer, not the delegate', async () => {
    const { FabstirSDKCore } = await import('../../src/FabstirSDKCore');
    const sdk: any = Object.create(FabstirSDKCore.prototype);
    sdk.userAddress = OTHER; sdk.delegatePayer = ME;
    expect(sdk.getAccessAccount()).toBe(ME);
  });
  it('both discovery and AUTO selection are given it', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../../src/FabstirSDKCore.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/setAccessAccount\(\(\) => this\.userAddress\)/);
    expect(src.match(/setAccessAccount\(\(\) => this\.getAccessAccount\(\)\)/g)?.length).toBe(2);
  });
});
