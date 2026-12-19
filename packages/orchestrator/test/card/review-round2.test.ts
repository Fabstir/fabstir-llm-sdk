// CK1 review round 2: one failing test per confirmed finding, written before the fixes.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'http';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomBytes } from 'crypto';
import { Wallet } from 'ethers';
import { FakeCardService } from './fake-card-service';
import { OpenAIServer } from '../../src/openai/OpenAIServer';
import { SessionPool } from '../../src/core/SessionPool';
import { makeCardGate } from '../../src/card/card-gate';
import { CardService } from '../../src/card/card-service';
import { CardOpener, OpenerDeps } from '../../src/card/card-open';
import { RefusalMemory, Breaker, OpenLimiter, cardError } from '../../src/card/card-refusals';
import { CardSessionAdapter } from '../../src/card/card-sessions';
import { CardStateFile, EndReporter } from '../../src/card/state-file';
import { newCardKey } from '../../src/card/secrets';

const key = newCardKey();

// ---------------------------------------------------------------- M1: one open per model at a time
const servers: OpenAIServer[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await s.stop(); });
function post(port: number, body: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } }, (res) => {
      let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode!, text }));
    });
    r.on('error', reject); r.write(body); r.end();
  });
}
const chat = (stream: boolean) => JSON.stringify({ model: 'm', stream, messages: [{ role: 'user', content: stream ? 'do the task' : 'write a title' }] });
function cardDouble(delayMs = 150) {
  let n = 0;
  return {
    open: vi.fn(async (model: string) => {
      await new Promise((r) => setTimeout(r, delayMs));
      const id = BigInt(++n);
      const adapter: any = {
        toolCallingSupport: async () => 'unsupported',
        sendPrompt: async (_s: bigint, _p: string, _sys: unknown, onToken?: (t: string) => void) => { onToken?.('x'); return { response: 'x', tokensUsed: 1 }; },
      };
      return { adapter, session: { sessionId: id, jobId: id, model, chainId: 84532 }, depositUsdc: 2 };
    }),
    retire: vi.fn(async () => {}), isSettled: () => false, openedAt: () => 0, onSettled: () => {}, now: () => 0, idleMs: 1e9, maxAgeMs: 1e12,
  } as any;
}
async function titleRace() {
  const card = cardDouble();
  const pool = new SessionPool({ sdk: {} as any, chainId: 84532, models: {}, maxConcurrentSessions: 3, budget: { maxDepositPerSubTask: '2', maxTotalDeposit: '6', maxSubTasks: 1000 }, card });
  let read: Promise<undefined> | undefined;
  const gate = makeCardGate({
    readiness: () => undefined, hasOpenSession: (m) => pool.hasSessionFor(m), resolve: (r) => (typeof r === 'string' ? r : 'm'),
    check: () => (read ??= new Promise<undefined>((r) => setTimeout(() => { read = undefined; r(undefined); }, 30))),
  });
  const server = new OpenAIServer({ pool, modelRouter: { getAvailableModels: () => ['m'] } as any, cardGate: gate,
    prepare: (m) => pool.prepare(m, { chainId: 84532, depositAmount: '2' }), config: { chainId: 84532, depositAmount: '2', defaultModel: 'm', imageModel: 'm' } as any });
  await server.start(0); servers.push(server);
  return { card, pool, port: (server as any).server.address().port as number };
}

describe('round 2 / M1: OpenCode\'s first prompt (a title and the streamed chat) opens ONE session', () => {
  for (const [label, firstStream, gapMs] of [['title first, chat at once', false, 0], ['title first, chat 5 ms after', false, 5], ['chat first, title 5 ms after', true, 5]] as const) {
    it(label, async () => {
      const { card, port } = await titleRace();
      const a = post(port, chat(firstStream));
      if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
      const b = post(port, chat(!firstStream));
      const [ra, rb] = await Promise.all([a, b]);
      expect([ra.status, rb.status]).toEqual([200, 200]);
      expect(card.open).toHaveBeenCalledTimes(1);
      expect(card.retire).not.toHaveBeenCalled();
    });
  }
  it('a plain acquire waits for the open in flight for its model, then takes the cached session', async () => {
    const card = cardDouble(50);
    const pool = new SessionPool({ sdk: {} as any, chainId: 84532, models: {}, maxConcurrentSessions: 3, budget: { maxDepositPerSubTask: '2', maxTotalDeposit: '6', maxSubTasks: 1000 }, card });
    const prep = pool.prepare('m', {} as any);
    const got = pool.acquire('m', {} as any);
    await prep;
    await got;
    expect(card.open).toHaveBeenCalledTimes(1);
  });
  it('MINOR a: prepare that joined an open which failed answers with the refusal (its own status), not a 200 stream', async () => {
    const card = cardDouble(30);
    card.open.mockImplementationOnce(async () => { await new Promise((r) => setTimeout(r, 30)); throw cardError('CARD_NO_CREDITS'); })
      .mockImplementationOnce(async () => { throw cardError('CARD_NO_CREDITS'); });
    const pool = new SessionPool({ sdk: {} as any, chainId: 84532, models: {}, maxConcurrentSessions: 3, budget: { maxDepositPerSubTask: '2', maxTotalDeposit: '6', maxSubTasks: 1000 }, card });
    const a = pool.acquire('m', {} as any).catch((e) => e);
    await new Promise((r) => setTimeout(r, 5));
    await expect(pool.prepare('m', {} as any)).rejects.toMatchObject({ code: 'CARD_NO_CREDITS' });
    await a;
  });
  it('MINOR e: a cached session past 3 h 45 min is not offered as live', async () => {
    let now = 0;
    const card = cardDouble(0);
    card.now = () => now;
    card.maxAgeMs = 1000;
    const pool = new SessionPool({ sdk: {} as any, chainId: 84532, models: {}, maxConcurrentSessions: 3, budget: { maxDepositPerSubTask: '2', maxTotalDeposit: '6', maxSubTasks: 1000 }, card });
    const s = await pool.acquire('m', {} as any);
    await pool.release(s.adapter, s.session);
    expect(pool.hasSessionFor('m')).toBe(true);
    now = 1000;
    expect(pool.hasSessionFor('m')).toBe(false);
  });
});

