// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.52 H1/H2/I2 (docs/development/IMPLEMENTATION-RUNNING-LIST-1-39-52.md; node 8.76.0 `host-access-rule`):
 * HOST_PRIVATE and SESSION_WRONG_HOST reach the caller typed on every path, not retryable, not a settle sign. The session
 * is ended locally, and a session the SDK's own signer funded is completed on chain at once, while minTokensFee is 0, so
 * its deposit returns (the host never completes a session it refused).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionManager } from '../../src/managers/SessionManager';
import { SDKError } from '../../src/types';
import { sessionRefusal, HOST_ACCESS_CODES } from '../../src/utils/host-deposit';
import { FakeWs, makeFakeEncryptionManager, fakeHostManager } from '../helpers/session-doubles';
import { generateImageWs } from '../../src/utils/image-generation-ws';
import { ImageGenerationError } from '../../src/errors/image-generation-errors';

vi.mock('../../src/utils/image-generation-ws', async (o) => ({ ...(await o<typeof import('../../src/utils/image-generation-ws')>()), generateImageWs: vi.fn() }));

const HOST = '0x' + '4'.repeat(40);
const USER = '0x' + '7'.repeat(40);
const PAYER = '0x' + '8'.repeat(40);
const MODEL = '0x' + 'ab'.repeat(32);
const A = 1433n;
const KEY = new Uint8Array(32).fill(1);
const MESSAGES: Record<string, string> = {
  HOST_PRIVATE: 'This host is private and does not admit this session\'s account.',
  SESSION_WRONG_HOST: 'This session was opened for another host.',
};
const CODES = Object.keys(MESSAGES);

/** The chain as the refund sees it: the session's depositor, minTokensFee, and the completion. */
function chain(opts: { depositor?: string; fee?: bigint; signer?: string; failComplete?: boolean } = {}) {
  const wait = vi.fn(async (_n?: number) => ({ hash: '0xrefund' }));
  const reader = {
    getSessionJobOnChain: vi.fn(async () => ({ status: 0, startTime: BigInt(Math.floor(Date.now() / 1000)), maxDuration: 3600n, depositor: opts.depositor ?? USER })),
    getMinTokensFee: vi.fn(async () => opts.fee ?? 0n),
    signerAddress: vi.fn(async () => opts.signer ?? USER),
    completeSessionJob: vi.fn(async () => { if (opts.failComplete) throw new Error('execution reverted'); return { hash: '0xrefund', wait }; }),
  };
  return { reader, wait };
}

