// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * T3 (1.39.37, plan H1, H9–H12): the region gate over the owner-signed list. With no usable list every gate refuses
 * REGION_HOST_LIST_UNAVAILABLE before any contact; with one it gates exactly as an explicit list does; the list is read
 * at each call, so a host that leaves it, or a list that expires, takes effect on the next request of an open session.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { Wallet, id, ethers } from 'ethers';
import { RegionPolicy, REGION_GATE_CODES, HOST_GATE_CODES } from '../../src/utils/region-policy';
import { RegionHostDirectory } from '../../src/utils/region-host-directory';
import { SessionManager } from '../../src/managers/SessionManager';
import { TranscodeManager } from '../../src/managers/TranscodeManager';
import { PaymentManager as PaymentManagerMultiChain } from '../../src/managers/PaymentManagerMultiChain';
import { HostManager } from '../../src/managers/HostManager';
import { ModelManager } from '../../src/managers/ModelManager';
import { ClientManager } from '../../src/managers/ClientManager';
import { LtxManager } from '../../src/managers/LtxManager';
import { TrainingManager } from '../../src/managers/TrainingManager';
import { TrainingError, TRAINING_ERROR_CODES } from '../../src/errors/training-errors';
import { LTX_ERROR_CODES } from '../../src/errors/ltx-errors';
import { WebSocketClient } from '../../src/websocket/WebSocketClient';
import { SDKError } from '../../src/types';

const signer = new Wallet(id('fabstir-test-region-signer'));
const stranger = new Wallet(id('fabstir-test-other-signer'));
const H1 = new Wallet(id('fabstir-test-host-a')).address;
const H2 = new Wallet(id('fabstir-test-host-b')).address;
const H1_URL = 'https://h1.example:8443';
const H2_URL = 'https://h2.example';
const MODEL = ethers.id('region-test-model');
const DAY = 86_400;
const nowS = () => Math.floor(Date.now() / 1000);

const UNAVAILABLE = { code: 'REGION_HOST_LIST_UNAVAILABLE' };
const NOT_ALLOWED = { code: 'REGION_HOST_NOT_ALLOWED' };

const file = (hosts: Array<{ address: string; apiOrigin: string }>, over: Record<string, unknown> = {}, by: Wallet = signer) => {
  const payload = JSON.stringify({ type: 'fabstir-region-hosts', version: 1, region: 'uk', issuedAt: nowS() - 100, expiresAt: nowS() + 30 * DAY, hosts, ...over });
  return JSON.stringify({ payload, signature: by.signMessageSync(payload) });
};
/** A directory that has fetched each of `answers` in turn (none: never loaded). */
async function directory(...answers: Array<string | Error>): Promise<{ d: RegionHostDirectory; next: (a: string | Error) => Promise<void> }> {
  const queue = [...answers];
  const d = new RegionHostDirectory({
    region: 'uk', url: 'https://lists.example/uk.json', signer: signer.address, storage: null,
    fetchText: async () => { const a = queue.shift()!; if (a instanceof Error) throw a; return a; },
  });
  for (let i = answers.length; i > 0; i--) await d.refresh();
  return { d, next: async (a) => { queue.push(a); await d.refresh(); } };
}
const listing = async (...hosts: Array<{ address: string; apiOrigin: string }>) => new RegionPolicy('uk', (await directory(file(hosts))).d);
const neverLoaded = async () => new RegionPolicy('uk', (await directory()).d);
const ONE = { address: H1, apiOrigin: H1_URL };

let fetchSpy: any;
let connectSpy: any;
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchSpy);
  connectSpy = vi.spyOn(WebSocketClient.prototype, 'connect').mockImplementation(async () => { throw new Error('a socket was opened'); });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function sm(policy: RegionPolicy): any {
  const paymentManager = { createSessionJob: vi.fn(async () => 1) };
  const storageManager = {
    getHostSelectionMode: vi.fn(async () => 'auto'), getUserSettings: vi.fn(async () => null),
    assertConversationLogWritable: vi.fn(async () => undefined), getUserAddress: vi.fn(async () => '0x1'),
    updateConversationMetadata: vi.fn(async () => undefined),
  };
  const m: any = new SessionManager(paymentManager as any, storageManager as any);
  m.initialized = true;
  m.setRegionPolicy(policy);
  m.hostManager = { getHostInfo: vi.fn(async () => ({ isActive: true, apiUrl: H1_URL, supportedModels: [MODEL] })) };
  m._checkHostHealth = vi.fn(async () => ({ status: 'unreachable' }));
  return m;
}
const record = (m: any, provider: string, endpoint: string) => {
  m.sessions.set('7', { sessionId: 7n, jobId: 7n, chainId: 84532, model: MODEL, provider, endpoint, status: 'active', prompts: [], responses: [], checkpoints: [], totalTokens: 0, startTime: Date.now() });
};
const noContact = (m: any) => {
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(connectSpy).not.toHaveBeenCalled();
  expect(m.paymentManager.createSessionJob).not.toHaveBeenCalled();
};
const thrown = (fn: () => unknown): any => { try { fn(); } catch (e) { return e; } return undefined; };

