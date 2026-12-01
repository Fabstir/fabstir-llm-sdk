import { describe, it, expect } from 'vitest';
import { ModelQueue, MAX_QUEUED_PER_MODEL } from '../../src/openai/model-queue';

/** 0.9.2 (Addendum 2, review rounds 5–7): places counted from reservation; nothing kept once a model is idle. */
describe('ModelQueue', () => {
  it('a model idle again keeps no state, whatever order its tickets ended in', async () => {
    const q = new ModelQueue();
    const a = q.reserve('m')!;
    const b = q.reserve('m')!;
    await a.run(async () => 'done');   // A runs and finishes while B still only holds a place
    await new Promise((r) => setTimeout(r, 0));
    b.release();                         // B never runs
    expect((q as any).counts.size).toBe(0);
    expect((q as any).tails.size).toBe(0);
  });

  it('places: counted at reservation, capped, given back once', async () => {
    const q = new ModelQueue();
    const t = Array.from({ length: MAX_QUEUED_PER_MODEL }, () => q.reserve('m')!);
    expect(q.reserve('m')).toBeNull();
    t[0].release(); t[0].release();
    expect((q as any).counts.get('m')).toBe(MAX_QUEUED_PER_MODEL - 1);
    for (const x of t.slice(1)) x.release();
    expect((q as any).counts.size).toBe(0);
  });
});