function manager(c = chain(), inference?: () => any) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).endsWith('/v1/version')) return { ok: true, status: 200, json: async () => ({ features: [] }) } as any;
    if (String(url).endsWith('/v1/inference') && inference) return inference();
    throw new Error(`unexpected fetch ${url}`);
  }));
  const storage = { storeConversation: vi.fn(), updateConversationMetadata: vi.fn(async () => {}), appendMessages: vi.fn(async () => {}), loadConversation: vi.fn(async () => null) };
  const mgr: any = new SessionManager({ completeSession: vi.fn(), signer: { getAddress: async () => USER } } as any, storage as any);
  mgr.initialized = true;
  mgr.encryptionManager = makeFakeEncryptionManager();
  mgr.hostManager = fakeHostManager();
  mgr.setSessionJobReader(() => c.reader);
  mgr.registerExternalSession({ sessionId: A, jobId: 1843n, endpoint: 'https://host.example.invalid', hostAddress: HOST, model: MODEL, chainId: 84532, conversationLog: false });
  const ws: any = new FakeWs();
  ws.disconnect = vi.fn(async () => {});
  mgr.wsClient = ws; mgr.wsSessionId = '1433'; mgr.sessionKey = KEY;
  mgr.watchConnectionIdentity(ws);
  mgr.sessionKeyGeneration = 1; mgr.sessionKeyClient = ws;
  mgr.sessionCrypto.set('1433', { key: KEY, messageIndex: 0 });
  vi.spyOn(mgr, 'sendEncryptedInit').mockResolvedValue(KEY);
  return { mgr, ws, c };
}
const inOrder = (ws: any, frames: any[]) => { const next = (i: number) => { if (i < frames.length) setTimeout(() => { ws.emit(frames[i]); next(i + 1); }, 1); }; next(0); };
const hostRefuses = (mgr: any, ws: any, code: string) => vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementation(async (...a: any[]) => {
  inOrder(ws, [
    { type: 'error', code, session_id: '1433', job_id: '1843', message: MESSAGES[code], id: a[6] },
    { type: 'stream_end', reason: 'error', tokens_used: 0, id: a[6] },
  ]);
});

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('H1 typed on every path', () => {
  it.each(CODES)('encrypted chat: %s, the host\'s sentence, not retryable', async (code) => {
    const { mgr, ws } = manager();
    hostRefuses(mgr, ws, code);
    const err: any = await mgr.sendPromptStreaming(A, 'hi', () => {}).catch((e: any) => e);
    expect(err).toBeInstanceOf(SDKError);
    expect(err).toMatchObject({ code, message: MESSAGES[code], details: expect.objectContaining({ nodeCode: code, retryable: false }) });
  });

  it.each(CODES)('plaintext chat: %s', async (code) => {
    const { mgr, ws } = manager();
    mgr.getSession('1433').encryption = false;
    vi.spyOn(mgr, 'sendPlaintextInit').mockResolvedValue(undefined);
    ws.sendMessage = vi.fn(async () => { throw new SDKError(MESSAGES[code], 'WS_REQUEST_ERROR', { originalError: { type: 'error', code, message: MESSAGES[code], id: 'x' } }); });
    const err: any = await mgr.sendPromptStreaming(A, 'hi', () => {}, { maxTokens: 10 }).catch((e: any) => e);
    expect(err).toMatchObject({ code, details: expect.objectContaining({ nodeCode: code }) });
  });

  for (const [name, call] of [['sendPrompt', (m: any) => m.sendPrompt(A, 'hi')], ['streamResponse', (m: any) => m.streamResponse(A, 'hi', () => {})]] as const) {
    it.each(CODES)(`REST ${name}: 403 %s typed, with httpStatus`, async (code) => {
      const body = { error: code, code, job_id: '1843', message: MESSAGES[code] };
      const { mgr } = manager(chain(), () => ({ ok: false, status: 403, json: async () => body, text: async () => JSON.stringify(body) }));
      const err: any = await call(mgr).catch((e: any) => e);
      expect(err).toMatchObject({ code, message: MESSAGES[code], details: expect.objectContaining({ nodeCode: code, httpStatus: 403, retryable: false }) });
    });
  }

  it('the helper: both codes, and the deposit codes as before', () => {
    expect(sessionRefusal(new SDKError('x', 'REQUEST_ERROR', { nodeCode: 'HOST_PRIVATE' }))).toMatchObject({ code: 'HOST_PRIVATE', details: expect.objectContaining({ retryable: false }) });
    expect(sessionRefusal(new SDKError('x', 'REQUEST_ERROR', { nodeCode: 'DEPOSIT_CHECK_FAILED' }))).toMatchObject({ code: 'DEPOSIT_CHECK_FAILED', details: expect.objectContaining({ retryable: true }) });
    expect(sessionRefusal(new SDKError('x', 'REQUEST_ERROR', { nodeCode: 'SESSION_SETTLED' }))).toBeUndefined();
    expect([...HOST_ACCESS_CODES].sort()).toEqual(['HOST_PRIVATE', 'SESSION_WRONG_HOST']);
  });

  it('not a settle sign: no onSessionSettled, no chain read queued, and the session ends locally', async () => {
    const { mgr, ws } = manager();
    // A notice node (8.63.0+): the SDK reads its features during the prompt, so the host must report them
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ features: ['session-settled-notice', 'session-job-completion'] }) })));
    mgr.settledNoticeNodes.set('1433', true);
    ws.onMessage((d: any) => mgr.onSettledFrame(d, true));
    const settled = vi.fn();
    mgr.onSessionSettled(settled);
    hostRefuses(mgr, ws, 'HOST_PRIVATE');
    let release!: () => void;
    vi.spyOn(mgr, 'endSession').mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));   // the socket close still pending
    await mgr.sendPromptStreaming(A, 'hi', () => {}).catch(() => {});
    expect(mgr.getSession('1433').status).toBe('ended');   // at once, before the close or any chain call
    release();
    await mgr.getRefusedSessionRefund(A);
    expect(settled).not.toHaveBeenCalled();
    expect(mgr.maySettle.has('1433')).toBe(false);
    expect(mgr.getSession('1433').status).toBe('ended');
    await expect(mgr.sendPromptStreaming(A, 'again', () => {})).rejects.toBeTruthy();
  });
});

