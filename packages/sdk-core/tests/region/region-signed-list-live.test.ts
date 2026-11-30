// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * T8, live (REGION_LIVE=1): the owner-signed UK host list as it is published, through the SDK as built.
 *   REGION_LIVE=1 npx vitest run tests/region/region-signed-list-live.test.ts
 *
 * No funds are spent and nothing is written: chain reads (one at a time), the list's GET, and read-only probes of a
 * listed host. A listed host that is switched off fails the probe test only; the node developer's workstation is not
 * always on. Addresses come from .env.test and from the published list; none is written here.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { ethers } from 'ethers';
import 'fake-indexeddb/auto';
import { FabstirSDKCore } from '../../src/FabstirSDKCore';
import { ChainRegistry } from '../../src/config/ChainRegistry';
import { ChainId } from '../../src/types/chain.types';
import { STORAGE_REGIONS } from '../../src/config/storage-regions';
import { regionHostDirectory, replaceRegionHostDirectory } from '../../src/utils/region-host-directory';
import NodeRegistryABI from '../../src/contracts/abis/NodeRegistryWithModels-CLIENT-ABI.json';

const live = process.env.REGION_LIVE === '1';
const HOST2 = process.env.TEST_HOST_2_ADDRESS!;
const HOST2_URL = process.env.TEST_HOST_2_URL!;
const LIST_URL = STORAGE_REGIONS.uk.hostList!.url;

