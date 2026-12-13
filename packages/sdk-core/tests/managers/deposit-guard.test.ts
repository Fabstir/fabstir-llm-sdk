// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.51 D1/D2 (docs/development/IMPLEMENTATION-COMBINED-1-39-51.md; node 8.75.0 `deposit-guard`): the host's three
 * deposit refusals reach the caller as one typed error, the node's code in one place, on every chat path; a reply cut
 * by the deposit says so in its usage.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionManager } from '../../src/managers/SessionManager';
import { SDKError } from '../../src/types';
import { SDK_CAPABILITIES } from '../../src/capabilities';
import { depositRefusal, DEPOSIT_CODES } from '../../src/utils/host-deposit';
import { FakeWs, makeFakeEncryptionManager, fakeHostManager } from '../helpers/session-doubles';

const HOST = '0x' + '4'.repeat(40);
const MODEL = '0x' + 'ab'.repeat(32);
const A = 1433n;
const KEY = new Uint8Array(32).fill(1);
const MESSAGES: Record<string, string> = {
  DEPOSIT_EXHAUSTED: "This session's deposit is used up. Open a new session to continue.",
  DEPOSIT_CHECK_FAILED: "The session's deposit could not be read from the chain.",
  DEPOSIT_BELOW_MINIMUM: "This session's deposit does not cover its minimum first charge of 100 tokens. Open a session with a larger deposit.",
};
const CODES = Object.keys(MESSAGES);
const REST_STATUS: Record<string, number> = { DEPOSIT_EXHAUSTED: 402, DEPOSIT_CHECK_FAILED: 503, DEPOSIT_BELOW_MINIMUM: 402 };

function manager(inference?: () => any) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).endsWith('/v1/version')) return { ok: true, status: 200, json: async () => ({ features: [] }) } as any;
    if (String(url).endsWith('/v1/inference') && inference) return inference();
    throw new Error(`unexpected fetch ${url}`);
  }));
  const storage = { storeConversation: vi.fn(), updateConversationMetadata: vi.fn(async () => {}), appendMessages: vi.fn(async () => {}), loadConversation: vi.fn(async () => null) };
  const mgr: any = new SessionManager({ completeSession: vi.fn(), signer: { getAddress: async () => HOST } } as any, storage as any);
  mgr.initialized = true;
  mgr.encryptionManager = makeFakeEncryptionManager();
  mgr.hostManager = fakeHostManager();
  mgr.setSessionJobReader(() => ({ getSessionJobOnChain: async () => ({ status: 0, startTime: BigInt(Math.floor(Date.now() / 1000)), maxDuration: 3600n }) }));
  mgr.registerExternalSession({ sessionId: A, jobId: 1843n, endpoint: 'https://host.example.invalid', hostAddress: HOST, model: MODEL, chainId: 84532, conversationLog: false });
  const ws: any = new FakeWs();
  ws.disconnect = vi.fn(async () => {});
  mgr.wsClient = ws; mgr.wsSessionId = '1433'; mgr.sessionKey = KEY;
  mgr.watchConnectionIdentity(ws);
  mgr.sessionKeyGeneration = 1; mgr.sessionKeyClient = ws;
  mgr.sessionCrypto.set('1433', { key: KEY, messageIndex: 0 });
  vi.spyOn(mgr, 'sendEncryptedInit').mockResolvedValue(KEY);
  return { mgr, ws };
}
/** Frames in order, one per task, each scheduled after the one before (timers of different delays are not ordered). */
const inOrder = (ws: any, frames: any[]) => { const next = (i: number) => { if (i < frames.length) setTimeout(() => { ws.emit(frames[i]); next(i + 1); }, 1); }; next(0); };
/** The host refuses the next encrypted prompt with `code` (error frame, then stream_end tokens_used 0). */
const hostRefuses = (mgr: any, ws: any, code: string) => vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementation(async (...a: any[]) => {
  inOrder(ws, [
    { type: 'error', code, session_id: '1433', job_id: '1843', message: MESSAGES[code], id: a[6] },
    { type: 'stream_end', reason: 'error', tokens_used: 0, id: a[6] },
  ]);
});

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('D1 encrypted chat: the code itself, the host\'s sentence, retryable only for the chain read', () => {
  it.each(CODES)('%s, streamed and not', async (code) => {
    for (const onToken of [() => {}, undefined]) {
      const { mgr, ws } = manager();
      hostRefuses(mgr, ws, code);
      const err: any = await mgr.sendPromptStreaming(A, 'hi', onToken).catch((e: any) => e);
      expect(err).toBeInstanceOf(SDKError);
      expect(err).toMatchObject({ code, message: MESSAGES[code], details: expect.objectContaining({ nodeCode: code, retryable: code === 'DEPOSIT_CHECK_FAILED' }) });
      expect(mgr.getSession('1433').status).toBe('active');   // not settled: the session stays open
    }
  });
});

describe('D1 plaintext chat', () => {
  it.each(CODES)('%s: the WS_REQUEST_ERROR carrying the frame becomes the typed error', async (code) => {
    const { mgr, ws } = manager();
    mgr.getSession('1433').encryption = false;
    vi.spyOn(mgr, 'sendPlaintextInit').mockResolvedValue(undefined);
    ws.sendMessage = vi.fn(async () => { throw new SDKError(MESSAGES[code], 'WS_REQUEST_ERROR', { originalError: { type: 'error', code, message: MESSAGES[code], id: 'x' } }); });
    const err: any = await mgr.sendPromptStreaming(A, 'hi', () => {}, { maxTokens: 10 }).catch((e: any) => e);
    expect(err).toMatchObject({ code, details: expect.objectContaining({ nodeCode: code }) });
  });
});