// ---------------------------------------------------------------- M4: after an uncertain answer, nothing is definitive
describe('round 2 / M4: a refusal after an uncertain answer leaves the key to the follow-up', () => {
  let fake: FakeCardService;
  let deps: OpenerDeps;
  let state: any;
  let clock: number;
  beforeEach(async () => {
    fake = new FakeCardService();
    await fake.start();
    clock = 1e7;
    fake.on('GET', '/headroom', { body: { availableMicro: '10000000', heldMicro: '0', spentInWindowMicro: '0', dailyCapMicro: '20000000', sessionCapMicro: '5000000' } });
    state = { addJob: vi.fn(), addPendingKey: vi.fn(), removePendingKey: vi.fn(), hold: vi.fn(), release: vi.fn() };
    const now = () => clock;
    const sleep = async (ms: number) => { clock += ms; };
    let n = 0;
    deps = {
      service: new CardService({ baseUrl: fake.url, readTimeoutMs: 300, openTimeoutMs: 300 }), cardKey: () => key, depositMicro: 2_000_000n, chainId: 84532,
      namedHost: Wallet.createRandom().address, creditsUrl: 'https://buy.example',
      makeSdk: async () => ({ getWsClientAddress: () => '0xc', getSessionManager: () => ({ registerDelegatedSession: async () => {} }) }) as any,
      registry: { hostInfo: async (a: string) => ({ address: a, apiUrl: 'https://h', isActive: true, metadata: {} }), hostsForModel: async () => [], toolCalling: async () => 'unknown' },
      isPublic: () => true, health: async () => true, modelIdOf: async () => '0x' + randomBytes(32).toString('hex'),
      limiter: new OpenLimiter(now, sleep), refusals: new RefusalMemory(now), breaker: new Breaker(now), state, reportEnd: vi.fn(async () => {}),
      followUp: vi.fn(), log: vi.fn(), now, sleep, random: () => 0.5, uuid: () => `idem-${++n}`,
    };
  });
  afterEach(async () => { await fake.stop(); });
  for (const [name, second] of [
    ['paused', { status: 503, body: { error: 'agent_keys_paused' } }],
    ['401', { status: 401, body: {} }],
    ['a host refusal', { status: 403, body: { reason: 'HOST_PRIVATE' } }],
    ['422', { status: 422, body: { error: 'key_conflict' } }],
    ['a 403 refusal', { status: 403, body: { reason: 'DAILY_CAP_EXCEEDED' } }],
  ] as const) {
    it(`chain_pending then ${name}: the key is followed up, never removed`, async () => {
      fake.on('POST', '/session', { status: 502, body: { error: 'chain_pending' } }, second as any);
      await new CardOpener(deps).open('Org/M:m.gguf', { remainingBudgetMicro: 100_000_000n }).catch(() => undefined);
      expect(deps.followUp).toHaveBeenCalledWith('idem-1');
      expect(state.removePendingKey).not.toHaveBeenCalledWith('idem-1');
    });
  }
  it('the key an open holds is held while it is out, and released before the follow-up', async () => {
    const live: string[] = [];
    state.hold.mockImplementation((k: string) => live.push(k));
    state.release.mockImplementation((k: string) => { const i = live.indexOf(k); if (i >= 0) live.splice(i, 1); });
    let seenWhileOut: string[] = [];
    let seenAtFollowUp: string[] | undefined;
    fake.on('POST', '/session', () => { seenWhileOut = [...live]; return { status: 502, body: { error: 'chain_pending' }, headers: { 'retry-after': '200' } }; });
    (deps.followUp as any).mockImplementation(() => { seenAtFollowUp = [...live]; });
    await new CardOpener(deps).open('Org/M:m.gguf', { remainingBudgetMicro: 100_000_000n }).catch(() => undefined);
    expect(seenWhileOut).toEqual(['idem-1']);
    expect(seenAtFollowUp).toEqual([]);
  });
  it('a definitive answer and a 200 release the key too', async () => {
    fake.on('POST', '/session', { status: 403, body: { reason: 'DAILY_CAP_EXCEEDED' } });
    await new CardOpener(deps).open('Org/M:m.gguf', { remainingBudgetMicro: 100_000_000n }).catch(() => undefined);
    expect(state.release).toHaveBeenCalledWith('idem-1');
  });
});

