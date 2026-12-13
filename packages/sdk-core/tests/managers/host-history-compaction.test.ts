// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Host summarising of long chats (1.39.44; node 8.68.0 `session-history-compaction`).
 * Plan: docs/development/IMPLEMENTATION-HOST-HISTORY-COMPACTION.md (C1–C5).
 *   stream_end.usage.history_messages_summarised → TokenUsageInfo.historyMessagesSummarised, only beside a valid pair
 *   and with summarised + used <= held; a contradictory triple leaves all three unknown;
 *   the plain {type:'history_compaction',state:'started'} frame → onHistoryCompaction, once, before the first token,
 *   and it re-arms the first-token timer once;
 *   capabilities.sessionContextReuse / sessionHistoryCompaction → HostManager.getHostHistorySettings.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ethers } from 'ethers';
import { SessionManager } from '../../src/managers/SessionManager';
import { HostManager } from '../../src/managers/HostManager';
import { RegionPolicy } from '../../src/utils/region-policy';
import { SDK_CAPABILITIES } from '../../src/capabilities';
import { readHostHistorySettings } from '../../src/utils/host-history-settings';
import { FakeWs, makeFakeEncryptionManager, fakeHostManager } from '../helpers/session-doubles';

const HOST = '0x' + '4'.repeat(40);
const MODEL = '0x' + 'ab'.repeat(32);
const ENDPOINT = 'https://host.example.invalid';
const A = 1433n;
const SID = A.toString();
const USAGE = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, context_window_size: 8192 };
const chunk = (extra: Record<string, unknown> = {}) => ({ type: 'encrypted_chunk', session_id: SID, payload: { ciphertextHex: 'ct', nonceHex: 'nn', aadHex: 'aa' }, ...extra });
const end = (usage: unknown) => ({ type: 'stream_end', session_id: SID, tokens_used: 30, finish_reason: 'stop', ...(usage === undefined ? {} : { usage }) });
/** The node echoes the prompt's message id on its frames: the fake socket puts the last sent id in place of ECHO (1.39.47 R1). */
const ECHO = '<echo-request-id>';
const compaction = (extra: Record<string, unknown> = {}) => ({ type: 'history_compaction', state: 'started', session_id: SID, id: ECHO, ...extra });

/** A manager with one registered session on a fake socket; each encrypted prompt is answered with `reply()`'s frames. */
function manager(opts: { reply?: () => any[] } = {}) {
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
  ws.disconnect = vi.fn(async () => {});
  ws.order = [] as string[];
  const emit = ws.emit.bind(ws);
  ws.emit = (f: any) => emit(f?.id === ECHO ? { ...f, id: ws.lastId } : f);
  const send = ws.sendWithoutResponse.bind(ws);
  ws.sendWithoutResponse = async (m: any) => {
    if (m.type === 'encrypted_message') ws.lastId = m.id;
    await send(m);
    ws.order.push(`sent:${m.type}`);
    if (m.type === 'encrypted_message') (opts.reply?.() ?? [chunk(), end(USAGE)]).forEach((f, i) => setTimeout(() => ws.emit(f), i));   // one socket message per task, as on a real socket
  };
  mgr.wsClient = ws; mgr.wsSessionId = SID;
  mgr.watchConnectionIdentity(ws);
  return { mgr, ws };
}