describe('D1 REST: 402 / 503 with {error, code, job_id, message}', () => {
  for (const [name, call] of [['sendPrompt', (m: any) => m.sendPrompt(A, 'hi')], ['streamResponse', (m: any) => m.streamResponse(A, 'hi', () => {})]] as const) {
    it.each(CODES)(`${name}: %s typed, with httpStatus`, async (code) => {
      const body = { error: code, code, job_id: '1843', message: MESSAGES[code] };
      const { mgr } = manager(() => ({ ok: false, status: REST_STATUS[code], json: async () => body, text: async () => JSON.stringify(body) }));
      const err: any = await call(mgr).catch((e: any) => e);
      expect(err).toMatchObject({ code, message: MESSAGES[code], details: expect.objectContaining({ nodeCode: code, httpStatus: REST_STATUS[code], retryable: code === 'DEPOSIT_CHECK_FAILED' }) });
    });
  }
});

describe('D1 the helper', () => {
  it('reads nodeCode, the frame\'s code and error_code; passes a typed error through; ignores others', () => {
    expect(depositRefusal(new SDKError('x', 'REQUEST_ERROR', { nodeCode: 'DEPOSIT_EXHAUSTED' }))).toMatchObject({ code: 'DEPOSIT_EXHAUSTED' });
    expect(depositRefusal(new SDKError('x', 'WS_REQUEST_ERROR', { originalError: { error_code: 'DEPOSIT_BELOW_MINIMUM', message: 'm' } }))).toMatchObject({ code: 'DEPOSIT_BELOW_MINIMUM', message: 'm' });
    const own = new SDKError('x', 'DEPOSIT_CHECK_FAILED', { nodeCode: 'DEPOSIT_CHECK_FAILED', retryable: true });
    expect(depositRefusal(own)).toBe(own);
    expect(depositRefusal(new SDKError('x', 'REQUEST_ERROR', { nodeCode: 'SESSION_SETTLED' }))).toBeUndefined();
    expect([...DEPOSIT_CODES].sort()).toEqual(['DEPOSIT_BELOW_MINIMUM', 'DEPOSIT_CHECK_FAILED', 'DEPOSIT_EXHAUSTED']);
  });
});

describe('D2 a reply cut by the deposit says so', () => {
  it('stream_end.deposit_exhausted → TokenUsageInfo.depositExhausted true; absent → absent', async () => {
    for (const [flag, want] of [[true, true], [undefined, undefined]] as const) {
      const { mgr, ws } = manager();
      vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementation(async (...a: any[]) => {
        inOrder(ws, [
          { type: 'encrypted_chunk', session_id: '1433', id: a[6], payload: { ciphertextHex: 'c', nonceHex: 'n', aadHex: 'a' } },
          { type: 'stream_end', reason: 'complete', tokens_used: 412, finish_reason: 'length', id: a[6], ...(flag ? { deposit_exhausted: true } : {}) },
        ]);
      });
      const onTokenUsage = vi.fn();
      await mgr.sendPromptStreaming(A, 'hi', () => {}, { onTokenUsage });
      expect(onTokenUsage.mock.calls[0][0].depositExhausted).toBe(want);
      expect(onTokenUsage.mock.calls[0][0].finishReason).toBe('length');
    }
  });
});

it('capability flag depositGuard', () => {
  expect((SDK_CAPABILITIES as any).depositGuard).toBe(true);
});

describe('1.39.51 review', () => {
  it('an image-intent prompt refused for its deposit reaches the caller typed; it does not fall back to a billed text reply', async () => {
    const { mgr } = manager();
    const { ImageGenerationError } = await import('../../src/errors/image-generation-errors');
    vi.spyOn(mgr, 'generateImage').mockRejectedValue(new ImageGenerationError(MESSAGES.DEPOSIT_EXHAUSTED, 'DEPOSIT_EXHAUSTED' as any));
    const send = vi.spyOn(mgr, 'sendEncryptedMessage');
    await expect(mgr.sendPromptStreaming(A, 'draw a cat on a red sofa', () => {})).rejects.toMatchObject({ code: 'DEPOSIT_EXHAUSTED' });
    expect(send).not.toHaveBeenCalled();
  });

  it('ImageGenerationError: DEPOSIT_CHECK_FAILED is retryable, the other two are not', async () => {
    const { ImageGenerationError } = await import('../../src/errors/image-generation-errors');
    expect(new ImageGenerationError('x', 'DEPOSIT_CHECK_FAILED' as any).isRetryable).toBe(true);
    expect(new ImageGenerationError('x', 'DEPOSIT_EXHAUSTED' as any).isRetryable).toBe(false);
  });

  it('a deposit refusal on a notice node is not a sign the session settled: no chain read is queued', async () => {
    const { mgr, ws } = manager();
    // A notice node (8.63.0+): the SDK reads its features during the prompt, so the host must report them
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ features: ['session-settled-notice', 'session-job-completion'] }) })));
    mgr.settledNoticeNodes.set('1433', true);
    ws.onMessage((d: any) => mgr.onSettledFrame(d, true));   // the SDK's own listener, as on a real socket
    hostRefuses(mgr, ws, 'DEPOSIT_EXHAUSTED');
    await mgr.sendPromptStreaming(A, 'hi', () => {}).catch(() => {});
    expect(mgr.maySettle.has('1433')).toBe(false);
  });
});