describe.skipIf(!live)('the published UK host list, through the SDK (live)', () => {
  const contacted: string[] = [];
  const realFetch = globalThis.fetch;
  let sdk: any;

  beforeAll(() => {
    replaceRegionHostDirectory('uk', undefined);           // the real one, built from the table
    globalThis.fetch = ((input: any, init?: any) => {
      contacted.push(new URL(String(input?.url ?? input)).origin);
      return realFetch(input, init);
    }) as typeof fetch;
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await sdk?.disconnect();
  });

  test('the SDK fetches the list from the UK portal, verifies it against the built-in signer, and holds it', async () => {
    expect(new URL(LIST_URL).origin).toBe(new URL(STORAGE_REGIONS.uk.portalUrl).origin);
    const status: any = await regionHostDirectory('uk')!.refresh();
    expect(status, JSON.stringify(status)).toMatchObject({ region: 'uk', state: 'loaded' });
    expect(status.hosts.length).toBeGreaterThan(0);
    expect(status.expiresAt).toBeGreaterThan(Date.now() / 1000);
    expect(status.expiresAt - status.issuedAt).toBeLessThanOrEqual(90 * 86_400);
    expect(contacted).toEqual([new URL(LIST_URL).origin]);
  }, 60_000);

  test('every listed host is an active node registered at exactly its listed origin; host2 is not listed', async () => {
    const status: any = regionHostDirectory('uk')!.status();
    const provider = new ethers.JsonRpcProvider(process.env.RPC_URL_BASE_SEPOLIA, ethers.Network.from(84532), { staticNetwork: true, batchMaxCount: 1 });
    const registry = new ethers.Contract(process.env.CONTRACT_NODE_REGISTRY!, (NodeRegistryABI as any).abi ?? NodeRegistryABI, provider);
    try {
      for (const host of status.hosts) {
        expect(await registry.isActiveNode(host.address), host.address).toBe(true);
        expect(new URL(await registry.getNodeApiUrl(host.address)).origin, host.address).toBe(host.apiOrigin);
      }
    } finally {
      provider.destroy();
    }
    expect(status.hosts.some((h: any) => h.address.toLowerCase() === HOST2.toLowerCase())).toBe(false);
    expect(status.hosts.some((h: any) => h.apiOrigin === new URL(HOST2_URL).origin)).toBe(false);
  }, 60_000);

  test('a UK sign-in loads the list; discovery keeps the listed hosts; host2 is refused before any contact', async () => {
    sdk = new FabstirSDKCore({
      mode: 'production' as const, chainId: ChainId.BASE_SEPOLIA, rpcUrl: process.env.RPC_URL_BASE_SEPOLIA!,
      contractAddresses: { ...ChainRegistry.getChain(ChainId.BASE_SEPOLIA).contracts },
      storageRegion: 'uk', skipS5: true,
    } as any);
    await sdk.authenticate('privatekey', { privateKey: process.env.TEST_USER_1_PRIVATE_KEY! });
    const status = sdk.getRegionHostList();
    expect(status).toMatchObject({ region: 'uk', state: 'loaded' });
    const hostManager = await sdk.getHostManager();

    // Discovery through the real registry and the real list: each listed host is kept for its own models, host2 never.
    for (const listed of status.hosts) {
      const info = await hostManager.getHostInfo(listed.address);
      expect(info.supportedModels.length, listed.address).toBeGreaterThan(0);
      const byModel = await hostManager.findHostsForModels(info.supportedModels, { inRegion: true });
      for (const model of info.supportedModels) {
        const kept = byModel.get(model)!.map((h: any) => h.address.toLowerCase());
        expect(kept, model).toContain(listed.address.toLowerCase());
        expect(kept, model).not.toContain(HOST2.toLowerCase());
      }
    }

    contacted.length = 0;
    await expect(hostManager.getImageInputSupport(HOST2_URL, HOST2)).rejects.toMatchObject({ code: 'REGION_HOST_NOT_ALLOWED', details: expect.objectContaining({ reason: 'HOST_NOT_LISTED' }) });
    await expect(hostManager.getImageInputSupport(HOST2_URL)).rejects.toMatchObject({ code: 'REGION_HOST_NOT_ALLOWED', details: expect.objectContaining({ reason: 'ENDPOINT_NOT_LISTED' }) });
    const sessionManager = await sdk.getSessionManager();
    await expect(sessionManager.startSession({ chainId: ChainId.BASE_SEPOLIA, host: HOST2, endpoint: HOST2_URL, modelId: ethers.id('any'), depositAmount: '1' }))
      .rejects.toMatchObject({ code: 'REGION_HOST_NOT_ALLOWED', details: expect.objectContaining({ reason: 'HOST_NOT_LISTED' }) });
    expect(contacted.filter((o) => o === new URL(HOST2_URL).origin)).toEqual([]);
  }, 180_000);

  test('a listed host answers a read-only probe through the gate (fails if that host is switched off)', async () => {
    const hostManager = await sdk.getHostManager();
    const [first] = sdk.getRegionHostList().hosts;
    contacted.length = 0;
    const support = await hostManager.getImageInputSupport(first.apiOrigin, first.address);
    expect(['supported', 'unsupported']).toContain(support);
    expect(contacted).toContain(first.apiOrigin);
    // Everything this file contacted, start to finish: the portal for the list, the chain, and listed hosts.
    const allowed = new Set([new URL(LIST_URL).origin, new URL(process.env.RPC_URL_BASE_SEPOLIA!).origin, ...sdk.getRegionHostList().hosts.map((h: any) => h.apiOrigin)]);
    expect(contacted.filter((o) => !allowed.has(o))).toEqual([]);
  }, 60_000);

  // Spends a little testnet USDC from TEST_USER_1: its own switch, REGION_LIVE_SESSION=1, on top of REGION_LIVE=1.
  test.skipIf(process.env.REGION_LIVE_SESSION !== '1')('a real UK chat session on a listed host: funded, one prompt answered, ended', async () => {
    const hostManager = await sdk.getHostManager();
    const sessionManager = await sdk.getSessionManager();
    const [host] = sdk.getRegionHostList().hosts;
    const [model] = (await hostManager.getHostInfo(host.address)).supportedModels;
    contacted.length = 0;
    // No endpoint given: the SDK reads it from the registry, checks it against the list, and probes the host first.
    const { sessionId } = await sessionManager.startSession({
      chainId: ChainId.BASE_SEPOLIA, host: host.address, modelId: model,
      paymentMethod: 'deposit', paymentToken: ChainRegistry.getChain(ChainId.BASE_SEPOLIA).contracts.usdcToken,
      depositAmount: '1', pricePerToken: 0, proofInterval: 100, duration: 600, encryption: true, conversationLog: false,
    });
    console.info(`[live] UK session ${sessionId} opened on ${host.apiOrigin}`);
    try {
      let streamed = '';
      const answer = await sessionManager.sendPromptStreaming(sessionId, 'Reply with the single word: ready', (token: string) => { streamed += token; });
      console.info(`[live] answer: ${JSON.stringify(String(answer).slice(0, 80))}`);
      expect(String(answer).trim().length).toBeGreaterThan(0);
      expect(streamed.length).toBeGreaterThan(0);
    } finally {
      await sessionManager.endSession(sessionId);
    }
    const allowed = new Set([new URL(process.env.RPC_URL_BASE_SEPOLIA!).origin, host.apiOrigin]);
    expect([...new Set(contacted)].filter((o) => !allowed.has(o))).toEqual([]);
  }, 600_000);
});
