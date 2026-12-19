// CK1 review round 1: one failing test per confirmed finding, written before the fixes (EXECUTION, "Review round 1").
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomBytes } from 'crypto';
import { Wallet } from 'ethers';
import { FakeCardService } from './fake-card-service';
import { CardService } from '../../src/card/card-service';
import { CardOpener, OpenerDeps } from '../../src/card/card-open';
import { RefusalMemory, Breaker, OpenLimiter, sizeHold } from '../../src/card/card-refusals';
import { CardSessionAdapter, CardSessions } from '../../src/card/card-sessions';
import { CardStateFile, EndReporter, JOB_MAX_AGE_MS } from '../../src/card/state-file';
import { SessionPool } from '../../src/core/SessionPool';
import { runConnect } from '../../src/card/connect';
import { makeLocalOnly, hostName, allowedHostnames } from '../../src/card/local-only';
import { newCardKey, writeSecretFile, cardKeyHash, shortId } from '../../src/card/secrets';

const key = newCardKey();
const MODEL = 'Org/Model-GGUF:model.gguf';
const MODEL_ID = '0x' + randomBytes(32).toString('hex');
const hostA = Wallet.createRandom().address;
const auth = { scheme: 'fc1-session-auth-v1', signature: '0xsig', clientAddress: '0xclient' };
const headroomBody = (o: Record<string, string> = {}) => ({ body: { availableMicro: '10000000', heldMicro: '0', spentInWindowMicro: '0', dailyCapMicro: '20000000', sessionCapMicro: '5000000', ...o } });
const opened = (job = '901') => ({ body: { sessionId: job, jobId: job, authorisation: auth } });
const wrappedDenied = () => Object.assign(new Error('Failed to send prompt via WebSocket: denied'), {
  code: 'WS_PROMPT_ERROR',
  details: { originalError: Object.assign(new Error('client is not authorised; authorised client is <none: no authorisation was posted for this job>'), { code: 'SESSION_INIT_ERROR', details: { nodeCode: 'SESSION_AUTH_DENIED' } }) },
});

function sdkDouble() {
  const sm = {
    sendPromptStreaming: vi.fn(async () => 'reply'),
    sendMessagesStreaming: vi.fn(async () => ({ rawText: 'x', finishReason: 'stop' })),
    endSession: vi.fn(async () => {}),
    postSessionAuth: vi.fn(async () => ({ delivered: true })),
    onSessionSettled: vi.fn(() => () => {}),
  };
  return { sm, sdk: { getSessionManager: () => sm, getWsClientAddress: () => '0xclient' } as any };
}

describe('round 1 / R1: the forgotten grant, as the SDK really reports it', () => {
  it('WS_PROMPT_ERROR wrapping SESSION_INIT_ERROR/SESSION_AUTH_DENIED: re-posted once, the turn again (prompt and messages)', async () => {
    const d = sdkDouble();
    const a = new CardSessionAdapter(d.sdk, { apiUrl: 'https://h', authorisation: auth, onTurnCompleted: () => {} });
    d.sm.sendPromptStreaming.mockRejectedValueOnce(wrappedDenied()).mockResolvedValueOnce('after');
    expect((await a.sendPrompt(9n, 'p')).response).toBe('after');
    d.sm.sendMessagesStreaming.mockRejectedValueOnce(wrappedDenied());
    await a.sendMessages(9n, { messages: [] } as any, {});
    expect(d.sm.postSessionAuth).toHaveBeenCalledTimes(2);
  });
  it('a re-post that never answers fails the turn within its bound (a host failure)', async () => {
    vi.useFakeTimers();
    try {
      const d = sdkDouble();
      const a = new CardSessionAdapter(d.sdk, { apiUrl: 'https://h', authorisation: auth, onTurnCompleted: () => {} });
      d.sm.sendPromptStreaming.mockRejectedValue(wrappedDenied());
      d.sm.postSessionAuth.mockImplementation(() => new Promise(() => {}));
      const p = a.sendPrompt(9n, 'p').then(() => 'ok', (e) => e);
      await vi.advanceTimersByTimeAsync(20_001);
      expect(await p).toBeInstanceOf(Error);
      expect(a.hostFailure).toBeDefined();
    } finally { vi.useRealTimers(); }
  });
});