describe('H2 the deposit comes back', () => {
  it('the SDK\'s signer is the depositor and minTokensFee is 0: completed at once, waited 3 confirmations', async () => {
    const { mgr, ws, c } = manager();
    hostRefuses(mgr, ws, 'HOST_PRIVATE');
    await mgr.sendPromptStreaming(A, 'hi', () => {}).catch(() => {});
    expect(await mgr.getRefusedSessionRefund(A)).toEqual({ outcome: 'completed', txHash: '0xrefund' });
    expect(c.reader.completeSessionJob).toHaveBeenCalledTimes(1);
    expect(c.reader.completeSessionJob.mock.calls[0][0]).toBe(1843);
    expect(c.wait).toHaveBeenCalledWith(3);
  });

  it('a delegate (the signer is not the depositor): not completed, the depositor named', async () => {
    const { mgr, ws, c } = manager(chain({ depositor: PAYER, signer: USER }));
    hostRefuses(mgr, ws, 'HOST_PRIVATE');
    await mgr.sendPromptStreaming(A, 'hi', () => {}).catch(() => {});
    expect(await mgr.getRefusedSessionRefund(A)).toEqual({ outcome: 'not-depositor', depositor: PAYER });
    expect(c.reader.completeSessionJob).not.toHaveBeenCalled();
  });

  it('minTokensFee above 0: not completed (the host that refused would be paid); the deposit returns at timeout', async () => {
    const { mgr, ws, c } = manager(chain({ fee: 1000n }));
    hostRefuses(mgr, ws, 'SESSION_WRONG_HOST');
    await mgr.sendPromptStreaming(A, 'hi', () => {}).catch(() => {});
    expect(await mgr.getRefusedSessionRefund(A)).toEqual({ outcome: 'early-fee', minTokensFee: 1000n });
    expect(c.reader.completeSessionJob).not.toHaveBeenCalled();
  });

  it('a failed completion is reported, never thrown at the caller; addresses compare without case', async () => {
    const { mgr, ws } = manager(chain({ failComplete: true, depositor: USER.toUpperCase().replace('0X', '0x') }));
    hostRefuses(mgr, ws, 'HOST_PRIVATE');
    await mgr.sendPromptStreaming(A, 'hi', () => {}).catch(() => {});
    const r = await mgr.getRefusedSessionRefund(A);
    expect(r.outcome).toBe('failed');
    expect(String(r.error?.message)).toMatch(/reverted/);
  });

  it('once per session; a session never refused has none', async () => {
    const { mgr, ws, c } = manager();
    expect(mgr.getRefusedSessionRefund(A)).toBeUndefined();
    hostRefuses(mgr, ws, 'HOST_PRIVATE');
    await mgr.sendPromptStreaming(A, 'hi', () => {}).catch(() => {});
    const first = mgr.getRefusedSessionRefund(A);
    await first;
    expect(mgr.getRefusedSessionRefund(A)).toBe(first);
    expect(c.reader.completeSessionJob).toHaveBeenCalledTimes(1);
  });

  it('a REST 403 HOST_PRIVATE refunds too', async () => {
    const body = { error: 'HOST_PRIVATE', code: 'HOST_PRIVATE', job_id: '1843', message: MESSAGES.HOST_PRIVATE };
    const { mgr, c } = manager(chain(), () => ({ ok: false, status: 403, json: async () => body, text: async () => JSON.stringify(body) }));
    await mgr.sendPrompt(A, 'hi').catch(() => {});
    expect(await mgr.getRefusedSessionRefund(A)).toMatchObject({ outcome: 'completed' });
    expect(c.reader.completeSessionJob).toHaveBeenCalledTimes(1);
  });
});

describe('I2 images', () => {
  it('an image-intent prompt refused HOST_PRIVATE reaches the caller typed; no fallback to the chat model', async () => {
    const { mgr } = manager();
    const { ImageGenerationError } = await import('../../src/errors/image-generation-errors');
    vi.spyOn(mgr, 'generateImage').mockRejectedValue(new ImageGenerationError(MESSAGES.HOST_PRIVATE, 'HOST_PRIVATE' as any));
    const send = vi.spyOn(mgr, 'sendEncryptedMessage');
    await expect(mgr.sendPromptStreaming(A, 'draw a cat on a red sofa', () => {})).rejects.toMatchObject({ code: 'HOST_PRIVATE' });
    expect(send).not.toHaveBeenCalled();
  });
  it('ImageGenerationError: the two codes are not retryable', async () => {
    const { ImageGenerationError } = await import('../../src/errors/image-generation-errors');
    for (const code of CODES) expect(new ImageGenerationError('x', code as any).isRetryable).toBe(false);
  });
});

