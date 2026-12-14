// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * What the host holds and what the model saw (1.39.39; node 8.67.6 `history-view-counts`).
 * Plan: docs/development/IMPLEMENTATION-HOST-HISTORY-VIEW.md (V1–V6).
 *   stream_end.usage.history_messages_held / history_messages_used → TokenUsageInfo, only as a valid pair;
 *   session_init_ack.history_messages_held → getSessionInitInfo() and onSessionInit, before the prompt frame is sent;
 *   a missing or malformed value is unknown (undefined), never 0;
 *   frame types and fields the SDK does not know change nothing (pinned: the node developer's question).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionManager } from '../../src/managers/SessionManager';
import { WebSocketClient } from '../../src/websocket/WebSocketClient';
import { SDK_CAPABILITIES } from '../../src/capabilities';
import { FakeWs, FakeWebSocket, makeFakeEncryptionManager, fakeHostManager } from '../helpers/session-doubles';

const HOST = '0x' + '4'.repeat(40);
const MODEL = '0x' + 'ab'.repeat(32);
const ENDPOINT = 'https://host.example.invalid';
const A = 1433n;
const SID = A.toString();
const USAGE = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, context_window_size: 8192 };
const chunk = (extra: Record<string, unknown> = {}) => ({ type: 'encrypted_chunk', session_id: SID, payload: { ciphertextHex: 'ct', nonceHex: 'nn', aadHex: 'aa' }, ...extra });
const end = (usage: unknown, extra: Record<string, unknown> = {}) => ({ type: 'stream_end', session_id: SID, tokens_used: 30, finish_reason: 'stop', ...(usage === undefined ? {} : { usage }), ...extra });

/** A manager with one registered session on a fake socket. The host is an old node (it re-inits before each prompt),
 *  acks each init with `ack`, and answers each encrypted prompt with `reply()`'s frames. */
function manager(opts: { ack?: Record<string, unknown> | null; reply?: () => any[] } = {}) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (!String(url).endsWith('/v1/version')) throw new Error(`unexpected fetch ${url}`);
    return { ok: true, status: 200, json: async () => ({ version: '8.60.0', features: [] }) } as any;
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
  ws.autoAck = false;
  ws.disconnect = vi.fn(async () => {});
  ws.order = [] as string[];
  const send = ws.sendWithoutResponse.bind(ws);
  ws.sendWithoutResponse = async (m: any) => {
    await send(m);
    ws.order.push(`sent:${m.type}`);
    if (m.type === 'encrypted_session_init' && opts.ack !== null) {
      setTimeout(() => ws.emit({ type: 'session_init_ack', session_id: m.session_id, status: 'success', ...(opts.ack ?? {}) }), 0);
    }
    if (m.type === 'encrypted_message') setTimeout(() => (opts.reply?.() ?? [chunk(), end(USAGE)]).forEach((f) => ws.emit(f)), 0);
  };
  mgr.wsClient = ws; mgr.wsSessionId = SID;
  mgr.watchConnectionIdentity(ws);
  return { mgr, ws };
}

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); FakeWebSocket.reset(); });

