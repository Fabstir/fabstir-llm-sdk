// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Review round 1 (1.39.37, plan H18, H23, H24): the signed list can change or expire between a call's first check and
 * a later step of the same call. A gate refusal keeps its own code wherever it arises, is never swallowed or rewrapped,
 * and nothing is sent past it. Each test moves the list in the middle of one call.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { Wallet, id, ethers } from 'ethers';
import { RegionPolicy } from '../../src/utils/region-policy';
import { RegionHostDirectory } from '../../src/utils/region-host-directory';
import { SessionManager } from '../../src/managers/SessionManager';
import { TranscodeManager } from '../../src/managers/TranscodeManager';
import { HostManager } from '../../src/managers/HostManager';
import { PaymentManager as PaymentManagerMultiChain } from '../../src/managers/PaymentManagerMultiChain';
import { TranscodeError } from '../../src/errors/transcode-errors';
import { TrainingError } from '../../src/errors/training-errors';
import { LtxError } from '../../src/errors/ltx-errors';
import { TrainingManager } from '../../src/managers/TrainingManager';
import { LtxManager } from '../../src/managers/LtxManager';
import { SDKError } from '../../src/types';
import { WebSocketClient } from '../../src/websocket/WebSocketClient';
import { analyzePromptForImageIntent } from '../../src/utils/image-intent-analyzer';

const signer = new Wallet(id('fabstir-test-region-signer'));
const H1 = new Wallet(id('fabstir-test-host-a')).address;
const H2 = new Wallet(id('fabstir-test-host-b')).address;
const H1_URL = 'https://h1.example:8443';
const H2_URL = 'https://h2.example';
const MODEL = ethers.id('region-test-model');
const DAY = 86_400;
const T0 = 1_800_000_000_000;
const nowS = () => Math.floor(Date.now() / 1000);
const ONE = { address: H1, apiOrigin: H1_URL };
const TWO = { address: H2, apiOrigin: H2_URL };
const file = (hosts: any[], over: Record<string, unknown> = {}) => {
  const payload = JSON.stringify({ type: 'fabstir-region-hosts', version: 1, region: 'uk', issuedAt: nowS() - 100, expiresAt: nowS() + 30 * DAY, hosts, ...over });
  return JSON.stringify({ payload, signature: signer.signMessageSync(payload) });
};
async function directory(...answers: string[]) {
  const queue = [...answers];
  const d = new RegionHostDirectory({ region: 'uk', url: 'https://lists.example/uk.json', signer: signer.address, storage: null, fetchText: async () => queue.shift()! });
  for (let i = answers.length; i > 0; i--) await d.refresh();
  return { d, next: async (a: string) => { queue.push(a); await d.refresh(); } };
}
/** A policy whose one-host list expires 60 s after T0 (fake clock). */
const expiring = async () => new RegionPolicy('uk', (await directory(file([ONE], { expiresAt: nowS() + 60 }))).d);
const expire = () => vi.setSystemTime(T0 + 60_000);

let fetchSpy: any;
let connectSpy: any;
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fetchSpy = vi.fn(async () => new Response(JSON.stringify({ available: 1, sidecarConnected: true }), { status: 200 }));
  vi.stubGlobal('fetch', fetchSpy);
  connectSpy = vi.spyOn(WebSocketClient.prototype, 'connect').mockImplementation(async () => { throw new Error('a socket was opened'); });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function sm(policy: RegionPolicy, paymentManager: any = { createSessionJob: vi.fn(async () => 1) }): any {
  const storageManager = {
    getHostSelectionMode: vi.fn(async () => 'auto'), getUserSettings: vi.fn(async () => null),
    assertConversationLogWritable: vi.fn(async () => undefined), getUserAddress: vi.fn(async () => '0x1'),
    updateConversationMetadata: vi.fn(async () => undefined),
  };
  const m: any = new SessionManager(paymentManager as any, storageManager as any);
  m.initialized = true;
  m.setRegionPolicy(policy);
  return m;
}
const record = (m: any, provider: string, endpoint: string) => {
  m.sessions.set('7', { sessionId: 7n, jobId: 7n, chainId: 84532, model: MODEL, provider, endpoint, status: 'active', prompts: [], responses: [], checkpoints: [], totalTokens: 0, startTime: Date.now() });
};
const START = { chainId: 84532, modelId: MODEL, depositAmount: '1', duration: 60, proofInterval: 100, conversationLog: false };

