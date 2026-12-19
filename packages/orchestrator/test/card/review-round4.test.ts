// CK1 review round 4 (no MAJOR): its two MINORs, one failing test each, written before the fixes.
import { describe, it, expect, vi } from 'vitest';
import { SessionPool } from '../../src/core/SessionPool';

function card(opts: { budgetFloor?: bigint } = {}) {
  let n = 0;
  const opened = new Map<any, number>();
  const c: any = {
    clock: 0,
    open: vi.fn(async (model: string, remaining: bigint) => {
      if (opts.budgetFloor !== undefined && remaining < opts.budgetFloor) throw Object.assign(new Error('Budget exceeded'), { code: 'CAP_EXCEEDED_SDK_BUDGET' });
      const id = BigInt(++n);
      const adapter: any = { id };
      opened.set(adapter, c.clock);
      return { adapter, session: { sessionId: id, jobId: id, model, chainId: 84532 }, depositUsdc: 2 };
    }),
    retire: vi.fn(async () => {}), isSettled: () => false, openedAt: (a: any) => opened.get(a) ?? 0, onSettled: () => {},
    now: () => c.clock, idleMs: 1e12, maxAgeMs: 1000,
  };
  return c;
}

describe('round 4 / MINOR 1: a session whose request was cancelled is not live', () => {
  it('in use by a request whose client left (Esc): not live, so a resend gets the gate\'s own answer', async () => {
    const c = card();
    const pool = new SessionPool({ sdk: {} as any, chainId: 84532, models: {}, maxConcurrentSessions: 3, budget: { maxDepositPerSubTask: '2', maxTotalDeposit: '10', maxSubTasks: 1000 }, card: c });
    const ac = new AbortController();
    const s = await pool.acquire('m', {} as any, ac.signal);
    expect(pool.hasSessionFor('m')).toBe(true);
    ac.abort();
    expect(pool.hasSessionFor('m')).toBe(false);
    await pool.release(s.adapter, s.session, { retire: true });
  });
  it('the same for a session taken from the cache', async () => {
    const c = card();
    const pool = new SessionPool({ sdk: {} as any, chainId: 84532, models: {}, maxConcurrentSessions: 3, budget: { maxDepositPerSubTask: '2', maxTotalDeposit: '10', maxSubTasks: 1000 }, card: c });
    const first = await pool.acquire('m', {} as any);
    await pool.release(first.adapter, first.session);   // cached
    const ac = new AbortController();
    const s = await pool.acquire('m', {} as any, ac.signal);
    expect(s.adapter).toBe(first.adapter);
    ac.abort();
    expect(pool.hasSessionFor('m')).toBe(false);
  });
  it('a cached session is not judged by the signal of the request that last used it', async () => {
    const c = card();
    const pool = new SessionPool({ sdk: {} as any, chainId: 84532, models: {}, maxConcurrentSessions: 3, budget: { maxDepositPerSubTask: '2', maxTotalDeposit: '10', maxSubTasks: 1000 }, card: c });
    const ac = new AbortController();
    const s = await pool.acquire('m', {} as any, ac.signal);
    await pool.release(s.adapter, s.session);   // finished, cached
    ac.abort();                                  // the response's 'close' after it ended
    expect(pool.hasSessionFor('m')).toBe(true);
    const again = await pool.acquire('m', {} as any);
    expect(again.adapter).toBe(s.adapter);
  });
});

describe('round 4 / MINOR 2: a prepared replacement never fails for budget while the leaving session still holds its share', () => {
  it('aged in use, budget full: prepare opens nothing (the request waits and is served after the release)', async () => {
    const c = card({ budgetFloor: 2_000_000n });
    const pool = new SessionPool({ sdk: {} as any, chainId: 84532, models: {}, maxConcurrentSessions: 2, budget: { maxDepositPerSubTask: '2', maxTotalDeposit: '4', maxSubTasks: 1000 }, card: c });
    const f = await pool.acquire('fast', {} as any);
    await pool.release(f.adapter, f.session);    // fast cached (2 held)
    const d = await pool.acquire('deep', {} as any);   // deep in use (4 held)
    c.clock = 1000;                                     // deep ages during its turn
    await expect(pool.prepare('deep', {} as any)).resolves.toBeUndefined();
    expect(c.open.mock.calls.map((x: any[]) => x[0])).toEqual(['fast', 'deep']);   // no refused third open
    await pool.release(d.adapter, d.session);           // deep retired: its share back
    const served = await pool.acquire('deep', {} as any);
    expect(served.session.sessionId).toBe(3n);
  });
  it('with room in the budget, the replacement is prepared at once', async () => {
    const c = card({ budgetFloor: 2_000_000n });
    const pool = new SessionPool({ sdk: {} as any, chainId: 84532, models: {}, maxConcurrentSessions: 3, budget: { maxDepositPerSubTask: '2', maxTotalDeposit: '10', maxSubTasks: 1000 }, card: c });
    const d = await pool.acquire('deep', {} as any);
    c.clock = 1000;
    await pool.prepare('deep', {} as any);
    expect(c.open).toHaveBeenCalledTimes(2);
    await pool.release(d.adapter, d.session);
    expect(c.retire).toHaveBeenCalledWith(d.adapter, d.session);
  });
});
