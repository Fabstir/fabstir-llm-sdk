import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomBytes } from 'crypto';
import { Wallet } from 'ethers';
import { FakeCardService, FakeAnswer } from './fake-card-service';
import { CardService } from '../../src/card/card-service';
import { CardOpener, classifyOpen, OpenerDeps } from '../../src/card/card-open';
import { RefusalMemory, Breaker, OpenLimiter } from '../../src/card/card-refusals';
import { newCardKey } from '../../src/card/secrets';

const MODEL = 'Org/Model-GGUF:model.gguf';
const MODEL_ID = '0x' + randomBytes(32).toString('hex');
const key = newCardKey();
const hostA = Wallet.createRandom().address;
const hostB = Wallet.createRandom().address;
const hostC = Wallet.createRandom().address;
const client = Wallet.createRandom().address;
const auth = { scheme: 'fc1-session-auth-v1', signature: '0x' + 'ab'.repeat(65), clientAddress: client.toLowerCase() };
const headroom = (o: Record<string, string> = {}) => ({ body: { availableMicro: '10000000', heldMicro: '0', spentInWindowMicro: '0', dailyCapMicro: '20000000', sessionCapMicro: '5000000', ...o } });
const opened = (job = '901'): FakeAnswer => ({ body: { sessionId: job, jobId: job, authorisation: auth } });

let fake: FakeCardService;
let clock: number;
let sleeps: number[];
let order: string[];
let deps: OpenerDeps;
let sm: { registerDelegatedSession: ReturnType<typeof vi.fn> };
let registry: { hostInfo: any; hostsForModel: any; toolCalling: any };

beforeEach(async () => {
  fake = new FakeCardService();
  await fake.start();
  clock = 10_000_000; sleeps = []; order = [];
  fake.on('GET', '/headroom', (r) => { order.push('headroom'); return headroom(); });
  fake.on('POST', '/session', (r) => { order.push('open'); return opened(); });
  fake.on('GET', '/hosts', { body: { hosts: [hostA, hostB, hostC] } });
  sm = { registerDelegatedSession: vi.fn(async () => { order.push('register'); }) };
  registry = {
    hostInfo: vi.fn(async (a: string) => ({ address: a, apiUrl: `https://${a.slice(2, 8).toLowerCase()}.host.example`, isActive: true, metadata: {} })),
    hostsForModel: vi.fn(async () => []),
    toolCalling: vi.fn(async () => 'unknown'),
  };
  const now = () => clock;
  const sleep = async (ms: number) => { sleeps.push(ms); clock += ms; };
  let n = 0;
  deps = {
    service: new CardService({ baseUrl: fake.url, readTimeoutMs: 300, openTimeoutMs: 300 }),
    cardKey: () => key,
    depositMicro: 2_000_000n, chainId: 84532, namedHost: hostA, creditsUrl: 'https://buy.example/credits',
    makeSdk: vi.fn(async () => ({ getWsClientAddress: () => { order.push('client'); return client; }, getSessionManager: () => sm }) as any),
    registry,
    isPublic: (m: any) => !m?.access || m.access.mode === 'public',
    health: vi.fn(async () => { order.push('health'); return true; }),
    modelIdOf: async () => MODEL_ID,
    limiter: new OpenLimiter(now, sleep),
    refusals: new RefusalMemory(now),
    breaker: new Breaker(now),
    state: { addJob: vi.fn(() => { order.push('state'); }), addPendingKey: vi.fn(), removePendingKey: vi.fn(), hold: vi.fn(), release: vi.fn() },
    reportEnd: vi.fn(async () => {}),
    followUp: vi.fn(),
    onDisconnected: vi.fn(),
    log: vi.fn(),
    now, sleep, random: () => 0.5, uuid: () => `idem-${++n}`,
  };
});
afterEach(async () => { await fake.stop(); });

const opener = () => new CardOpener(deps);
const BUDGET = 100_000_000n;
const posts = () => fake.callsTo('POST', '/session');
async function refusal(p: Promise<unknown>): Promise<any> { try { await p; } catch (e) { return e; } throw new Error('expected a refusal'); }