describe('stream_end.usage: what the host held and what the model saw (V1, V2)', () => {
  it('a valid pair reaches onTokenUsage and getLastTokenUsage, streamed and not streamed', async () => {
    for (const streamed of [true, false]) {
      const { mgr } = manager({ reply: () => [chunk(), end({ ...USAGE, history_messages_held: 6, history_messages_used: 4 })] });
      const onTokenUsage = vi.fn();
      await mgr.sendPromptStreaming(A, 'hello', streamed ? () => {} : undefined, { onTokenUsage });
      expect(onTokenUsage).toHaveBeenCalledTimes(1);
      expect(onTokenUsage.mock.calls[0][0]).toMatchObject({ historyMessagesHeld: 6, historyMessagesUsed: 4, promptTokens: 120, contextWindowSize: 8192 });
      expect(mgr.getLastTokenUsage(A)).toMatchObject({ historyMessagesHeld: 6, historyMessagesUsed: 4 });
    }
  });

  it('0 held and 0 used is reported as 0: the host holds nothing for this session', async () => {
    const { mgr } = manager({ reply: () => [chunk(), end({ ...USAGE, history_messages_held: 0, history_messages_used: 0 })] });
    await mgr.sendPromptStreaming(A, 'hello', () => {});
    const usage = mgr.getLastTokenUsage(A);
    expect(usage.historyMessagesHeld).toBe(0);
    expect(usage.historyMessagesUsed).toBe(0);
  });

  it.each([
    ['an older node: no fields', {}],
    ['only held', { history_messages_held: 6 }],
    ['only used', { history_messages_used: 4 }],
    ['strings', { history_messages_held: '6', history_messages_used: '4' }],
    ['a negative count', { history_messages_held: 6, history_messages_used: -1 }],
    ['a fraction', { history_messages_held: 6.5, history_messages_used: 4 }],
    ['more used than held', { history_messages_held: 4, history_messages_used: 6 }],
    ['null', { history_messages_held: null, history_messages_used: null }],
    ['beyond a safe integer', { history_messages_held: 2 ** 60, history_messages_used: 1 }],
  ])('unknown stays unknown, never 0: %s', async (_name, fields) => {
    const { mgr } = manager({ reply: () => [chunk(), end({ ...USAGE, ...fields })] });
    const onTokenUsage = vi.fn();
    await mgr.sendPromptStreaming(A, 'hello', () => {}, { onTokenUsage });
    const usage = onTokenUsage.mock.calls[0][0];
    expect(usage.historyMessagesHeld).toBeUndefined();
    expect(usage.historyMessagesUsed).toBeUndefined();
    expect(usage).toMatchObject({ promptTokens: 120, contextWindowSize: 8192, llmTokens: 30 });   // the rest is as before
  });

  it('a stream_end with no usage object at all: both unknown', async () => {
    const { mgr } = manager({ reply: () => [chunk(), end(undefined)] });
    await mgr.sendPromptStreaming(A, 'hello', () => {});
    const usage = mgr.getLastTokenUsage(A);
    expect(usage.historyMessagesHeld).toBeUndefined();
    expect(usage.historyMessagesUsed).toBeUndefined();
  });

  it('each reply reports its own: a reply without the pair does not keep the previous reply\'s', async () => {
    const replies = [[chunk(), end({ ...USAGE, history_messages_held: 2, history_messages_used: 2 })], [chunk(), end(USAGE)]];
    const { mgr } = manager({ reply: () => replies.shift()! });
    await mgr.sendPromptStreaming(A, 'one', () => {});
    expect(mgr.getLastTokenUsage(A).historyMessagesHeld).toBe(2);
    await mgr.sendPromptStreaming(A, 'two', () => {});
    expect(mgr.getLastTokenUsage(A).historyMessagesHeld).toBeUndefined();
  });
});