// ---------------------------------------------------------------- M2 + M3: start-up and live keys
describe('round 2 / M2 + M3: start-up reports only what an earlier run left, and follows up its pending keys', () => {
  let fake: FakeCardService;
  let state: CardStateFile;
  let clock: number;
  let reporter: EndReporter;
  beforeEach(async () => {
    fake = new FakeCardService();
    await fake.start();
    state = new CardStateFile(join(mkdtempSync(join(tmpdir(), 'ck1-r2-')), 'state.json'));
    state.load();
    clock = 1e8;
    reporter = new EndReporter({ service: new CardService({ baseUrl: fake.url, readTimeoutMs: 300 }), cardKey: () => key, state, now: () => clock, sleep: async (ms) => { clock += ms; }, log: vi.fn() });
  });
  afterEach(async () => { await fake.stop(); });
  const asks = () => fake.requests.filter((r) => r.path.startsWith('/session-key/')).map((r) => r.path.slice('/session-key/'.length));

  it('M3: the snapshot taken before the server listens is all startUp touches; a live open\'s key added later is never asked', async () => {
    state.addPendingKey('old', clock - 1000);
    const snap = reporter.snapshot();
    state.addPendingKey('later', clock);   // written by this run after the snapshot (not held: e.g. a follow-up's)
    fake.on('GET', '/session-key/*', { body: { state: 'done', jobId: '777' } });
    fake.on('POST', '/session/end', { body: { status: 'ending' } });
    await reporter.startUp(snap);
    expect(asks()).toEqual(['old']);
  });
  it('M3: a key in the snapshot that an open holds (it was out when the snapshot was taken) is never asked', async () => {
    state.addPendingKey('out-now', clock);
    state.hold('out-now');
    fake.on('GET', '/session-key/*', { body: { state: 'done', jobId: '778' } });
    await reporter.startUp(reporter.snapshot());
    expect(asks()).toEqual([]);
  });
  it('M3: a follow-up never asks about a key an open holds', async () => {
    state.hold('k');
    fake.on('GET', '/session-key/*', { body: { state: 'done', jobId: '5' } });
    await reporter.followUp('k');
    expect(asks()).toEqual([]);
  });
  it('M2: a key still pending at start is followed up during the run (each minute for ten minutes)', async () => {
    state.addPendingKey('k', clock - 1000);
    fake.on('GET', '/session-key/*', { body: { state: 'pending' } }, { body: { state: 'pending' } }, { body: { state: 'done', jobId: '42' } });
    fake.on('POST', '/session/end', { body: { status: 'ending' } });
    await reporter.startUp(reporter.snapshot());
    await vi.waitFor(() => expect(fake.callsTo('POST', '/session/end').map((r) => JSON.parse(r.rawBody).jobId)).toEqual(['42']));
    expect(state.pendingKeys()).toEqual([]);
  });
  it('M2: unanswered at start (the service down): followed up as well', async () => {
    state.addPendingKey('k', clock - 1000);
    fake.on('GET', '/session-key/*', { hang: true }, { body: { state: 'none' } });
    await reporter.startUp(reporter.snapshot());
    await vi.waitFor(() => expect(state.pendingKeys()).toEqual([]));
  });
});

// ---------------------------------------------------------------- MINOR b: a refusal that keeps the session is not a host failure
describe('round 2 / MINOR b', () => {
  for (const code of ['DEPOSIT_CHECK_FAILED', 'IMAGE_INPUT_BUSY', 'TOOL_CALLING_UNAVAILABLE']) {
    it(`${code} (the session kept) does not mark the session failed`, async () => {
      const sm = { sendPromptStreaming: vi.fn(async () => { throw Object.assign(new Error(code), { code }); }), postSessionAuth: vi.fn() };
      const a = new CardSessionAdapter({ getSessionManager: () => sm } as any, { apiUrl: 'https://h', authorisation: { scheme: 's', signature: 'x', clientAddress: 'c' }, onTurnCompleted: () => {} });
      await expect(a.sendPrompt(1n, 'p')).rejects.toBeDefined();
      expect(a.hostFailure).toBeUndefined();
    });
  }
  it('DEPOSIT_EXHAUSTED (the session retired) still is', async () => {
    const sm = { sendPromptStreaming: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'DEPOSIT_EXHAUSTED' }); }), postSessionAuth: vi.fn() };
    const a = new CardSessionAdapter({ getSessionManager: () => sm } as any, { apiUrl: 'https://h', authorisation: { scheme: 's', signature: 'x', clientAddress: 'c' }, onTurnCompleted: () => {} });
    await expect(a.sendPrompt(1n, 'p')).rejects.toBeDefined();
    expect(a.hostFailure).toBeDefined();
  });
});
