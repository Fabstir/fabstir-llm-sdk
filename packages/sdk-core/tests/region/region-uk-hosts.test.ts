// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * T5 (1.39.37, 1.39.38): the UK host list is not in the SDK. The table names where the owner-signed list is and holds no
 * host; a region with no signed list refuses every job.
 *
 * 1.39.38 (owner, 2026-11-29, on the node developer's reply): the list is served from the region's own portal, and the
 * first list holds one host, the node developer's UK workstation. host2, the built-in UK entry of 1.39.32, is not on it:
 * its own storage uses the Global portal. What 1.39.32 pinned for the built-in entry is pinned here for a signed list
 * naming the workstation. Addresses come from .env.test, the one source of truth; nothing is written here.
 */
import { describe, test, expect } from 'vitest';
import { Wallet, id } from 'ethers';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STORAGE_REGIONS } from '../../src/config/storage-regions';
import { RegionPolicy } from '../../src/utils/region-policy';
import { RegionHostDirectory } from '../../src/utils/region-host-directory';

const WORKSTATION = process.env.TEST_HOST_1_ADDRESS!;   // the UK workstation runs under TEST_HOST_1's wallet
const WORKSTATION_URL = 'https://uk-host.bilby-skilift.ts.net';
const HOST2 = process.env.TEST_HOST_2_ADDRESS!;         // not a UK host: its storage is on the Global portal
const HOST2_URL = process.env.TEST_HOST_2_URL!;
const OTHER = process.env.TEST_HOST_3_ADDRESS!;
const signer = new Wallet(id('fabstir-test-region-signer'));

async function signedPolicy(): Promise<RegionPolicy> {
  const now = Math.floor(Date.now() / 1000);
  const payload = JSON.stringify({
    type: 'fabstir-region-hosts', version: 1, region: 'uk', issuedAt: now - 60, expiresAt: now + 30 * 86_400,
    hosts: [{ address: WORKSTATION, apiOrigin: WORKSTATION_URL }],
  });
  const text = JSON.stringify({ payload, signature: signer.signMessageSync(payload) });
  const directory = new RegionHostDirectory({ region: 'uk', url: STORAGE_REGIONS.uk.hostList!.url, signer: signer.address, storage: null, fetchText: async () => text });
  expect((await directory.load()).state).toBe('loaded');
  return new RegionPolicy('uk', directory);
}

describe('no UK host is built in (1.39.37)', () => {
  test('.env.test names the workstation wallet, host2 and its URL, and a third host', () => {
    expect(WORKSTATION).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(HOST2_URL).toMatch(/^https:\/\//);
    expect(new Set([HOST2, WORKSTATION, OTHER].map((a) => a.toLowerCase())).size).toBe(3);
  });

  test('the table: UK has a signed-list source and no hosts; Global is unrestricted as before', () => {
    expect('hosts' in STORAGE_REGIONS.uk).toBe(false);
    expect(STORAGE_REGIONS.global.hosts).toBeNull();
    expect('hostList' in STORAGE_REGIONS.global).toBe(false);
  });

  test('1.39.38: the list is served by the region\'s own portal, so a UK session contacts no other origin for it', () => {
    const { hostList, portalUrl, portalHost } = STORAGE_REGIONS.uk;
    expect(hostList!.url).toBe('https://s5-uk.platformlessai.ai/region-hosts/uk.json');
    expect(new URL(hostList!.url).origin).toBe(new URL(portalUrl).origin);
    expect(new URL(hostList!.url).host).toBe(portalHost);
    expect(hostList!.url).not.toContain(new URL(HOST2_URL).host);
  });

  test('the source holds no address at all', () => {
    const src = readFileSync(join(__dirname, '../../src/config/storage-regions.ts'), 'utf8');
    expect(src).not.toMatch(/0x[a-fA-F0-9]{40}/);
  });

  test('a UK policy with no signed list refuses every job', () => {
    const uk = new RegionPolicy('uk');
    const unavailable = expect.objectContaining({ code: 'REGION_HOST_LIST_UNAVAILABLE' });
    expect(() => uk.assertOpen('chat')).toThrow(unavailable);
    expect(() => uk.assertHost({ address: WORKSTATION, endpoint: WORKSTATION_URL, job: 'chat' })).toThrow(unavailable);
    expect(uk.allows({ address: WORKSTATION, endpoint: WORKSTATION_URL })).toBe(false);
    expect(uk.filter([{ address: WORKSTATION, apiUrl: WORKSTATION_URL }])).toEqual([]);
  });
});

describe('the first signed list: the UK workstation, and nothing else', () => {
  test('UK jobs are open', async () => {
    const uk = await signedPolicy();
    expect(() => uk.assertOpen('chat')).not.toThrow();
  });

  test('the workstation at its URL is allowed, in any letter case of the address, with a path, or by URL alone', async () => {
    const uk = await signedPolicy();
    expect(uk.allows({ address: WORKSTATION, endpoint: WORKSTATION_URL })).toBe(true);
    expect(uk.allows({ address: WORKSTATION.toLowerCase(), endpoint: `${WORKSTATION_URL}/v1/ws` })).toBe(true);
    expect(uk.allows({ endpoint: `${WORKSTATION_URL}/v1/embed` })).toBe(true);
  });

  test('the workstation at another origin, scheme or port is not', async () => {
    const uk = await signedPolicy();
    expect(uk.allows({ address: WORKSTATION, endpoint: WORKSTATION_URL.replace('https://', 'http://') })).toBe(false);
    expect(uk.allows({ address: WORKSTATION, endpoint: `${WORKSTATION_URL}:8443` })).toBe(false);
    expect(uk.allows({ address: WORKSTATION, endpoint: 'https://example.invalid' })).toBe(false);
  });

  test('host2 is refused: by address, at its own URL, by URL alone, and at the workstation\'s URL', async () => {
    const uk = await signedPolicy();
    const refused = (t: { address?: string; endpoint?: string }) =>
      expect(() => uk.assertHost({ ...t, job: 'chat' })).toThrow(expect.objectContaining({ code: 'REGION_HOST_NOT_ALLOWED' }));
    refused({ address: HOST2 });
    refused({ address: HOST2, endpoint: HOST2_URL });
    refused({ endpoint: `${HOST2_URL}/v1/embed` });
    refused({ address: HOST2, endpoint: WORKSTATION_URL });
    refused({ address: OTHER, endpoint: WORKSTATION_URL });
  });

  test('host discovery keeps the workstation only, at its own URL', async () => {
    const uk = await signedPolicy();
    const candidates = [
      { address: WORKSTATION, apiUrl: WORKSTATION_URL },
      { address: HOST2, apiUrl: HOST2_URL },
      { address: WORKSTATION, apiUrl: HOST2_URL },        // the workstation at host2's URL
      { address: HOST2, apiUrl: WORKSTATION_URL },         // host2 at the workstation's URL
      { address: OTHER, apiUrl: WORKSTATION_URL },
    ];
    expect(uk.filter(candidates)).toEqual([candidates[0]]);
  });
});