describe('session_init_ack: what the host holds when the session is initialised (V3, V4)', () => {
  it('the count reaches onSessionInit before the prompt frame is sent, and getSessionInitInfo', async () => {
    const { mgr, ws } = manager({ ack: { other_connections: 0, work_in_flight: 0, history_messages_held: 8 } });
    expect(mgr.getSessionInitInfo(A)).toBeUndefined();          // no init acked yet
    const before = Date.now();
    const onSessionInit = vi.fn(() => { ws.order.push('onSessionInit'); });
    let atFirstToken: any;
    await mgr.sendPromptStreaming(A, 'hello', () => { atFirstToken ??= mgr.getSessionInitInfo(A); }, { onSessionInit });
    expect(onSessionInit).toHaveBeenCalledTimes(1);
    expect(onSessionInit.mock.calls[0][0]).toEqual({ historyMessagesHeld: 8, at: expect.any(Number) });
    expect(ws.order).toEqual(['sent:encrypted_session_init', 'onSessionInit', 'sent:encrypted_message']);
    expect(atFirstToken).toMatchObject({ historyMessagesHeld: 8 });
    const info = mgr.getSessionInitInfo(SID);                   // a string id works the same
    expect(info.historyMessagesHeld).toBe(8);
    expect(info.at).toBeGreaterThanOrEqual(before);
    expect(info.at).toBeLessThanOrEqual(Date.now());
  });

  it('0 is 0: a new session, or a host that restarted', async () => {
    const { mgr } = manager({ ack: { history_messages_held: 0 } });
    const onSessionInit = vi.fn();
    await mgr.sendPromptStreaming(A, 'hello', () => {}, { onSessionInit });
    expect(onSessionInit.mock.calls[0][0].historyMessagesHeld).toBe(0);
    expect(mgr.getSessionInitInfo(A).historyMessagesHeld).toBe(0);
  });

  it.each([
    ['an older node: no field', {}],
    ['a string', { history_messages_held: '8' }],
    ['a negative', { history_messages_held: -1 }],
    ['a fraction', { history_messages_held: 1.5 }],
    ['null', { history_messages_held: null }],
  ])('unknown is unknown, never 0: %s', async (_name, ack) => {
    const { mgr } = manager({ ack });
    const onSessionInit = vi.fn();
    await mgr.sendPromptStreaming(A, 'hello', () => {}, { onSessionInit });
    const info = onSessionInit.mock.calls[0][0];
    expect('historyMessagesHeld' in info ? info.historyMessagesHeld : undefined).toBeUndefined();
    expect(typeof info.at).toBe('number');
    expect(mgr.getSessionInitInfo(A).historyMessagesHeld).toBeUndefined();
  });

  it('every ack replaces the last: a later init that reports nothing is unknown, not the old count', async () => {
    const acks: Array<Record<string, unknown>> = [{ history_messages_held: 5 }, {}];
    const { mgr, ws } = manager({ ack: null });
    const send = ws.sendWithoutResponse;
    ws.sendWithoutResponse = async (m: any) => {
      await send(m);
      if (m.type === 'encrypted_session_init') setTimeout(() => ws.emit({ type: 'session_init_ack', session_id: m.session_id, status: 'success', ...acks.shift() }), 0);
    };
    await mgr.sendPromptStreaming(A, 'one', () => {});
    expect(mgr.getSessionInitInfo(A).historyMessagesHeld).toBe(5);
    await mgr.sendPromptStreaming(A, 'two', () => {});
    expect(mgr.getSessionInitInfo(A).historyMessagesHeld).toBeUndefined();
  });

  it('a callback that throws does not stop the prompt', async () => {
    const { mgr } = manager({ ack: { history_messages_held: 3 } });
    const answer = await mgr.sendPromptStreaming(A, 'hello', () => {}, { onSessionInit: () => { throw new Error('a bug in the page'); } });
    expect(answer).toBe('plain');
  });

  it('no callback while no init has been acked for the session (nothing is known yet)', async () => {
    const { mgr } = manager({ ack: { history_messages_held: 3 } });
    mgr.sharedConnectionHoldsKey = vi.fn(async () => true);
    mgr.sessionKey = new Uint8Array(32).fill(1);
    mgr.sessionCrypto.set(SID, { key: mgr.sessionKey, messageIndex: 0 });
    const onSessionInit = vi.fn();
    await mgr.sendPromptStreaming(A, 'hello', () => {}, { onSessionInit });
    expect(onSessionInit).not.toHaveBeenCalled();
    expect(mgr.getSessionInitInfo(A)).toBeUndefined();
  });

  it('review 1: a prompt that runs no init of its own still reports the session\'s latest init, before its prompt frame', async () => {
    // A node that keeps the key for the connection: the first call inits, later prompts do not. Whatever ran the init
    // (a prompt, a vector upload, an image), every chat prompt tells the page what the host said then.
    const { mgr, ws } = manager({ ack: { history_messages_held: 0 } });
    await mgr.sendPromptStreaming(A, 'one', () => {});
    const first = mgr.getSessionInitInfo(A);
    mgr.sharedConnectionHoldsKey = vi.fn(async () => true);
    ws.order.length = 0;
    const onSessionInit = vi.fn(() => { ws.order.push('onSessionInit'); });
    await mgr.sendPromptStreaming(A, 'two', () => {}, { onSessionInit });
    expect(onSessionInit).toHaveBeenCalledTimes(1);
    expect(onSessionInit.mock.calls[0][0]).toEqual(first);        // the same init: same count, same `at`
    expect(ws.order).toEqual(['onSessionInit', 'sent:encrypted_message']);
  });

  it('review 3: an init the host refuses reports nothing and leaves the last acked info', async () => {
    const acks: Array<Record<string, unknown> | 'refuse'> = [{ history_messages_held: 5 }, 'refuse'];
    const { mgr, ws } = manager({ ack: null });
    const send = ws.sendWithoutResponse;
    ws.sendWithoutResponse = async (m: any) => {
      await send(m);
      if (m.type !== 'encrypted_session_init') return;
      const next = acks.shift();
      setTimeout(() => ws.emit(next === 'refuse'
        ? { type: 'error', session_id: m.session_id, code: 'INIT_REFUSED', message: 'no' }
        : { type: 'session_init_ack', session_id: m.session_id, status: 'success', ...next }), 0);
    };
    await mgr.sendPromptStreaming(A, 'one', () => {});
    const onSessionInit = vi.fn();
    await expect(mgr.sendPromptStreaming(A, 'two', () => {}, { onSessionInit })).rejects.toBeDefined();
    expect(onSessionInit).not.toHaveBeenCalled();                 // the prompt was never sent
    expect(mgr.getSessionInitInfo(A).historyMessagesHeld).toBe(5);
  });

  it('review 1: an init run by something other than a prompt (a job\'s own socket) updates the getter too', async () => {
    const { mgr } = manager({ ack: { history_messages_held: 3 } });
    const job: any = new FakeWs();
    job.autoAck = false;
    const send = job.sendWithoutResponse.bind(job);
    job.sendWithoutResponse = async (m: any) => {
      await send(m);
      if (m.type === 'encrypted_session_init') setTimeout(() => job.emit({ type: 'session_init_ack', session_id: m.session_id, status: 'success', history_messages_held: 11 }), 0);
    };
    await mgr.sendEncryptedInit(job, { chainId: 84532, host: HOST, modelId: MODEL, endpoint: ENDPOINT, paymentMethod: 'deposit', encryption: true }, A, 2866n, 'dedicated');
    expect(mgr.getSessionInitInfo(A).historyMessagesHeld).toBe(11);
  });

  it('an unknown session has no init info; ending a session forgets it, and so does clearing all sessions', async () => {
    const { mgr } = manager({ ack: { history_messages_held: 3 } });
    expect(mgr.getSessionInitInfo(999n)).toBeUndefined();
    await mgr.sendPromptStreaming(A, 'hello', () => {});
    expect(mgr.getSessionInitInfo(A)).toBeDefined();
    await mgr.endSession(A);
    expect(mgr.getSessionInitInfo(A)).toBeUndefined();
    const again = manager({ ack: { history_messages_held: 3 } });
    await again.mgr.sendPromptStreaming(A, 'hello', () => {});
    again.mgr.clearSessions();
    expect(again.mgr.getSessionInitInfo(A)).toBeUndefined();
  });

  it('a session registered again under the same id starts with no init info (it is a new record)', async () => {
    const { mgr } = manager({ ack: { history_messages_held: 3 } });
    await mgr.sendPromptStreaming(A, 'hello', () => {});
    expect(mgr.getSessionInitInfo(A).historyMessagesHeld).toBe(3);
    mgr.registerExternalSession({ sessionId: A, jobId: 2866n, endpoint: ENDPOINT, hostAddress: HOST, model: MODEL, chainId: 84532, conversationLog: false });
    expect(mgr.getSessionInitInfo(A)).toBeUndefined();
  });

  it('the ack\'s two existing counts are still read (closeUnsubmittedSession\'s "deferred")', async () => {
    const { mgr, ws } = manager({ ack: { other_connections: 2, work_in_flight: 1, history_messages_held: 3 } });
    await mgr.sendPromptStreaming(A, 'hello', () => {});
    expect(mgr.initAckCounts.get(ws)).toEqual({ otherConnections: 2, workInFlight: 1 });
  });
});