const usageOf = async (fields: Record<string, unknown>) => {
  const { mgr } = manager({ reply: () => [chunk(), end({ ...USAGE, ...fields })] });
  const onTokenUsage = vi.fn();
  await mgr.sendPromptStreaming(A, 'hello', () => {}, { onTokenUsage });
  return onTokenUsage.mock.calls[0][0];
};

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('stream_end.usage.history_messages_summarised (C1)', () => {
  it('a valid triple reaches onTokenUsage and getLastTokenUsage, streamed and not streamed', async () => {
    for (const streamed of [true, false]) {
      const { mgr } = manager({ reply: () => [chunk(), end({ ...USAGE, history_messages_held: 40, history_messages_used: 12, history_messages_summarised: 28 })] });
      const onTokenUsage = vi.fn();
      await mgr.sendPromptStreaming(A, 'hello', streamed ? () => {} : undefined, { onTokenUsage });
      expect(onTokenUsage.mock.calls[0][0]).toMatchObject({ historyMessagesHeld: 40, historyMessagesUsed: 12, historyMessagesSummarised: 28 });
      expect(mgr.getLastTokenUsage(A)).toMatchObject({ historyMessagesSummarised: 28 });
    }
  });

  it('0 is 0: no summary was used', async () => {
    const usage = await usageOf({ history_messages_held: 6, history_messages_used: 6, history_messages_summarised: 0 });
    expect(usage.historyMessagesSummarised).toBe(0);
    expect(usage.historyMessagesHeld).toBe(6);
  });

  it('a gap is accepted: summarised + used below held (only <= is promised)', async () => {
    const usage = await usageOf({ history_messages_held: 40, history_messages_used: 11, history_messages_summarised: 28 });
    expect(usage).toMatchObject({ historyMessagesHeld: 40, historyMessagesUsed: 11, historyMessagesSummarised: 28 });
  });

  it('a node before 8.68.0: the pair as before, summarised unknown (never 0)', async () => {
    const usage = await usageOf({ history_messages_held: 6, history_messages_used: 4 });
    expect(usage).toMatchObject({ historyMessagesHeld: 6, historyMessagesUsed: 4 });
    expect(usage.historyMessagesSummarised).toBeUndefined();
    expect('historyMessagesSummarised' in usage).toBe(false);
  });

  it.each([
    ['a string', '28'],
    ['a negative', -1],
    ['a fraction', 2.5],
    ['null', null],
    ['beyond a safe integer', 2 ** 60],
    ['more than held leaves room for', 29],      // 29 + 12 > 40
  ])('a contradictory triple leaves all three unknown: %s', async (_n, summarised) => {
    const usage = await usageOf({ history_messages_held: 40, history_messages_used: 12, history_messages_summarised: summarised });
    expect(usage.historyMessagesHeld).toBeUndefined();
    expect(usage.historyMessagesUsed).toBeUndefined();
    expect(usage.historyMessagesSummarised).toBeUndefined();
    expect(usage).toMatchObject({ promptTokens: 120, contextWindowSize: 8192, llmTokens: 30 });   // the rest is as before
  });

  it('summarised without the pair is ignored', async () => {
    const usage = await usageOf({ history_messages_summarised: 3 });
    expect(usage.historyMessagesSummarised).toBeUndefined();
    expect(usage.historyMessagesHeld).toBeUndefined();
  });

  it('each reply reports its own: no carry-over from the previous reply', async () => {
    const replies = [[chunk(), end({ ...USAGE, history_messages_held: 40, history_messages_used: 12, history_messages_summarised: 28 })],
      [chunk(), end({ ...USAGE, history_messages_held: 42, history_messages_used: 14 })]];
    const { mgr } = manager({ reply: () => replies.shift()! });
    await mgr.sendPromptStreaming(A, 'one', () => {});
    expect(mgr.getLastTokenUsage(A).historyMessagesSummarised).toBe(28);
    await mgr.sendPromptStreaming(A, 'two', () => {});
    expect(mgr.getLastTokenUsage(A).historyMessagesSummarised).toBeUndefined();
  });
});