describe('CK1 D17: classifying the open answer', () => {
  const ans = (status: number, body: Record<string, unknown> = {}, retryAfterMs?: number) => ({ kind: 'answer' as const, status, body, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
  it('200 with ids and an authorisation is ok; a 200 without is uncertain', () => {
    expect(classifyOpen(ans(200, { sessionId: '5', jobId: '5', authorisation: auth })))
      .toEqual({ kind: 'ok', sessionId: 5n, jobId: 5n, authorisation: auth });
    expect(classifyOpen(ans(200, { sessionId: 5, jobId: 5, authorisation: auth })).kind).toBe('ok');
    expect(classifyOpen(ans(200, { sessionId: '5', jobId: '5' }))).toMatchObject({ kind: 'retry', uncertain: true });
  });
  it('the retry rows', () => {
    expect(classifyOpen(ans(409, { error: 'in_flight' }, 3000))).toEqual({ kind: 'retry', uncertain: true, waitMs: 3000 });
    expect(classifyOpen(ans(409, { error: 'in_flight' }))).toEqual({ kind: 'retry', uncertain: true, waitMs: 5000 });
    expect(classifyOpen(ans(502, { error: 'chain_error' }))).toEqual({ kind: 'retry', uncertain: false, waitMs: 'random-15-60' });
    expect(classifyOpen(ans(502, { error: 'chain_pending' }, 9000))).toEqual({ kind: 'retry', uncertain: true, waitMs: 9000 });
    expect(classifyOpen(ans(504))).toEqual({ kind: 'retry', uncertain: true, waitMs: 5000 });
    expect(classifyOpen({ kind: 'no-answer', timedOut: true })).toEqual({ kind: 'retry', uncertain: true, waitMs: 5000 });
  });
  it('the refusal rows', () => {
    expect(classifyOpen(ans(401))).toMatchObject({ kind: 'refuse', code: 'CARD_DISCONNECTED', scope: 'account' });
    expect(classifyOpen(ans(503, { error: 'agent_keys_paused' }))).toMatchObject({ kind: 'refuse', code: 'CARD_PAUSED', rememberMs: 60_000 });
    expect(classifyOpen(ans(403, { reason: 'INSUFFICIENT_BALANCE' }))).toMatchObject({ kind: 'refuse', code: 'INSUFFICIENT_BALANCE' });
    expect(classifyOpen(ans(403, { reason: 'DAILY_CAP_EXCEEDED' }))).toMatchObject({ kind: 'refuse', code: 'CARD_DAILY_CAP', rememberMs: 15_000 });
    expect(classifyOpen(ans(403, { reason: 'RATE_LIMITED' }))).toMatchObject({ kind: 'refuse', code: 'CARD_OPENS_RATE', rememberMs: 60_000 });
    for (const r of ['HOST_NOT_ALLOWED', 'HOST_PRIVATE', 'MODEL_NOT_PRICED']) expect(classifyOpen(ans(403, { reason: r }))).toEqual({ kind: 'next-host', reason: r });
    expect(classifyOpen(ans(403, { reason: 'MODEL_KIND_MISMATCH' }))).toMatchObject({ kind: 'refuse', code: 'CARD_REFUSED', scope: 'model' });
    for (const r of ['KEY_SCOPE', 'ACCOUNT_FROZEN', 'DEPOSIT_OVER_CAP', 'INVALID_DEPOSIT', 'SOMETHING_NEW']) {
      expect(classifyOpen(ans(403, { reason: r }))).toMatchObject({ kind: 'refuse', code: 'CARD_REFUSED', scope: 'account', reason: r });
    }
    expect(classifyOpen(ans(400, { error: 'bad_body' }))).toMatchObject({ kind: 'refuse', code: 'CARD_REFUSED', bug: true });
    expect(classifyOpen(ans(403, { reason: 'KEY_SCOPE' }))).toMatchObject({ bug: true });
    expect(classifyOpen(ans(422, { error: 'key_conflict' }))).toEqual({ kind: 'bug', reason: 'key_conflict' });
  });
  it('not opening now: vault_stuck, another 503, a 500', () => {
    for (const a of [ans(503, { error: 'vault_stuck' }), ans(503), ans(500)]) expect(classifyOpen(a)).toEqual({ kind: 'not-now' });
  });
});

describe('CK1 D16/D18: one open on a named host', () => {
  it('headroom, health and the client address come before the POST; the job is recorded before it is registered', async () => {
    const s = await opener().open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(order).toEqual(['headroom', 'client', 'health', 'open', 'state', 'register']);
    expect(s).toMatchObject({ sessionId: 901n, jobId: 901n, host: hostA, depositMicro: 2_000_000n, authorisation: auth, openedAt: clock });
    expect(deps.state.addJob).toHaveBeenCalledWith(901n, clock);
  });
  it('the body: host, the bytes32 model id, the sized deposit, the client address, kind chat, a fresh key', async () => {
    await opener().open(MODEL, { remainingBudgetMicro: BUDGET });
    const req = posts()[0];
    expect(JSON.parse(req.rawBody)).toEqual({ host: hostA, modelId: MODEL_ID, depositMicro: '2000000', clientAddress: client, kind: 'chat', idempotencyKey: 'idem-1' });
    expect(req.headers.authorization).toBe(`Bearer ${key}`);
  });
  it('registers with the node dev\'s arguments, the log off', async () => {
    const s = await opener().open(MODEL, { remainingBudgetMicro: BUDGET });
    const apiUrl = (await registry.hostInfo(hostA)).apiUrl;
    expect(sm.registerDelegatedSession).toHaveBeenCalledWith({
      sessionId: 901n, jobId: 901n, hostUrl: apiUrl, hostAddress: hostA, model: MODEL, chainId: 84532, depositAmount: '2',
      pricePerToken: 0, proofInterval: 1000, duration: 14400, authorisation: auth, nodeHttpUrl: apiUrl, conversationLog: false,
    });
    expect(s.apiUrl).toBe(apiUrl);
  });
  it('the hold is sized per open from a fresh headroom read', async () => {
    fake.on('GET', '/headroom', headroom({ availableMicro: '1234567' }));
    const s = await opener().open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(JSON.parse(posts()[0].rawBody).depositMicro).toBe('1234567');
    expect(sm.registerDelegatedSession.mock.calls[0][0].depositAmount).toBe('1.234567');
    expect(s.depositMicro).toBe(1_234_567n);
  });
  it('the daemon\'s own budget refuses before the service is asked', async () => {
    const e = await refusal(opener().open(MODEL, { remainingBudgetMicro: 1_999_999n }));
    expect(e.code).toBe('CAP_EXCEEDED_SDK_BUDGET');
    expect(posts()).toHaveLength(0);
  });
  it('a host that does not answer its health check is not funded', async () => {
    (deps.health as any).mockResolvedValue(false);
    const e = await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(e.code).toBe('CARD_HOST_UNREACHABLE');
    expect(posts()).toHaveLength(0);
  });
});

describe('CK1 D15: below the minimum, nothing is opened', () => {
  for (const [name, o, code] of [
    ['no credits', { availableMicro: '100' }, 'CARD_NO_CREDITS'],
    ['held', { availableMicro: '100', heldMicro: '4000000' }, 'CARD_CREDITS_HELD'],
    ['the day', { dailyCapMicro: '1000000', spentInWindowMicro: '900000' }, 'CARD_DAILY_CAP'],
    ['the session cap', { sessionCapMicro: '100' }, 'CARD_SESSION_CAP_LOW'],
  ] as const) {
    it(`${name}: ${code}, remembered 15 s`, async () => {
      fake.on('GET', '/headroom', headroom(o as any));
      const op = opener();
      expect((await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe(code);
      expect(posts()).toHaveLength(0);
      const reads = fake.callsTo('GET', '/headroom').length;
      expect((await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe(code);
      expect(fake.callsTo('GET', '/headroom')).toHaveLength(reads);   // from memory
    });
  }
  it('the no-credits message names the credits page', async () => {
    fake.on('GET', '/headroom', headroom({ availableMicro: '0' }));
    expect((await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }))).message).toContain('https://buy.example/credits');
  });
  it('headroom: 401 is disconnected, paused is paused, no answer is unavailable', async () => {
    fake.on('GET', '/headroom', { status: 401, body: {} });
    expect((await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_DISCONNECTED');
    expect(deps.onDisconnected).toHaveBeenCalled();
    deps.refusals = new RefusalMemory(() => clock);   // each case on its own: a refusal is remembered
    fake.on('GET', '/headroom', { status: 503, body: { error: 'agent_keys_paused' } });
    expect((await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_PAUSED');
    deps.refusals = new RefusalMemory(() => clock);
    fake.on('GET', '/headroom', { hang: true });
    expect((await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_SERVICE_UNAVAILABLE');
  });
});

describe('CK1 D17: retries send the same key and the same bytes', () => {
  it('chain_pending twice then 200: three POSTs, identical bytes, waits from Retry-After', async () => {
    fake.on('POST', '/session', { status: 502, body: { error: 'chain_pending' }, headers: { 'retry-after': '4' } }, { status: 502, body: { error: 'chain_pending' }, headers: { 'retry-after': '6' } }, opened('77'));
    const s = await opener().open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(s.jobId).toBe(77n);
    expect(new Set(posts().map((p) => p.rawBody)).size).toBe(1);
    expect(posts()).toHaveLength(3);
    expect(sleeps).toEqual([4000, 6000]);
  });
  it('chain_error waits at random between 15 and 60 s', async () => {
    deps.random = () => 0.5;
    fake.on('POST', '/session', { status: 502, body: { error: 'chain_error' } }, opened());
    await opener().open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(sleeps).toEqual([37_500]);
    expect(posts()[0].rawBody).toBe(posts()[1].rawBody);
  });
  it('in_flight waits Retry-After; no answer waits 5 s; both resend the same bytes', async () => {
    fake.on('POST', '/session', { status: 409, body: { error: 'in_flight' }, headers: { 'retry-after': '3' } }, { hang: true }, opened());
    await opener().open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(sleeps).toEqual([3000, 5000]);
    expect(new Set(posts().map((p) => p.rawBody)).size).toBe(1);
  });
  it('a 200 with no authorisation is uncertain: the same bytes again, and the replay is used', async () => {
    fake.on('POST', '/session', { body: { sessionId: '8', jobId: '8' } }, opened('8'));
    const s = await opener().open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(s.jobId).toBe(8n);
    expect(posts()[0].rawBody).toBe(posts()[1].rawBody);
  });
  it('chain_pending for three minutes: 503 CARD_OPEN_UNCERTAIN, the key followed up, never a new key', async () => {
    fake.on('POST', '/session', { status: 502, body: { error: 'chain_pending' }, headers: { 'retry-after': '10' } });
    const e = await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(e.code).toBe('CARD_OPEN_UNCERTAIN');
    expect(new Set(posts().map((p) => JSON.parse(p.rawBody).idempotencyKey))).toEqual(new Set(['idem-1']));
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(180_000);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(170_000);
    expect(deps.followUp).toHaveBeenCalledWith('idem-1');
  });
  it('chain_error for three minutes (nothing was sent): unavailable, no follow-up', async () => {
    fake.on('POST', '/session', { status: 502, body: { error: 'chain_error' } });
    const e = await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(e.code).toBe('CARD_SERVICE_UNAVAILABLE');
    expect(deps.followUp).not.toHaveBeenCalled();
  });
  it('every retry takes a place among the three opens a minute', async () => {
    fake.on('POST', '/session', ...Array.from({ length: 4 }, () => ({ status: 502, body: { error: 'chain_pending' }, headers: { 'retry-after': '1' } })), opened());
    await opener().open(MODEL, { remainingBudgetMicro: BUDGET });
    const at = posts().map((p) => p.at);
    expect(posts()).toHaveLength(5);
    expect(sleeps.some((ms) => ms > 50_000)).toBe(true);   // the fourth POST waited for the minute
    void at;
  });
});

describe('CK1 D17/D20: refusals', () => {
  it('401: disconnected, the daemon told, remembered (no second request)', async () => {
    fake.on('POST', '/session', { status: 401, body: {} });
    const op = opener();
    expect((await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_DISCONNECTED');
    expect(deps.onDisconnected).toHaveBeenCalled();
    const n = fake.requests.length;
    expect((await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_DISCONNECTED');
    expect(fake.requests).toHaveLength(n);
  });
  it('paused: remembered for a minute, asked again after it', async () => {
    fake.on('POST', '/session', { status: 503, body: { error: 'agent_keys_paused' } });
    const op = opener();
    await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }));
    clock += 59_000;
    await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(posts()).toHaveLength(1);
    clock += 2_000;
    await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(posts()).toHaveLength(2);
  });
  it('INSUFFICIENT_BALANCE: headroom read afresh decides held or none', async () => {
    fake.on('GET', '/headroom', headroom(), headroom({ availableMicro: '10', heldMicro: '3000000' }));
    fake.on('POST', '/session', { status: 403, body: { reason: 'INSUFFICIENT_BALANCE' } });
    const e = await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(e.code).toBe('CARD_CREDITS_HELD');
    expect(fake.callsTo('GET', '/headroom')).toHaveLength(2);
  });
  it('INSUFFICIENT_BALANCE with no headroom answer: not enough credits, both ways named', async () => {
    fake.on('GET', '/headroom', headroom(), { hang: true });
    fake.on('POST', '/session', { status: 403, body: { reason: 'INSUFFICIENT_BALANCE' } });
    expect((await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_NOT_ENOUGH_CREDITS');
  });
  it('RATE_LIMITED: remembered sixty seconds', async () => {
    fake.on('POST', '/session', { status: 403, body: { reason: 'RATE_LIMITED' } });
    const op = opener();
    expect((await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_OPENS_RATE');
    clock += 59_000;
    await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(posts()).toHaveLength(1);
  });
  it('a named host refused: final, one POST', async () => {
    fake.on('POST', '/session', { status: 403, body: { reason: 'HOST_PRIVATE' } });
    const e = await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(e.code).toBe('CARD_HOST_REFUSED');
    expect(e.message).toContain('HOST_PRIVATE');
    expect(posts()).toHaveLength(1);
  });
  it('MODEL_KIND_MISMATCH is remembered for that model only', async () => {
    fake.on('POST', '/session', { status: 403, body: { reason: 'MODEL_KIND_MISMATCH' } }, opened());
    const op = opener();
    expect((await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_REFUSED');
    expect((await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_REFUSED');
    expect(posts()).toHaveLength(1);
    await op.open('Other/Model:other.gguf', { remainingBudgetMicro: BUDGET });
    expect(posts()).toHaveLength(2);
  });
  it('KEY_SCOPE and a 400 are logged as bugs', async () => {
    fake.on('POST', '/session', { status: 403, body: { reason: 'KEY_SCOPE' } });
    expect((await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_REFUSED');
    expect((deps.log as any).mock.calls.join(' ')).toMatch(/bug/i);
  });
  it('422 key_conflict: a bug, answered 500, not remembered', async () => {
    fake.on('POST', '/session', { status: 422, body: { error: 'key_conflict' } });
    const op = opener();
    expect((await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_OPEN_BUG');
    expect((deps.log as any).mock.calls.join(' ')).toMatch(/422 key_conflict.*bug/);
    await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(posts()).toHaveLength(2);
  });
  it('vault_stuck: not now, remembered for a random 15-60 s', async () => {
    deps.random = () => 0;
    fake.on('POST', '/session', { status: 503, body: { error: 'vault_stuck' } });
    const op = opener();
    expect((await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_SERVICE_UNAVAILABLE');
    clock += 14_000;
    await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(posts()).toHaveLength(1);
    clock += 2_000;
    await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(posts()).toHaveLength(2);
  });
  it('no refusal message carries the card key', async () => {
    fake.on('POST', '/session', { status: 403, body: { reason: 'ACCOUNT_FROZEN', echo: key } });
    const e = await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(e.message).not.toContain(key.slice(4, 24));
  });
});

describe('CK1 D13: no host named', () => {
  beforeEach(() => {
    deps.namedHost = undefined;
    const info = (a: string, metadata: any = {}) => ({ address: a, apiUrl: `https://${a.slice(2, 8).toLowerCase()}.h.example`, isActive: true, metadata });
    registry.hostsForModel.mockResolvedValue([info(hostA), info(hostB), info(hostC, { access: { mode: 'private', accounts: [] } })]);
    fake.on('GET', '/hosts', { body: { hosts: [hostB, hostC] } });
  });
  it('only hosts the service lists and that are not private', async () => {
    const s = await opener().open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(s.host).toBe(hostB);
    expect(posts().map((p) => JSON.parse(p.rawBody).host)).toEqual([hostB]);
  });
  it('the hosts list is kept 60 s', async () => {
    const op = opener();
    await op.open(MODEL, { remainingBudgetMicro: BUDGET });
    clock += 59_000;
    await op.open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(fake.callsTo('GET', '/hosts')).toHaveLength(1);
    clock += 2_000;
    await op.open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(fake.callsTo('GET', '/hosts')).toHaveLength(2);
  });
  it('hosts that do tool calling come first', async () => {
    fake.on('GET', '/hosts', { body: { hosts: [hostA, hostB] } });
    registry.toolCalling.mockImplementation(async (_u: string, a: string) => (a === hostB ? 'supported' : 'unknown'));
    deps.random = () => 0.99;   // a shuffle that keeps the registry order: A first
    const s = await opener().open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(s.host).toBe(hostB);
  });
  it('a refused host: the next one, under a new key (another session)', async () => {
    fake.on('GET', '/hosts', { body: { hosts: [hostA, hostB] } });
    fake.on('POST', '/session', { status: 403, body: { reason: 'HOST_NOT_ALLOWED' } }, opened('31'));
    const s = await opener().open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(s.jobId).toBe(31n);
    const bodies = posts().map((p) => JSON.parse(p.rawBody));
    expect(bodies[0].host).not.toBe(bodies[1].host);
    expect(bodies[0].idempotencyKey).not.toBe(bodies[1].idempotencyKey);
  });
  it('a refused host is skipped for 15 s', async () => {
    fake.on('GET', '/hosts', { body: { hosts: [hostA, hostB] } });
    deps.random = () => 0.99;   // registry order: A is asked first
    fake.on('POST', '/session', (r) => (JSON.parse(r.rawBody).host === hostA ? { status: 403, body: { reason: 'HOST_PRIVATE' } } : opened()));
    const op = opener();
    await op.open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(posts().map((p) => JSON.parse(p.rawBody).host)).toEqual([hostA, hostB]);
    const before = posts().length;
    await op.open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(posts().slice(before).map((p) => JSON.parse(p.rawBody).host)).toEqual([hostB]);
  });
  it('a host that does not answer its health check is skipped without a POST', async () => {
    fake.on('GET', '/hosts', { body: { hosts: [hostA, hostB] } });
    (deps.health as any).mockImplementation(async (u: string) => !u.includes(hostA.slice(2, 8).toLowerCase()));
    const s = await opener().open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(s.host).toBe(hostB);
    expect(posts()).toHaveLength(1);
  });
  it('a private host the service lists is still not asked', async () => {
    fake.on('GET', '/hosts', { body: { hosts: [hostC] } });
    expect((await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_NO_HOST');
    expect(posts()).toHaveLength(0);
  });
  it('no host left: CARD_NO_HOST', async () => {
    fake.on('GET', '/hosts', { body: { hosts: [] } });
    expect((await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_NO_HOST');
  });
  it('the hosts list cannot be read: unavailable', async () => {
    fake.on('GET', '/hosts', { hang: true });
    expect((await refusal(opener().open(MODEL, { remainingBudgetMicro: BUDGET }))).code).toBe('CARD_SERVICE_UNAVAILABLE');
  });
});

describe('CK1 D18/D21: registration fails', () => {
  it('reported to session/end at once, counted, answered with the cause; two in a row stop opening', async () => {
    sm.registerDelegatedSession.mockRejectedValue(Object.assign(new Error('session-auth rejected (401)'), { code: 'SESSION_AUTH_REJECTED' }));
    const op = opener();
    const e1 = await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(e1.code).toBe('CARD_SESSION_SETUP_FAILED');
    expect(e1.message).toContain('SESSION_AUTH_REJECTED');
    expect(deps.reportEnd).toHaveBeenCalledWith(901n);
    await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }));
    const n = fake.requests.length;
    const e3 = await refusal(op.open(MODEL, { remainingBudgetMicro: BUDGET }));
    expect(e3.code).toBe('CARD_STOPPED');
    expect(fake.requests).toHaveLength(n);
  });
});

describe('CK1 D29: the gate\'s fresh read', () => {
  it('reuses a read under 2 s old; reads again after', async () => {
    const op = opener();
    expect(await op.gateCheck(MODEL)).toBeUndefined();
    await op.open(MODEL, { remainingBudgetMicro: BUDGET });
    expect(fake.callsTo('GET', '/headroom')).toHaveLength(1);
    clock += 2_001;
    expect(await op.gateCheck(MODEL)).toBeUndefined();
    expect(fake.callsTo('GET', '/headroom')).toHaveLength(2);
  });
  it('answers a remembered refusal, the stop, and a headroom below the minimum', async () => {
    deps.refusals.rememberAccount(new (await import('../../src/card/card-refusals')).CardError('CARD_DAILY_CAP', 'day'), 15_000);
    expect((await opener().gateCheck(MODEL))?.code).toBe('CARD_DAILY_CAP');
    expect(fake.callsTo('GET', '/headroom')).toHaveLength(0);
    deps.refusals = new RefusalMemory(() => clock);
    deps.breaker.count('x'); deps.breaker.count('x');
    expect((await opener().gateCheck(MODEL))?.code).toBe('CARD_STOPPED');
    expect(fake.callsTo('GET', '/headroom')).toHaveLength(0);
    deps.breaker = new Breaker(() => clock);
    fake.on('GET', '/headroom', headroom({ availableMicro: '0', heldMicro: '1000000' }));
    expect((await opener().gateCheck(MODEL))?.code).toBe('CARD_CREDITS_HELD');
  });
  it('concurrent reads share one request', async () => {
    const op = opener();
    await Promise.all([op.gateCheck(MODEL), op.gateCheck(MODEL), op.gateCheck('other')]);
    expect(fake.callsTo('GET', '/headroom')).toHaveLength(1);
  });
});