describe('RegionPolicy with no usable signed list: every check refuses REGION_HOST_LIST_UNAVAILABLE', () => {
  const states: Array<[string, () => Promise<RegionHostDirectory>, string | RegExp | undefined]> = [
    ['NOT_LOADED', async () => (await directory()).d, undefined],
    ['FETCH_FAILED', async () => (await directory(new Error('HTTP 503'))).d, 'HTTP 503'],
    ['INVALID', async () => (await directory(file([ONE], {}, stranger))).d, /SIGNATURE/],
    ['EXPIRED', async () => (await directory(file([ONE], { issuedAt: nowS() - 40 * DAY, expiresAt: nowS() - DAY }))).d, undefined],
  ];
  test.each(states)('%s', async (reason, make, detail) => {
    const p = new RegionPolicy('uk', await make());
    expect(p.restricted).toBe(true);
    expect(p.regional).toBe(true);
    const e = thrown(() => p.assertHost({ address: H1, endpoint: H1_URL, job: 'session' }));
    expect(e).toBeInstanceOf(SDKError);
    expect(e.code).toBe('REGION_HOST_LIST_UNAVAILABLE');
    expect(e.details).toMatchObject({ region: 'uk', reason, job: 'session', host: H1, endpoint: H1_URL, retryable: true });
    if (detail === undefined) expect('detail' in e.details).toBe(false);
    else expect(e.details.detail).toMatch(detail);
    expect(e.message).toContain("storageRegion 'uk'");
    expect(e.message).toContain(reason);
    expect(e.message).toContain('no session request sent');
    expect(() => p.assertHost({ endpoint: H1_URL, job: 'probe' })).toThrow(expect.objectContaining(UNAVAILABLE));
    expect(() => p.assertHost({ address: H1, job: 'funding' })).toThrow(expect.objectContaining(UNAVAILABLE));
    expect(() => p.assertOpen('transcode')).toThrow(expect.objectContaining({ ...UNAVAILABLE, details: expect.objectContaining({ job: 'transcode', reason }) }));
    expect(() => p.assertLoaded('discovery')).toThrow(expect.objectContaining({ ...UNAVAILABLE, details: expect.objectContaining({ job: 'discovery', reason }) }));
    expect(p.allows({ address: H1, endpoint: H1_URL })).toBe(false);
    expect(p.filter([{ address: H1, apiUrl: H1_URL }])).toEqual([]);
  });
  test('a region with neither a list nor a directory refuses everything (NOT_LOADED): nothing is built in', () => {
    const p = new RegionPolicy('uk');
    expect(p.restricted).toBe(true);
    expect(() => p.assertHost({ address: H1, endpoint: H1_URL, job: 'session' })).toThrow(expect.objectContaining({ ...UNAVAILABLE, details: expect.objectContaining({ reason: 'NOT_LOADED' }) }));
    expect(() => p.assertOpen('session')).toThrow(expect.objectContaining(UNAVAILABLE));
    expect(p.allows({ address: H1 })).toBe(false);
  });
  test('Global is untouched: unrestricted, nothing to load', () => {
    const g = new RegionPolicy('global');
    expect(g.restricted).toBe(false);
    expect(g.regional).toBe(false);
    expect(() => g.assertHost({ address: H2, endpoint: 'https://any.example', job: 'session' })).not.toThrow();
    expect(() => g.assertOpen('session')).not.toThrow();
    expect(() => g.assertLoaded('discovery')).not.toThrow();
    expect(g.filter([{ address: H2, apiUrl: 'https://any.example' }])).toHaveLength(1);
  });
  test('the two region codes are one set, and part of the host-gate set', () => {
    expect([...REGION_GATE_CODES].sort()).toEqual(['REGION_HOST_LIST_UNAVAILABLE', 'REGION_HOST_NOT_ALLOWED']);
    expect([...HOST_GATE_CODES].sort()).toEqual(['CONFIDENTIAL_HOST_NOT_ALLOWED', 'REGION_HOST_LIST_UNAVAILABLE', 'REGION_HOST_NOT_ALLOWED']);
  });
});

