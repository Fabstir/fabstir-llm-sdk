// CK1 D19, D22-D26: the pool's card branch. Sessions come from the card opener and leave through card retire: never a
// chain write, never the payment manager.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SessionPool } from '../../src/core/SessionPool';
import type { CardBranch } from '../../src/types';

let clock: number;
let opens: number;
let pending: Array<{ resolve: () => void }>;
let settledHandler: ((a: any) => void) | undefined;
let card: CardBranch & { open: ReturnType<typeof vi.fn>; retire: ReturnType<typeof vi.fn> };
const settled = new Set<any>();
const openedAt = new Map<any, number>();

function adapter(id: number) { return { id, endSession: vi.fn(async () => { throw new Error('the pool must retire through the card branch'); }) } as any; }

function makeCard(opts: { gate?: boolean } = {}) {
  card = {
    open: vi.fn(async (model: string, _remaining: bigint) => {
      opens += 1;
      const n = opens;
      if (opts.gate) await new Promise<void>((resolve) => pending.push({ resolve }));
      const a = adapter(n);
      openedAt.set(a, clock);
      return { adapter: a, session: { sessionId: BigInt(n), jobId: BigInt(n), model, chainId: 84532 }, depositUsdc: 2 };
    }),
    retire: vi.fn(async () => {}),
    isSettled: (a: any) => settled.has(a),
    openedAt: (a: any) => openedAt.get(a) ?? 0,
    onSettled: (h: (a: any) => void) => { settledHandler = h; },
    now: () => clock,
    idleMs: 30 * 60_000,
    maxAgeMs: 225 * 60_000,
  } as any;
  return card;
}

const sdk = { getPaymentManager: () => { throw new Error('payment manager touched in card mode'); } } as any;
function pool(maxSessions = 3, maxTotal = '6', c = makeCard()) {
  return new SessionPool({ sdk, chainId: 84532, models: {}, maxConcurrentSessions: maxSessions, budget: { maxDepositPerSubTask: '2', maxTotalDeposit: maxTotal, maxSubTasks: 1000 }, proofGracePeriodMs: 0, card: c });
}
const cfg = { chainId: 84532, depositAmount: '2' };

beforeEach(() => { clock = 0; opens = 0; pending = []; settledHandler = undefined; settled.clear(); openedAt.clear(); });

