import { describe, it, expect } from 'vitest';
import {
  CARD_ANSWERS, CardError, cardError, sizeHold, creditsCode, RefusalMemory, Breaker, OpenLimiter, MIN_HOLD_MICRO,
} from '../../src/card/card-refusals';

const h = (o: Partial<Record<string, bigint>> = {}) => ({
  availableMicro: 10_000_000n, heldMicro: 0n, spentInWindowMicro: 0n, dailyCapMicro: 20_000_000n, sessionCapMicro: 5_000_000n, ...o,
});

describe('CK1 D31: card codes', () => {
  it('statuses and types as the plan', () => {
    expect(CARD_ANSWERS.CARD_NO_CREDITS).toEqual({ status: 402, type: 'payment_required' });
    expect(CARD_ANSWERS.CARD_CREDITS_HELD).toEqual({ status: 402, type: 'payment_required' });
    expect(CARD_ANSWERS.CARD_DISCONNECTED).toEqual({ status: 401, type: 'authentication_error' });
    expect(CARD_ANSWERS.CARD_PAUSED.status).toBe(503);
    expect(CARD_ANSWERS.CARD_DAILY_CAP).toEqual({ status: 429, type: 'rate_limit_error' });
    expect(CARD_ANSWERS.CARD_OPENS_RATE).toEqual({ status: 429, type: 'rate_limit_error' });
    expect(CARD_ANSWERS.CARD_HOST_REFUSED).toEqual({ status: 403, type: 'permission_error' });
    expect(CARD_ANSWERS.CARD_REFUSED).toEqual({ status: 403, type: 'permission_error' });
    for (const c of ['CARD_SERVICE_UNAVAILABLE', 'CARD_OPEN_UNCERTAIN', 'CARD_STOPPED', 'CARD_NO_HOST', 'CARD_NOT_READY'] as const) {
      expect(CARD_ANSWERS[c]).toEqual({ status: 503, type: 'server_error' });
    }
  });
  it('the messages tell the person what to do', () => {
    expect(cardError('CARD_NO_CREDITS', {}, 'https://buy.example/credits').message)
      .toBe('You have no card credits left: buy credits at https://buy.example/credits.');
    expect(cardError('CARD_CREDITS_HELD', {}).message).toMatch(/held by sessions still open on another computer or on the web page/);
    expect(cardError('CARD_DISCONNECTED', {}).message).toBe('This computer was disconnected from your account: run connect again.');
    expect(cardError('CARD_PAUSED', {}).message).toBe('Card coding is paused by Platformless AI.');
    expect(cardError('CARD_HOST_REFUSED', { reason: 'HOST_PRIVATE' }).message).toContain('HOST_PRIVATE');
    expect(cardError('CARD_STOPPED', { why: 'the host refused two sessions' }).message).toContain('the host refused two sessions');
    const e = cardError('CARD_NO_HOST', { model: 'r:f.gguf' });
    expect(e).toBeInstanceOf(CardError);
    expect(e.code).toBe('CARD_NO_HOST');
    expect(e.message).toContain('r:f.gguf');
  });
});

describe('CK1 D15: sizing the hold', () => {
  it('the smallest of the deposit, the session cap, what is available and what is left of the day', () => {
    expect(sizeHold(h(), 2_000_000n)).toEqual({ hold: 2_000_000n });
    expect(sizeHold(h({ sessionCapMicro: 1_500_000n }), 2_000_000n)).toEqual({ hold: 1_500_000n });
    expect(sizeHold(h({ availableMicro: 1_200_000n }), 2_000_000n)).toEqual({ hold: 1_200_000n });
    expect(sizeHold(h({ dailyCapMicro: 3_000_000n, spentInWindowMicro: 2_100_000n }), 2_000_000n)).toEqual({ hold: 900_000n });
  });
  it('exactly the minimum (0.5 USDC) is opened; below it nothing', () => {
    expect(MIN_HOLD_MICRO).toBe(500_000n);
    expect(sizeHold(h({ availableMicro: 500_000n }), 2_000_000n)).toEqual({ hold: 500_000n });
    expect(sizeHold(h({ availableMicro: 499_999n }), 2_000_000n)).toEqual({ code: 'CARD_NO_CREDITS' });
  });
  it('below by what is available: held or none by heldMicro', () => {
    expect(sizeHold(h({ availableMicro: 100_000n, heldMicro: 2_000_000n }), 2_000_000n)).toEqual({ code: 'CARD_CREDITS_HELD' });
    expect(sizeHold(h({ availableMicro: 100_000n, heldMicro: 0n }), 2_000_000n)).toEqual({ code: 'CARD_NO_CREDITS' });
  });
  it('below by the day: 429; by the session cap: its own 503', () => {
    expect(sizeHold(h({ dailyCapMicro: 1_000_000n, spentInWindowMicro: 900_000n }), 2_000_000n)).toEqual({ code: 'CARD_DAILY_CAP' });
    expect(sizeHold(h({ dailyCapMicro: 1_000_000n, spentInWindowMicro: 2_000_000n }), 2_000_000n)).toEqual({ code: 'CARD_DAILY_CAP' });
    expect(sizeHold(h({ sessionCapMicro: 100_000n }), 2_000_000n)).toEqual({ code: 'CARD_SESSION_CAP_LOW' });
  });
  it('several below: what is available decides first, then the day', () => {
    expect(sizeHold(h({ availableMicro: 0n, dailyCapMicro: 0n, sessionCapMicro: 0n }), 2_000_000n)).toEqual({ code: 'CARD_NO_CREDITS' });
    expect(sizeHold(h({ dailyCapMicro: 0n, sessionCapMicro: 0n }), 2_000_000n)).toEqual({ code: 'CARD_DAILY_CAP' });
  });
  it('held or none: held only when holds exist and would cover the minimum once they end', () => {
    expect(creditsCode(h({ availableMicro: 0n, heldMicro: 500_000n }))).toBe('CARD_CREDITS_HELD');
    expect(creditsCode(h({ availableMicro: 200_000n, heldMicro: 300_000n }))).toBe('CARD_CREDITS_HELD');
    expect(creditsCode(h({ availableMicro: 200_000n, heldMicro: 299_999n }))).toBe('CARD_NO_CREDITS');
    expect(creditsCode(h({ availableMicro: 600_000n, heldMicro: 0n }))).toBe('CARD_NO_CREDITS');
  });
});

