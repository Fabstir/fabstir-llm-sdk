// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Images read by the chat model (1.39.46; node 8.69.0 `native-image-input`).
 * Plan: docs/development/IMPLEMENTATION-NATIVE-VISION.md (V3–V5).
 *   stream_end.usage.image_tokens / images_carried → TokenUsageInfo.imageTokens / imagesCarried: each only when the
 *   node sent a valid count (absent stays absent, never 0), independent of each other and of the history counts,
 *   never added to totalTokens (images are not billed).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionManager } from '../../src/managers/SessionManager';
import { SDK_CAPABILITIES } from '../../src/capabilities';
import { FakeWs, makeFakeEncryptionManager, fakeHostManager } from '../helpers/session-doubles';

const HOST = '0x' + '4'.repeat(40);
const MODEL = '0x' + 'ab'.repeat(32);
const ENDPOINT = 'https://host.example.invalid';
const A = 1433n;
const SID = A.toString();
const USAGE = { prompt_tokens: 900, completion_tokens: 30, total_tokens: 930, context_window_size: 8192 };
const chunk = () => ({ type: 'encrypted_chunk', session_id: SID, payload: { ciphertextHex: 'ct', nonceHex: 'nn', aadHex: 'aa' } });
const end = (usage: unknown) => ({ type: 'stream_end', session_id: SID, tokens_used: 30, finish_reason: 'stop', usage });

/** A manager with one registered session on a fake socket; each encrypted prompt is answered with `reply()`'s frames. */
function manager(reply: () => any[]) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (!String(url).endsWith('/v1/version')) throw new Error(`unexpected fetch ${url}`);
    return { ok: true, status: 200, json: async () => ({ version: '8.69.0', features: [] }) } as any;
  }));
  const storage = { storeConversation: vi.fn(), updateConversationMetadata: vi.fn(async () => {}), appendMessages: vi.fn(async () => {}), loadConversation: vi.fn(async () => null) };
  const payment = { completeSession: vi.fn(async () => '0xtx'), signer: { getAddress: async () => HOST } };
  const mgr: any = new SessionManager(payment as any, storage as any);
  mgr.initialized = true;
  mgr.encryptionManager = makeFakeEncryptionManager();
  mgr.hostManager = fakeHostManager();
  mgr.setSessionJobReader(() => ({ getSessionJobOnChain: async () => ({ status: 0, startTime: BigInt(Math.floor(Date.now() / 1000)), maxDuration: 3600n }) }));
  mgr.registerExternalSession({ sessionId: A, jobId: 2866n, endpoint: ENDPOINT, hostAddress: HOST, model: MODEL, chainId: 84532, conversationLog: false });
  const ws: any = new FakeWs();
  ws.disconnect = vi.fn(async () => {});
  const send = ws.sendWithoutResponse.bind(ws);
  ws.sendWithoutResponse = async (m: any) => {
    await send(m);
    if (m.type === 'encrypted_message') reply().forEach((f, i) => setTimeout(() => ws.emit(f), i));
  };
  mgr.wsClient = ws; mgr.wsSessionId = SID;
  mgr.watchConnectionIdentity(ws);
  return mgr;
}