describe('the history_compaction frame: onHistoryCompaction (C2)', () => {
  it('fires once, after the prompt is sent and before the first token, streamed and not streamed', async () => {
    for (const streamed of [true, false]) {
      const { mgr, ws } = manager({ reply: () => [compaction(), chunk(), end(USAGE)] });
      const before = Date.now();
      const onHistoryCompaction = vi.fn(() => { ws.order.push('onHistoryCompaction'); });
      const onToken = streamed ? () => { ws.order.push('token'); } : undefined;
      const reply = await mgr.sendPromptStreaming(A, 'hello', onToken, { onHistoryCompaction });
      expect(onHistoryCompaction).toHaveBeenCalledTimes(1);
      expect(onHistoryCompaction.mock.calls[0][0]).toEqual({ state: 'started', at: expect.any(Number) });
      expect(onHistoryCompaction.mock.calls[0][0].at).toBeGreaterThanOrEqual(before);
      expect(ws.order.filter((e: string) => e !== 'sent:encrypted_session_init')).toEqual(
        ['sent:encrypted_message', 'onHistoryCompaction', ...(streamed ? ['token'] : [])]);
      expect(reply).toBe('plain');
    }
  });

  it.each([
    ['another state', [compaction({ state: 'done' }), chunk(), end(USAGE)]],
    ['no state', [compaction({ state: undefined }), chunk(), end(USAGE)]],
    ['another session', [compaction({ session_id: '999' }), chunk(), end(USAGE)]],
    ['after the first token', [chunk(), compaction(), chunk(), end(USAGE)]],
  ])('ignored: %s', async (_n, frames) => {
    const { mgr } = manager({ reply: () => frames });
    const onHistoryCompaction = vi.fn();
    await mgr.sendPromptStreaming(A, 'hello', () => {}, { onHistoryCompaction });
    expect(onHistoryCompaction).not.toHaveBeenCalled();
  });

  it('a frame in another state does not stop the real one after it from firing', async () => {
    const { mgr } = manager({ reply: () => [compaction({ state: 'progress' }), compaction(), chunk(), end(USAGE)] });
    const onHistoryCompaction = vi.fn();
    await mgr.sendPromptStreaming(A, 'hello', () => {}, { onHistoryCompaction });
    expect(onHistoryCompaction).toHaveBeenCalledTimes(1);
  });

  it('a second frame in one prompt is ignored', async () => {
    const { mgr } = manager({ reply: () => [compaction(), compaction(), chunk(), end(USAGE)] });
    const onHistoryCompaction = vi.fn();
    await mgr.sendPromptStreaming(A, 'hello', () => {}, { onHistoryCompaction });
    expect(onHistoryCompaction).toHaveBeenCalledTimes(1);
  });

  it('each prompt gets its own: the next prompt\'s frame fires again', async () => {
    const { mgr } = manager({ reply: () => [compaction(), chunk(), end(USAGE)] });
    const onHistoryCompaction = vi.fn();
    await mgr.sendPromptStreaming(A, 'one', () => {}, { onHistoryCompaction });
    await mgr.sendPromptStreaming(A, 'two', () => {}, { onHistoryCompaction });
    expect(onHistoryCompaction).toHaveBeenCalledTimes(2);
  });

  it('a callback that throws does not stop the reply; no callback changes nothing', async () => {
    const { mgr } = manager({ reply: () => [compaction(), chunk(), end({ ...USAGE, history_messages_held: 40, history_messages_used: 12, history_messages_summarised: 28 })] });
    const onTokenUsage = vi.fn();
    await expect(mgr.sendPromptStreaming(A, 'hello', () => {}, { onHistoryCompaction: () => { throw new Error('page bug'); }, onTokenUsage })).resolves.toBe('plain');
    expect(onTokenUsage).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith('[SessionManager] onHistoryCompaction threw:', expect.objectContaining({ message: 'page bug' }));
    await expect(mgr.sendPromptStreaming(A, 'again', () => {})).resolves.toBe('plain');
  });
});

