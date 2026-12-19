import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, existsSync, readFileSync, statSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FakeCardService, FakeAnswer } from './fake-card-service';
import { CardService } from '../../src/card/card-service';
import { runConnect, runDisconnect, deviceLabel, CONNECT_WINDOW_MS } from '../../src/card/connect';
import { cardKeyHash, shortId, newCardKey, writeSecretFile } from '../../src/card/secrets';

let fake: FakeCardService;
let dir: string;
let keyPath: string;
let out: string[];
let err: string[];
let clock: number;
let sleeps: number[];

beforeEach(async () => {
  fake = new FakeCardService();
  await fake.start();
  dir = mkdtempSync(join(tmpdir(), 'ck1-connect-'));
  keyPath = join(dir, '.fabstir', 'card.key');
  out = []; err = []; clock = 1_000_000; sleeps = [];
  fake.on('GET', '/connect/info', { body: { enabled: true, paused: false } });
});
afterEach(async () => { await fake.stop(); });

function deps(extra: Record<string, unknown> = {}) {
  return {
    service: new CardService({ baseUrl: fake.url, readTimeoutMs: 300 }),
    keyPath, platform: 'linux' as NodeJS.Platform,
    out: (l: string) => out.push(l), err: (l: string) => err.push(l),
    sleep: async (ms: number) => { sleeps.push(ms); clock += ms; },
    now: () => clock,
    randomLetters: () => 'K7QF',
    ...extra,
  };
}
const fileKey = () => readFileSync(keyPath, 'utf8').trim();
/** A start answer that names the key it was asked for, as the service does. */
const startOk = (code = 'ABCDEFGH', interval = 5): ((r: any) => FakeAnswer) => (r) => ({
  body: { userCode: code, keyId: JSON.parse(r.rawBody).keyHash.slice(0, 12), verifyUrl: 'https://page.example/connect', expiresIn: 600, interval },
});
/** An approved status for whichever key asks (keyId from the bearer). */
const approvedFor = (account = 'acct-9'): ((r: any) => FakeAnswer) => (r) => ({
  body: { state: 'approved', keyId: shortId(cardKeyHash(String(r.headers.authorization).slice(7))), account, connectedAt: 1 },
});
const allText = () => [...out, ...err].join('\n');