describe('startSession: the list changes between its own check and the funding step', () => {
  test('expiry during the price read: REGION_HOST_LIST_UNAVAILABLE, not SESSION_START_ERROR; nothing funded', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const policy = await expiring();
    const pm: any = new PaymentManagerMultiChain(undefined, 84532);
    pm.setRegionPolicy(policy); pm.initialized = true;
    const m = sm(policy, pm);
    m.hostManager = { getModelPricing: vi.fn(async () => { expire(); return 5n; }) };
    const e = await m.startSession({ ...START, host: H1, endpoint: H1_URL }).catch((x: any) => x);
    expect(e.code).toBe('REGION_HOST_LIST_UNAVAILABLE');
    expect(e.details).toMatchObject({ reason: 'EXPIRED', retryable: true });
    expect(m.sessions.size).toBe(0);
  });
  test('the host is removed by a refresh during the price read: REGION_HOST_NOT_ALLOWED', async () => {
    const { d, next } = await directory(file([ONE, TWO], { issuedAt: nowS() - 300 }));
    const policy = new RegionPolicy('uk', d);
    const pm: any = new PaymentManagerMultiChain(undefined, 84532);
    pm.setRegionPolicy(policy); pm.initialized = true;
    const m = sm(policy, pm);
    m.hostManager = { getModelPricing: vi.fn(async () => { await next(file([ONE], { issuedAt: nowS() - 100 })); return 5n; }) };
    const e = await m.startSession({ ...START, host: H2, endpoint: H2_URL }).catch((x: any) => x);
    expect(e.code).toBe('REGION_HOST_NOT_ALLOWED');
    expect(e.details).toMatchObject({ reason: 'HOST_NOT_LISTED', host: H2 });
  });
  test('any other failure before funding is still SESSION_START_ERROR', async () => {
    const policy = new RegionPolicy('uk', (await directory(file([ONE]))).d);
    const m = sm(policy, { createSessionJob: vi.fn(async () => { throw new Error('rpc down'); }) });
    m.hostManager = { getModelPricing: vi.fn(async () => 5n) };
    const e = await m.startSession({ ...START, host: H1, endpoint: H1_URL }).catch((x: any) => x);
    expect(e.code).toBe('SESSION_START_ERROR');
  });
});