describe('round 1 / R2: a session the host refused after it served turns is reported, and counted', () => {
  it('denied again after the re-post, with turns: session/end, not removed as closed, one count', async () => {
    const d = sdkDouble();
    const breaker = new Breaker(() => 0);
    const reporter = { report: vi.fn(async () => 'gone') };
    const state = { removeJob: vi.fn() };
    const sessions = new CardSessions({
      opener: { open: vi.fn(async () => ({ sdk: d.sdk, sessionId: 9n, jobId: 9n, host: '0xh', apiUrl: 'https://h', authorisation: auth, depositMicro: 2_000_000n, openedAt: 0 })) } as any,
      reporter: reporter as any, state: state as any, breaker, chainId: 84532, now: () => 0, log: vi.fn(),
    });
    const o = await sessions.open('m', 10_000_000n);
    await o.adapter.sendPrompt(9n, 'first turn');
    d.sm.sendPromptStreaming.mockRejectedValue(wrappedDenied());
    await expect(o.adapter.sendPrompt(9n, 'second')).rejects.toBeDefined();
    await sessions.retire(o.adapter, o.session);
    expect(reporter.report).toHaveBeenCalledWith(9n);
    expect(state.removeJob).not.toHaveBeenCalled();
    breaker.count('another');
    expect(breaker.check()?.code).toBe('CARD_STOPPED');
  });
  it('any host failure after turns is reported too (the close may have gone nowhere)', async () => {
    const d = sdkDouble();
    const reporter = { report: vi.fn(async () => 'gone') };
    const sessions = new CardSessions({
      opener: { open: vi.fn(async () => ({ sdk: d.sdk, sessionId: 9n, jobId: 9n, host: '0xh', apiUrl: 'https://h', authorisation: auth, depositMicro: 2_000_000n, openedAt: 0 })) } as any,
      reporter: reporter as any, state: { removeJob: vi.fn() } as any, breaker: new Breaker(() => 0), chainId: 84532, now: () => 0, log: vi.fn(),
    });
    const o = await sessions.open('m', 10_000_000n);
    await o.adapter.sendPrompt(9n, 'ok');
    d.sm.sendPromptStreaming.mockRejectedValue(Object.assign(new Error('gone'), { code: 'WS_CLOSED' }));
    await expect(o.adapter.sendPrompt(9n, 'p')).rejects.toBeDefined();
    await sessions.retire(o.adapter, o.session);
    expect(reporter.report).toHaveBeenCalledWith(9n);
  });
});