describe('CK1 connect: a new computer', () => {
  it('makes the key and writes it BEFORE anything is sent; sends only the hash; prints label, id, address, code', async () => {
    let fileAtStart: string | undefined;
    fake.on('POST', '/connect/start', (r) => { fileAtStart = existsSync(keyPath) ? fileKey() : undefined; return startOk()(r); });
    fake.on('GET', '/connect/status', { body: { state: 'pending' } }, approvedFor());
    expect(await runConnect(deps())).toBe(0);
    const key = fileKey();
    expect(key).toMatch(/^fc1_[0-9a-f]{64}$/);
    expect(fileAtStart).toBe(key);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    const start = JSON.parse(fake.callsTo('POST', '/connect/start')[0].rawBody);
    expect(start).toEqual({ keyHash: cardKeyHash(key), label: 'Linux K7QF' });
    const text = allText();
    for (const s of ['Linux K7QF', shortId(cardKeyHash(key)), 'https://page.example/connect', 'ABCDEFGH', '10 minutes', 'acct-9']) expect(text).toContain(s);
    expect(text).not.toContain(key.slice(4, 24));
    expect(text).not.toContain(cardKeyHash(key));
  });

  it('polls status with the key as bearer every interval seconds, never faster than 2 s', async () => {
    fake.on('POST', '/connect/start', startOk('ABCDEFGH', 1));
    fake.on('GET', '/connect/status', { body: { state: 'pending' } }, { body: { state: 'pending' } }, approvedFor());
    expect(await runConnect(deps())).toBe(0);
    const polls = fake.callsTo('GET', '/connect/status');
    expect(polls).toHaveLength(3);
    for (const p of polls) expect(p.headers.authorization).toBe(`Bearer ${fileKey()}`);
    expect(sleeps.filter((ms) => ms === 2000).length).toBeGreaterThanOrEqual(3);
    expect(sleeps.every((ms) => ms >= 2000)).toBe(true);
  });

  it('denied: says so, deletes the key, exits non-zero', async () => {
    fake.on('POST', '/connect/start', startOk());
    fake.on('GET', '/connect/status', { body: { state: 'denied' } });
    expect(await runConnect(deps())).not.toBe(0);
    expect(existsSync(keyPath)).toBe(false);
    expect(allText()).toMatch(/refused/i);
  });

  it('expired: starts again with the SAME key and shows the new code', async () => {
    fake.on('POST', '/connect/start', startOk('FIRSTCOD'), startOk('SECONDCO'));
    fake.on('GET', '/connect/status', { body: { state: 'expired' } }, approvedFor());
    expect(await runConnect(deps())).toBe(0);
    const starts = fake.callsTo('POST', '/connect/start').map((r) => JSON.parse(r.rawBody).keyHash);
    expect(starts).toHaveLength(2);
    expect(starts[0]).toBe(starts[1]);
    expect(allText()).toContain('SECONDCO');
  });

  it('removed while waiting: deletes the key, makes a new one, starts again', async () => {
    fake.on('POST', '/connect/start', startOk(), startOk());
    fake.on('GET', '/connect/status', { body: { state: 'removed' } }, approvedFor());
    expect(await runConnect(deps())).toBe(0);
    const starts = fake.callsTo('POST', '/connect/start').map((r) => JSON.parse(r.rawBody).keyHash);
    expect(starts[0]).not.toBe(starts[1]);
    expect(cardKeyHash(fileKey())).toBe(starts[1]);
  });

  it('the window is 30 minutes', () => { expect(CONNECT_WINDOW_MS).toBe(30 * 60_000); });
  it('gives up after 30 minutes in all, keeping the key', async () => {
    fake.on('POST', '/connect/start', startOk());
    fake.on('GET', '/connect/status', { body: { state: 'pending' } });
    expect(await runConnect(deps())).not.toBe(0);
    expect(clock - 1_000_000).toBeGreaterThanOrEqual(CONNECT_WINDOW_MS);
    expect(clock - 1_000_000).toBeLessThan(CONNECT_WINDOW_MS + 60_000);
    expect(existsSync(keyPath)).toBe(true);
    expect(allText()).toMatch(/run connect again/i);
  });

  it('while polling: 429 waits twice the interval; 5xx and no answer keep polling; 401 is removed', async () => {
    fake.on('POST', '/connect/start', startOk('C1', 5), startOk('C2', 5));
    fake.on('GET', '/connect/status', { status: 429, body: {} }, { status: 503, body: {} }, { hang: true }, { status: 401, body: {} }, approvedFor());
    expect(await runConnect(deps())).toBe(0);
    expect(sleeps).toContain(10_000);
    const starts = fake.callsTo('POST', '/connect/start').map((r) => JSON.parse(r.rawBody).keyHash);
    expect(starts).toHaveLength(2);
    expect(starts[0]).not.toBe(starts[1]);   // 401: a new key
  });

  it('a keyId that is not our short id stops, with the key kept', async () => {
    fake.on('POST', '/connect/start', { body: { userCode: 'ABCDEFGH', keyId: '000000000000', verifyUrl: 'https://p', expiresIn: 600, interval: 5 } });
    expect(await runConnect(deps())).not.toBe(0);
    expect(existsSync(keyPath)).toBe(true);
    expect(fake.callsTo('GET', '/connect/status')).toHaveLength(0);
  });
});

