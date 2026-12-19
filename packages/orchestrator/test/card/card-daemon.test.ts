// CK1 D1, D3, D6, D10, D26, D27, D32 and invariant 2: starting the card daemon.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Wallet } from 'ethers';
import { FakeCardService } from './fake-card-service';
import { newCardKey, writeSecretFile, cardKeyHash, shortId } from '../../src/card/secrets';

const sdkConfigs: any[] = [];
const authCalls: any[] = [];
const paymentTouched = vi.fn();
const routerOpts: any[] = [];
const serverDeps: any[] = [];
vi.mock('@fabstir/sdk-core', () => ({
  FabstirSDKCore: vi.fn().mockImplementation((cfg: any) => {
    sdkConfigs.push(cfg);
    return {
      authenticate: vi.fn(async (...a: any[]) => { authCalls.push(a); }),
      authenticateAsDelegate: vi.fn(async () => { throw new Error('delegate sign-in in card mode'); }),
      getPaymentManager: vi.fn(() => { paymentTouched(); throw new Error('payment manager in card mode'); }),
      getModelManager: vi.fn(() => ({ setHostManager: vi.fn(), getModelId: vi.fn(async () => '0x' + 'ab'.repeat(32)) })),
      getClientManager: vi.fn(() => ({ getHostManager: vi.fn(() => ({})) })),
      getWsClientAddress: vi.fn(() => '0xclient'),
    };
  }),
  ChainRegistry: { getChain: vi.fn(() => ({ rpcUrl: 'https://rpc.example.com', contracts: { jobMarketplace: '0xm' } })) },
  ChainId: { BASE_SEPOLIA: 84532 },
  SDK_CAPABILITIES: { hostEndpointFromRegistry: true },
  hostAdmits: (m: any) => !m?.access || m.access.mode === 'public',
}));
vi.mock('../../src/core/ModelRouter', () => ({
  ModelRouter: vi.fn().mockImplementation((_s: any, _m: any, opts: any) => { routerOpts.push(opts); return { initialize: vi.fn(async () => {}), getAvailableModels: () => ['Org/M:m.gguf'] }; }),
}));
vi.mock('../../src/openai/OpenAIServer', () => ({
  OpenAIServer: vi.fn().mockImplementation((deps: any) => { serverDeps.push(deps); return { app: { get: vi.fn(), post: vi.fn(), use: vi.fn() }, start: vi.fn(async () => {}), stop: vi.fn(async () => {}) }; }),
}));

import { runCardDaemon, goodbye, cardRegistry, readStatus } from '../../src/card/card-daemon';

let fake: FakeCardService;
let home: string;
let env: Record<string, string>;
let out: string[];
let handles: any[];
let spies: Array<{ mockRestore(): void }>;
const key = newCardKey();
beforeEach(async () => {
  sdkConfigs.length = 0; authCalls.length = 0; routerOpts.length = 0; serverDeps.length = 0; paymentTouched.mockClear();
  fake = new FakeCardService();
  await fake.start();
  home = mkdtempSync(join(tmpdir(), 'ck1-daemon-'));
  writeSecretFile(join(home, '.fabstir', 'card.key'), key);
  env = {
    HOME: home, FABSTIR_CARD_SERVICE_URL: fake.url, FABSTIR_CREDITS_URL: 'https://buy.example/credits',
    FABSTIR_DEEP_MODEL: 'Org/M:m.gguf', FABSTIR_RPC_URL: 'https://rpc.example.com',
  };
  fake.on('GET', '/connect/status', { body: { state: 'approved', keyId: shortId(cardKeyHash(key)), account: 'acct-1' } });
  out = [];
  handles = [];
  spies = [
    vi.spyOn(console, 'log').mockImplementation((...a: any[]) => { out.push(a.join(' ')); }),
    vi.spyOn(console, 'error').mockImplementation((...a: any[]) => { out.push(a.join(' ')); }),
  ];
});
afterEach(async () => {
  for (const h of handles) await h.stop?.();
  await fake.stop();
  for (const sp of spies) sp.mockRestore();   // only the console spies: restoreAllMocks would reset the module mocks
});
const start = async (goal: string[] = []) => { const r = await runCardDaemon(goal, env as any, { signals: false }); if (typeof r !== 'number') handles.push(r); return r; };
const text = () => out.join('\n');