describe('round 1 / R3: an open whose outcome is unknown is never forgotten', () => {
  let fake: FakeCardService;
  let clock: number;
  let order: string[];
  let deps: OpenerDeps;
  let state: { addJob: any; addPendingKey: any; removePendingKey: any };
  beforeEach(async () => {
    fake = new FakeCardService();
    await fake.start();
    clock = 10_000_000; order = [];
    fake.on('GET', '/headroom', headroomBody());
    fake.on('POST', '/session', () => { order.push('open'); return opened(); });
    state = {
      addJob: vi.fn(() => { order.push('addJob'); }),
      addPendingKey: vi.fn(() => { order.push('addPendingKey'); }),
      removePendingKey: vi.fn(() => { order.push('removePendingKey'); }),
      hold: vi.fn(), release: vi.fn(),
    } as any;
    const now = () => clock;
    const sleep = async (ms: number) => { clock += ms; };
    let n = 0;
    deps = {
      service: new CardService({ baseUrl: fake.url, readTimeoutMs: 300, openTimeoutMs: 300 }),
      cardKey: () => key, depositMicro: 2_000_000n, chainId: 84532, namedHost: hostA, creditsUrl: 'https://buy.example',
      makeSdk: async () => ({ getWsClientAddress: () => '0xclient', getSessionManager: () => ({ registerDelegatedSession: vi.fn(async () => {}) }) }) as any,
      registry: { hostInfo: async (a: string) => ({ address: a, apiUrl: 'https://h.example', isActive: true, metadata: {} }), hostsForModel: async () => [], toolCalling: async () => 'unknown' },
      isPublic: () => true, health: async () => true, modelIdOf: async () => MODEL_ID,
      limiter: new OpenLimiter(now, sleep), refusals: new RefusalMemory(now), breaker: new Breaker(now),
      state: state as any, reportEnd: vi.fn(async () => {}), followUp: vi.fn(), log: vi.fn(),
      now, sleep, random: () => 0.5, uuid: () => `idem-${++n}`,
    };
  });
  afterEach(async () => { await fake.stop(); });
  const refusal = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e as any; } throw new Error('expected a refusal'); };

  it('the key is in the state file before the first POST; removed only after the job is recorded', async () => {
    await new CardOpener(deps).open(MODEL, { remainingBudgetMicro: 100_000_000n });
    expect(order).toEqual(['addPendingKey', 'open', 'addJob', 'removePendingKey']);
    expect(state.addPendingKey).toHaveBeenCalledWith('idem-1', expect.any(Number));
  });
  it('a definitive refusal removes the key and starts no follow-up', async () => {
    fake.on('POST', '/session', { status: 403, body: { reason: 'DAILY_CAP_EXCEEDED' } });
    await refusal(new CardOpener(deps).open(MODEL, { remainingBudgetMicro: 100_000_000n }));
    expect(state.removePendingKey).toHaveBeenCalledWith('idem-1');
    expect(deps.followUp).not.toHaveBeenCalled();
  });
  it('the opens limit full in the middle of the window: 503 uncertain and the follow-up (never a 429 that forgets it)', async () => {
    fake.on('POST', '/session', { status: 502, body: { error: 'chain_pending' }, headers: { 'retry-after': '1' } });
    // the other three places taken by other opens, freeing only after the window
    for (let i = 0; i < 2; i++) await deps.limiter.slot(clock + 60_000);
    const limiterSlot = deps.limiter.slot.bind(deps.limiter);
    let calls = 0;
    deps.limiter.slot = async (deadline: number) => { calls += 1; if (calls >= 2) throw Object.assign(new Error('full'), { code: 'CARD_OPENS_RATE' }); return limiterSlot(deadline); };
    const e = await refusal(new CardOpener(deps).open(MODEL, { remainingBudgetMicro: 100_000_000n }));
    expect(e.code).toBe('CARD_OPEN_UNCERTAIN');
    expect(deps.followUp).toHaveBeenCalledWith('idem-1');
    expect(state.removePendingKey).not.toHaveBeenCalled();
  });
  it('a 503 after an uncertain answer: 503 uncertain and the follow-up', async () => {
    fake.on('POST', '/session', { status: 502, body: { error: 'chain_pending' } }, { status: 503, body: { error: 'vault_stuck' } });
    const e = await refusal(new CardOpener(deps).open(MODEL, { remainingBudgetMicro: 100_000_000n }));
    expect(e.code).toBe('CARD_OPEN_UNCERTAIN');
    expect(deps.followUp).toHaveBeenCalledWith('idem-1');
  });
  it('giving up is remembered 15 s: OpenCode\'s retry opens nothing new under a new key', async () => {
    fake.on('POST', '/session', { status: 502, body: { error: 'chain_pending' }, headers: { 'retry-after': '30' } });
    const op = new CardOpener(deps);
    expect((await refusal(op.open(MODEL, { remainingBudgetMicro: 100_000_000n }))).code).toBe('CARD_OPEN_UNCERTAIN');
    const posts = fake.callsTo('POST', '/session').length;
    clock += 10_000;
    expect((await refusal(op.open(MODEL, { remainingBudgetMicro: 100_000_000n }))).code).toBe('CARD_OPEN_UNCERTAIN');
    expect(fake.callsTo('POST', '/session')).toHaveLength(posts);
  });
  it('a retry POST is bounded by what is left of the window', async () => {
    const real = deps.service as CardService;
    const bounds: Array<number | undefined> = [];
    deps.service = { headroom: (k: string) => real.headroom(k), hosts: () => real.hosts(), openSession: (k: string, b: string, t?: number) => { bounds.push(t); return real.openSession(k, b, t); } } as any;
    fake.on('POST', '/session', ...Array.from({ length: 3 }, () => ({ status: 502, body: { error: 'chain_pending' }, headers: { 'retry-after': '80' } })), opened());
    await new CardOpener(deps).open(MODEL, { remainingBudgetMicro: 100_000_000n }).catch(() => undefined);
    expect(bounds[0]).toBeUndefined();   // the first: the 180 s bound
    expect(bounds[2]).toBeLessThanOrEqual(180_000 - 160_000);   // 160 s of the window gone: at most 20 s left
  });
  it('a state write that throws after the 200: the job is reported to session/end', async () => {
    state.addJob.mockImplementation(() => { throw new Error('EROFS'); });
    const e = await refusal(new CardOpener(deps).open(MODEL, { remainingBudgetMicro: 100_000_000n }));
    expect(e.code).toBe('CARD_SESSION_SETUP_FAILED');
    expect(deps.reportEnd).toHaveBeenCalledWith(901n);
  });
  it('a long reason word from the service is cut to 64 characters', async () => {
    fake.on('POST', '/session', { status: 403, body: { reason: 'X'.repeat(500) } });
    const e = await refusal(new CardOpener(deps).open(MODEL, { remainingBudgetMicro: 100_000_000n }));
    expect(e.message.length).toBeLessThan(140);
  });
});