describe('CK1 connect: start answers', () => {
  it('409 already_connected: the key is live, approved (the account read from status)', async () => {
    fake.on('POST', '/connect/start', { status: 409, body: { error: 'already_connected' } });
    fake.on('GET', '/connect/status', approvedFor('acct-live'));
    expect(await runConnect(deps())).toBe(0);
    expect(allText()).toContain('acct-live');
  });
  it('409 key_retired: a new key, and start again', async () => {
    fake.on('POST', '/connect/start', { status: 409, body: { error: 'key_retired' } }, startOk());
    fake.on('GET', '/connect/status', approvedFor());
    expect(await runConnect(deps())).toBe(0);
    const starts = fake.callsTo('POST', '/connect/start').map((r) => JSON.parse(r.rawBody).keyHash);
    expect(starts[0]).not.toBe(starts[1]);
    expect(cardKeyHash(fileKey())).toBe(starts[1]);
  });
  it('503 agent_keys_paused: paused, non-zero, at once (no retry)', async () => {
    fake.on('POST', '/connect/start', { status: 503, body: { error: 'agent_keys_paused' } });
    expect(await runConnect(deps())).not.toBe(0);
    expect(fake.callsTo('POST', '/connect/start')).toHaveLength(1);
    expect(allText()).toMatch(/Card coding is paused by Platformless AI/);
  });
  it('404: this service does not offer connecting', async () => {
    fake.on('POST', '/connect/start', { status: 404, body: {} });
    expect(await runConnect(deps())).not.toBe(0);
    expect(allText()).toMatch(/does not offer connecting/i);
  });
  it('no answer to start: tried again (a second start returns the same code)', async () => {
    fake.on('POST', '/connect/start', { hang: true }, startOk());
    fake.on('GET', '/connect/status', approvedFor());
    expect(await runConnect(deps())).toBe(0);
    expect(fake.callsTo('POST', '/connect/start')).toHaveLength(2);
  });
});

describe('CK1 connect: connect/info first, before any key', () => {
  for (const [name, answer, re] of [
    ['disabled', { body: { enabled: false, paused: false } }, /does not offer connecting/i],
    ['paused', { body: { enabled: true, paused: true } }, /paused/i],
    ['no answer', { hang: true }, /cannot reach/i],
  ] as const) {
    it(`${name}: exits non-zero and makes no key`, async () => {
      fake.on('GET', '/connect/info', answer as FakeAnswer);
      expect(await runConnect(deps())).not.toBe(0);
      expect(existsSync(keyPath)).toBe(false);
      expect(fake.callsTo('POST', '/connect/start')).toHaveLength(0);
      expect(allText()).toMatch(re);
    });
  }
});

describe('CK1 connect: a key file already there', () => {
  it('approved under another short id: refused, nothing changed', async () => {
    const key = newCardKey();
    writeSecretFile(keyPath, key);
    fake.on('GET', '/connect/status', { body: { state: 'approved', keyId: '000000000000', account: 'acct-x' } });
    expect(await runConnect(deps())).not.toBe(0);
    expect(fileKey()).toBe(key);
    expect(allText()).not.toContain('pays from acct-x');
  });
  it('approved: prints the account, exits 0, sends no start', async () => {
    writeSecretFile(keyPath, newCardKey());
    fake.on('GET', '/connect/status', approvedFor('acct-old'));
    expect(await runConnect(deps())).toBe(0);
    expect(fake.callsTo('POST', '/connect/start')).toHaveLength(0);
    expect(allText()).toContain('acct-old');
  });
  for (const state of ['pending', 'expired']) {
    it(`${state}: keeps the key and starts with it (closed and started again before approval)`, async () => {
      const key = newCardKey();
      writeSecretFile(keyPath, key);
      fake.on('GET', '/connect/status', { body: { state } }, approvedFor());
      fake.on('POST', '/connect/start', startOk());
      expect(await runConnect(deps())).toBe(0);
      expect(JSON.parse(fake.callsTo('POST', '/connect/start')[0].rawBody).keyHash).toBe(cardKeyHash(key));
      expect(fileKey()).toBe(key);
    });
  }
  for (const state of ['removed', 'denied']) {
    it(`${state}: deletes it and makes a new key`, async () => {
      const key = newCardKey();
      writeSecretFile(keyPath, key);
      fake.on('GET', '/connect/status', { body: { state } }, approvedFor());
      fake.on('POST', '/connect/start', startOk());
      expect(await runConnect(deps())).toBe(0);
      expect(JSON.parse(fake.callsTo('POST', '/connect/start')[0].rawBody).keyHash).not.toBe(cardKeyHash(key));
    });
  }
  it('a key file others can read is refused, nothing sent with it', async () => {
    writeSecretFile(keyPath, newCardKey());
    chmodSync(keyPath, 0o644);
    expect(await runConnect(deps())).not.toBe(0);
    expect(fake.callsTo('POST', '/connect/start')).toHaveLength(0);
    expect(fake.callsTo('GET', '/connect/status')).toHaveLength(0);
    expect(allText()).toMatch(/chmod 600/);
  });
});