describe('CK1 D1: what card mode refuses at start', () => {
  for (const [name, extra, re] of [
    ['FABSTIR_PAYER', { FABSTIR_PAYER: Wallet.createRandom().address }, /FABSTIR_PAYER/],
    ['FABSTIR_PRIVATE_KEY', { FABSTIR_PRIVATE_KEY: Wallet.createRandom().privateKey }, /FABSTIR_PRIVATE_KEY/],
    ['FABSTIR_S5_SEED', { FABSTIR_S5_SEED: 'some words' }, /FABSTIR_S5_SEED/],
    ['no FABSTIR_CREDITS_URL', { FABSTIR_CREDITS_URL: '' }, /FABSTIR_CREDITS_URL/],
    ['a credits URL that is not a URL', { FABSTIR_CREDITS_URL: 'buy here' }, /FABSTIR_CREDITS_URL/],
    ['a deposit below 0.5', { FABSTIR_SESSION_DEPOSIT: '0.4' }, /FABSTIR_SESSION_DEPOSIT/],
    ['a deposit with 7 decimals', { FABSTIR_SESSION_DEPOSIT: '1.0000001' }, /FABSTIR_SESSION_DEPOSIT/],
    ['a total below one session per model', { FABSTIR_FAST_MODEL: 'Org/F:f.gguf', FABSTIR_MAX_TOTAL_DEPOSIT: '3' }, /FABSTIR_MAX_TOTAL_DEPOSIT/],
    ['an idle close out of range', { FABSTIR_IDLE_CLOSE_MIN: '0' }, /FABSTIR_IDLE_CLOSE_MIN/],
    ['a host that is not an address', { FABSTIR_HOST: 'nope' }, /FABSTIR_HOST/],
    ['no model', { FABSTIR_DEEP_MODEL: '' }, /FABSTIR_DEEP_MODEL/],
    ['a service URL that is not https', { FABSTIR_CARD_SERVICE_URL: 'http://fiat.example.net/v1/fiat' }, /https/],
  ] as const) {
    it(`${name}: exit 1 with the reason, nothing built`, async () => {
      Object.assign(env, extra);
      expect(await start()).toBe(1);
      expect(text()).toMatch(re);
      expect(sdkConfigs).toHaveLength(0);
    });
  }
  it('both payer settings: both named', async () => {
    Object.assign(env, { FABSTIR_PAYER: Wallet.createRandom().address, FABSTIR_PRIVATE_KEY: Wallet.createRandom().privateKey });
    expect(await start()).toBe(1);
    expect(text()).toMatch(/FABSTIR_PAYER.*FABSTIR_PRIVATE_KEY|FABSTIR_PRIVATE_KEY.*FABSTIR_PAYER/);
  });
  it('a goal: refused, never run', async () => {
    expect(await start(['write', 'a', 'web', 'app'])).toBe(1);
    expect(text()).toMatch(/goal/i);
    expect(sdkConfigs).toHaveLength(0);
  });
  it('delegate-only settings are named as ignored, never silently', async () => {
    Object.assign(env, { FABSTIR_PAYMENT_TOKEN: Wallet.createRandom().address, FABSTIR_GASLESS: '1' });
    expect(typeof (await start())).toBe('object');
    expect(text()).toMatch(/ignored.*FABSTIR_PAYMENT_TOKEN|FABSTIR_PAYMENT_TOKEN.*ignored/i);
    expect(text()).toMatch(/FABSTIR_GASLESS/);
  });
});

describe('CK1 D10: start states', () => {
  it('no key file: run connect, exit 1, nothing asked', async () => {
    env.FABSTIR_CARD_KEY_FILE = join(home, 'none.key');
    expect(await start()).toBe(1);
    expect(text()).toMatch(/run connect/);
    expect(fake.requests).toHaveLength(0);
  });
  for (const state of ['pending', 'expired', 'denied', 'removed']) {
    it(`status ${state}: not connected, exit 1`, async () => {
      fake.on('GET', '/connect/status', { body: { state } });
      expect(await start()).toBe(1);
      expect(text()).toMatch(/run connect/);
    });
  }
  it('status 401: not connected, exit 1', async () => {
    fake.on('GET', '/connect/status', { status: 401, body: {} });
    expect(await start()).toBe(1);
  });
  it('approved under another short id: exit 1', async () => {
    fake.on('GET', '/connect/status', { body: { state: 'approved', keyId: '000000000000', account: 'a' } });
    expect(await start()).toBe(1);
  });
  it('approved: serves, ready, with the account and the key id for the status route', async () => {
    const h: any = await start();
    expect(typeof h).toBe('object');
    expect(h.readiness()).toBeUndefined();
    expect(h.status()).toMatchObject({ ready: true, account: 'acct-1', keyId: shortId(cardKeyHash(key)) });
  });
  it('removed while running: disconnected (401); connected again: ready, with the new key read from the file', async () => {
    const h: any = await start();
    fake.on('GET', '/connect/status', { body: { state: 'removed' } });
    await h.recheck();
    expect(h.readiness()?.code).toBe('CARD_DISCONNECTED');
    const second = newCardKey();
    writeSecretFile(join(home, '.fabstir', 'card.key'), second);
    fake.on('GET', '/connect/status', { body: { state: 'approved', keyId: shortId(cardKeyHash(second)), account: 'acct-2' } });
    await h.recheck();
    expect(h.readiness()).toBeUndefined();
    expect(h.status()).toMatchObject({ account: 'acct-2', keyId: shortId(cardKeyHash(second)) });
  });
  it('the service unreachable: serves NOT ready (503 not-ready), and becomes ready when status answers', async () => {
    fake.on('GET', '/connect/status', { status: 503, body: {} }, { body: { state: 'approved', keyId: shortId(cardKeyHash(key)), account: 'acct-1' } });
    const h: any = await start();
    expect(h.readiness()?.code).toBe('CARD_NOT_READY');
    await h.recheck();
    expect(h.readiness()).toBeUndefined();
  });
});

