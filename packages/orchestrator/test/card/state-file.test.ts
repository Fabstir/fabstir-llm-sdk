import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FakeCardService, FakeAnswer } from './fake-card-service';
import { CardService } from '../../src/card/card-service';
import { CardStateFile, classifyEnd, EndReporter, JOB_MAX_AGE_MS } from '../../src/card/state-file';
import { newCardKey } from '../../src/card/secrets';

const key = newCardKey();
let dir: string;
let path: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ck1-state-')); path = join(dir, '.fabstir', 'card-sessions.json'); });

describe('CK1 D27: the state file', () => {
  it('starts empty; jobs and pending keys are written at once, 0600, and read back by a new instance', () => {
    const s = new CardStateFile(path);
    s.load();
    expect(s.jobs()).toEqual([]);
    s.addJob(12n, 1000);
    s.addPendingKey('idem-1', 2000);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const t = new CardStateFile(path);
    t.load();
    expect(t.jobs()).toEqual([{ jobId: 12n, openedAt: 1000 }]);
    expect(t.pendingKeys()).toEqual([{ idempotencyKey: 'idem-1', since: 2000 }]);
    t.removeJob(12n);
    t.removePendingKey('idem-1');
    const u = new CardStateFile(path);
    u.load();
    expect(u.jobs()).toEqual([]);
    expect(u.pendingKeys()).toEqual([]);
  });
  it('a job is recorded once', () => {
    const s = new CardStateFile(path);
    s.load();
    s.addJob(5n, 1); s.addJob(5n, 2);
    expect(s.jobs()).toHaveLength(1);
  });
  it('a file that is not ours is refused at load, named, not overwritten', () => {
    const s = new CardStateFile(join(dir, 'bad.json'));
    writeFileSync(join(dir, 'bad.json'), '{not json');
    expect(() => s.load()).toThrow(/bad\.json/);
    expect(readFileSync(join(dir, 'bad.json'), 'utf8')).toBe('{not json');
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ jobs: [{ jobId: 'x' }], pendingKeys: [] }));
    expect(() => s.load()).toThrow();
  });
  it('the file holds job ids and idempotency keys only: never a card key', () => {
    const s = new CardStateFile(path);
    s.load();
    s.addJob(7n, 1);
    expect(readFileSync(path, 'utf8')).not.toMatch(/fc1_/);
  });
});

describe('CK1 D27: session/end answers (node dev, addition a)', () => {
  const a = (status: number, body: Record<string, unknown> = {}) => ({ kind: 'answer' as const, status, body });
  it('200 settled or ending: gone; 200 pending: keep', () => {
    expect(classifyEnd(a(200, { status: 'settled' }))).toBe('gone');
    expect(classifyEnd(a(200, { status: 'ending' }))).toBe('gone');
    expect(classifyEnd(a(200, { status: 'pending' }))).toBe('keep');
    expect(classifyEnd(a(200, {}))).toBe('keep');
  });
  it('409 IN_USE keep; 409 HOST_CANNOT / NOT_A_CHAT and 404 final; 401 unreportable', () => {
    expect(classifyEnd(a(409, { reason: 'IN_USE' }))).toBe('keep');
    expect(classifyEnd(a(409, { reason: 'HOST_CANNOT' }))).toBe('gone');
    expect(classifyEnd(a(409, { reason: 'NOT_A_CHAT' }))).toBe('gone');
    expect(classifyEnd(a(404))).toBe('gone');
    expect(classifyEnd(a(401))).toBe('unreportable');
  });
  it('no answer, a 5xx, anything else: keep and ask again', () => {
    expect(classifyEnd({ kind: 'no-answer', timedOut: true })).toBe('keep');
    expect(classifyEnd(a(503))).toBe('keep');
    expect(classifyEnd(a(409, { reason: 'SOMETHING' }))).toBe('keep');
  });
});

