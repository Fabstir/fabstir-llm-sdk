// Held for the next orchestrator release (after 0.11.0): connect's small changes from the node dev's facts of 18 Dec and
// from their connect-as-kit.mjs. Written before the code.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FakeCardService, FakeAnswer } from './fake-card-service';
import { CardService, CardServiceError } from '../../src/card/card-service';
import { runConnect, deviceLabel } from '../../src/card/connect';
import { cardKeyHash, shortId, newCardKey } from '../../src/card/secrets';

let fake: FakeCardService;
let keyPath: string;
let out: string[];
let sleeps: number[];
let clock: number;
beforeEach(async () => {
  fake = new FakeCardService();
  await fake.start();
  keyPath = join(mkdtempSync(join(tmpdir(), 'ck1-held-')), '.fabstir', 'card.key');
  out = []; sleeps = []; clock = 0;
  fake.on('GET', '/connect/info', { body: { enabled: true, paused: false } });
});
afterEach(async () => { await fake.stop(); });
const deps = () => ({
  service: new CardService({ baseUrl: fake.url, readTimeoutMs: 300 }), keyPath, platform: 'linux' as NodeJS.Platform,
  out: (l: string) => out.push(l), err: (l: string) => out.push(l),
  sleep: async (ms: number) => { sleeps.push(ms); clock += ms; }, now: () => clock,
});
const start = (expiresIn = 600, interval = 5): ((r: any) => FakeAnswer) => (r) => ({
  body: { userCode: 'ABCD-EFGH', keyId: JSON.parse(r.rawBody).keyHash.slice(0, 12), verifyUrl: 'https://p/connect', expiresIn, interval },
});
const approved = (r: any): FakeAnswer => ({ body: { state: 'approved', keyId: shortId(cardKeyHash(String(r.headers.authorization).slice(7))), account: 'acct' } });

describe('connect, held for the next release', () => {
  it('the code\'s lifetime is what the service says is left (expiresIn), not a fixed ten minutes', async () => {
    fake.on('POST', '/connect/start', start(420));
    fake.on('GET', '/connect/status', approved);
    await runConnect(deps());
    expect(out.join('\n')).toMatch(/lasts 7 minutes/);
    expect(out.join('\n')).not.toMatch(/ten minutes/);
  });
  it('a code with under a minute left says one minute', async () => {
    fake.on('POST', '/connect/start', start(20));   // rounds to 0: still "1 minute"
    fake.on('GET', '/connect/status', approved);
    await runConnect(deps());
    expect(out.join('\n')).toMatch(/lasts 1 minute\b/);
  });
  it('tells the user to approve only if the name and the short id match', async () => {
    fake.on('POST', '/connect/start', start());
    fake.on('GET', '/connect/status', approved);
    await runConnect(deps());
    expect(out.join('\n')).toMatch(/Only approve it if the name and the short id match/);
  });
  it('default names use consonants only (never a word)', () => {
    for (let i = 0; i < 50; i++) expect(deviceLabel(undefined, 'linux')).toMatch(/^Linux [BCDFGHJKLMNPQRSTVWXZ]{4}$/);
  });
  it('a 429 carrying retryAfter in its body: that wait, on start and while polling', async () => {
    fake.on('POST', '/connect/start', { status: 429, body: { error: 'rate_limited', retryAfter: 30 } }, start(600, 5));
    fake.on('GET', '/connect/status', { status: 429, body: { error: 'rate_limited', retryAfter: 7 } }, approved);
    expect(await runConnect(deps())).toBe(0);
    expect(sleeps).toContain(30_000);
    expect(sleeps).toContain(7_000);
  });
  it('the client reads retryAfter from the body when no header carries it', async () => {
    fake.on('GET', '/connect/status', { status: 429, body: { retryAfter: 9 } });
    const e: any = await new CardService({ baseUrl: fake.url, readTimeoutMs: 300 }).connectStatus(newCardKey()).catch((x) => x);
    expect(e).toBeInstanceOf(CardServiceError);
    expect(e.retryAfterMs).toBe(9_000);
  });
});
