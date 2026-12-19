// CK1 review round 3: one failing test per confirmed finding, written before the fixes.
import { describe, it, expect, vi } from 'vitest';
import { SessionPool } from '../../src/core/SessionPool';
import { CardOpener } from '../../src/card/card-open';

function cardDouble() {
  let n = 0;
  const pending: Array<() => void> = [];
  const card: any = {
    open: vi.fn(async (model: string) => {
      const id = BigInt(++n);
      await new Promise<void>((r) => pending.push(r));
      return { adapter: { id } as any, session: { sessionId: id, jobId: id, model, chainId: 84532 }, depositUsdc: 2 };
    }),
    retire: vi.fn(async () => {}), isSettled: (a: any) => card.settled.has(a), openedAt: (a: any) => card.opened.get(a) ?? 0,
    onSettled: () => {}, now: () => card.clock, idleMs: 1e12, maxAgeMs: 1000, settled: new Set(), opened: new Map(), clock: 0,
  };
  return { card, pending };
}
const poolOf = (card: any, slots = 3) => new SessionPool({ sdk: {} as any, chainId: 84532, models: {}, maxConcurrentSessions: slots, budget: { maxDepositPerSubTask: '2', maxTotalDeposit: '100', maxSubTasks: 1000 }, card });
const tick = () => new Promise((r) => setTimeout(r, 5));

describe('round 3 / M1: a prepare that woke never opens a second session while the model\'s session is in use', () => {
  it('(a) acquire and prepare in the same tick, acquire first: one open', async () => {
    const { card, pending } = cardDouble();
    const pool = poolOf(card);
    const a = pool.acquire('m', {} as any);
    const p = pool.prepare('m', {} as any);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]();
    await a;
    await p;
    await tick();
    expect(card.open).toHaveBeenCalledTimes(1);
  });
  it('(b) the slots busy: the prepare wakes for a slot while the model\'s session is in use: one open for the model', async () => {
    const { card, pending } = cardDouble();
    const pool = poolOf(card, 2);
    const o1 = pool.acquire('o1', {} as any);
    const o2 = pool.acquire('o2', {} as any);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[0](); pending[1]();
    const [a1, a2] = [await o1, await o2];             // both slots taken
    const title = pool.acquire('m', {} as any);        // waits for a slot
    const prep = pool.prepare('m', {} as any);           // waits behind it
    await pool.release(a1.adapter, a1.session);          // a slot: the title opens m
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    pending[2]();
    await title;                                         // m in use by the title (not cached)
    await pool.release(a2.adapter, a2.session);          // a slot: the prepare wakes
    await prep;
    await tick();
    expect(card.open.mock.calls.filter((c: any[]) => c[0] === 'm')).toHaveLength(1);
  });
});

describe('round 3 / M2: a request that left while it waited for the open never takes a session', () => {
  it('the aborted waiter gets AbortError; the session lands in the cache for the next request', async () => {
    const { card, pending } = cardDouble();
    const pool = poolOf(card);
    const prep = pool.prepare('m', {} as any);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const ac = new AbortController();
    const waiter = pool.acquire('m', {} as any, ac.signal);
    await tick();
    ac.abort();
    pending[0]();
    await expect(waiter).rejects.toMatchObject({ name: 'AbortError' });
    await prep;
    expect(pool.hasSessionFor('m')).toBe(true);
    const next = await pool.acquire('m', {} as any);
    expect(next.session.sessionId).toBe(1n);
    expect(card.open).toHaveBeenCalledTimes(1);
    expect(card.retire).not.toHaveBeenCalled();
  });
});

describe('round 3 / MINOR 3-4: aged and settled sessions', () => {
  it('release keeps the fresh session and retires an aged cached one', async () => {
    const { card, pending } = cardDouble();
    const pool = poolOf(card);
    const a = pool.acquire('m', {} as any);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]();
    const s1 = await a;
    card.opened.set(s1.adapter, 0);
    const b = pool.acquire('m', {} as any);   // s1 in use: a second session for m
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1]();
    const s2 = await b;
    card.opened.set(s2.adapter, 900);
    await pool.release(s1.adapter, s1.session);   // cached
    card.clock = 1000;                            // s1 aged (max age 1000), s2 not
    await pool.release(s2.adapter, s2.session);
    expect(card.retire).toHaveBeenCalledWith(s1.adapter, s1.session);
    const next = await pool.acquire('m', {} as any);
    expect(next.adapter).toBe(s2.adapter);
    expect(card.open).toHaveBeenCalledTimes(2);
  });
  it('a settled or aged session in use is not live', async () => {
    const { card, pending } = cardDouble();
    const pool = poolOf(card);
    const a = pool.acquire('m', {} as any);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]();
    const s = await a;
    card.opened.set(s.adapter, 0);
    expect(pool.hasSessionFor('m')).toBe(true);
    card.settled.add(s.adapter);
    expect(pool.hasSessionFor('m')).toBe(false);
    card.settled.clear();
    card.clock = 1000;
    expect(pool.hasSessionFor('m')).toBe(false);
  });
});

describe('round 3 / MINOR 5: the first session-auth delivery is bounded', () => {
  it('a register that never answers fails within 20 s: reported to session/end, counted', async () => {
    vi.useFakeTimers();
    try {
      const reportEnd = vi.fn(async () => {});
      const count = vi.fn();
      const opener = new CardOpener({ now: () => 0, chainId: 84532, creditsUrl: 'u', state: { addJob: vi.fn(), removePendingKey: vi.fn() }, reportEnd, breaker: { count } } as any);
      const p = (opener as any).register(
        { getSessionManager: () => ({ registerDelegatedSession: () => new Promise(() => {}) }) },
        { address: '0xh', apiUrl: 'https://h' }, 'm', 2_000_000n,
        { kind: 'ok', sessionId: 5n, jobId: 5n, authorisation: { scheme: 's', signature: 'x', clientAddress: 'c' }, idempotencyKey: 'k' },
      ).then(() => 'ok', (e: any) => e);
      await vi.advanceTimersByTimeAsync(20_001);
      const e = await p;
      expect(e.code).toBe('CARD_SESSION_SETUP_FAILED');
      expect(reportEnd).toHaveBeenCalledWith(5n);
      expect(count).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