describe('RegionPolicy with a signed list held: exactly as an explicit list', () => {
  test('listed address at its origin passes; unlisted, another origin and nothing named are REGION_HOST_NOT_ALLOWED', async () => {
    const p = await listing(ONE);
    expect(() => p.assertHost({ address: H1, endpoint: `${H1_URL}/v1/ws`, job: 'session' })).not.toThrow();
    expect(() => p.assertHost({ address: H1.toLowerCase(), job: 'funding' })).not.toThrow();
    expect(() => p.assertHost({ endpoint: 'wss://h1.example:8443/v1/ws', job: 'probe' })).not.toThrow();
    expect(() => p.assertOpen('session')).not.toThrow();
    expect(() => p.assertLoaded('discovery')).not.toThrow();
    const refused = (reason: string) => expect.objectContaining({ ...NOT_ALLOWED, details: expect.objectContaining({ reason, region: 'uk', retryable: false }) });
    expect(() => p.assertHost({ address: H2, endpoint: H1_URL, job: 'session' })).toThrow(refused('HOST_NOT_LISTED'));
    expect(() => p.assertHost({ address: H1, endpoint: 'https://evil.example', job: 'session' })).toThrow(refused('ENDPOINT_NOT_LISTED'));
    expect(() => p.assertHost({ job: 'session' })).toThrow(refused('HOST_NOT_LISTED'));
    expect(p.filter([{ address: H2, apiUrl: H1_URL }, { address: H1, apiUrl: H1_URL }])).toEqual([{ address: H1, apiUrl: H1_URL }]);
  });
  test('an empty signed list closes the region: NO_HOSTS, not unavailable; it is loaded', async () => {
    const p = await listing();
    expect(() => p.assertOpen('session')).toThrow(expect.objectContaining({ ...NOT_ALLOWED, details: expect.objectContaining({ reason: 'NO_HOSTS' }) }));
    expect(() => p.assertHost({ address: H1, endpoint: H1_URL, job: 'session' })).toThrow(expect.objectContaining({ ...NOT_ALLOWED, details: expect.objectContaining({ reason: 'NO_HOSTS' }) }));
    expect(() => p.assertLoaded('discovery')).not.toThrow();
  });
  test('the list is read at each call: a refresh that removes or adds a host shows at once', async () => {
    const { d, next } = await directory(file([ONE, { address: H2, apiOrigin: H2_URL }], { issuedAt: nowS() - 300 }));
    const p = new RegionPolicy('uk', d);
    expect(p.allows({ address: H2, endpoint: H2_URL })).toBe(true);
    await next(file([ONE], { issuedAt: nowS() - 200 }));                                  // H2 removed
    expect(() => p.assertHost({ address: H2, endpoint: H2_URL, job: 'session' })).toThrow(expect.objectContaining(NOT_ALLOWED));
    expect(p.allows({ address: H1, endpoint: H1_URL })).toBe(true);
    await next(file([ONE, { address: H2, apiOrigin: H2_URL }], { issuedAt: nowS() - 100 }));   // and back
    expect(p.allows({ address: H2, endpoint: H2_URL })).toBe(true);
  });
  test('expiry takes effect at the moment it passes, with no refresh', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const p = new RegionPolicy('uk', (await directory(file([ONE], { expiresAt: nowS() + 60 }))).d);
    expect(p.allows({ address: H1, endpoint: H1_URL })).toBe(true);
    vi.setSystemTime(1_800_000_000_000 + 60_000);
    expect(() => p.assertHost({ address: H1, endpoint: H1_URL, job: 'session' })).toThrow(expect.objectContaining({ ...UNAVAILABLE, details: expect.objectContaining({ reason: 'EXPIRED' }) }));
  });
  test('noneListed: "no listed host serves this" while a list is held; the unavailable refusal when none is', async () => {
    const held = (await listing(ONE)).noneListed('transcode', 'no host on the list serves this model');
    expect(held).toBeInstanceOf(SDKError);
    expect(held.code).toBe('REGION_HOST_NOT_ALLOWED');
    expect(held.message).toBe("storageRegion 'uk': no host on the list serves this model");
    expect(held.details).toEqual({ region: 'uk', reason: 'HOST_NOT_LISTED', job: 'transcode', retryable: false });
    const none = (await neverLoaded()).noneListed('transcode', 'no host on the list serves this model');
    expect(none.code).toBe('REGION_HOST_LIST_UNAVAILABLE');
    expect(none.details).toMatchObject({ region: 'uk', reason: 'NOT_LOADED', job: 'transcode', retryable: true });
  });
});