describe('frames and fields the SDK does not know change nothing (V5: the node developer\'s question)', () => {
  it('encrypted reply: an unknown frame type before the first chunk, and unknown fields on a chunk', async () => {
    const { mgr } = manager({ reply: () => [
      { type: 'stream_start', session_id: SID, history_messages_held: 6, history_messages_used: 4 },
      { type: 'something_new' },                                                   // no session_id either
      chunk({ history_messages_held: 6, history_messages_used: 4, anything: { nested: true } }),
      chunk(),
      end(USAGE),
    ] });
    const tokens: string[] = [];
    const onTokenUsage = vi.fn();
    const answer = await mgr.sendPromptStreaming(A, 'hello', (t: string) => tokens.push(t), { onTokenUsage });
    expect(answer).toBe('plainplain');
    expect(tokens).toEqual(['plain', 'plain']);
    expect(onTokenUsage).toHaveBeenCalledTimes(1);
  });

  it('encrypted reply, not streamed: the same answer and usage with and without the unknown frame and fields', async () => {
    const plain = manager({ reply: () => [chunk(), end(USAGE)] });
    const expected = await plain.mgr.sendPromptStreaming(A, 'hello');
    const { mgr } = manager({ reply: () => [{ type: 'stream_start', session_id: SID }, chunk({ extra: 1 }), end(USAGE)] });
    const onTokenUsage = vi.fn();
    expect(await mgr.sendPromptStreaming(A, 'hello', undefined, { onTokenUsage })).toBe(expected);
    expect(onTokenUsage).toHaveBeenCalledTimes(1);
    expect(mgr.getLastTokenUsage(A)).toEqual(plain.mgr.getLastTokenUsage(A));
  });

  it('frames stamped for another session are dropped: its stream_end, its chunks, its unknown frames', async () => {
    const { mgr } = manager({ reply: () => [
      { type: 'stream_end', session_id: '9999', usage: { ...USAGE, history_messages_held: 99, history_messages_used: 99 } },
      chunk({ session_id: '9999' }),
      { type: 'stream_start', session_id: '9999', history_messages_held: 99 },
      chunk(), end(USAGE),
    ] });
    const tokens: string[] = [];
    const onTokenUsage = vi.fn();
    await mgr.sendPromptStreaming(A, 'hello', (t: string) => tokens.push(t), { onTokenUsage });
    expect(tokens).toEqual(['plain']);                            // the other session's chunk was not decrypted as ours
    expect(onTokenUsage).toHaveBeenCalledTimes(1);
    expect(mgr.getLastTokenUsage(A).historyMessagesHeld).toBeUndefined();
  });

  it('a plaintext reply goes through the same usage step: the pair is read, and unknown is unknown', () => {
    const { mgr } = manager();
    const session = mgr.sessions.get(SID);
    const withPair = mgr._processStreamEnd({ type: 'stream_end', tokens_used: 5, usage: { ...USAGE, history_messages_held: 3, history_messages_used: 1 } }, 0, session, undefined);
    expect(withPair).toMatchObject({ historyMessagesHeld: 3, historyMessagesUsed: 1 });
    const without = mgr._processStreamEnd({ type: 'stream_end', tokens_used: 5, usage: USAGE }, 0, session, undefined);
    expect(without.historyMessagesHeld).toBeUndefined();
    expect(without.historyMessagesUsed).toBeUndefined();
  });

  it('plaintext request (WebSocketClient.sendMessage): an unknown frame without the request id is ignored; one WITH it completes the request', async () => {
    FakeWebSocket.reset();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const client = new WebSocketClient('wss://host.example.invalid/v1/ws', { reconnect: false });
    await client.connect();
    const ws = FakeWebSocket.instances[0];
    const emit = (f: unknown) => ws.onmessage?.({ data: JSON.stringify(f) });
    const pending = client.sendMessage({ type: 'prompt', session_id: SID, prompt: 'hello' });
    await vi.waitFor(() => expect(ws.sent.length).toBe(1));
    const id = JSON.parse(ws.sent[0]).id;
    let settled = false;
    void pending.then(() => { settled = true; });
    emit({ type: 'stream_start', session_id: SID, history_messages_held: 6 });      // no id: ignored
    emit({ type: 'stream_chunk', content: 'Hel', history_messages_held: 6 });       // unknown field on a chunk: ignored
    emit({ type: 'stream_chunk', content: 'lo' });
    await Promise.resolve();
    expect(settled).toBe(false);
    emit({ type: 'stream_end' });
    expect(await pending).toBe('Hello');
    // The one way a new frame type breaks a plaintext request: carrying the request's id.
    const second = client.sendMessage({ type: 'prompt', session_id: SID, prompt: 'again' });
    await vi.waitFor(() => expect(ws.sent.length).toBe(2));
    emit({ type: 'stream_start', id: JSON.parse(ws.sent[1]).id, history_messages_held: 6 });
    expect(await second).toContain('stream_start');            // completed early, by the unknown frame
    expect(id).not.toBe(JSON.parse(ws.sent[1]).id);
    await client.disconnect();
  });
});

