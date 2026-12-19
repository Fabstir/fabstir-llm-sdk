import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CardSessionAdapter, CardSessions } from '../../src/card/card-sessions';
import { Breaker } from '../../src/card/card-refusals';
import { RequestError } from '../../src/openai/errors';

const auth = { scheme: 'fc1-session-auth-v1', signature: '0xsig', clientAddress: '0xclient' };

function sdkDouble() {
  const listeners: Array<(e: any) => void> = [];
  const sm = {
    sendPromptStreaming: vi.fn(async () => 'reply'),
    sendMessagesStreaming: vi.fn(async () => ({ rawText: 'x', finishReason: 'stop' })),
    generateImage: vi.fn(async () => ({ image: 'b64' })),
    endSession: vi.fn(async () => {}),
    postSessionAuth: vi.fn(async () => ({ delivered: true })),
    onSessionSettled: vi.fn((l: (e: any) => void) => { listeners.push(l); return () => { const i = listeners.indexOf(l); if (i >= 0) listeners.splice(i, 1); }; }),
    registerDelegatedSession: vi.fn(async () => {}),
  };
  // A payment manager that must never be touched in card mode (invariant 1)
  const pm = new Proxy({}, { get: () => { throw new Error('payment manager touched in card mode'); } });
  return {
    sm, listeners,
    sdk: { getSessionManager: () => sm, getPaymentManager: () => pm, getWsClientAddress: () => '0xclient' } as any,
  };
}
const authDenied = (msg = 'client 0x.. is not authorised for vault-paid job 9; authorised client is <none: no authorisation was posted for this job>') =>
  Object.assign(new Error(msg), { code: 'SESSION_INIT_ERROR', details: { nodeCode: 'SESSION_AUTH_DENIED' } });

describe('CK1 the card session adapter: turns, the forgotten grant, host failures', () => {
  let d: ReturnType<typeof sdkDouble>;
  let done: ReturnType<typeof vi.fn>;
  let a: CardSessionAdapter;
  beforeEach(() => {
    d = sdkDouble();
    done = vi.fn();
    a = new CardSessionAdapter(d.sdk, { apiUrl: 'https://h.example', authorisation: auth, onTurnCompleted: done });
  });

  it('a turn that ends counts, and tells the breaker', async () => {
    await a.sendPrompt(9n, 'p');
    await a.sendMessages(9n, { messages: [] } as any, {});
    await a.generateImage(9n, 'cat');
    expect(a.completedTurns).toBe(3);
    expect(done).toHaveBeenCalledTimes(3);
    expect(a.hostFailure).toBeUndefined();
  });

  for (const [form, err] of [
    ['SESSION_INIT_ERROR with nodeCode SESSION_AUTH_DENIED', authDenied()],
    ['SESSION_AUTH_DENIED itself', Object.assign(new Error('session authorisation denied'), { code: 'SESSION_AUTH_DENIED' })],
  ] as const) {
    it(`forgotten grant (${form}): the kept authorisation posted again once, then the turn once more`, async () => {
      d.sm.sendPromptStreaming.mockRejectedValueOnce(err).mockResolvedValueOnce('after');
      expect((await a.sendPrompt(9n, 'p')).response).toBe('after');
      expect(d.sm.postSessionAuth).toHaveBeenCalledWith('https://h.example', 9n, auth);
      expect(d.sm.sendPromptStreaming).toHaveBeenCalledTimes(2);
      expect(a.completedTurns).toBe(1);
    });
  }

  it('denied again after the re-post: the error goes up, marked a host failure; only one re-post', async () => {
    d.sm.sendMessagesStreaming.mockRejectedValue(authDenied());
    await expect(a.sendMessages(9n, { messages: [] } as any, {})).rejects.toMatchObject({ code: 'SESSION_INIT_ERROR' });
    expect(d.sm.postSessionAuth).toHaveBeenCalledTimes(1);
    expect(d.sm.sendMessagesStreaming).toHaveBeenCalledTimes(2);
    expect(a.hostFailure).toMatch(/SESSION_AUTH_DENIED/);
    expect(a.completedTurns).toBe(0);
  });

  it('a re-post the host refuses is a host failure too', async () => {
    d.sm.sendPromptStreaming.mockRejectedValue(authDenied());
    d.sm.postSessionAuth.mockRejectedValue(Object.assign(new Error('401'), { code: 'SESSION_AUTH_REJECTED' }));
    await expect(a.sendPrompt(9n, 'p')).rejects.toMatchObject({ code: 'SESSION_AUTH_REJECTED' });
    expect(a.hostFailure).toBeDefined();
  });

  it('a client that left, or a request problem, is not a host failure', async () => {
    const ac = new AbortController();
    ac.abort();
    d.sm.sendPromptStreaming.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
    await expect(a.sendPrompt(9n, 'p', undefined, undefined, { signal: ac.signal })).rejects.toBeDefined();
    d.sm.sendMessagesStreaming.mockRejectedValueOnce(new RequestError('bad'));
    await expect(a.sendMessages(9n, { messages: [] } as any, {})).rejects.toBeDefined();
    d.sm.sendMessagesStreaming.mockRejectedValueOnce(Object.assign(new Error('too long'), { code: 'TOKEN_LIMIT_EXCEEDED' }));
    await expect(a.sendMessages(9n, { messages: [] } as any, {})).rejects.toBeDefined();
    expect(a.hostFailure).toBeUndefined();
  });

  it('a client that left during a denied init gets no re-post', async () => {
    const ac = new AbortController();
    d.sm.sendPromptStreaming.mockImplementationOnce(async () => { ac.abort(); throw authDenied(); });
    await expect(a.sendPrompt(9n, 'p', undefined, undefined, { signal: ac.signal })).rejects.toBeDefined();
    expect(d.sm.postSessionAuth).not.toHaveBeenCalled();
  });

  it('any other failure on a turn is a host failure', async () => {
    d.sm.sendPromptStreaming.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'WS_CLOSED' }));
    await expect(a.sendPrompt(9n, 'p')).rejects.toBeDefined();
    expect(a.hostFailure).toMatch(/WS_CLOSED/);
  });
});