describe('SessionManager with no usable list: refused before any contact, under the new code', () => {
  test('startSession (explicit host, explicit endpoint, auto-selected), adopted and delegated sessions, session-auth', async () => {
    const m = sm(await neverLoaded());
    m.hostSelectionService = { selectHostForModel: vi.fn() };
    await expect(m.startSession({ chainId: 84532, host: H1, modelId: MODEL })).rejects.toMatchObject(UNAVAILABLE);
    await expect(m.startSession({ chainId: 84532, host: H1, endpoint: H1_URL, modelId: MODEL })).rejects.toMatchObject(UNAVAILABLE);
    await expect(m.startSession({ chainId: 84532, modelId: MODEL })).rejects.toMatchObject(UNAVAILABLE);
    expect(() => m.registerExternalSession({ sessionId: 7n, jobId: 7n, endpoint: H1_URL, hostAddress: H1, model: MODEL, chainId: 84532 })).toThrow(expect.objectContaining(UNAVAILABLE));
    await expect(m.registerDelegatedSession({ sessionId: 8n, jobId: 8n, hostUrl: H1_URL, hostAddress: H1, model: MODEL, chainId: 84532, nodeHttpUrl: H1_URL, authorisation: { scheme: 'x', signature: '0x', clientAddress: H1 } })).rejects.toMatchObject(UNAVAILABLE);
    await expect(m.postSessionAuth(H1_URL, 8n, { scheme: 'x', signature: '0x', clientAddress: H1 })).rejects.toMatchObject(UNAVAILABLE);
    expect(m.hostSelectionService.selectHostForModel).not.toHaveBeenCalled();
    expect(m.hostManager.getHostInfo).not.toHaveBeenCalled();
    expect(m.sessions.size).toBe(0);
    noContact(m);
  });
  test('every record-based path, and the URL-only one', async () => {
    const m = sm(await neverLoaded());
    m.encryptionManager = { getRecoveryPrivateKey: () => undefined };
    record(m, H1, H1_URL);
    await expect(m.sendPrompt(7n, 'hi')).rejects.toMatchObject(UNAVAILABLE);
    await expect(m.sendPromptStreaming(7n, 'hi')).rejects.toMatchObject(UNAVAILABLE);
    await expect(m.generateImage('7', 'a cat')).rejects.toMatchObject(UNAVAILABLE);
    await expect(m.generateEmbeddings(7n, ['a'])).rejects.toMatchObject(UNAVAILABLE);
    await expect(m.isJobCompletionNode('7', true)).rejects.toMatchObject(UNAVAILABLE);
    await expect(m.generateImageHttpRequest(H1_URL, 'a cat')).rejects.toMatchObject(UNAVAILABLE);
    await expect(m.recoverFromCheckpoints(7n)).rejects.toMatchObject(UNAVAILABLE);
    await expect(m.acquireSessionTransport('7', 'job')).rejects.toMatchObject(UNAVAILABLE);   // LTX, training, transcode and close ride this
    await expect(m.submitTranscode('7', 's5://cid', [], { isEncrypted: false })).rejects.toMatchObject(UNAVAILABLE);
    m.wsClient = { isConnected: () => true, sendMessage: vi.fn(), onMessage: vi.fn() };
    m.sessions.get('7').ragContext = { vectorDbId: 'db' };
    await expect(m.searchVectors('7', [0.1], 1)).rejects.toMatchObject(UNAVAILABLE);
    expect(m.wsClient.sendMessage).not.toHaveBeenCalled();
    noContact(m);
  });
  test('auto-selection whose list expires while it runs reports the list, not "no listed host"', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const m = sm(new RegionPolicy('uk', (await directory(file([ONE], { expiresAt: nowS() + 60 }))).d));
    m.hostSelectionService = { selectHostForModel: vi.fn(async () => { vi.setSystemTime(1_800_000_000_000 + 60_000); return null; }) };
    await expect(m.startSession({ chainId: 84532, modelId: MODEL })).rejects.toMatchObject({ ...UNAVAILABLE, details: expect.objectContaining({ reason: 'EXPIRED', job: 'session' }) });
    noContact(m);
  });
  test('auto-selection with a list held and no listed host for the model is still REGION_HOST_NOT_ALLOWED', async () => {
    const m = sm(await listing(ONE));
    m.hostSelectionService = { selectHostForModel: vi.fn(async () => null) };
    await expect(m.startSession({ chainId: 84532, modelId: MODEL })).rejects.toMatchObject({ ...NOT_ALLOWED, details: expect.objectContaining({ reason: 'HOST_NOT_LISTED', job: 'session' }) });
  });
});