describe('public surface (V6)', () => {
  it('the flag, and the getter on the manager', () => {
    expect(SDK_CAPABILITIES.hostHistoryView).toBe(true);
    expect(typeof (SessionManager.prototype as any).getSessionInitInfo).toBe('function');
  });
});

/**
 * 1.39.53 CL1 (node 8.80.0, docs/development/IMPLEMENTATION-CONVERSATION-SUMMARY-CS1.md L1/L2) and CS1 S3: the host's
 * tokens-left figure, at the TOP of stream_end and in the encrypted session_init_ack; and the host's completion_tokens.
 */
describe('CL1 depositTokensLeft, and CS1 S3 completionTokens', () => {
  it.each([
    ['a figure', 199750, 199750],
    ['0 stays 0 (the next prompt is refused)', 0, 0],
    ['the largest exact whole number', 9007199254740991, 9007199254740991],
  ])('stream_end: %s', async (_l, wire, want) => {
    const { mgr } = manager({ reply: () => [chunk(), end(USAGE, { deposit_tokens_left: wire })] });
    const onTokenUsage = vi.fn();
    await mgr.sendPromptStreaming(A, 'hello', () => {}, { onTokenUsage });
    expect(onTokenUsage.mock.calls[0][0].depositTokensLeft).toBe(want);
    expect(mgr.getLastTokenUsage(A).depositTokensLeft).toBe(want);
  });

  it.each([
    ['absent', undefined], ['a string', '5'], ['a negative', -1], ['a fraction', 1.5], ['null', null], ['beyond exact', 2 ** 60],
  ])('stream_end: %s → undefined, never 0', async (_l, wire) => {
    const { mgr } = manager({ reply: () => [chunk(), end(USAGE, wire === undefined ? {} : { deposit_tokens_left: wire })] });
    const onTokenUsage = vi.fn();
    await mgr.sendPromptStreaming(A, 'hello', () => {}, { onTokenUsage });
    expect('depositTokensLeft' in onTokenUsage.mock.calls[0][0]).toBe(false);
  });

  it('read from the top of stream_end only: inside usage it is not the figure', async () => {
    const { mgr } = manager({ reply: () => [chunk(), end({ ...USAGE, deposit_tokens_left: 5 })] });
    const onTokenUsage = vi.fn();
    await mgr.sendPromptStreaming(A, 'hello', () => {}, { onTokenUsage });
    expect('depositTokensLeft' in onTokenUsage.mock.calls[0][0]).toBe(false);
  });

  it('session_init_ack: the figure reaches onSessionInit and getSessionInitInfo; 0 stays 0; absent or invalid is undefined', async () => {
    for (const [wire, want] of [[150000, 150000], [0, 0], [undefined, undefined], ['7', undefined]] as const) {
      const { mgr } = manager({ ack: { history_messages_held: 2, ...(wire === undefined ? {} : { deposit_tokens_left: wire }) } });
      const onSessionInit = vi.fn();
      await mgr.sendPromptStreaming(A, 'hello', () => {}, { onSessionInit });
      if (want === undefined) expect('depositTokensLeft' in onSessionInit.mock.calls[0][0]).toBe(false);
      else expect(onSessionInit.mock.calls[0][0].depositTokensLeft).toBe(want);
      expect(mgr.getSessionInitInfo(A).depositTokensLeft).toBe(want);
    }
  });

  it('S3: the host\'s completion_tokens is passed up as completionTokens', async () => {
    const { mgr } = manager({ reply: () => [chunk(), end({ ...USAGE, completion_tokens: 30 })] });
    const onTokenUsage = vi.fn();
    await mgr.sendPromptStreaming(A, 'hello', () => {}, { onTokenUsage });
    expect(onTokenUsage.mock.calls[0][0]).toMatchObject({ completionTokens: 30, promptTokens: 120 });
  });
});