describe('round 1 / R4: the state file', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ck1-r1-state-')); });
  it('an unwritable location is refused at load, before any money moves', () => {
    writeFileSync(join(dir, 'afile'), 'x');
    expect(() => new CardStateFile(join(dir, 'afile', 'card-sessions.json')).load()).toThrow();
  });
  it('after load a failed write is logged, never thrown, and the record kept in memory', () => {
    const log = vi.fn();
    const s = new CardStateFile(join(dir, 'sub', 'card-sessions.json'), log);
    s.load();
    writeFileSync(join(dir, 'sub', 'card-sessions.json.tmpblock'), '');
    (s as any).path = join(dir, 'nofolder', 'x', 'card-sessions.json');   // the folder vanished
    writeFileSync(join(dir, 'nofolder'), 'a file where a folder was');
    expect(() => s.addJob(5n, 1)).not.toThrow();
    expect(s.jobs()).toEqual([{ jobId: 5n, openedAt: 1 }]);
    expect(log).toHaveBeenCalled();
  });

  describe('start-up with pending keys', () => {
    let fake: FakeCardService;
    let state: CardStateFile;
    let reporter: EndReporter;
    let clock: number;
    beforeEach(async () => {
      fake = new FakeCardService();
      await fake.start();
      state = new CardStateFile(join(dir, 'state.json'));
      state.load();
      clock = 100 * 3600_000;
      reporter = new EndReporter({ service: new CardService({ baseUrl: fake.url, readTimeoutMs: 300 }), cardKey: () => key, state, now: () => clock, sleep: async () => {}, log: vi.fn() });
    });
    afterEach(async () => { await fake.stop(); });
    it('the service down: the key is KEPT', async () => {
      state.addPendingKey('k1', clock - 1000);
      fake.on('GET', '/session-key/*', { hang: true });
      await reporter.startUp(reporter.snapshot());
      expect(state.pendingKeys().map((k) => k.idempotencyKey)).toEqual(['k1']);
    });
    it('still pending at the next start: kept until four hours, then dropped', async () => {
      state.addPendingKey('k1', clock - 1000);
      state.addPendingKey('old', clock - JOB_MAX_AGE_MS);
      fake.on('GET', '/session-key/*', { body: { state: 'pending' } });
      await reporter.startUp(reporter.snapshot());
      expect(state.pendingKeys().map((k) => k.idempotencyKey)).toEqual(['k1']);
    });
    it('none: forgotten; done: the job recorded and reported, then the key removed', async () => {
      state.addPendingKey('k-none', clock - 1000);
      state.addPendingKey('k-done', clock - 1000);
      fake.on('GET', '/session-key/*', (r) => (r.path.endsWith('k-done') ? { body: { state: 'done', jobId: '61' } } : { body: { state: 'none' } }));
      fake.on('POST', '/session/end', { body: { status: 'ending' } });
      await reporter.startUp(reporter.snapshot());
      expect(state.pendingKeys()).toEqual([]);
      expect(fake.callsTo('POST', '/session/end').map((r) => JSON.parse(r.rawBody).jobId)).toEqual(['61']);
    });
    it('a job that could not be reported (401) is asked again after the computer is connected again', async () => {
      state.addJob(70n, clock);
      fake.on('POST', '/session/end', { status: 401, body: {} });
      expect(await reporter.report(70n)).toBe('unreportable');
      fake.on('POST', '/session/end', { body: { status: 'ending' } });
      reporter.reconnected();
      await reporter.retryKept();
      expect(state.jobs()).toEqual([]);
    });
  });
});