describe('a session already open when its host leaves the list, or the list expires (H12)', () => {
  test('the next prompt is refused; endSession still ends it; closeUnsubmittedSession is refused before any socket', async () => {
    const { d, next } = await directory(file([ONE, { address: H2, apiOrigin: H2_URL }], { issuedAt: nowS() - 300 }));
    const m = sm(new RegionPolicy('uk', d));
    m.encryptionManager = {};
    record(m, H2, H2_URL);
    expect(m.requireEndpoint(m.sessions.get('7'), '7')).toBe(H2_URL);          // allowed while listed
    await next(file([ONE], { issuedAt: nowS() - 100 }));                        // the owner removes H2
    await expect(m.sendPrompt(7n, 'hi')).rejects.toMatchObject({ ...NOT_ALLOWED, details: expect.objectContaining({ reason: 'HOST_NOT_LISTED', host: H2 }) });
    await expect(m.closeUnsubmittedSession(7n)).rejects.toMatchObject(NOT_ALLOWED);
    expect(m.sessions.get('7').status).toBe('active');
    expect(m.jobsInFlight.has('7')).toBe(false);
    await expect(m.endSession(7n)).resolves.toBeUndefined();
    expect(m.sessions.get('7').status).toBe('ended');
    noContact(m);
  });
  test('an expired list refuses the next prompt as unavailable; endSession still ends the session', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const m = sm(new RegionPolicy('uk', (await directory(file([ONE], { expiresAt: nowS() + 60 }))).d));
    m.encryptionManager = {};
    record(m, H1, H1_URL);
    expect(m.requireEndpoint(m.sessions.get('7'), '7')).toBe(H1_URL);
    vi.setSystemTime(1_800_000_000_000 + 60_000);
    await expect(m.sendPrompt(7n, 'hi')).rejects.toMatchObject({ ...UNAVAILABLE, details: expect.objectContaining({ reason: 'EXPIRED' }) });
    await expect(m.closeUnsubmittedSession(7n)).rejects.toMatchObject(UNAVAILABLE);
    await expect(m.endSession(7n)).resolves.toBeUndefined();
    expect(m.sessions.get('7').status).toBe('ended');
    noContact(m);
  });
});