describe('CK1 D27 + O7: the reporter', () => {
  let fake: FakeCardService;
  let state: CardStateFile;
  let clock: number;
  let reporter: EndReporter;
  let sleeps: number[];
  beforeEach(async () => {
    fake = new FakeCardService();
    await fake.start();
    state = new CardStateFile(path);
    state.load();
    clock = 50 * 3600_000;
    sleeps = [];
    reporter = new EndReporter({
      service: new CardService({ baseUrl: fake.url, readTimeoutMs: 300 }), cardKey: () => key, state,
      now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; }, log: vi.fn(),
    });
  });
  afterEach(async () => { await fake.stop(); });
  const ends = () => fake.callsTo('POST', '/session/end').map((r) => JSON.parse(r.rawBody).jobId);

  it('report: gone removes the job; keep keeps it and asks again later; 401 keeps it', async () => {
    state.addJob(1n, clock); state.addJob(2n, clock); state.addJob(3n, clock);
    fake.on('POST', '/session/end', (r): FakeAnswer => {
      const id = JSON.parse(r.rawBody).jobId;
      return id === '1' ? { body: { status: 'ending' } } : id === '2' ? { body: { status: 'pending' } } : { status: 401, body: {} };
    });
    expect(await reporter.report(1n)).toBe('gone');
    expect(await reporter.report(2n)).toBe('keep');
    expect(await reporter.report(3n)).toBe('unreportable');
    expect(state.jobs().map((j) => j.jobId)).toEqual([2n, 3n]);
    fake.on('POST', '/session/end', { body: { status: 'settled' } });
    await reporter.retryKept();
    expect(ends().slice(3)).toEqual(['2']);   // only the kept one is asked again, never the unreportable
    expect(state.jobs().map((j) => j.jobId)).toEqual([3n]);
  });

  it('start-up: jobs under 4 h are reported, older ones dropped unasked; a service that is down keeps them', async () => {
    state.addJob(10n, clock - JOB_MAX_AGE_MS - 1);
    state.addJob(11n, clock - 1000);
    fake.on('POST', '/session/end', { hang: true });
    await reporter.startUp(reporter.snapshot());
    expect(ends()).toEqual(['11']);
    expect(state.jobs().map((j) => j.jobId)).toEqual([11n]);
    fake.on('POST', '/session/end', { body: { status: 'ending' } });
    await reporter.startUp(reporter.snapshot());
    expect(state.jobs()).toEqual([]);
  });

  it('the age limit is four hours', () => { expect(JOB_MAX_AGE_MS).toBe(4 * 3600_000); });
  it('kept jobs are dropped at four hours', async () => {
    state.addJob(20n, clock);
    fake.on('POST', '/session/end', { status: 409, body: { reason: 'IN_USE' } });
    await reporter.report(20n);
    clock += JOB_MAX_AGE_MS;
    await reporter.retryKept();
    expect(state.jobs()).toEqual([]);
  });

  it('follow-up: done → session/end with the job; the key never kept', async () => {
    fake.on('GET', '/session-key/*', { body: { state: 'done', jobId: '44' } });
    fake.on('POST', '/session/end', { body: { status: 'ending' } });
    await reporter.followUp('idem-9');
    expect(fake.requests.find((r) => r.path.startsWith('/session-key/'))?.path).toBe('/session-key/idem-9');
    expect(ends()).toEqual(['44']);
    expect(state.pendingKeys()).toEqual([]);
  });
  it('follow-up: none → forgotten', async () => {
    fake.on('GET', '/session-key/*', { body: { state: 'none' } });
    await reporter.followUp('idem-9');
    expect(ends()).toEqual([]);
    expect(state.pendingKeys()).toEqual([]);
  });
  it('follow-up: pending → kept in the file, asked each minute for ten minutes, then left for the next start', async () => {
    fake.on('GET', '/session-key/*', { body: { state: 'pending' } });
    await reporter.followUp('idem-9');
    expect(fake.requests.filter((r) => r.path.startsWith('/session-key/'))).toHaveLength(11);
    expect(sleeps).toEqual(Array(10).fill(60_000));
    expect(state.pendingKeys().map((k) => k.idempotencyKey)).toEqual(['idem-9']);
  });
  it('follow-up: pending, then done within the ten minutes → ended, the key removed', async () => {
    fake.on('GET', '/session-key/*', { body: { state: 'pending' } }, { body: { state: 'pending' } }, { body: { state: 'done', jobId: '45' } });
    fake.on('POST', '/session/end', { body: { status: 'ending' } });
    await reporter.followUp('idem-9');
    expect(ends()).toEqual(['45']);
    expect(state.pendingKeys()).toEqual([]);
  });
  it('start-up: each pending key asked once more; done is ended; none forgets it; pending KEEPS it (review round 1)', async () => {
    state.addPendingKey('k-done', clock - 1000);
    state.addPendingKey('k-pending', clock - 1000);
    fake.on('GET', '/session-key/*', (r): FakeAnswer => (r.path.endsWith('k-done') ? { body: { state: 'done', jobId: '60' } } : { body: { state: 'pending' } }));
    fake.on('POST', '/session/end', { body: { status: 'ending' } });
    await reporter.startUp(reporter.snapshot());
    expect(ends()).toEqual(['60']);
    expect(state.pendingKeys().map((k) => k.idempotencyKey)).toEqual(['k-pending']);
  });
  it('a follow-up that cannot reach the service treats it as pending', async () => {
    fake.on('GET', '/session-key/*', { hang: true });
    await reporter.followUp('idem-x');
    expect(state.pendingKeys().map((k) => k.idempotencyKey)).toEqual(['idem-x']);
  });
});

describe('CK1: the state file path default', () => {
  it('~/.fabstir/card-sessions.json', async () => {
    const { defaultStatePath } = await import('../../src/card/state-file');
    expect(defaultStatePath('/h')).toBe(join('/h', '.fabstir', 'card-sessions.json'));
    expect(existsSync(path)).toBe(false);
  });
});