describe('round 1 / R5: the term that limited the hold decides the answer', () => {
  it('a little available but the day used up: the day\'s limit (429), not "buy credits"', () => {
    const h = { availableMicro: 300_000n, heldMicro: 0n, spentInWindowMicro: 20_000_000n, dailyCapMicro: 20_000_000n, sessionCapMicro: 5_000_000n };
    expect(sizeHold(h, 2_000_000n)).toEqual({ code: 'CARD_DAILY_CAP' });
  });
  it('a session cap smaller than a small balance: the cap', () => {
    const h = { availableMicro: 400_000n, heldMicro: 0n, spentInWindowMicro: 0n, dailyCapMicro: 20_000_000n, sessionCapMicro: 100_000n };
    expect(sizeHold(h, 2_000_000n)).toEqual({ code: 'CARD_SESSION_CAP_LOW' });
  });
  it('a tie goes to what is available', () => {
    const h = { availableMicro: 100n, heldMicro: 0n, spentInWindowMicro: 0n, dailyCapMicro: 100n, sessionCapMicro: 5_000_000n };
    expect(sizeHold(h, 2_000_000n)).toEqual({ code: 'CARD_NO_CREDITS' });
  });
});

describe('round 1 / R6-R7: the pool under concurrent opens', () => {
  let pending: Array<() => void>;
  let remaining: bigint[];
  let opens: number;
  function card() {
    return {
      open: vi.fn(async (model: string, rem: bigint) => {
        remaining.push(rem); opens += 1;
        const n = opens;
        await new Promise<void>((r) => pending.push(r));
        return { adapter: { n } as any, session: { sessionId: BigInt(n), jobId: BigInt(n), model, chainId: 84532 }, depositUsdc: 2 };
      }),
      retire: vi.fn(async () => {}), isSettled: () => false, openedAt: () => 0, onSettled: () => {}, now: () => 0, idleMs: 1e9, maxAgeMs: 1e12,
    };
  }
  beforeEach(() => { pending = []; remaining = []; opens = 0; });
  const pool = (c: any, max = '6', sessions = 4) => new SessionPool({ sdk: {} as any, chainId: 84532, models: {}, maxConcurrentSessions: sessions, budget: { maxDepositPerSubTask: '2', maxTotalDeposit: max, maxSubTasks: 1000 }, card: c });

  it('R6: concurrent opens see the deposits of the opens before them as already held', async () => {
    const c = card();
    const p = pool(c);
    // four models at once (one model's opens are one at a time since review round 2)
    const all = [p.acquire('m1', {} as any), p.acquire('m2', {} as any), p.acquire('m3', {} as any), p.acquire('m4', {} as any)];
    await vi.waitFor(() => expect(remaining).toHaveLength(4));
    expect(remaining).toEqual([6_000_000n, 4_000_000n, 2_000_000n, 0n]);
    for (const r of pending) r();
    await Promise.all(all);
    expect(p.getTotalDeposit()).toBe(8);   // the opener refuses the fourth in real use; here it is the double
  });
  it('R6: a failed open gives its reservation back', async () => {
    const c = card();
    c.open.mockRejectedValueOnce(new Error('no'));
    const p = pool(c);
    await expect(p.acquire('m', {} as any)).rejects.toThrow();
    const a = p.acquire('m', {} as any);
    await vi.waitFor(() => expect(remaining).toHaveLength(1));   // the failed open was the double's rejection: not recorded
    expect(remaining[0]).toBe(6_000_000n);
    expect(p.getTotalDeposit()).toBe(2);   // only this open's reservation
    pending[0]();
    await a;
  });
  it('R7: prepare joins an open already in flight for the model', async () => {
    const c = card();
    const p = pool(c);
    const a = p.acquire('m', {} as any);
    await vi.waitFor(() => expect(opens).toBe(1));
    const prep = p.prepare('m', {} as any);
    await new Promise((r) => setTimeout(r, 20));
    expect(opens).toBe(1);
    pending[0]();
    const got = await a;
    await p.release(got.adapter, got.session);
    await prep;
    expect(opens).toBe(1);
  });
});