/** The usage the SDK reports for a streamed encrypted turn whose stream_end.usage carries `fields`. */
const usageOf = async (fields: Record<string, unknown>, onToken: ((t: string) => void) | undefined = () => {}) => {
  const mgr = manager(() => [chunk(), end({ ...USAGE, ...fields })]);
  const onTokenUsage = vi.fn();
  await mgr.sendPromptStreaming(A, 'what is in the picture?', onToken, { onTokenUsage });
  expect(onTokenUsage).toHaveBeenCalledTimes(1);
  return { reported: onTokenUsage.mock.calls[0][0], last: mgr.getLastTokenUsage(A) };
};

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('stream_end.usage.image_tokens / images_carried (V3)', () => {
  it('U1 both present: mapped, reported to onTokenUsage and kept for getLastTokenUsage', async () => {
    const { reported, last } = await usageOf({ image_tokens: 768, images_carried: 2 });
    expect(reported).toMatchObject({ imageTokens: 768, imagesCarried: 2 });
    expect(last).toMatchObject({ imageTokens: 768, imagesCarried: 2 });
  });

  it('U1 the non-streamed call (no onToken) maps them the same way', async () => {
    const { reported } = await usageOf({ image_tokens: 256, images_carried: 0 }, undefined);
    expect(reported).toMatchObject({ imageTokens: 256, imagesCarried: 0 });
  });

  it('U2 a text turn (both absent): the keys are absent, not 0', async () => {
    const { reported } = await usageOf({});
    expect('imageTokens' in reported).toBe(false);
    expect('imagesCarried' in reported).toBe(false);
  });

  it('U3 0 is kept as 0 (nothing carried)', async () => {
    const { reported } = await usageOf({ image_tokens: 0, images_carried: 0 });
    expect(reported.imageTokens).toBe(0);
    expect(reported.imagesCarried).toBe(0);
  });

  it.each([-1, 1.5, '768', null, Number.NaN, Number.POSITIVE_INFINITY, true])('U4 an invalid image_tokens (%s) is left out; images_carried is kept', async (bad) => {
    const { reported } = await usageOf({ image_tokens: bad, images_carried: 1 });
    expect('imageTokens' in reported).toBe(false);
    expect(reported.imagesCarried).toBe(1);
  });

  it.each([-1, 1.5, '2', null])('U4 an invalid images_carried (%s) is left out; image_tokens is kept', async (bad) => {
    const { reported } = await usageOf({ image_tokens: 512, images_carried: bad });
    expect('imagesCarried' in reported).toBe(false);
    expect(reported.imageTokens).toBe(512);
  });

  it('U4 one present without the other: only that one', async () => {
    expect(await usageOf({ image_tokens: 64 }).then((u) => u.reported)).toMatchObject({ imageTokens: 64 });
    const carriedOnly = (await usageOf({ images_carried: 3 })).reported;
    expect(carriedOnly.imagesCarried).toBe(3);
    expect('imageTokens' in carriedOnly).toBe(false);
  });

  it('U5 images are not billed: totalTokens is the reply tokens only; vlmTokens 0 when vlm_tokens is absent', async () => {
    const { reported } = await usageOf({ image_tokens: 768, images_carried: 0 });
    expect(reported).toMatchObject({ llmTokens: 30, vlmTokens: 0, imageGenTokens: 0, totalTokens: 30 });
  });

  it('U6 independent of the history counts: with and without held/used', async () => {
    const withHistory = (await usageOf({ image_tokens: 128, images_carried: 1, history_messages_held: 4, history_messages_used: 4 })).reported;
    expect(withHistory).toMatchObject({ imageTokens: 128, imagesCarried: 1, historyMessagesHeld: 4, historyMessagesUsed: 4 });
    const contradictory = (await usageOf({ image_tokens: 128, images_carried: 1, history_messages_held: 2, history_messages_used: 5 })).reported;
    expect(contradictory).toMatchObject({ imageTokens: 128, imagesCarried: 1 });
    expect(contradictory.historyMessagesHeld).toBeUndefined();
  });

  it('U7 a plaintext reply goes through the same usage step', () => {
    const mgr = manager(() => []);
    const session = mgr.sessions.get(SID);
    const usage = mgr._processStreamEnd({ type: 'response', tokens_used: 5, usage: { ...USAGE, image_tokens: 300, images_carried: 0 } }, 0, session, undefined);
    expect(usage).toMatchObject({ imageTokens: 300, imagesCarried: 0, totalTokens: 5 });
    const text = mgr._processStreamEnd({ type: 'response', tokens_used: 5, usage: USAGE }, 0, session, undefined);
    expect('imageTokens' in text).toBe(false);
    expect('imagesCarried' in text).toBe(false);
  });
});

it('C1 capability flag nativeImageInput', () => {
  expect((SDK_CAPABILITIES as any).nativeImageInput).toBe(true);
});