describe('CK1 device label', () => {
  it('default: the system family and four random letters, never the host name', () => {
    expect(deviceLabel(undefined, 'linux', () => 'ABCD')).toBe('Linux ABCD');
    expect(deviceLabel(undefined, 'darwin', () => 'ABCD')).toBe('macOS ABCD');
    expect(deviceLabel(undefined, 'win32', () => 'ABCD')).toBe('Windows ABCD');
  });
  it('FABSTIR_DEVICE_LABEL: kept to letters, digits, spaces, . _ - and 40 characters', () => {
    expect(deviceLabel('Jo\'s <work> laptop!', 'linux', () => 'X')).toBe('Jos work laptop');
    expect(deviceLabel('a'.repeat(50), 'linux', () => 'X')).toHaveLength(40);
    expect(() => deviceLabel('!!!', 'linux', () => 'X')).toThrow(/FABSTIR_DEVICE_LABEL/);
  });
  it('the letters are four of A-Z by default', () => {
    expect(deviceLabel(undefined, 'linux')).toMatch(/^Linux [A-Z]{4}$/);
  });
});

describe('CK1 disconnect', () => {
  it('2xx: self-remove with the bearer, then the key file is deleted', async () => {
    const key = newCardKey();
    writeSecretFile(keyPath, key);
    fake.on('POST', '/agents/self-remove', { status: 200, body: {} });
    expect(await runDisconnect(deps())).toBe(0);
    expect(fake.requests.find((r) => r.path === '/agents/self-remove')?.headers.authorization).toBe(`Bearer ${key}`);
    expect(existsSync(keyPath)).toBe(false);
  });
  it('401: already removed: the file is deleted', async () => {
    writeSecretFile(keyPath, newCardKey());
    fake.on('POST', '/agents/self-remove', { status: 401, body: {} });
    expect(await runDisconnect(deps())).toBe(0);
    expect(existsSync(keyPath)).toBe(false);
  });
  it('no answer or a 5xx: the key is kept, non-zero', async () => {
    writeSecretFile(keyPath, newCardKey());
    fake.on('POST', '/agents/self-remove', { hang: true }, { status: 500, body: {} });
    expect(await runDisconnect(deps())).not.toBe(0);
    expect(await runDisconnect(deps())).not.toBe(0);
    expect(existsSync(keyPath)).toBe(true);
  });
  it('no key file: not connected, 0, nothing sent', async () => {
    expect(await runDisconnect(deps())).toBe(0);
    expect(fake.requests.filter((r) => r.path === '/agents/self-remove')).toHaveLength(0);
  });
  it('an unsafe key file is refused, nothing sent', async () => {
    writeSecretFile(keyPath, newCardKey());
    chmodSync(keyPath, 0o644);
    expect(await runDisconnect(deps())).not.toBe(0);
    expect(fake.requests.filter((r) => r.path === '/agents/self-remove')).toHaveLength(0);
  });
});