/**
 * 1.39.54 RG1 (node 8.81.0; docs/development/IMPLEMENTATION-RELOAD-GRACE-SDK.md J1-J3): a reloaded card chat keeps its
 * session. joinSession re-inits without a prompt; the ack's `settled: true` ends the session here; the host's grace.
 */
describe('J2 settled on the encrypted ack', () => {
  it('settled: true → SessionInitInfo.settled, the figure left out (settled wins), onSessionSettled once, the prompt never sent', async () => {
    const { mgr, ws } = manager({ ack: { history_messages_held: 4, deposit_tokens_left: 5000, settled: true } });
    const settled = vi.fn();
    mgr.onSessionSettled(settled);
    const onSessionInit = vi.fn();
    const err: any = await mgr.sendPromptStreaming(A, 'hello', () => {}, { onSessionInit }).catch((e: any) => e);
    expect(err).toMatchObject({ code: 'SESSION_NOT_ACTIVE' });
    expect(ws.order).not.toContain('sent:encrypted_message');
    const info = mgr.getSessionInitInfo(A);
    expect(info.settled).toBe(true);
    expect('depositTokensLeft' in info).toBe(false);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled.mock.calls[0][0]).toMatchObject({ reason: 'settled_at_init' });
  });

  it.each([['absent', {}], ['false (never sent; not a settle)', { settled: false }], ['a string', { settled: 'true' }]])('settled %s: not settled', async (_l, ack) => {
    const { mgr } = manager({ ack: { history_messages_held: 2, deposit_tokens_left: 10, ...ack } });
    await mgr.sendPromptStreaming(A, 'hello', () => {});
    const info = mgr.getSessionInitInfo(A);
    expect('settled' in info).toBe(false);
    expect(info.depositTokensLeft).toBe(10);
  });
});