describe('a prompt with image intent: the list expires during the on-chain read', () => {
  test('the refusal inside generateImage reaches the caller; no fallback to the LLM, no socket', async () => {
    const prompt = 'generate an image of a cat';
    expect(analyzePromptForImageIntent(prompt).isImageIntent).toBe(true);
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const m = sm(await expiring());
    m.encryptionManager = {};
    record(m, H1, H1_URL);
    m.refuseIfSettledOnChain = vi.fn(async () => { expire(); });
    const e = await m.sendPromptStreaming(7n, prompt).catch((x: any) => x);
    expect(e.code).toBe('REGION_HOST_LIST_UNAVAILABLE');
    expect(connectSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  test('an ordinary image failure still falls back to the LLM path', async () => {
    const m = sm(new RegionPolicy('uk', (await directory(file([ONE]))).d));
    m.encryptionManager = {};
    record(m, H1, H1_URL);
    m.refuseIfSettledOnChain = vi.fn(async () => {});
    m.generateImage = vi.fn(async () => { throw new Error('the diffusion sidecar is down'); });
    const e = await m.sendPromptStreaming(7n, 'generate an image of a cat').catch((x: any) => x);
    expect(m.generateImage).toHaveBeenCalledTimes(1);
    expect(connectSpy).toHaveBeenCalledTimes(1);      // the LLM path was tried, at the listed host
    expect(e.code).not.toBe('REGION_HOST_LIST_UNAVAILABLE');
  });
});

describe('transcode load balancing: the list changes while candidates are tried', () => {
  const tmFor = (m: any, ranked: any[]) => {
    const tm: any = new TranscodeManager(m, {} as any, {} as any, {} as any, {} as any, 84532);
    tm.setHostSelectionService({ getRankedHostsForModel: vi.fn(async () => ranked) });
    return tm;
  };
  const OPTS = { maxHostRetries: 3, retryDelayMs: 0, isEncrypted: false };
  test('a candidate removed while an earlier one is tried is passed over, never probed', async () => {
    const { d, next } = await directory(file([ONE, TWO], { issuedAt: nowS() - 300 }));
    const m = sm(new RegionPolicy('uk', d));
    m.startSession = vi.fn(async () => { await next(file([ONE], { issuedAt: nowS() - 100 })); throw new TranscodeError('full', 'CAPACITY_FULL'); });
    const tm = tmFor(m, [{ host: { address: H1, apiUrl: H1_URL } }, { host: { address: H2, apiUrl: H2_URL } }]);
    const e = await tm.submitTranscodeWithLoadBalancing('s5://cid', [], MODEL, OPTS).catch((x: any) => x);
    const urls = fetchSpy.mock.calls.map((c: any[]) => String(c[0]));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u: string) => u.startsWith(H1_URL))).toBe(true);
    expect(m.startSession.mock.calls.every((c: any[]) => c[0].host === H1)).toBe(true);
    expect(e).toMatchObject({ name: 'TranscodeError', code: 'NO_AVAILABLE_HOSTS' });   // H1 was full in both rounds; H2 is no longer a candidate
  });
  test('a list that expires after the candidates are chosen: TranscodeError with the list code, before the probe', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const m = sm(await expiring());
    const tm = tmFor(m, [{ host: { address: H1, apiUrl: H1_URL } }]);
    tm.hostSelectionService.getRankedHostsForModel = vi.fn(async () => [{ host: { address: H1, apiUrl: H1_URL } }]);
    const realAllows = RegionPolicy.prototype.allows;
    vi.spyOn(RegionPolicy.prototype, 'allows').mockImplementation(function (this: RegionPolicy, ...a: any[]) {
      const verdict = (realAllows as any).apply(this, a);
      expire();                                         // the list runs out just after the candidates were chosen
      return verdict;
    });
    const e = await tm.submitTranscodeWithLoadBalancing('s5://cid', [], MODEL, { ...OPTS, maxHostRetries: 1 }).catch((x: any) => x);
    expect(e).toMatchObject({ name: 'TranscodeError', code: 'REGION_HOST_LIST_UNAVAILABLE' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  test('a region refusal from startSession (the list expired during the probe) reaches the caller as TranscodeError', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const m = sm(await expiring());
    fetchSpy.mockImplementation(async () => { expire(); return new Response(JSON.stringify({ available: 1, sidecarConnected: true }), { status: 200 }); });
    const tm = tmFor(m, [{ host: { address: H1, apiUrl: H1_URL } }]);
    const e = await tm.submitTranscodeWithLoadBalancing('s5://cid', [], MODEL, { ...OPTS, maxHostRetries: 1 }).catch((x: any) => x);
    expect(e).toBeInstanceOf(TranscodeError);
    expect(e.code).toBe('REGION_HOST_LIST_UNAVAILABLE');
    expect(e.details).toMatchObject({ reason: 'EXPIRED', retryable: true });
  });
});

describe('discovery: the list expires during the registry reads', () => {
  const M1 = '0x' + 'a1'.repeat(32);
  const manager = async (onRead: () => void) => {
    const hm: any = new HostManager(ethers.Wallet.createRandom(), ethers.getAddress('0x' + '2'.repeat(40)), { isValidModelId: () => true } as any, ethers.getAddress('0x' + '3'.repeat(40)));
    const reg = {
      getAllActiveNodes: vi.fn(async () => { onRead(); return [H1]; }),
      getNodesForModel: vi.fn(async () => { onRead(); return [H1]; }),
      getNodeFullInfo: vi.fn(async (a: string) => [a, 1000n, true, '', H1_URL, [M1], 3000n, 2000n]),
      getHostModelPrices: vi.fn(async () => [[M1], [10n]]),
      getModelPricing: vi.fn(async () => 10n),
    };
    Object.assign(hm, { nodeRegistry: reg, nodeRegistryRead: reg, initialized: true, contractManager: { getContractAddress: async () => undefined } });
    hm.setRegionPolicy(await expiring());
    return hm;
  };
  test('findHostsForModels and findHostsForModel with inRegion reject with the list code, never "no hosts"', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const many = await manager(expire);
    await expect(many.findHostsForModels([M1], { inRegion: true })).rejects.toMatchObject({ code: 'REGION_HOST_LIST_UNAVAILABLE', details: expect.objectContaining({ reason: 'EXPIRED', job: 'discovery' }) });
    vi.setSystemTime(T0);
    const one = await manager(expire);
    await expect(one.findHostsForModel(M1, { inRegion: true })).rejects.toMatchObject({ code: 'REGION_HOST_LIST_UNAVAILABLE' });
  });
  test('with the list still in force the same reads give the listed host', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const hm = await manager(() => {});
    expect((await hm.findHostsForModels([M1], { inRegion: true })).get(M1).map((h: any) => h.address)).toEqual([H1]);
    expect((await hm.findHostsForModel(M1, { inRegion: true })).map((h: any) => h.address)).toEqual([H1]);
  });
});