describe('CK1 card sessions: open, retire, settled', () => {
  let d: ReturnType<typeof sdkDouble>;
  let breaker: Breaker;
  let reporter: { report: ReturnType<typeof vi.fn> };
  let state: { removeJob: ReturnType<typeof vi.fn> };
  let sessions: CardSessions;
  let clock: number;
  const opened = () => ({ sdk: d.sdk, sessionId: 9n, jobId: 9n, host: '0xh', apiUrl: 'https://h.example', authorisation: auth, depositMicro: 2_000_000n, openedAt: clock });
  beforeEach(() => {
    d = sdkDouble();
    clock = 1000;
    breaker = new Breaker(() => clock);
    reporter = { report: vi.fn(async () => 'gone') };
    state = { removeJob: vi.fn() };
    sessions = new CardSessions({
      opener: { open: vi.fn(async () => opened()) } as any,
      reporter: reporter as any, state: state as any, breaker, chainId: 84532, now: () => clock, log: vi.fn(),
    });
  });

  it('open: a card adapter and the pool\'s session; the deposit in USDC; listed for the status route', async () => {
    const o = await sessions.open('m', 10_000_000n);
    expect(o.adapter).toBeInstanceOf(CardSessionAdapter);
    expect(o.session).toEqual({ sessionId: 9n, jobId: 9n, model: 'm', chainId: 84532 });
    expect(o.depositUsdc).toBe(2);
    expect(sessions.list()).toEqual([{ jobId: '9', model: 'm', depositMicro: '2000000', openedAt: 1000 }]);
    expect(sessions.openedAt(o.adapter)).toBe(1000);
  });

  it('retire after a turn: closed (endSession), the job removed, no session/end, never a payment manager', async () => {
    const o = await sessions.open('m', 10_000_000n);
    await o.adapter.sendPrompt(9n, 'p');
    await sessions.retire(o.adapter, o.session);
    expect(d.sm.endSession).toHaveBeenCalledWith(9n);
    expect(state.removeJob).toHaveBeenCalledWith(9n);
    expect(reporter.report).not.toHaveBeenCalled();
    expect(sessions.list()).toEqual([]);
  });

  it('retire with no completed turn (no socket): also reported to session/end; not counted when nothing failed', async () => {
    const o = await sessions.open('m', 10_000_000n);
    await sessions.retire(o.adapter, o.session);
    expect(d.sm.endSession).toHaveBeenCalled();
    expect(reporter.report).toHaveBeenCalledWith(9n);
    breaker.count('x');
    expect(breaker.check()).toBeUndefined();   // the retire above did not count
  });

  it('retire with no completed turn after a host failure: counted toward the stop', async () => {
    const o = await sessions.open('m', 10_000_000n);
    d.sm.sendPromptStreaming.mockRejectedValue(Object.assign(new Error('x'), { code: 'HOST_PRIVATE' }));
    await expect(o.adapter.sendPrompt(9n, 'p')).rejects.toBeDefined();
    await sessions.retire(o.adapter, o.session);
    breaker.count('another');
    expect(breaker.check()?.code).toBe('CARD_STOPPED');
  });

  it('a close that fails after turns is reported to session/end instead', async () => {
    const o = await sessions.open('m', 10_000_000n);
    await o.adapter.sendPrompt(9n, 'p');
    d.sm.endSession.mockRejectedValueOnce(new Error('socket'));
    await sessions.retire(o.adapter, o.session);
    expect(reporter.report).toHaveBeenCalledWith(9n);
    expect(state.removeJob).not.toHaveBeenCalled();
  });

  it('settled: the handler hears it once for its own session; the job removed at retire; before a turn it counts', async () => {
    const heard = vi.fn();
    sessions.onSettled(heard);
    const o = await sessions.open('m', 10_000_000n);
    for (const l of [...d.listeners]) l({ sessionId: 8n, jobId: 8n, reason: 'expired' });
    expect(heard).not.toHaveBeenCalled();
    for (const l of [...d.listeners]) l({ sessionId: 9n, jobId: 9n, reason: 'expired' });
    expect(heard).toHaveBeenCalledWith(o.adapter);
    expect(sessions.isSettled(o.adapter)).toBe(true);
    await sessions.retire(o.adapter, o.session);
    expect(state.removeJob).toHaveBeenCalledWith(9n);
    expect(reporter.report).not.toHaveBeenCalled();
    expect(d.listeners).toHaveLength(0);   // unsubscribed
    breaker.count('another');
    expect(breaker.check()?.code).toBe('CARD_STOPPED');
  });

  it('a completed turn resets the stop count', async () => {
    breaker.count('earlier failure');
    const o = await sessions.open('m', 10_000_000n);
    await o.adapter.sendPrompt(9n, 'p');
    breaker.count('later failure');
    expect(breaker.check()).toBeUndefined();
  });
});