describe('J1 joinSession: rejoin without a prompt', () => {
  it('sends the encrypted init and nothing else; returns the ack\'s fields', async () => {
    const { mgr, ws } = manager({ ack: { history_messages_held: 12, deposit_tokens_left: 180000 } });
    const info = await mgr.joinSession(A);
    expect(ws.order).toEqual(['sent:encrypted_session_init']);
    expect(info).toEqual({ historyMessagesHeld: 12, depositTokensLeft: 180000, at: expect.any(Number) });
    expect(mgr.getSessionInitInfo(A)).toEqual(info);
  });

  it('re-sends the session\'s lora (the host unloads it at every close)', async () => {
    const { mgr } = manager({ ack: {} });
    const lora = { manifestCID: 'bafy-adapter', adapterSha256: 'ab'.repeat(32) };
    mgr.getSession(SID).lora = lora;
    const spy = vi.spyOn(mgr, 'sendEncryptedInit');
    await mgr.joinSession(A);
    expect(spy.mock.calls[0][1].lora).toEqual(lora);
  });

  it('a connection that already holds the session\'s key: nothing sent, the last ack returned', async () => {
    const { mgr, ws } = manager({ ack: { history_messages_held: 3 } });
    await mgr.joinSession(A);
    ws.order.length = 0;
    vi.spyOn(mgr, 'sharedConnectionHoldsKey').mockResolvedValue(true);
    const info = await mgr.joinSession(A);
    expect(ws.order).toEqual([]);
    expect(info.historyMessagesHeld).toBe(3);
  });

  it('the ack says settled: returned with settled true, and the session is ended here', async () => {
    const { mgr } = manager({ ack: { settled: true } });
    const info = await mgr.joinSession(A);
    expect(info.settled).toBe(true);
    await expect(mgr.sendPromptStreaming(A, 'hello', () => {})).rejects.toMatchObject({ code: 'SESSION_NOT_ACTIVE' });
  });

  it.each([
    ['an unknown session', (m: any) => m.sessions.clear(), 'SESSION_NOT_FOUND'],
    ['a session ended here', (m: any) => { m.getSession(SID).status = 'ended'; }, 'SESSION_NOT_ACTIVE'],
    ['a plaintext session', (m: any) => { m.getSession(SID).encryption = false; }, 'SESSION_JOIN_NEEDS_ENCRYPTION'],
  ])('%s: refused before any contact', async (_l, change, code) => {
    const { mgr, ws } = manager({ ack: {} });
    change(mgr);
    await expect(mgr.joinSession(A)).rejects.toMatchObject({ code });
    expect(ws.order).toEqual([]);
  });
});