describe('the typed errors agree with their details (H23)', () => {
  test('REGION_HOST_LIST_UNAVAILABLE is retryable on TranscodeError and TrainingError; training never re-shops it', () => {
    const none = new RegionPolicy('uk').noneListed('transcode', 'x');
    const t = new TranscodeError(none.message, none.code as any, undefined, none.details);
    expect((t.details as any).retryable).toBe(true);
    expect(t.isRetryable).toBe(true);
    const tr = new TrainingError(none.message, none.code as any, { consumed: false, ...(none.details as any) });
    expect(tr.isRetryable).toBe(true);
    expect(tr.isReshoppable(0)).toBe(false);          // every host is refused alike: another host cannot help
    expect(tr.requiresFreshSession).toBe(false);      // nothing was sent
    const notListed = new TranscodeError('x', 'REGION_HOST_NOT_ALLOWED');
    expect(notListed.isRetryable).toBe(false);
    expect(new TrainingError('x', 'REGION_HOST_NOT_ALLOWED', { consumed: false }).isRetryable).toBe(false);
  });
});

describe('the shared socket does not reconnect to a host the region no longer allows (H24)', () => {
  test('WebSocketClient: shouldReconnect false stops the reconnect loop before any attempt', async () => {
    connectSpy.mockRestore();
    const client: any = new WebSocketClient('wss://h1.example:8443/v1/ws', { reconnectInterval: 1, maxReconnectAttempts: 3, shouldReconnect: () => false });
    const connect = vi.spyOn(client, 'connect').mockImplementation(async () => {});
    await client.handleReconnect();
    expect(connect).not.toHaveBeenCalled();
    expect(client.isReconnecting).toBe(false);
    const allowed: any = new WebSocketClient('wss://h1.example:8443/v1/ws', { reconnectInterval: 1, maxReconnectAttempts: 3, shouldReconnect: () => true });
    const again = vi.spyOn(allowed, 'connect').mockImplementation(async () => {});
    await allowed.handleReconnect();
    expect(again).toHaveBeenCalledTimes(1);
  });
  test('SessionManager gives its shared sockets the region check for their session\'s host', async () => {
    const { d, next } = await directory(file([ONE, TWO], { issuedAt: nowS() - 300 }));
    const m = sm(new RegionPolicy('uk', d));
    record(m, H2, H2_URL);
    const options = m.sharedSocketOptions(m.sessions.get('7'));
    expect(options.chainId).toBe(84532);
    expect(options.shouldReconnect()).toBe(true);
    await next(file([ONE], { issuedAt: nowS() - 100 }));
    expect(options.shouldReconnect()).toBe(false);
    const g = sm(new RegionPolicy('global'));
    record(g, H2, H2_URL);
    expect(g.sharedSocketOptions(g.sessions.get('7')).shouldReconnect()).toBe(true);
  });
});