describe('1.39.52 mutation round', () => {
  it('two refusals racing on one session start one refund', async () => {
    const { mgr, c } = manager();
    mgr.startRefusedRefund('1433');
    const first = mgr.getRefusedSessionRefund(A);
    mgr.startRefusedRefund('1433');
    expect(mgr.getRefusedSessionRefund(A)).toBe(first);
    await first;
    expect(c.reader.completeSessionJob).toHaveBeenCalledTimes(1);
  });

  it('generateImage refused HOST_PRIVATE by the host: typed, and the refund starts', async () => {
    const { mgr, c } = manager();
    mgr.setConfidentialHosts([HOST]);
    vi.mocked(generateImageWs).mockRejectedValue(new ImageGenerationError(MESSAGES.HOST_PRIVATE, 'HOST_PRIVATE' as any));
    await expect(mgr.generateImage('1433', 'a red bicycle')).rejects.toMatchObject({ code: 'HOST_PRIVATE' });
    expect(await mgr.getRefusedSessionRefund(A)).toMatchObject({ outcome: 'completed' });
    expect(c.reader.completeSessionJob).toHaveBeenCalledTimes(1);
  });
});

/**
 * 1.39.53 R1-R4 (docs/development/IMPLEMENTATION-REFUSED-TIMEOUT-1-39-53.md; the contracts developer's rule, 13 Dec):
 * a refused session our payer funded through a delegate gets its deposit back by triggerSessionTimeout once
 * now > lastProofTime + proofTimeoutWindow (or startTime + maxDuration), strictly, plus a margin. Card sessions
 * (depositor = the payment service's vault) are never touched.
 */
