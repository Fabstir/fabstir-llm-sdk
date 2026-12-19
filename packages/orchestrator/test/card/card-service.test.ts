import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Wallet } from 'ethers';
import { FakeCardService } from './fake-card-service';
import { CardService, CardServiceError, parseCardServiceUrl, OPEN_TIMEOUT_MS, READ_TIMEOUT_MS } from '../../src/card/card-service';
import { newCardKey } from '../../src/card/secrets';

let fake: FakeCardService;
let svc: CardService;
const key = newCardKey();
beforeEach(async () => {
  fake = new FakeCardService();
  const url = await fake.start();
  svc = new CardService({ baseUrl: url, readTimeoutMs: 300, openTimeoutMs: 300 });
});
afterEach(async () => { await fake.stop(); });

async function failure(p: Promise<unknown>): Promise<CardServiceError> {
  try { await p; } catch (e) { return e as CardServiceError; }
  throw new Error('expected a failure');
}

describe('CK1 service URL (D1)', () => {
  it('takes https, strips a trailing slash', () => {
    expect(parseCardServiceUrl('https://fiat.example.net/v1/fiat/')).toBe('https://fiat.example.net/v1/fiat');
    expect(parseCardServiceUrl('https://fiat.example.net/v1/fiat')).toBe('https://fiat.example.net/v1/fiat');
  });
  it('plain http only on a loopback host', () => {
    expect(parseCardServiceUrl('http://127.0.0.1:4000/v1/fiat')).toBe('http://127.0.0.1:4000/v1/fiat');
    expect(parseCardServiceUrl('http://localhost:4000/x')).toBe('http://localhost:4000/x');
    expect(() => parseCardServiceUrl('http://fiat.example.net/v1/fiat')).toThrow(/https/);
  });
  it('refuses credentials, a query, a fragment, another scheme or garbage', () => {
    expect(() => parseCardServiceUrl('https://u:p@fiat.example.net/v1')).toThrow();
    expect(() => parseCardServiceUrl('https://fiat.example.net/v1?x=1')).toThrow();
    expect(() => parseCardServiceUrl('https://fiat.example.net/v1#a')).toThrow();
    expect(() => parseCardServiceUrl('ftp://fiat.example.net/v1')).toThrow();
    expect(() => parseCardServiceUrl('not a url')).toThrow();
    expect(() => parseCardServiceUrl('')).toThrow();
  });
});