describe('CK1 D3/D6: the identity, and no chain write', () => {
  it('an identity key is made once (0600) and every SDK signs in with it as a private key, given no seed, skipS5', async () => {
    const h: any = await start();
    const idPath = join(home, '.fabstir', 'identity.key');
    expect(existsSync(idPath)).toBe(true);
    const identity = readFileSync(idPath, 'utf8').trim();
    expect(identity).toMatch(/^0x[0-9a-f]{64}$/);
    await h.makeSdk();
    expect(authCalls.length).toBeGreaterThanOrEqual(2);
    for (const a of authCalls) expect(a).toEqual(['privatekey', { privateKey: identity }]);
    for (const c of sdkConfigs) { expect(c.s5Config).toBeUndefined(); expect(c.skipS5).toBe(true); }
    expect(paymentTouched).not.toHaveBeenCalled();
  });
  it('a storage region is passed on; the seed never', async () => {
    env.FABSTIR_STORAGE_REGION = 'uk';
    await start();
    expect(sdkConfigs[0]).toMatchObject({ storageRegion: 'uk' });
    expect(sdkConfigs[0].s5Config).toBeUndefined();
  });
  it('the identity key is the same after a restart', async () => {
    await start();
    const first = readFileSync(join(home, '.fabstir', 'identity.key'), 'utf8');
    await start();
    expect(readFileSync(join(home, '.fabstir', 'identity.key'), 'utf8')).toBe(first);
  });
  it('the router takes a named host as named (card: true)', async () => {
    env.FABSTIR_HOST = Wallet.createRandom().address;
    await start();
    expect(routerOpts[0]).toMatchObject({ host: env.FABSTIR_HOST, card: true });
  });
});

describe('CK1 D11/D29/D30/D32: the server it builds', () => {
  it('local-only first, the card gate (not the delegate gate), prepare, and the status route', async () => {
    env.FABSTIR_ALLOWED_HOSTNAMES = 'host.openshell.internal';
    await start();
    const d = serverDeps[0];
    expect(d.before).toHaveLength(1);
    expect(typeof d.cardGate).toBe('function');
    expect(d.gate).toBeUndefined();
    expect(typeof d.prepare).toBe('function');
  });
  it('the defaults: deposit 2, total deposit × sessions', async () => {
    const h: any = await start();
    expect(h.settings).toMatchObject({ depositMicro: 2_000_000n, maxTotalDeposit: '6', idleMs: 30 * 60_000 });
  });
});

describe('CK1 D27: earlier jobs reported at start', () => {
  it('an orphan job of an earlier run is reported to session/end', async () => {
    const { CardStateFile } = await import('../../src/card/state-file');
    const s = new CardStateFile(join(home, '.fabstir', 'card-sessions.json'));
    s.load();
    s.addJob(77n, Date.now() - 60_000);
    fake.on('POST', '/session/end', { body: { status: 'ending' } });
    await start();
    await vi.waitFor(() => expect(fake.callsTo('POST', '/session/end').map((r) => JSON.parse(r.rawBody).jobId)).toEqual(['77']));
  });
  it('a state file that is not ours: exit 1', async () => {
    writeSecretFile(join(home, '.fabstir', 'card-sessions.json'), '{bad');
    expect(await start()).toBe(1);
  });
});