describe('the frame re-arms the first-token timer once (C3)', () => {
  /** A prompt answered by nothing until the test emits frames by hand; resolves to the reply or the error code. */
  async function silentPrompt(streamed: boolean, lora = false) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { mgr, ws } = manager({ reply: () => [] });
    if (lora) mgr.sessions.get(SID).lora = { manifestCID: 'uABCdef', manifestSha256: `0x${'ab'.repeat(32)}`, file: 'adapter.gguf' };   // staged adapter: 480 s (E.3)
    const outcome = mgr.sendPromptStreaming(A, 'hello', streamed ? () => {} : undefined).then((r: string) => r, (e: any) => (e.code === 'WS_PROMPT_ERROR' ? e.details?.originalError?.code : e.code));   // the timeout arrives wrapped, as before
    await vi.advanceTimersByTimeAsync(10);   // init acked, prompt sent
    expect(ws.sent.some((m: any) => m.type === 'encrypted_message')).toBe(true);
    let settled: any = 'pending';
    outcome.then((v: any) => { settled = v; });
    const at = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); return settled; };
    return { mgr, ws, at, outcome };
  }

  for (const streamed of [true, false]) {
    describe(streamed ? 'streamed' : 'not streamed', () => {
      it('no frame: RESPONSE_TIMEOUT at 180 s (as before)', async () => {
        const p = await silentPrompt(streamed);
        expect(await p.at(179_900)).toBe('pending');
        expect(await p.at(200)).toBe('RESPONSE_TIMEOUT');
      });

      it('a frame at 170 s: no timeout at 180 s; a reply at 340 s is accepted', async () => {
        const p = await silentPrompt(streamed);
        await p.at(170_000);
        p.ws.emit(compaction());
        expect(await p.at(20_000)).toBe('pending');            // 190 s after the prompt
        expect(await p.at(150_000)).toBe('pending');           // 340 s
        p.ws.emit(chunk());
        await p.at(1);
        p.ws.emit(end(USAGE));
        expect(await p.at(10)).toBe('plain');
      });

      it('a frame at 170 s, then silence: RESPONSE_TIMEOUT 180 s after the frame, not before', async () => {
        const p = await silentPrompt(streamed);
        await p.at(170_000);
        p.ws.emit(compaction());
        expect(await p.at(179_900)).toBe('pending');
        expect(await p.at(200)).toBe('RESPONSE_TIMEOUT');
      });

      it('a second frame does not re-arm it again: the wait stays bounded', async () => {
        const p = await silentPrompt(streamed);
        await p.at(170_000);
        p.ws.emit(compaction());
        await p.at(170_000);
        p.ws.emit(compaction());
        expect(await p.at(10_100)).toBe('RESPONSE_TIMEOUT');   // 180 s after the first frame
      });

      it.each([
        ['another state', { state: 'done' }],
        ['another session', { session_id: '999' }],
      ])('%s does not re-arm it', async (_n, extra) => {
        const p = await silentPrompt(streamed);
        await p.at(170_000);
        p.ws.emit(compaction(extra));
        expect(await p.at(10_100)).toBe('RESPONSE_TIMEOUT');
      });

      it('with a staged LoRA the frame re-arms the same 480 s allowance, not 180 s (review round 1)', async () => {
        const p = await silentPrompt(streamed, true);
        expect(p.mgr.loraSessionActive).toBe(true);
        await p.at(470_000);
        p.ws.emit(compaction());
        expect(await p.at(479_900)).toBe('pending');
        expect(await p.at(200)).toBe('RESPONSE_TIMEOUT');
      });

      it('a frame in another state does not use up the one re-arm: the real one after it still counts (review round 1)', async () => {
        const p = await silentPrompt(streamed);
        await p.at(100_000);
        p.ws.emit(compaction({ state: 'progress' }));
        await p.at(70_000);
        p.ws.emit(compaction());
        expect(await p.at(179_900)).toBe('pending');
        expect(await p.at(200)).toBe('RESPONSE_TIMEOUT');
      });

      it('a frame after the first token does not stretch the 60 s window between chunks', async () => {
        const p = await silentPrompt(streamed);
        await p.at(1_000);
        p.ws.emit(chunk());
        await p.at(50_000);
        p.ws.emit(compaction());
        expect(await p.at(10_100)).toBe('RESPONSE_TIMEOUT');   // 60 s after the chunk
      });
    });
  }
});