describe('CK1 connect routes', () => {
  it('connect/info: no credential; enabled and paused read', async () => {
    fake.on('GET', '/connect/info', { body: { enabled: true, paused: false } });
    expect(await svc.connectInfo()).toEqual({ enabled: true, paused: false });
    expect(fake.requests[0].headers.authorization).toBeUndefined();
  });
  it('connect/info: a malformed answer is malformed; no answer is no-answer', async () => {
    fake.on('GET', '/connect/info', { body: { enabled: 'yes' } });
    expect((await failure(svc.connectInfo())).kind).toBe('malformed');
    fake.on('GET', '/connect/info', { hang: true });
    const e = await failure(svc.connectInfo());
    expect(e.kind).toBe('no-answer');
  });

  it('connect/start: posts {keyHash, label} with no Authorization; 200 parsed', async () => {
    fake.on('POST', '/connect/start', { body: { userCode: 'ABCDEFGH', keyId: 'a1b2c3d4e5f6', verifyUrl: 'https://p.example/connect', expiresIn: 600, interval: 5 } });
    const r = await svc.connectStart('f'.repeat(64), 'Linux ABCD');
    expect(r).toEqual({ userCode: 'ABCDEFGH', keyId: 'a1b2c3d4e5f6', verifyUrl: 'https://p.example/connect', expiresIn: 600, interval: 5 });
    const req = fake.callsTo('POST', '/connect/start')[0];
    expect(JSON.parse(req.rawBody)).toEqual({ keyHash: 'f'.repeat(64), label: 'Linux ABCD' });
    expect(req.headers.authorization).toBeUndefined();
    expect(req.headers['content-type']).toMatch(/application\/json/);
  });
  it('connect/start: 409 already_connected is an answer with its error; a bad keyId is malformed', async () => {
    fake.on('POST', '/connect/start', { status: 409, body: { error: 'already_connected' } });
    const e = await failure(svc.connectStart('f'.repeat(64), 'x'));
    expect(e).toMatchObject({ kind: 'answer', status: 409, error: 'already_connected' });
    fake.on('POST', '/connect/start', { body: { userCode: 'A', keyId: 'XYZ', verifyUrl: 'u', expiresIn: 600, interval: 5 } });
    expect((await failure(svc.connectStart('f'.repeat(64), 'x'))).kind).toBe('malformed');
  });

  it('connect/status: the key as the bearer; each state read; an unknown state is malformed', async () => {
    fake.on('GET', '/connect/status',
      { body: { state: 'pending' } },
      { body: { state: 'approved', keyId: 'a1b2c3d4e5f6', account: 'acct-1', connectedAt: 1766000000000 } },
      { body: { state: 'sideways' } });
    expect(await svc.connectStatus(key)).toEqual({ state: 'pending' });
    expect(await svc.connectStatus(key)).toEqual({ state: 'approved', keyId: 'a1b2c3d4e5f6', account: 'acct-1' });
    expect((await failure(svc.connectStatus(key))).kind).toBe('malformed');
    expect(fake.requests[0].headers.authorization).toBe(`Bearer ${key}`);
  });
  it('connect/status: approved needs keyId and account', async () => {
    fake.on('GET', '/connect/status', { body: { state: 'approved' } }, { body: { state: 'approved', keyId: 'a1b2c3d4e5f6' } });
    expect((await failure(svc.connectStatus(key))).kind).toBe('malformed');
    expect((await failure(svc.connectStatus(key))).kind).toBe('malformed');
  });

  it('agents/self-remove: POST with the bearer; the status is returned', async () => {
    fake.on('POST', '/agents/self-remove', { status: 200, body: { ok: true } });
    expect((await svc.selfRemove(key)).status).toBe(200);
    expect(fake.requests[0].headers.authorization).toBe(`Bearer ${key}`);
  });
});

describe('CK1 headroom and hosts', () => {
  const h = { availableMicro: '2500000', heldMicro: '500000', spentInWindowMicro: '100', dailyCapMicro: '20000000', sessionCapMicro: '5000000' };
  it('headroom: GET ?kind=chat with the bearer, figures as bigints', async () => {
    fake.on('GET', '/headroom', { body: h });
    expect(await svc.headroom(key)).toEqual({ availableMicro: 2500000n, heldMicro: 500000n, spentInWindowMicro: 100n, dailyCapMicro: 20000000n, sessionCapMicro: 5000000n });
    expect(fake.requests[0].query).toEqual({ kind: 'chat' });
    expect(fake.requests[0].headers.authorization).toBe(`Bearer ${key}`);
  });
  it('headroom: heldMicro is required; a figure that is not a decimal string is malformed', async () => {
    const { heldMicro, ...noHeld } = h;
    fake.on('GET', '/headroom', { body: noHeld }, { body: { ...h, availableMicro: 25 } }, { body: { ...h, dailyCapMicro: '-1' } });
    expect((await failure(svc.headroom(key))).kind).toBe('malformed');
    expect((await failure(svc.headroom(key))).kind).toBe('malformed');
    expect((await failure(svc.headroom(key))).kind).toBe('malformed');
  });
  it('headroom: 401 is an answer', async () => {
    fake.on('GET', '/headroom', { status: 401, body: { error: 'unauthorized' } });
    expect(await failure(svc.headroom(key))).toMatchObject({ kind: 'answer', status: 401 });
  });
  it('hosts: no credential; lower-cased; a non-address is malformed', async () => {
    const a = Wallet.createRandom().address;
    fake.on('GET', '/hosts', { body: { hosts: [a] } }, { body: { hosts: ['nope'] } });
    expect(await svc.hosts()).toEqual([a.toLowerCase()]);
    expect(fake.requests[0].headers.authorization).toBeUndefined();
    expect((await failure(svc.hosts())).kind).toBe('malformed');
  });
});