describe('J3 the host\'s grace', () => {
  it.each([
    [{ capabilities: { sessionCloseGraceSecs: 900 } }, 900],
    [{ capabilities: { sessionCloseGraceSecs: 0 } }, 0],
    [{ capabilities: { sessionCloseGraceSecs: 3600 } }, 3600],
    [{ capabilities: { sessionCloseGraceSecs: 3601 } }, undefined],
    [{ capabilities: { sessionCloseGraceSecs: '900' } }, undefined],
    [{ capabilities: { sessionCloseGraceSecs: 1.5 } }, undefined],
    [{ features: ['reload-grace', 'session-close-grace'], capabilities: {} }, undefined],   // never the feature names
  ])('%j → %s', async (body, want) => {
    const { readHostHistorySettings } = await import('../../src/utils/host-history-settings');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => body })));
    const s = await readHostHistorySettings('https://h.invalid');
    expect(s.sessionCloseGraceSecs).toBe(want);
  });
});

describe('1.39.54 review round 1', () => {
  it('the host refusing the init SESSION_AUTH_DENIED reaches joinSession\'s caller as SESSION_AUTH_DENIED (retry once)', async () => {
    const { mgr, ws } = manager({ ack: null });
    const send = ws.sendWithoutResponse;
    ws.sendWithoutResponse = async (m: any) => {
      await send(m);
      if (m.type === 'encrypted_session_init') setTimeout(() => ws.emit({ type: 'error', code: 'SESSION_AUTH_DENIED', session_id: m.session_id, message: 'not authorised for this job' }), 0);
    };
    await expect(mgr.joinSession(A)).rejects.toMatchObject({ code: 'SESSION_AUTH_DENIED', details: expect.objectContaining({ nodeCode: 'SESSION_AUTH_DENIED' }) });
  });

  it('a session found settled on chain is refused before another chat\'s socket is touched', async () => {
    const { mgr, ws } = manager({ ack: {} });
    mgr.wsSessionId = '999';   // another chat holds the shared socket
    const disconnect = vi.spyOn(ws, 'disconnect');
    vi.spyOn(mgr, 'refuseIfSettledOnChain').mockRejectedValue(Object.assign(new Error('settled'), { code: 'SESSION_NOT_ACTIVE' }));
    await expect(mgr.joinSession(A)).rejects.toMatchObject({ code: 'SESSION_NOT_ACTIVE' });
    expect(disconnect).not.toHaveBeenCalled();
  });
});