describe('limit_secs on the frame (C10; 1.39.45, node 8.68.1)', () => {
  async function silent(streamed: boolean, lora = false) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { mgr, ws } = manager({ reply: () => [] });
    if (lora) mgr.sessions.get(SID).lora = { manifestCID: 'uABCdef', manifestSha256: `0x${'ab'.repeat(32)}`, file: 'adapter.gguf' };
    const outcome = mgr.sendPromptStreaming(A, 'hello', streamed ? () => {} : undefined)
      .then((r: string) => r, (e: any) => (e.code === 'WS_PROMPT_ERROR' ? e.details?.originalError?.code : e.code));
    await vi.advanceTimersByTimeAsync(10);
    let settled: any = 'pending';
    outcome.then((v: any) => { settled = v; });
    const at = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); return settled; };
    return { ws, at };
  }

  for (const streamed of [true, false]) {
    describe(streamed ? 'streamed' : 'not streamed', () => {
      it.each([[90, 180], [10, 180], [600, 180]])('limit_secs %i: the re-arm is the limit plus %i s, from the frame', async (limit, allowance) => {
        const p = await silent(streamed);
        await p.at(170_000);
        p.ws.emit(compaction({ limit_secs: limit }));
        const total = (limit + allowance) * 1000;
        expect(await p.at(total - 100)).toBe('pending');
        expect(await p.at(200)).toBe('RESPONSE_TIMEOUT');
      });

      it('with a staged LoRA: the limit plus 480 s', async () => {
        const p = await silent(streamed, true);
        await p.at(1_000);
        p.ws.emit(compaction({ limit_secs: 90 }));
        expect(await p.at(569_900)).toBe('pending');
        expect(await p.at(200)).toBe('RESPONSE_TIMEOUT');
      });

      it('a reply inside the limit plus the allowance is accepted', async () => {
        const p = await silent(streamed);
        p.ws.emit(compaction({ limit_secs: 300 }));
        await p.at(470_000);                     // past 180 + 180, inside 300 + 180
        p.ws.emit(chunk());
        await p.at(1);
        p.ws.emit(end(USAGE));
        expect(await p.at(10)).toBe('plain');
      });

      it.each([
        ['a fraction', 90.5], ['a string', '90'], ['below 10', 9], ['above 600', 601], ['negative', -90], ['null', null],
        ['an unsafe integer', 2 ** 60], ['NaN-like object', { n: 90 }],
      ])('limit_secs %s is not trusted: the fixed allowance, as on 8.68.0', async (_n, limit) => {
        const p = await silent(streamed);
        await p.at(170_000);
        p.ws.emit(compaction({ limit_secs: limit }));
        expect(await p.at(179_900)).toBe('pending');
        expect(await p.at(200)).toBe('RESPONSE_TIMEOUT');
      });

      it('still one re-arm: a second frame with a larger limit changes nothing', async () => {
        const p = await silent(streamed);
        await p.at(1_000);
        p.ws.emit(compaction({ limit_secs: 90 }));
        await p.at(100_000);
        p.ws.emit(compaction({ limit_secs: 600 }));
        expect(await p.at(169_900)).toBe('pending');   // 270 s after the first frame
        expect(await p.at(200)).toBe('RESPONSE_TIMEOUT');
      });
    });
  }
});

describe('a prompt that has ended hears nothing more (C9; review round 1)', () => {
  // Before: the first-token timer and a failed send rejected without unsubscribing, so the ended prompt's listener lived
  // on and took the NEXT prompt's frames: its onHistoryCompaction fired (and its onToken got the next reply's tokens).
  for (const streamed of [true, false]) {
    it(`${streamed ? 'streamed' : 'not streamed'}: after a first-token timeout, the next prompt's frames reach only the next prompt`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const replies: any[][] = [[], [compaction(), chunk(), end(USAGE)]];
      const { mgr, ws } = manager({ reply: () => replies.shift()! });
      const listenersBefore = ws.handlers.size;
      const cb1 = vi.fn(); const tok1 = vi.fn();
      const p1 = mgr.sendPromptStreaming(A, 'one', streamed ? tok1 : undefined, { onHistoryCompaction: cb1 })
        .then(() => 'ok', (e: any) => e.details?.originalError?.code ?? e.code);
      await vi.advanceTimersByTimeAsync(180_100);
      expect(await p1).toBe('RESPONSE_TIMEOUT');
      expect(ws.handlers.size).toBe(listenersBefore);
      const cb2 = vi.fn();
      const p2 = mgr.sendPromptStreaming(A, 'two', streamed ? () => {} : undefined, { onHistoryCompaction: cb2 });
      await vi.advanceTimersByTimeAsync(100);
      expect(await p2).toBe('plain');
      expect(cb2).toHaveBeenCalledTimes(1);
      expect(cb1).not.toHaveBeenCalled();
      expect(tok1).not.toHaveBeenCalled();
    });
  }

  it('streamed: after the prompt frame fails to send, the next prompt\'s frames reach only the next prompt', async () => {
    const replies: any[][] = [[compaction(), chunk(), end(USAGE)]];
    const { mgr, ws } = manager({ reply: () => replies.shift()! });
    const listenersBefore = ws.handlers.size;
    const sendOk = ws.sendWithoutResponse;
    let failNext = true;
    ws.sendWithoutResponse = async (m: any) => {
      if (m.type === 'encrypted_message' && failNext) { failNext = false; throw new Error('socket write failed'); }
      return sendOk(m);
    };
    const cb1 = vi.fn(); const tok1 = vi.fn();
    await expect(mgr.sendPromptStreaming(A, 'one', tok1, { onHistoryCompaction: cb1 })).rejects.toMatchObject({ code: 'WS_PROMPT_ERROR', message: expect.stringContaining('socket write failed') });   // as before
    expect(ws.handlers.size).toBe(listenersBefore);
    const cb2 = vi.fn();
    await expect(mgr.sendPromptStreaming(A, 'two', () => {}, { onHistoryCompaction: cb2 })).resolves.toBe('plain');
    expect(cb2).toHaveBeenCalledTimes(1);
    expect(cb1).not.toHaveBeenCalled();
    expect(tok1).not.toHaveBeenCalled();
  });
});