describe('the other managers relay the new code as their own error types (H11)', () => {
  test('funding and the legacy client job', async () => {
    const pm: any = new PaymentManagerMultiChain(undefined, 84532);
    pm.setRegionPolicy(await neverLoaded());
    pm.initialized = true;
    await expect(pm.createSessionJob({ host: H1, model: MODEL, amount: '1', pricePerToken: 1, duration: 60, proofInterval: 100, chainId: 84532 } as any)).rejects.toMatchObject(UNAVAILABLE);
    const cm: any = Object.create(ClientManager.prototype);
    cm.setRegionPolicy(await neverLoaded());
    cm.initialized = true; cm.signer = {};
    await expect(cm.createInferenceJob({ repo: 'r', file: 'f' }, 'p', 1, { hostAddress: H1 })).rejects.toMatchObject(UNAVAILABLE);
    await expect(cm.createInferenceJob({ repo: 'r', file: 'f' }, 'p', 1)).rejects.toMatchObject(UNAVAILABLE);
    await expect(cm.getNodeChains(H1_URL)).rejects.toMatchObject(UNAVAILABLE);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  test('transcode: load balancing, job creation and the URL probes throw TranscodeError with the new code, before ranking or any probe', async () => {
    const tm: any = new TranscodeManager(sm(await neverLoaded()), {} as any, 84532 as any);
    const rank = vi.fn(async () => [{ host: { address: H1, apiUrl: H1_URL } }]);
    tm.setHostSelectionService({ getRankedHostsForModel: rank });
    const relayed = { name: 'TranscodeError', code: 'REGION_HOST_LIST_UNAVAILABLE', details: expect.objectContaining({ region: 'uk', reason: 'NOT_LOADED', retryable: true }) };
    await expect(tm.submitTranscodeWithLoadBalancing('s5://cid', [], MODEL)).rejects.toMatchObject(relayed);
    expect(rank).not.toHaveBeenCalled();
    await expect(tm.createTranscodeJob({ hostAddress: H1, mediaFormats: [] } as any)).rejects.toMatchObject(relayed);
    await expect(tm.isTranscodingAvailable(H1_URL)).rejects.toMatchObject(relayed);
    await expect(tm.isTrustlessAvailable(H1_URL)).rejects.toMatchObject(relayed);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  test('transcode load balancing: a list that expires after ranking reports the list; a held list with no listed candidate stays REGION_HOST_NOT_ALLOWED', async () => {
    const held: any = new TranscodeManager(sm(await listing(ONE)), {} as any, 84532 as any);
    held.setHostSelectionService({ getRankedHostsForModel: vi.fn(async () => [{ host: { address: H2, apiUrl: H2_URL } }]) });
    await expect(held.submitTranscodeWithLoadBalancing('s5://cid', [], MODEL, { maxHostRetries: 1, retryDelayMs: 0, isEncrypted: false }))
      .rejects.toMatchObject({ name: 'TranscodeError', code: 'REGION_HOST_NOT_ALLOWED', details: expect.objectContaining({ reason: 'HOST_NOT_LISTED', job: 'transcode' }) });
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const expiring: any = new TranscodeManager(sm(new RegionPolicy('uk', (await directory(file([ONE], { expiresAt: nowS() + 60 }))).d)), {} as any, 84532 as any);
    expiring.setHostSelectionService({ getRankedHostsForModel: vi.fn(async () => { vi.setSystemTime(1_800_000_000_000 + 60_000); return [{ host: { address: H1, apiUrl: H1_URL } }]; }) });
    await expect(expiring.submitTranscodeWithLoadBalancing('s5://cid', [], MODEL, { maxHostRetries: 1, retryDelayMs: 0, isEncrypted: false }))
      .rejects.toMatchObject({ name: 'TranscodeError', code: 'REGION_HOST_LIST_UNAVAILABLE', details: expect.objectContaining({ reason: 'EXPIRED', job: 'transcode' }) });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  test('LTX: LtxError with the new code and the ids', async () => {
    const m = sm(await neverLoaded());
    m.assertConfidentialHost = vi.fn();
    const ltx: any = Object.create(LtxManager.prototype);
    ltx.sessionManager = m;
    expect(() => ltx.assertConfidentialHost(H1, { sessionId: 3n, jobId: 4n })).toThrow(expect.objectContaining({
      name: 'LtxError', code: 'REGION_HOST_LIST_UNAVAILABLE', details: expect.objectContaining({ reason: 'NOT_LOADED', retryable: true, sessionId: 3n, jobId: 4n }),
    }));
    expect(m.assertConfidentialHost).not.toHaveBeenCalled();
    expect(LTX_ERROR_CODES).toContain('REGION_HOST_LIST_UNAVAILABLE');
    noContact(m);
  });
  test('training: a named host, load balancing, and the submit choke point all give TrainingError with the new code, nothing consumed', async () => {
    const m = sm(await neverLoaded());
    m.assertConfidentialHost = vi.fn();
    m.getConfidentialHosts = () => [H1];
    const tr: any = Object.create(TrainingManager.prototype);
    tr.sessionManager = m;
    const relayed = { name: 'TrainingError', code: 'REGION_HOST_LIST_UNAVAILABLE', detail: expect.objectContaining({ consumed: false, reason: 'NOT_LOADED', retryable: true }) };
    await expect(tr.submitTraining({ hostAddress: H1, endpoint: H1_URL } as any)).rejects.toMatchObject(relayed);
    const rank = vi.fn(async () => [{ host: { address: H1, apiUrl: H1_URL } }]);
    tr.hostSelectionService = { getRankedHostsForModel: rank };
    tr.validateAgainstBundle = () => {};
    tr.trainingModelId = MODEL;
    await expect(tr.submitTrainingWithLoadBalancing({ job: {}, bundle: {} } as any)).rejects.toMatchObject(relayed);
    expect(rank).not.toHaveBeenCalled();
    // The choke point: the SDK's own refusal, raised before any frame, relayed with the session ids and nothing consumed.
    const refusal = thrown(() => m.assertRegionHost({ address: H1, endpoint: H1_URL, job: 'training' }));
    const tagged: TrainingError = (TrainingManager as any).withSessionIds(refusal, { sessionId: 5n, jobId: 6n }, true);
    expect(tagged).toBeInstanceOf(TrainingError);
    expect(tagged.code).toBe('REGION_HOST_LIST_UNAVAILABLE');
    expect(tagged.detail).toMatchObject({ reason: 'NOT_LOADED', retryable: true, sessionId: 5n, jobId: 6n });
    expect(TRAINING_ERROR_CODES).toContain('REGION_HOST_LIST_UNAVAILABLE');
    noContact(m);
  });
  test('training load balancing: no listed candidate is REGION_HOST_NOT_ALLOWED; a list that expires after ranking reports the list; nothing consumed either way', async () => {
    const trainer = (policy: RegionPolicy, rank: () => Promise<any[]>) => {
      const tr: any = Object.create(TrainingManager.prototype);
      tr.sessionManager = { getConfidentialHosts: () => [H1, H2], getRegionPolicy: () => policy };
      tr.hostSelectionService = { getRankedHostsForModel: vi.fn(rank) };
      tr.validateAgainstBundle = () => {};
      tr.trainingModelId = MODEL;
      tr.submitTraining = vi.fn(async () => { throw new Error('a host was tried'); });
      return tr;
    };
    const held = trainer(await listing(ONE), async () => [{ host: { address: H2, apiUrl: H2_URL } }]);
    await expect(held.submitTrainingWithLoadBalancing({ job: {}, bundle: {} } as any)).rejects.toMatchObject({
      name: 'TrainingError', code: 'REGION_HOST_NOT_ALLOWED', detail: expect.objectContaining({ consumed: false, reason: 'HOST_NOT_LISTED', job: 'training', retryable: false }),
    });
    expect(held.submitTraining).not.toHaveBeenCalled();
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const policy = new RegionPolicy('uk', (await directory(file([ONE], { expiresAt: nowS() + 60 }))).d);
    const expiring = trainer(policy, async () => { vi.setSystemTime(1_800_000_000_000 + 60_000); return [{ host: { address: H1, apiUrl: H1_URL } }]; });
    await expect(expiring.submitTrainingWithLoadBalancing({ job: {}, bundle: {} } as any)).rejects.toMatchObject({
      name: 'TrainingError', code: 'REGION_HOST_LIST_UNAVAILABLE', detail: expect.objectContaining({ consumed: false, reason: 'EXPIRED', job: 'training', retryable: true }),
    });
    expect(expiring.submitTraining).not.toHaveBeenCalled();
  });
  test('training load balancing: an error from the region check that is not a region refusal is not relabelled', async () => {
    const m = sm(await listing(ONE));
    m.getRegionPolicy = () => ({ assertOpen: () => { throw new TypeError('a bug'); } });
    const tr: any = Object.create(TrainingManager.prototype);
    tr.sessionManager = m;
    tr.hostSelectionService = { getRankedHostsForModel: vi.fn() };
    tr.validateAgainstBundle = () => {};
    await expect(tr.submitTrainingWithLoadBalancing({ job: {}, bundle: {} } as any)).rejects.toBeInstanceOf(TypeError);
  });
  test('the existing refusal keeps its own code through the same relays', async () => {
    const m = sm(await listing(ONE));
    m.assertConfidentialHost = vi.fn();
    const tm: any = new TranscodeManager(m, {} as any, 84532 as any);
    await expect(tm.isTranscodingAvailable(H2_URL)).rejects.toMatchObject({ name: 'TranscodeError', code: 'REGION_HOST_NOT_ALLOWED' });
    const tr: any = Object.create(TrainingManager.prototype);
    tr.sessionManager = m;
    await expect(tr.submitTraining({ hostAddress: H2, endpoint: H2_URL } as any)).rejects.toMatchObject({ name: 'TrainingError', code: 'REGION_HOST_NOT_ALLOWED', detail: expect.objectContaining({ consumed: false, retryable: false }) });
  });
});

describe('host discovery in a region (H11): no list is an error with its cause, never "no hosts"', () => {
  const M1 = '0x' + 'a1'.repeat(32);
  const info = (address: string, models: string[], apiUrl: string) => [address, 1000n, true, '', apiUrl, models, 3000n, 2000n];
  let hm: any;
  let reg: any;
  beforeEach(() => {
    hm = new HostManager(ethers.Wallet.createRandom(), ethers.getAddress('0x' + '2'.repeat(40)), { isValidModelId: () => true } as any, ethers.getAddress('0x' + '3'.repeat(40)));
    reg = {
      getAllActiveNodes: vi.fn(async () => [H1, H2]),
      getNodeFullInfo: vi.fn(async (a: string) => info(a, [M1], a === H1 ? H1_URL : H2_URL)),
      getHostModelPrices: vi.fn(async () => [[M1], [10n]]),
      getNodesForModel: vi.fn(async () => [H1, H2]),
      getModelPricing: vi.fn(async () => 10n),
    };
    Object.assign(hm, { nodeRegistry: reg, nodeRegistryRead: reg, initialized: true, contractManager: { getContractAddress: async () => undefined } });
  });
  test('findHostsForModels and findHostsForModel with inRegion: REGION_HOST_LIST_UNAVAILABLE, not DISCOVERY_ERROR, before any read', async () => {
    hm.setRegionPolicy(await neverLoaded());
    await expect(hm.findHostsForModels([M1], { inRegion: true })).rejects.toMatchObject({ ...UNAVAILABLE, details: expect.objectContaining({ job: 'discovery', reason: 'NOT_LOADED' }) });
    await expect(hm.findHostsForModel(M1, { inRegion: true })).rejects.toMatchObject({ ...UNAVAILABLE, details: expect.objectContaining({ job: 'discovery' }) });
    for (const read of Object.values(reg) as any[]) expect(read).not.toHaveBeenCalled();
  });
  test('without inRegion the registry is read as before, list or no list', async () => {
    hm.setRegionPolicy(await neverLoaded());
    expect((await hm.findHostsForModels([M1])).get(M1)!.map((h: any) => h.address)).toEqual([H1, H2]);
  });
  test('with a list held, inRegion keeps the listed hosts; an empty signed list gives none, without an error', async () => {
    hm.setRegionPolicy(await listing(ONE));
    expect((await hm.findHostsForModels([M1], { inRegion: true })).get(M1)!.map((h: any) => h.address)).toEqual([H1]);
    hm.setRegionPolicy(await listing());
    expect((await hm.findHostsForModels([M1], { inRegion: true })).get(M1)).toEqual([]);
  });
  test('what a consumer sees: getAvailableModelsWithHosts and getModelPriceRange reject with the new code, not "no models"', async () => {
    hm.setRegionPolicy(await neverLoaded());
    const mm: any = Object.create(ModelManager.prototype);
    mm.ensureInitialized = () => {};
    mm.hostManager = hm;
    mm.getAllApprovedModels = async () => [{ modelId: M1 }];
    await expect(mm.getAvailableModelsWithHosts()).rejects.toMatchObject({ ...UNAVAILABLE, details: expect.objectContaining({ retryable: true }) });
    await expect(mm.getModelPriceRange(M1)).rejects.toMatchObject(UNAVAILABLE);
    hm.setRegionPolicy(await listing(ONE));
    expect((await mm.getAvailableModelsWithHosts()).map((r: any) => r.hostCount)).toEqual([1]);
  });
  test('the HostManager probes relay the new code', async () => {
    const probe: any = Object.create(HostManager.prototype);
    probe.publicKeyCache = new Map();
    probe.getHostInfo = vi.fn(async () => ({ apiUrl: H1_URL, metadata: {} }));
    probe.setRegionPolicy(await neverLoaded());
    await expect(probe.getHostPublicKey(H1)).rejects.toMatchObject(UNAVAILABLE);
    await expect(probe.getImageGenerationCapabilities(H1, H1_URL)).rejects.toMatchObject(UNAVAILABLE);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