describe('CK1 the open and its follow-ups', () => {
  it('session: the exact body bytes, the bearer, JSON; any status comes back as an answer', async () => {
    const bytes = '{"host":"h","modelId":"m","depositMicro":"500000","clientAddress":"c","kind":"chat","idempotencyKey":"k"}';
    fake.on('POST', '/session', { status: 502, body: { error: 'chain_pending' }, headers: { 'retry-after': '7' } });
    const a = await svc.openSession(key, bytes);
    expect(a).toEqual({ kind: 'answer', status: 502, body: { error: 'chain_pending' }, retryAfterMs: 7000 });
    const req = fake.callsTo('POST', '/session')[0];
    expect(req.rawBody).toBe(bytes);
    expect(req.headers.authorization).toBe(`Bearer ${key}`);
    expect(req.headers['content-type']).toMatch(/application\/json/);
  });
  it('session: Retry-After as an HTTP date', async () => {
    const at = new Date(Date.now() + 20_000).toUTCString();
    fake.on('POST', '/session', { status: 409, body: { error: 'in_flight' }, headers: { 'retry-after': at } });
    const a: any = await svc.openSession(key, '{}');
    expect(a.retryAfterMs).toBeGreaterThan(15_000);
    expect(a.retryAfterMs).toBeLessThanOrEqual(20_000);
  });
  it('session: a hang past the bound, or a dropped connection, is no-answer (never a throw)', async () => {
    fake.on('POST', '/session', { hang: true });
    expect(await svc.openSession(key, '{}')).toEqual({ kind: 'no-answer', timedOut: true });
    fake.on('POST', '/session', { destroy: true });
    expect(await svc.openSession(key, '{}')).toMatchObject({ kind: 'no-answer' });
  });
  it('session: bounded by the open bound, not the read bound (defaults 180 s and 20 s)', async () => {
    expect(OPEN_TIMEOUT_MS).toBe(180_000);
    expect(READ_TIMEOUT_MS).toBe(20_000);
    const quick = new CardService({ baseUrl: fake.url, readTimeoutMs: 5_000, openTimeoutMs: 150 });
    fake.on('POST', '/session', { hang: true });
    const t0 = Date.now();
    expect(await quick.openSession(key, '{}')).toEqual({ kind: 'no-answer', timedOut: true });
    expect(Date.now() - t0).toBeLessThan(1_500);
  });
  it('session: a 200 body that is not JSON is still an answer, with an empty body', async () => {
    fake.on('POST', '/session', { status: 200, body: 'oops' });
    expect(await svc.openSession(key, '{}')).toEqual({ kind: 'answer', status: 200, body: {} });
  });
  it('session/end: {jobId} as a decimal string with the bearer; the answer returned', async () => {
    fake.on('POST', '/session/end', { status: 200, body: { status: 'ending' } });
    expect(await svc.endSession(key, 1234n)).toEqual({ kind: 'answer', status: 200, body: { status: 'ending' } });
    const req = fake.callsTo('POST', '/session/end')[0];
    expect(JSON.parse(req.rawBody)).toEqual({ jobId: '1234' });
    expect(req.headers.authorization).toBe(`Bearer ${key}`);
  });
  it('session-key: done / pending / none; malformed refused', async () => {
    fake.on('GET', '/session-key/*', { body: { state: 'done', jobId: '77' } }, { body: { state: 'pending' } }, { body: { state: 'none' } }, { body: { state: 'done' } });
    expect(await svc.sessionKey(key, 'k/1')).toEqual({ state: 'done', jobId: 77n });
    expect(fake.requests[0].path).toBe('/session-key/k%2F1');
    expect(await svc.sessionKey(key, 'k')).toEqual({ state: 'pending' });
    expect(await svc.sessionKey(key, 'k')).toEqual({ state: 'none' });
    expect((await failure(svc.sessionKey(key, 'k'))).kind).toBe('malformed');
  });
});

describe('CK1 the card key never leaves in an error', () => {
  it('neither a refusal, a timeout nor a malformed answer names the key or its hex', async () => {
    fake.on('GET', '/headroom', { status: 403, body: { reason: 'KEY_SCOPE', echo: key } });
    fake.on('GET', '/connect/status', { hang: true });
    fake.on('GET', '/connect/info', { body: 'not json' });
    const errors = [await failure(svc.headroom(key)), await failure(svc.connectStatus(key)), await failure(svc.connectInfo())];
    for (const e of errors) {
      expect(String(e.message)).not.toContain(key.slice(4, 24));
      expect(JSON.stringify({ ...e })).not.toContain(key.slice(4, 24));
    }
  });
});