describe('HostManager.getHostHistorySettings (C4)', () => {
  function versionAnswers(body: unknown) {
    const fetchMock = vi.fn(async (url: string, _init?: any) => {
      if (!String(url).endsWith('/v1/version')) throw new Error(`unexpected fetch ${url}`);
      if (body === 'network') throw new TypeError('fetch failed');
      if (body === 500) return { ok: false, status: 500, json: async () => ({ capabilities: { sessionContextReuse: true, sessionHistoryCompaction: true } }) } as any;
      return { ok: true, status: 200, json: async () => body } as any;
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it.each([
    [{ capabilities: { imageInput: true, sessionContextReuse: true, sessionHistoryCompaction: true } }, 'on', 'on'],
    [{ capabilities: { sessionContextReuse: false, sessionHistoryCompaction: false } }, 'off', 'off'],
    [{ capabilities: { sessionContextReuse: true, sessionHistoryCompaction: false } }, 'on', 'off'],
    [{ capabilities: { sessionContextReuse: false } }, 'off', 'unknown'],              // a node before 8.68.0
    [{ capabilities: { imageInput: true } }, 'unknown', 'unknown'],                    // a node before 8.67.4
    [{ features: ['session-history-compaction'] }, 'unknown', 'unknown'],              // the tag is not the setting
    [{ capabilities: { sessionContextReuse: 'true', sessionHistoryCompaction: 1 } }, 'unknown', 'unknown'],
    [{ capabilities: null }, 'unknown', 'unknown'],
    [null, 'unknown', 'unknown'],
    [500, 'unknown', 'unknown'],
    ['network', 'unknown', 'unknown'],
  ])('%j -> reuse %s, compaction %s', async (body, reuse, compaction) => {
    versionAnswers(body);
    expect(await readHostHistorySettings('https://h.invalid')).toMatchObject({ sessionContextReuse: reuse, sessionHistoryCompaction: compaction });   // 1.39.52 A2 adds two fields
  });

  it('a host that does not answer within 3 s is unknown', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_u: string, init: any) => new Promise((_, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))))));
    const p = readHostHistorySettings('https://h.invalid');
    await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toMatchObject({ sessionContextReuse: 'unknown', sessionHistoryCompaction: 'unknown' });   // 1.39.52 A2 adds two fields
  });

  it('HostManager: reads <apiUrl>/v1/version (a trailing slash is fine); in a region an unlisted host is refused and never contacted', async () => {
    const fetchMock = versionAnswers({ capabilities: { sessionContextReuse: true, sessionHistoryCompaction: true } });
    const hm = new HostManager(ethers.Wallet.createRandom(), '0x' + '2'.repeat(40), { isValidModelId: () => true } as any, '0x' + '3'.repeat(40));
    expect(await hm.getHostHistorySettings('https://host2.example.invalid/', HOST)).toMatchObject({ sessionContextReuse: 'on', sessionHistoryCompaction: 'on' });   // 1.39.52 A2 adds two fields
    expect(fetchMock).toHaveBeenCalledWith('https://host2.example.invalid/v1/version', expect.anything());
    hm.setRegionPolicy(new RegionPolicy('uk', [{ address: HOST, apiOrigin: 'https://listed.invalid' }]));
    fetchMock.mockClear();
    await expect(hm.getHostHistorySettings('https://host2.example.invalid', HOST)).rejects.toMatchObject({ code: 'REGION_HOST_NOT_ALLOWED' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('capability flag (C5)', () => {
  it('SDK_CAPABILITIES.hostHistoryCompaction', () => {
    expect((SDK_CAPABILITIES as any).hostHistoryCompaction).toBe(true);
  });
});

/**
 * 1.39.52 A1 (node 8.78.0, docs/development/IMPLEMENTATION-RUNNING-LIST-1-39-52.md): documents and images kept through
 * summarising. Four arrays of [message, ordinal] pairs, passed through unchanged beside the history counts.
 */
describe('stream_end.usage history_documents/images_kept/dropped (1.39.52 A1)', () => {
  const COUNTS = { history_messages_held: 40, history_messages_used: 12, history_messages_summarised: 28 };   // held - used = 28
  const FOUR = { history_documents_kept: [[0, 0], [3, 1]], history_documents_dropped: [[3, 0]], history_images_kept: [], history_images_dropped: [[27, 2]] };

  it('the four arrays reach onTokenUsage and getLastTokenUsage unchanged, an empty one staying []', async () => {
    for (const streamed of [true, false]) {
      const { mgr } = manager({ reply: () => [chunk(), end({ ...USAGE, ...COUNTS, ...FOUR })] });
      const onTokenUsage = vi.fn();
      await mgr.sendPromptStreaming(A, 'hello', streamed ? () => {} : undefined, { onTokenUsage });
      const want = { historyDocumentsKept: [[0, 0], [3, 1]], historyDocumentsDropped: [[3, 0]], historyImagesKept: [], historyImagesDropped: [[27, 2]] };
      expect(onTokenUsage.mock.calls[0][0]).toMatchObject(want);
      expect(mgr.getLastTokenUsage(A)).toMatchObject(want);
    }
  });

  it('all four empty: four empty arrays (nothing before the window had an attachment)', async () => {
    const usage = await usageOf({ ...COUNTS, history_documents_kept: [], history_documents_dropped: [], history_images_kept: [], history_images_dropped: [] });
    expect(usage).toMatchObject({ historyDocumentsKept: [], historyDocumentsDropped: [], historyImagesKept: [], historyImagesDropped: [] });
  });

  it('a node before 8.78.0, or a turn it does not apply to: all four undefined, the counts as before', async () => {
    const usage = await usageOf({ ...COUNTS });
    for (const k of ['historyDocumentsKept', 'historyDocumentsDropped', 'historyImagesKept', 'historyImagesDropped']) expect(k in usage).toBe(false);
    expect(usage).toMatchObject({ historyMessagesHeld: 40, historyMessagesUsed: 12, historyMessagesSummarised: 28 });
  });

  it.each([
    ['one array missing', { ...FOUR, history_images_dropped: undefined }],
    ['not an array', { ...FOUR, history_documents_kept: { 0: [0, 0] } }],
    ['an entry not a pair', { ...FOUR, history_documents_kept: [[0, 0, 1]] }],
    ['a fraction', { ...FOUR, history_documents_dropped: [[1.5, 0]] }],
    ['a negative ordinal', { ...FOUR, history_images_dropped: [[1, -1]] }],
    ['a string', { ...FOUR, history_images_kept: [['1', 0]] }],
    ['a message at held - used (not below)', { ...FOUR, history_documents_kept: [[28, 0]] }],
  ])('%s: all four undefined, the counts kept', async (_label, four) => {
    const usage = await usageOf({ ...COUNTS, ...four });
    for (const k of ['historyDocumentsKept', 'historyDocumentsDropped', 'historyImagesKept', 'historyImagesDropped']) expect(k in usage).toBe(false);
    expect(usage.historyMessagesHeld).toBe(40);
  });

  it('the arrays need a valid history view: with the counts unknown, the arrays are too', async () => {
    const usage = await usageOf({ history_messages_held: 5, history_messages_used: 9, ...FOUR });   // used > held: no view
    expect('historyDocumentsKept' in usage).toBe(false);
  });

  it('message 27 with held 40, used 12 is accepted: the only bound is message < held - used', async () => {
    const usage = await usageOf({ ...COUNTS, ...FOUR, history_documents_kept: [[27, 63]] });
    expect(usage.historyDocumentsKept).toEqual([[27, 63]]);
  });

  it('the arrays are copies: changing what the page got does not change the next reader\'s', async () => {
    const { mgr } = manager({ reply: () => [chunk(), end({ ...USAGE, ...COUNTS, ...FOUR })] });
    const onTokenUsage = vi.fn();
    await mgr.sendPromptStreaming(A, 'hello', () => {}, { onTokenUsage });
    onTokenUsage.mock.calls[0][0].historyDocumentsKept.push([9, 9]);
    expect(mgr.getLastTokenUsage(A).historyDocumentsKept).toEqual([[0, 0], [3, 1]]);
  });
});

describe('getHostHistorySettings kept documents/images (1.39.52 A2)', () => {
  it.each([
    [{ capabilities: { sessionHistoryKeptDocuments: true, sessionHistoryKeptImages: false } }, 'on', 'off'],
    [{ capabilities: { sessionHistoryKeptDocuments: false, sessionHistoryKeptImages: false } }, 'off', 'off'],
    [{ capabilities: { sessionHistoryCompaction: true } }, 'unknown', 'unknown'],           // a node before 8.78.0
    [{ capabilities: { sessionHistoryKeptDocuments: 'true', sessionHistoryKeptImages: 1 } }, 'unknown', 'unknown'],
  ])('%j -> documents %s, images %s', async (body, docs, images) => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => body })));
    expect(await readHostHistorySettings('https://h.invalid')).toMatchObject({ sessionHistoryKeptDocuments: docs, sessionHistoryKeptImages: images });
  });
  it('a failed read: every setting unknown', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    expect(await readHostHistorySettings('https://h.invalid')).toEqual({ sessionContextReuse: 'unknown', sessionHistoryCompaction: 'unknown', sessionHistoryKeptDocuments: 'unknown', sessionHistoryKeptImages: 'unknown',
      conversationSummary: 'unknown', sessionDepositLeft: 'unknown' });   // 1.39.53 adds two
  });
});