describe('CK1 invariant 2: no secret in the output', () => {
  it('neither key nor the key hash is printed at start', async () => {
    await start();
    const identity = readFileSync(join(home, '.fabstir', 'identity.key'), 'utf8').trim();
    const t = text();
    expect(t).not.toContain(key.slice(4));
    expect(t).not.toContain(identity.slice(2));
    expect(t).not.toContain(cardKeyHash(key));
    expect(t).toContain(shortId(cardKeyHash(key)));   // the short id is shown
  });
});

describe('CK1 D26: the goodbye on SIGINT / SIGTERM', () => {
  it('closes every session and is bounded at five seconds', async () => {
    vi.useFakeTimers();
    try {
      const pool = { destroy: vi.fn(() => new Promise<void>(() => {})) };
      let done = false;
      const p = goodbye(pool as any).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      await p;
      expect(done).toBe(true);
      expect(pool.destroy).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it('returns as soon as the sessions are closed', async () => {
    const pool = { destroy: vi.fn(async () => {}) };
    await goodbye(pool as any);
    expect(pool.destroy).toHaveBeenCalled();
  });
});

describe('CK1 review round 1 (daemon)', () => {
  it('R9a: a 429 on the first status read (right after connect) is a slow-down: read again, ready at once', async () => {
    fake.on('GET', '/connect/status', { status: 429, body: { error: 'rate_limited' } }, { body: { state: 'approved', keyId: shortId(cardKeyHash(key)), account: 'acct-1' } });
    const h: any = await start();
    expect(h.readiness()).toBeUndefined();
    expect(text()).not.toMatch(/could not be reached/);
  });
  it('R9b: one session and two models: the default total admits one session per model', async () => {
    Object.assign(env, { FABSTIR_MAX_SESSIONS: '1', FABSTIR_FAST_MODEL: 'Org/F:f.gguf' });
    const h: any = await start();
    expect(typeof h).toBe('object');
    expect(h.settings.maxTotalDeposit).toBe('4');
  });
  it('R9c: reporting earlier jobs never holds up the start (a service that hangs on session/end)', async () => {
    const { CardStateFile } = await import('../../src/card/state-file');
    const st = new CardStateFile(join(home, '.fabstir', 'card-sessions.json'));
    st.load();
    st.addJob(78n, Date.now() - 60_000);
    fake.on('POST', '/session/end', { hang: true });
    const t0 = Date.now();
    expect(typeof (await start())).toBe('object');
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
  it('R9d: a state file location that cannot be written refuses the start', async () => {
    const { writeFileSync } = await import('fs');
    writeFileSync(join(home, 'blocker'), 'a file');
    env.FABSTIR_CARD_STATE_FILE = join(home, 'blocker', 'card-sessions.json');
    expect(await start()).toBe(1);
  });
  it('R9e: the status shape carries the version and, when not ready, the reason', async () => {
    fake.on('GET', '/connect/status', { status: 503, body: {} });
    const h: any = await start();
    const st = h.status();
    expect(st.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(st.ready).toBe(false);
    expect(st.reason).toMatch(/payment service/);
  });
  it('R9f: in a storage region, the host choice asks for the region\'s hosts', async () => {
    const hm = { findHostsForModel: vi.fn(async () => []), getHostInfo: vi.fn(), getToolCallingSupport: vi.fn() };
    await cardRegistry(hm, 'uk').hostsForModel('0xid');
    expect(hm.findHostsForModel).toHaveBeenCalledWith('0xid', { inRegion: true });
    await cardRegistry(hm, undefined).hostsForModel('0xid');
    expect(hm.findHostsForModel).toHaveBeenLastCalledWith('0xid', {});
  });
  it('R9g: removed while it never was approved: 401 disconnected, not 503 not-ready', async () => {
    fake.on('GET', '/connect/status', { status: 503, body: {} }, { body: { state: 'removed' } });
    const h: any = await start();
    await h.recheck();
    expect(h.readiness()?.code).toBe('CARD_DISCONNECTED');
  });
});

describe('CK1 review round 2 (daemon)', () => {
  it('MINOR d: a 429\'s Retry-After at start is capped at 10 s (start-up waits on it)', async () => {
    const { CardServiceError } = await import('../../src/card/card-service');
    const waits: number[] = [];
    let n = 0;
    const service = { connectStatus: async () => { n += 1; if (n === 1) throw new CardServiceError('answer', '429', 429, 'rate_limited', undefined, 3_600_000); return { state: 'approved' as const, keyId: shortId(cardKeyHash(key)), account: 'a' }; } };
    expect((await readStatus(service as any, key, async (ms) => { waits.push(ms); })).kind).toBe('approved');
    expect(waits).toEqual([10_000]);
  });
});