describe('CK1 D20: refusal memory', () => {
  it('account-wide refusals answer every model until they expire', () => {
    let t = 0;
    const m = new RefusalMemory(() => t);
    m.rememberAccount(cardError('CARD_DAILY_CAP', {}), 15_000);
    expect(m.answerFor('a')?.code).toBe('CARD_DAILY_CAP');
    expect(m.answerFor('b')?.code).toBe('CARD_DAILY_CAP');
    t = 14_999; expect(m.answerFor('a')?.code).toBe('CARD_DAILY_CAP');
    t = 15_000; expect(m.answerFor('a')).toBeUndefined();
  });
  it('a model refusal answers that model only', () => {
    const m = new RefusalMemory(() => 0);
    m.rememberModel('a', cardError('CARD_REFUSED', { reason: 'MODEL_KIND_MISMATCH' }), 15_000);
    expect(m.answerFor('a')?.code).toBe('CARD_REFUSED');
    expect(m.answerFor('b')).toBeUndefined();
  });
  it('a host refusal answers for a NAMED host, and only marks the host for AUTO', () => {
    const m = new RefusalMemory(() => 0);
    m.rememberHost('0xAB', 'a', cardError('CARD_HOST_REFUSED', { reason: 'HOST_PRIVATE' }), 15_000);
    expect(m.answerFor('a')).toBeUndefined();
    expect(m.answerFor('a', '0xab')?.code).toBe('CARD_HOST_REFUSED');
    expect(m.hostRefused('0xab', 'a')).toBe(true);
    expect(m.hostRefused('0xab', 'b')).toBe(false);
  });
  it('clearAccount forgets account refusals (after a reconnect)', () => {
    const m = new RefusalMemory(() => 0);
    m.rememberAccount(cardError('CARD_DISCONNECTED', {}), 60_000);
    m.clearAccount();
    expect(m.answerFor('a')).toBeUndefined();
  });
});

describe('CK1 D21: the stop after two', () => {
  it('two in a row stop opening for ten minutes, with the reason; then it opens again', () => {
    let t = 0;
    const b = new Breaker(() => t);
    b.count('the host refused the session');
    expect(b.check()).toBeUndefined();
    b.count('the host refused the session');
    const e = b.check();
    expect(e?.code).toBe('CARD_STOPPED');
    expect(e?.message).toContain('the host refused the session');
    t = 10 * 60_000 - 1; expect(b.check()?.code).toBe('CARD_STOPPED');
    t = 10 * 60_000; expect(b.check()).toBeUndefined();
    b.count('again');   // a fresh count after the stop
    expect(b.check()).toBeUndefined();
  });
  it('a completed turn in between resets the count', () => {
    const b = new Breaker(() => 0);
    b.count('x'); b.reset(); b.count('x');
    expect(b.check()).toBeUndefined();
  });
});

describe('CK1 D14: three opens a minute', () => {
  it('three go at once; the fourth waits for the oldest to leave the minute', async () => {
    let t = 1_000;
    const waits: number[] = [];
    const l = new OpenLimiter(() => t, async (ms) => { waits.push(ms); t += ms; });
    await l.slot(t + 120_000); await l.slot(t + 120_000); await l.slot(t + 120_000);
    expect(waits).toEqual([]);
    t += 10_000;
    await l.slot(t + 120_000);
    expect(waits).toEqual([50_000]);
  });
  it('a wait past the deadline is refused CARD_OPENS_RATE, and takes no place', async () => {
    let t = 0;
    const l = new OpenLimiter(() => t, async (ms) => { t += ms; });
    await l.slot(60_000); await l.slot(60_000); await l.slot(60_000);
    await expect(l.slot(30_000)).rejects.toMatchObject({ code: 'CARD_OPENS_RATE' });
    t = 60_000;
    await l.slot(60_000);   // the minute has passed: a place
  });
});