it('1.39.52 review: what getLastTokenUsage returns is a copy too (a page changing it changes nothing stored)', async () => {
  const { mgr } = manager({ reply: () => [chunk(), end({ ...USAGE, history_messages_held: 40, history_messages_used: 12, history_documents_kept: [[0, 0]], history_documents_dropped: [], history_images_kept: [], history_images_dropped: [] })] });
  await mgr.sendPromptStreaming(A, 'hello', () => {});
  mgr.getLastTokenUsage(A).historyDocumentsKept.push([9, 9]);
  expect(mgr.getLastTokenUsage(A).historyDocumentsKept).toEqual([[0, 0]]);
});

describe('getHostHistorySettings conversationSummary (CS1 S4) and sessionDepositLeft (CL1 L3)', () => {
  it.each([
    [{ capabilities: { conversationSummary: true, sessionDepositLeft: true } }, 'on', 'on'],
    [{ capabilities: { conversationSummary: false, sessionDepositLeft: false } }, 'off', 'off'],
    [{ capabilities: { sessionHistoryCompaction: true } }, 'unknown', 'unknown'],
    // the static feature name every 8.80.0 node lists, even one that sends no figure, is never the capability
    [{ features: ['host-credits-left-and-dead-chat-end', 'conversation-summary-v1'], capabilities: {} }, 'unknown', 'unknown'],
  ])('%j -> summary %s, deposit left %s', async (body, summary, left) => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => body })));
    expect(await readHostHistorySettings('https://h.invalid')).toMatchObject({ conversationSummary: summary, sessionDepositLeft: left });
  });
});