describe('CK1 the pool\'s card branch', () => {
  it('needs no private key or signer', () => {
    expect(() => pool()).not.toThrow();
  });

  it('opens through the card branch with what is left of the daemon\'s budget, in µUSDC', async () => {
    const p = pool(3, '6');
    await p.acquire('m', cfg);
    await p.acquire('n', cfg);
    expect(card.open.mock.calls.map((c) => c[1])).toEqual([6_000_000n, 4_000_000n]);
    expect(p.getTotalDeposit()).toBe(4);
  });

  it('a released session is cached and reused without a new open', async () => {
    const p = pool();
    const a = await p.acquire('m', cfg);
    await p.release(a.adapter, a.session);
    const b = await p.acquire('m', cfg);
    expect(b.adapter).toBe(a.adapter);
    expect(opens).toBe(1);
  });

  it('retire goes through the card branch; never the payment manager; the slot and the budget come back', async () => {
    const p = pool(1);
    const a = await p.acquire('m', cfg);
    await p.release(a.adapter, a.session, { retire: true });
    expect(card.retire).toHaveBeenCalledWith(a.adapter, a.session);
    expect(p.getTotalDeposit()).toBe(0);
    await p.acquire('m', cfg);   // the one slot is free again
  });

  it('an open that fails gives its slot back and caches nothing', async () => {
    const p = pool(1);
    card.open.mockRejectedValueOnce(Object.assign(new Error('no'), { code: 'CARD_NO_CREDITS' }));
    await expect(p.acquire('m', cfg)).rejects.toMatchObject({ code: 'CARD_NO_CREDITS' });
    expect(p.hasSessionFor('m')).toBe(false);
    await p.acquire('m', cfg);
  });

  it('D19: the client left while it opened: the session is KEPT for the next request, the caller told it aborted', async () => {
    const c = makeCard({ gate: true });
    const p = pool(1, '6', c);
    const ac = new AbortController();
    const first = p.acquire('m', cfg, ac.signal);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    ac.abort();
    pending[0].resolve();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(p.hasSessionFor('m')).toBe(true);
    expect(c.retire).not.toHaveBeenCalled();
    const second = await p.acquire('m', cfg);   // the one slot came back; the kept session serves it
    expect(second.session.sessionId).toBe(1n);
    expect(opens).toBe(1);
  });

  it('D19: kept when one is already cached for the model? No: the extra one is retired', async () => {
    const c = makeCard({ gate: true });
    const p = pool(3, '6', c);
    const ac = new AbortController();
    const a1 = p.acquire('m', cfg);
    const a2 = p.acquire('m', cfg, ac.signal);
    await vi.waitFor(() => expect(pending).toHaveLength(1));   // one model's opens are one at a time (review round 2)
    pending[0].resolve();
    const one = await a1;
    await vi.waitFor(() => expect(pending).toHaveLength(2));   // a1's session is in use: a2 opens its own
    await p.release(one.adapter, one.session);   // cached
    ac.abort();
    pending[1].resolve();
    await expect(a2).rejects.toMatchObject({ name: 'AbortError' });
    expect(c.retire).toHaveBeenCalledTimes(1);
  });

  it('D23: settled while cached: retired at once, no longer offered', async () => {
    const p = pool();
    const a = await p.acquire('m', cfg);
    await p.release(a.adapter, a.session);
    settled.add(a.adapter);
    settledHandler!(a.adapter);
    await vi.waitFor(() => expect(card.retire).toHaveBeenCalledWith(a.adapter, a.session));
    expect(p.hasSessionFor('m')).toBe(false);
  });

  it('D23: settled while in use: retired at its release, not cached', async () => {
    const p = pool();
    const a = await p.acquire('m', cfg);
    settled.add(a.adapter);
    settledHandler!(a.adapter);
    expect(card.retire).not.toHaveBeenCalled();
    await p.release(a.adapter, a.session);
    expect(card.retire).toHaveBeenCalledTimes(1);
    expect(p.hasSessionFor('m')).toBe(false);
  });

  it('D24: a session 3 h 45 min old is retired at release; a cached one that aged is replaced at acquire', async () => {
    const p = pool();
    const a = await p.acquire('m', cfg);
    clock = 225 * 60_000;
    await p.release(a.adapter, a.session);
    expect(card.retire).toHaveBeenCalledTimes(1);
    const b = await p.acquire('m', cfg);
    await p.release(b.adapter, b.session);   // cached at its open time
    clock += 225 * 60_000;
    const c = await p.acquire('m', cfg);
    expect(c.adapter).not.toBe(b.adapter);
    expect(card.retire).toHaveBeenCalledWith(b.adapter, b.session);
  });

  it('D24: the idle sweep retires cached sessions idle 30 min or aged; keeps the rest', async () => {
    const p = pool();
    const a = await p.acquire('m', cfg);
    const b = await p.acquire('n', cfg);
    await p.release(a.adapter, a.session);
    clock = 10 * 60_000;
    await p.release(b.adapter, b.session);
    clock = 30 * 60_000;
    expect(await p.retireIdle()).toBe(1);
    expect(card.retire).toHaveBeenCalledWith(a.adapter, a.session);
    expect(p.hasSessionFor('m')).toBe(false);
    expect(p.hasSessionFor('n')).toBe(true);
    clock = 40 * 60_000;
    expect(await p.retireIdle()).toBe(1);
  });

  it('D30: prepare opens and parks one session per model; concurrent prepares share it; a live one needs none', async () => {
    const c = makeCard({ gate: true });
    const p = pool(3, '6', c);
    const x = p.prepare('m', cfg);
    const y = p.prepare('m', cfg);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0].resolve();
    await Promise.all([x, y]);
    expect(opens).toBe(1);
    expect(p.hasSessionFor('m')).toBe(true);
    await p.prepare('m', cfg);
    expect(opens).toBe(1);
  });

  it('D30: prepare opens nothing while the model\'s session is in use by another request', async () => {
    const p = pool();
    await p.acquire('m', cfg);   // in use, not released
    await p.prepare('m', cfg);
    expect(opens).toBe(1);
  });

  it('D22/D26: destroy retires every session through the card branch, never a chain call', async () => {
    const p = pool();
    const a = await p.acquire('m', cfg);
    const b = await p.acquire('n', cfg);
    await p.release(a.adapter, a.session);
    await p.destroy();
    expect(card.retire).toHaveBeenCalledWith(a.adapter, a.session);
    expect(card.retire).toHaveBeenCalledWith(b.adapter, b.session);
    expect(p.hasSessionFor('m')).toBe(false);
    expect(p.getTotalDeposit()).toBe(0);
  });
});