describe('R1-R4 a refused delegate session times out', () => {
  const VAULT = '0x' + '5'.repeat(40);
  const now = () => Math.floor(Date.now() / 1000);
  function delegateChain(o: { depositor?: string; window?: bigint; lastProof?: bigint; start?: bigint; maxDuration?: bigint; trigger?: () => Promise<any>; status?: () => number } = {}) {
    const c = chain({ depositor: o.depositor ?? PAYER, signer: USER });
    const wait = vi.fn(async (_n?: number) => ({}));
    const start = o.start ?? BigInt(now() - 10);
    c.reader.getSessionJobOnChain = vi.fn(async () => ({ status: o.status ? o.status() : 0, depositor: o.depositor ?? PAYER, startTime: start, lastProofTime: o.lastProof ?? start,
      proofTimeoutWindow: o.window ?? 300n, maxDuration: o.maxDuration ?? 14400n })) as any;
    (c.reader as any).triggerSessionTimeout = vi.fn(o.trigger ?? (async () => ({ hash: '0xtimeout', wait })));
    return { c, wait, start };
  }
  const refusedWith = async (c: any) => {
    const { mgr, ws } = manager(c);
    c.mgr = mgr;   // lets a test's chain answer differently once the refund runs (the SDK has ended the session then)
    mgr.setAccessAccount(() => PAYER);
    const slept: number[] = [];
    mgr.refundSleep = vi.fn(async (ms: number) => { slept.push(ms); });
    hostRefuses(mgr, ws, 'HOST_PRIVATE');
    await mgr.sendPromptStreaming(A, 'hi', () => {}).catch(() => {});
    return { mgr, slept, result: await mgr.getRefusedSessionRefund(A) };
  };

  it('waits out lastProofTime + proofTimeoutWindow (+15 s), then triggers the timeout, 3 confirmations', async () => {
    const { c, wait, start } = delegateChain({ window: 300n });
    const { slept, result } = await refusedWith(c);
    expect(result).toEqual({ outcome: 'timed-out', txHash: '0xtimeout' });
    expect((c.reader as any).triggerSessionTimeout).toHaveBeenCalledWith(1843);
    expect(wait).toHaveBeenCalledWith(3);
    const expected = (Number(start) + 300 + 15 - now()) * 1000;
    expect(Math.abs(slept[0] - expected)).toBeLessThan(2000);
    expect(c.reader.completeSessionJob).not.toHaveBeenCalled();
  });

  it('a stored window of 0 counts as 300', async () => {
    const { c, start } = delegateChain({ window: 0n });
    const { slept } = await refusedWith(c);
    expect(Math.abs(slept[0] - (Number(start) + 315 - now()) * 1000)).toBeLessThan(2000);
  });

  it('the session\'s life ends first: startTime + maxDuration is the deadline', async () => {
    const { c, start } = delegateChain({ window: 3600n, maxDuration: 120n });
    const { slept } = await refusedWith(c);
    expect(Math.abs(slept[0] - (Number(start) + 120 + 15 - now()) * 1000)).toBeLessThan(2000);
  });

  it('a deadline already past: no wait', async () => {
    const { c } = delegateChain({ window: 60n, start: BigInt(now() - 1000) });
    const { slept, result } = await refusedWith(c);
    expect(slept).toEqual([]);   // no wait at all
    expect(result.outcome).toBe('timed-out');
  });

  it('a card session (the vault is the depositor): left to the payment service, no wait, no transaction', async () => {
    const { c } = delegateChain({ depositor: VAULT });
    const { slept, result } = await refusedWith(c);
    expect(result).toEqual({ outcome: 'not-depositor', depositor: VAULT });
    expect(slept).toEqual([]);
    expect((c.reader as any).triggerSessionTimeout).not.toHaveBeenCalled();
  });

  it('"Not timeout" (the chain\'s clock behind ours): retried once, 30 s later', async () => {
    let calls = 0;
    const wait = vi.fn(async () => ({}));
    const { c } = delegateChain({ trigger: async () => { if (++calls === 1) throw new Error('execution reverted: "Not timeout"'); return { hash: '0xlate', wait }; } });
    const { slept, result } = await refusedWith(c);
    expect(result).toEqual({ outcome: 'timed-out', txHash: '0xlate' });
    expect(slept[1]).toBe(30_000);
  });

  it('"Not timeout" twice, or another error: failed, never thrown', async () => {
    const { c } = delegateChain({ trigger: async () => { throw new Error('execution reverted: "Not timeout"'); } });
    const { result } = await refusedWith(c);
    expect(result.outcome).toBe('failed');
    expect((c.reader as any).triggerSessionTimeout).toHaveBeenCalledTimes(2);
    const other = delegateChain({ trigger: async () => { throw new Error('insufficient funds for gas'); } });
    const r2 = await refusedWith(other.c);
    expect(r2.result.outcome).toBe('failed');
    expect((other.c.reader as any).triggerSessionTimeout).toHaveBeenCalledTimes(1);
  });

  it('the wait never keeps a process alive (its timer is unref\'d)', async () => {
    const { mgr } = manager();
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => { fn(); return { unref } as any; }) as any);
    await mgr.refundSleep(5000);
    spy.mockRestore();
    expect(unref).toHaveBeenCalled();
  });

  it('review: already ended on chain when read (completed or timed out by someone else): no wait, no transaction, already-ended', async () => {
    let c: any;
    ({ c } = delegateChain({ status: () => (c.mgr?.getSession('1433')?.status === 'ended' ? 2 : 0) }));
    const { slept, result } = await refusedWith(c);
    expect(result).toEqual({ outcome: 'already-ended', status: 2 });
    expect(slept).toEqual([]);
    expect((c.reader as any).triggerSessionTimeout).not.toHaveBeenCalled();
  });

  it('review: ended by someone else during the wait ("Not active"): already-ended, not failed', async () => {
    let reads = 0;
    let c: any;
    ({ c } = delegateChain({ status: () => (c.mgr?.getSession('1433')?.status !== 'ended' ? 0 : ++reads === 1 ? 0 : 1),
      trigger: async () => { throw new Error('execution reverted: "Not active"'); } }));
    const { result } = await refusedWith(c);
    expect(result).toEqual({ outcome: 'already-ended', status: 1 });
  });

  it('review: a gasless delegate\'s bundler rejection gets the one retry too', async () => {
    let calls = 0;
    const wait = vi.fn(async () => ({}));
    const { c } = delegateChain({ trigger: async () => { if (++calls === 1) throw new Error('bundler rejected UserOp: AA23 reverted 0x08c379a0'); return { hash: '0xretry', wait }; } });
    const { result } = await refusedWith(c);
    expect(result).toEqual({ outcome: 'timed-out', txHash: '0xretry' });
  });
});

