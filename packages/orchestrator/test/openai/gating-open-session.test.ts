/**
 * 0.10.3 G1 (node dev item 2): the allowance is spent when a session is OPENED. A request a live session of its model can
 * serve passes the gate with an allowance of 0; one that would need a new session is refused 402 as before. An
 * unauthorized delegate is always refused.
 */
import { describe, it, expect, vi } from 'vitest';
import { makeAuthGate } from '../../src/openai/gating';
import { hostRefusal, failureBody } from '../../src/openai/errors';

function res() {
  const r: any = {};
  r.status = vi.fn(() => r); r.json = vi.fn((o: any) => { r.body = o; return r; });
  return r;
}
const run = async (gate: any, model = 'deep') => {
  const r = res(); const next = vi.fn();
  await makeAuthGate(gate)({ body: { model } }, r, next);
  return { r, next };
};

describe('makeAuthGate', () => {
  it('allowance 0 and a live session of the request\'s model: passes', async () => {
    const hasOpenSession = vi.fn((m: string) => m === 'deep');
    const { next, r } = await run({ check: async () => ({ authorized: true, allowanceRemaining: 0n }), hasOpenSession });
    expect(next).toHaveBeenCalled();
    expect(r.status).not.toHaveBeenCalled();
    expect(hasOpenSession).toHaveBeenCalledWith('deep');
  });

  it('allowance 0 and no live session of that model: 402 as before', async () => {
    const { next, r } = await run({ check: async () => ({ authorized: true, allowanceRemaining: 0n }), hasOpenSession: () => false });
    expect(next).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(402);
    expect(r.body.error.type).toBe('authorization_required');
  });

  it('not authorized: 402 even with a live session', async () => {
    const { next, r } = await run({ check: async () => ({ authorized: false, allowanceRemaining: 5n }), hasOpenSession: () => true });
    expect(next).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(402);
  });

  it('allowance left: passes without asking the pool', async () => {
    const hasOpenSession = vi.fn(() => false);
    const { next } = await run({ check: async () => ({ authorized: true, allowanceRemaining: 1n }), hasOpenSession });
    expect(next).toHaveBeenCalled();
    expect(hasOpenSession).not.toHaveBeenCalled();
  });

  it('a gate without hasOpenSession behaves as before', async () => {
    const { next, r } = await run({ check: async () => ({ authorized: true, allowanceRemaining: 0n }) });
    expect(next).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(402);
  });
});

it('the pool\'s CAP_EXCEEDED_ALLOWANCE (a new session the allowance cannot fund) is answered 402 authorization_required', () => {
  const err: any = Object.assign(new Error('Allowance exceeded'), { code: 'CAP_EXCEEDED_ALLOWANCE' });
  expect(hostRefusal(err)).toMatchObject({ status: 402, type: 'authorization_required' });
  expect(failureBody(err).type).toBe('authorization_required');
});