describe('review round 2', () => {
  const OPTS = { maxHostRetries: 3, retryDelayMs: 0, isEncrypted: false };
  const tmFor = (m: any, ranked: any[]) => {
    const tm: any = new TranscodeManager(m, {} as any, {} as any, {} as any, {} as any, 84532);
    tm.setHostSelectionService({ getRankedHostsForModel: vi.fn(async () => ranked) });
    return tm;
  };
  const BOTH = [{ host: { address: H1, apiUrl: H1_URL } }, { host: { address: H2, apiUrl: H2_URL } }];
  /** H1 is funded (session 41) and then says it is full; `after` runs before its refusal is thrown. */
  const fundedThenFull = (m: any, after: () => void | Promise<void>) => {
    m.startSession = vi.fn(async () => ({ sessionId: 41n, jobId: 41n }));
    m.submitTranscode = vi.fn(async () => { await after(); throw new TranscodeError('full', 'CAPACITY_FULL'); });
  };

  test('1: a region refusal later in a transcode run still carries the sessions already funded (before the next candidate)', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const m = sm(new RegionPolicy('uk', (await directory(file([ONE, TWO], { expiresAt: nowS() + 60 }))).d));
    fundedThenFull(m, expire);
    const e = await tmFor(m, BOTH).submitTranscodeWithLoadBalancing('s5://cid', [], MODEL, OPTS).catch((x: any) => x);
    expect(e).toMatchObject({ name: 'TranscodeError', code: 'REGION_HOST_LIST_UNAVAILABLE' });
    expect(e.details.orphanedSessions).toEqual([{ sessionId: 41n, jobId: 41n, host: H1 }]);
    expect(e.details).toMatchObject({ reason: 'EXPIRED', retryable: true });
  });
  test('1: …and when no candidate is listed any more in the second round', async () => {
    const { d, next } = await directory(file([ONE], { issuedAt: nowS() - 300 }));
    const m = sm(new RegionPolicy('uk', d));
    fundedThenFull(m, () => next(file([TWO], { issuedAt: nowS() - 100 })));      // H1 leaves the list while it holds a session
    const e = await tmFor(m, [BOTH[0]]).submitTranscodeWithLoadBalancing('s5://cid', [], MODEL, OPTS).catch((x: any) => x);
    expect(e).toMatchObject({ name: 'TranscodeError', code: 'REGION_HOST_NOT_ALLOWED' });
    expect(e.details.orphanedSessions).toEqual([{ sessionId: 41n, jobId: 41n, host: H1 }]);
  });

  test('3: a transcode result being recovered waits out a list that is unavailable; it does not end on a "retryable" refusal', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const m = sm(new RegionPolicy('uk', (await directory(file([ONE]))).d));
    const unavailable = new RegionPolicy('uk').noneListed('session', 'x');
    const answers: any[] = [unavailable, unavailable, { status: 'complete', result: { ok: true } }];
    m.fetchTranscodeResult = vi.fn(async () => { const a = answers.shift(); if (a instanceof Error) throw a; return a; });
    const recovering = m.recoverTranscodeResult('7', 'task', Date.now() + 3_600_000, { signal: new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(3 * (SessionManager as any).TRANSCODE_RESULT_POLL_MS);
    expect(await recovering).toEqual({ ok: true });
    expect(m.fetchTranscodeResult).toHaveBeenCalledTimes(3);
  });
  test('3: a host that left the list ends the recovery under its own code', async () => {
    const m = sm(new RegionPolicy('uk', (await directory(file([ONE]))).d));
    const notListed = new SDKError('x', 'REGION_HOST_NOT_ALLOWED', { reason: 'HOST_NOT_LISTED', retryable: false });
    m.fetchTranscodeResult = vi.fn(async () => { throw notListed; });
    await expect(m.recoverTranscodeResult('7', 'task', Date.now() + 60_000, { signal: new Promise(() => {}) })).rejects.toBe(notListed);
    expect(m.fetchTranscodeResult).toHaveBeenCalledTimes(1);
  });

  test('5: a send on a client whose reconnect was refused opens no socket', async () => {
    connectSpy.mockRestore();
    const client: any = new WebSocketClient('wss://h1.example:8443/v1/ws', { shouldReconnect: () => false });
    const connect = vi.spyOn(client, 'connect').mockImplementation(async () => {});
    await expect(client.sendWithoutResponse({ type: 'x' })).rejects.toMatchObject({ code: 'WS_NOT_CONNECTED' });
    await expect(client.sendMessage({ type: 'x' })).rejects.toMatchObject({ code: 'WS_NOT_CONNECTED' });
    expect(connect).not.toHaveBeenCalled();
    expect(client.messageQueue).toEqual([]);                  // nothing left queued for a later connection
  });

  test('6: training and LTX relay a region refusal from inside the session start as their own types, nothing consumed', async () => {
    const refusal = new RegionPolicy('uk').noneListed('session', 'x');   // REGION_HOST_LIST_UNAVAILABLE, as the gate raises it
    const USDC = ethers.getAddress('0x' + '4d'.repeat(20));
    const tr: any = Object.create(TrainingManager.prototype);
    Object.assign(tr, {
      sessionManager: { assertRegionHost: vi.fn(), assertConfidentialHost: vi.fn(), startSession: vi.fn(async () => { throw refusal; }) },
      validateAgainstBundle: () => {}, estimateTrainingCost: async () => ({ paymentToken: USDC, depositBaseUnits: '1000000' }),
      usdcAddress: USDC, trainingModelId: MODEL, chainId: 84532,
    });
    await expect(tr.submitTraining({ hostAddress: H1, endpoint: H1_URL, job: {}, bundle: {} } as any)).rejects.toMatchObject({
      name: 'TrainingError', code: 'REGION_HOST_LIST_UNAVAILABLE', detail: expect.objectContaining({ consumed: false, retryable: true }),
    });
    const ltx: any = Object.create(LtxManager.prototype);
    Object.assign(ltx, {
      sessionManager: { assertRegionHost: vi.fn(), assertConfidentialHost: vi.fn(), startSession: vi.fn(async () => { throw refusal; }) },
      paymentManager: { getTokenMinDeposit: async () => 1n }, chainId: 84532,
      validateJob: async () => ({}), entryIn: () => ({ sidecar: 'ltx' }), modelOf: () => MODEL,
      priceOn: async () => ({ paymentToken: USDC, totalCostBaseUnits: '1000000' }),
    });
    const e = await ltx.createLtxSession({} as any, H1, {} as any, { endpoint: H1_URL }).catch((x: any) => x);
    expect(e).toBeInstanceOf(LtxError);
    expect(e.code).toBe('REGION_HOST_LIST_UNAVAILABLE');
    expect(e.details).toMatchObject({ retryable: true });
    // An adopted (vault) LTX session: the refusal at adoption carries the ids the caller reclaims by.
    ltx.sessionManager.registerExternalSession = vi.fn(() => { throw refusal; });
    const adopted = await ltx.adoptExistingSession({} as any, H1, {} as any, { sessionId: 5n, jobId: 6n }, { endpoint: H1_URL }).catch((x: any) => x);
    expect(adopted).toBeInstanceOf(LtxError);
    expect(adopted.code).toBe('REGION_HOST_LIST_UNAVAILABLE');
    expect(adopted.details).toMatchObject({ sessionId: 5n, jobId: 6n, retryable: true });
    // Anything else from the session start is passed on as it is.
    const other = new Error('rpc down');
    ltx.sessionManager.startSession = vi.fn(async () => { throw other; });
    await expect(ltx.createLtxSession({} as any, H1, {} as any, { endpoint: H1_URL })).rejects.toBe(other);
    tr.sessionManager.startSession = vi.fn(async () => { throw other; });
    await expect(tr.submitTraining({ hostAddress: H1, endpoint: H1_URL, job: {}, bundle: {} } as any)).rejects.toBe(other);
  });
});