describe('round 1 / R8: connect', () => {
  let fake: FakeCardService;
  let keyPath: string;
  let out: string[];
  beforeEach(async () => {
    fake = new FakeCardService();
    await fake.start();
    keyPath = join(mkdtempSync(join(tmpdir(), 'ck1-r1-connect-')), '.fabstir', 'card.key');
    out = [];
  });
  afterEach(async () => { await fake.stop(); });
  const deps = (extra: Record<string, unknown> = {}) => ({
    service: new CardService({ baseUrl: fake.url, readTimeoutMs: 300 }), keyPath, platform: 'linux' as NodeJS.Platform,
    out: (l: string) => out.push(l), err: (l: string) => out.push(l), sleep: async () => {}, now: () => 0, ...extra,
  });
  it('an approved computer exits 0 with its account even while connecting is paused', async () => {
    const k = newCardKey();
    writeSecretFile(keyPath, k);
    fake.on('GET', '/connect/info', { body: { enabled: true, paused: true } });
    fake.on('GET', '/connect/status', { body: { state: 'approved', keyId: shortId(cardKeyHash(k)), account: 'acct-ok' } });
    expect(await runConnect(deps())).toBe(0);
    expect(out.join('\n')).toContain('acct-ok');
  });
  it('the name is kept with a kept key: a rerun before approval shows the same name', async () => {
    fake.on('GET', '/connect/info', { body: { enabled: true, paused: false } });
    fake.on('POST', '/connect/start', (r) => ({ body: { userCode: 'CODE', keyId: JSON.parse(r.rawBody).keyHash.slice(0, 12), verifyUrl: 'https://p', expiresIn: 600, interval: 5 } }));
    fake.on('GET', '/connect/status', { body: { state: 'pending' } });
    let t = 0;
    const clocked = { now: () => t, sleep: async (ms: number) => { t += ms; } };
    await runConnect(deps({ ...clocked, randomLetters: () => 'AAAA' }));
    t = 0;
    await runConnect(deps({ ...clocked, randomLetters: () => 'BBBB' }));
    const labels = fake.callsTo('POST', '/connect/start').map((r) => JSON.parse(r.rawBody).label);
    expect(new Set(labels)).toEqual(new Set(['Linux AAAA']));
  });
  it('a chosen name keeps exactly the payment service\'s set (UI dev, 18 Dec: ASCII letters, digits, space . _ -), so the terminal and the approval page show the same text', async () => {
    const { deviceLabel } = await import('../../src/card/connect');
    expect(deviceLabel('Büro-PC', 'linux')).toBe('Bro-PC');
    expect(deviceLabel('Jürgen\'s PC', 'linux')).toBe('Jrgens PC');
    expect(deviceLabel('Раbota PC', 'linux')).toBe('bota PC');   // Cyrillic letters that look Latin are dropped too
    expect(() => deviceLabel('Работа', 'linux')).toThrow(/FABSTIR_DEVICE_LABEL/);
  });
  it('a stored name from an earlier run is held to the same set', async () => {
    const { writeFileSync, mkdirSync } = await import('fs');
    const { dirname } = await import('path');
    const k = newCardKey();
    writeSecretFile(keyPath, k);
    mkdirSync(dirname(keyPath), { recursive: true });
    writeFileSync(`${keyPath}.label`, 'Büro-PC');
    fake.on('GET', '/connect/status', { body: { state: 'pending' } });
    fake.on('GET', '/connect/info', { body: { enabled: true, paused: false } });
    fake.on('POST', '/connect/start', (r) => ({ body: { userCode: 'CODE', keyId: JSON.parse(r.rawBody).keyHash.slice(0, 12), verifyUrl: 'https://p', expiresIn: 600, interval: 5 } }));
    let t = 0;
    await runConnect(deps({ now: () => t, sleep: async (ms: number) => { t += ms; } }));
    expect(JSON.parse(fake.callsTo('POST', '/connect/start')[0].rawBody).label).toBe('Bro-PC');
  });
});

describe('round 1 / R10: the local-only rule', () => {
  it('a refusal carries code CARD_LOCAL_ONLY, names the Host, and logs one line', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r: any = { status: vi.fn(() => r), json: vi.fn((b: any) => { r.body = b; }) };
      makeLocalOnly([])({ headers: { host: 'evil.example:3457' } }, r, vi.fn());
      expect(r.body.error.code).toBe('CARD_LOCAL_ONLY');
      expect(r.body.error.message).toContain('evil.example');
      expect(log).toHaveBeenCalledTimes(1);
    } finally { log.mockRestore(); }
  });
  it('[::1] followed by anything but a port is refused; a trailing dot is the same name', () => {
    expect(hostName('[::1]junk.example:1')).toBeUndefined();
    expect(hostName('[::1]:3457')).toBe('[::1]');
    expect(hostName('localhost.:3457')).toBe('localhost');
  });
  it('an allowed name that cannot be a Host name is reported, not dropped silently', () => {
    const dropped: string[] = [];
    expect(allowedHostnames('host.openshell.internal, ::1, ', (n) => dropped.push(n))).toEqual(['host.openshell.internal']);
    expect(dropped).toEqual(['::1']);
  });
});
