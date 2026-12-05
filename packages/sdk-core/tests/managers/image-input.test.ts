// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.36: whether a host accepts image input (docs/development/IMPLEMENTATION-IMAGE-INPUT.md I1–I6). Node 8.67.2
 * reports `capabilities.imageInput` in /v1/version and refuses images it cannot use with IMAGE_INPUT_UNAVAILABLE /
 * IMAGE_INPUT_FAILED / IMAGE_INPUT_TOO_MANY instead of dropping them.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ethers } from 'ethers';

vi.mock('../../src/utils/host-image-input', async (o) => {
  const actual: any = await o();
  return { ...actual, readImageInputSupport: vi.fn(actual.readImageInputSupport) };
});

import { SessionManager } from '../../src/managers/SessionManager';
import { HostManager } from '../../src/managers/HostManager';
import { RegionPolicy } from '../../src/utils/region-policy';
import { SDKError } from '../../src/types';
import { SDK_CAPABILITIES } from '../../src/capabilities';
import { readImageInputSupport, imageInputRefusal, IMAGE_INPUT_CODES } from '../../src/utils/host-image-input';
import { FakeWs, makeFakeEncryptionManager, fakeHostManager } from '../helpers/session-doubles';

const HOST = '0x' + '4'.repeat(40);
const MODEL = '0x' + 'ab'.repeat(32);
const ENDPOINT = 'https://host.example.invalid';
const A = 1433n;
const KEY = new Uint8Array(32).fill(1);
const IMG = [{ data: 'iVBORw0KGgo=', format: 'png' as const }];

/** /v1/version answers `body` (or fails the way `body` says). */
function versionAnswers(body: unknown) {
  const fetchMock = vi.fn(async (url: string) => {
    if (!String(url).endsWith('/v1/version')) throw new Error(`unexpected fetch ${url}`);
    if (body === 'network') throw new TypeError('fetch failed');
    if (body === 500) return { ok: false, status: 500, json: async () => ({}) } as any;
    return { ok: true, status: 200, json: async () => body } as any;
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function manager(version: unknown) {
  versionAnswers(version);
  const storage = { storeConversation: vi.fn(), updateConversationMetadata: vi.fn(async () => {}), appendMessages: vi.fn(async () => {}), loadConversation: vi.fn(async () => null) };
  const payment = { completeSession: vi.fn(async () => '0xtx'), signer: { getAddress: async () => HOST } };
  const mgr: any = new SessionManager(payment as any, storage as any);
  mgr.initialized = true;
  mgr.encryptionManager = makeFakeEncryptionManager();
  mgr.hostManager = fakeHostManager();
  mgr.setSessionJobReader(() => ({ getSessionJobOnChain: async () => ({ status: 0, startTime: BigInt(Math.floor(Date.now() / 1000)), maxDuration: 3600n }) }));
  mgr.registerExternalSession({ sessionId: A, jobId: 2866n, endpoint: ENDPOINT, hostAddress: HOST, model: MODEL, chainId: 84532 });
  const ws: any = new FakeWs();
  ws.disconnect = vi.fn(async () => {});
  ws.sendMessage = vi.fn(async () => 'ok');
  mgr.wsClient = ws; mgr.wsSessionId = A.toString(); mgr.sessionKey = KEY;
  mgr.watchConnectionIdentity(ws);
  mgr.sessionKeyGeneration = 1; mgr.sessionKeyClient = ws;
  mgr.sessionCrypto.set(A.toString(), { key: KEY, messageIndex: 0 });
  vi.spyOn(mgr, 'sendEncryptedInit').mockResolvedValue(KEY);
  return { mgr, ws };
}

/** The host answers the next encrypted prompt with an error frame carrying `code`. */
const hostRefuses = (mgr: any, ws: any, code: string) =>
  vi.spyOn(mgr, 'sendEncryptedMessage').mockImplementation(async () => {
    setTimeout(() => { ws.emit({ type: 'error', code, session_id: '1433', message: `${code} from the host` }); ws.emit({ type: 'stream_end', reason: 'error', tokens_used: 0 }); }, 0);
  });

beforeEach(() => {
  vi.mocked(readImageInputSupport).mockClear();
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('readImageInputSupport / HostManager.getImageInputSupport (I1)', () => {
  it.each([
    [{ capabilities: { imageInput: true } }, 'supported'],
    [{ capabilities: { imageInput: false } }, 'unsupported'],
    [{ features: ['x'] }, 'unknown'],                       // a node before 8.67.2: no capabilities object
    [{ capabilities: {} }, 'unknown'],
    [{ capabilities: { imageInput: 'true' } }, 'unknown'],
    [500, 'unknown'],
    ['network', 'unknown'],
  ])('%j -> %s', async (body, expected) => {
    versionAnswers(body);
    expect((await readImageInputSupport('https://h.invalid')).support).toBe(expected);
  });

  it('an answered read says so (2xx); a failed one does not', async () => {
    versionAnswers({ features: [] });
    expect((await readImageInputSupport('https://h.invalid')).answered).toBe(true);
    versionAnswers('network');
    expect((await readImageInputSupport('https://h.invalid')).answered).toBe(false);
  });

  it('a host that does not answer within 3 s is unknown', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn((_u: string, init: any) => new Promise((_, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))))));
      const p = readImageInputSupport('https://h.invalid');
      await vi.advanceTimersByTimeAsync(3000);
      expect((await p).support).toBe('unknown');
    } finally { vi.useRealTimers(); }
  });

  it('HostManager: reads <apiUrl>/v1/version; in a region an unlisted host is refused and never contacted', async () => {
    const fetchMock = versionAnswers({ capabilities: { imageInput: true } });
    const hm = new HostManager(ethers.Wallet.createRandom(), '0x' + '2'.repeat(40), { isValidModelId: () => true } as any, '0x' + '3'.repeat(40));
    expect(await hm.getImageInputSupport('https://host2.example.invalid', HOST)).toBe('supported');
    expect(fetchMock).toHaveBeenCalledWith('https://host2.example.invalid/v1/version', expect.anything());
    hm.setRegionPolicy(new RegionPolicy('uk', [{ address: HOST, apiOrigin: 'https://listed.invalid' }]));
    fetchMock.mockClear();
    await expect(hm.getImageInputSupport('https://host2.example.invalid', HOST)).rejects.toMatchObject({ code: 'REGION_HOST_NOT_ALLOWED' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('sendPromptStreaming with images (I2)', () => {
  it('an unsupported host: refused IMAGE_INPUT_UNAVAILABLE before anything is sent; the session is unchanged', async () => {
    const { mgr } = manager({ capabilities: { imageInput: false } });
    const send = vi.spyOn(mgr, 'sendEncryptedMessage');
    const err: any = await mgr.sendPromptStreaming(A, 'what is in this picture?', () => {}, { images: IMG }).catch((e: any) => e);
    expect(err).toBeInstanceOf(SDKError);
    expect(err).toMatchObject({ code: 'IMAGE_INPUT_UNAVAILABLE', details: expect.objectContaining({ retryable: false, sessionId: '1433' }) });
    expect(send).not.toHaveBeenCalled();
    expect(mgr.getSession('1433').status).toBe('active');
    expect(mgr.getSession('1433').prompts).toEqual([]);
  });

  it('a supported or unknown host: sent as today', async () => {
    for (const version of [{ capabilities: { imageInput: true } }, { features: [] }]) {
      const { mgr, ws } = manager(version);
      const send = hostRefuses(mgr, ws, 'IMAGE_INPUT_FAILED');
      await mgr.sendPromptStreaming(A, 'look', () => {}, { images: IMG }).catch(() => {});
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

  it('one capability read per session serves every image prompt; prompts without images never read it', async () => {
    const { mgr, ws } = manager({ capabilities: { imageInput: true } });
    hostRefuses(mgr, ws, 'IMAGE_INPUT_FAILED');
    await mgr.sendPromptStreaming(A, 'hello', () => {}).catch(() => {});
    expect(readImageInputSupport).not.toHaveBeenCalled();
    await mgr.sendPromptStreaming(A, 'look', () => {}, { images: IMG }).catch(() => {});
    await mgr.sendPromptStreaming(A, 'and this', () => {}, { images: IMG }).catch(() => {});
    expect(readImageInputSupport).toHaveBeenCalledTimes(1);
    expect(readImageInputSupport).toHaveBeenCalledWith('https://host.example.invalid');
  });

  it('a read that failed is not kept: the next image prompt asks again', async () => {
    const { mgr, ws } = manager('network');
    hostRefuses(mgr, ws, 'IMAGE_INPUT_FAILED');
    await mgr.sendPromptStreaming(A, 'look', () => {}, { images: IMG }).catch(() => {});
    await mgr.sendPromptStreaming(A, 'look', () => {}, { images: IMG }).catch(() => {});
    expect(readImageInputSupport).toHaveBeenCalledTimes(2);
  });

  it('the non-streaming call (no onToken) refuses the same way', async () => {
    const { mgr } = manager({ capabilities: { imageInput: false } });
    await expect(mgr.sendPromptStreaming(A, 'look', undefined, { images: IMG })).rejects.toMatchObject({ code: 'IMAGE_INPUT_UNAVAILABLE' });
  });
});

describe('the host\'s image refusals are typed errors (I3)', () => {
  it.each(['IMAGE_INPUT_UNAVAILABLE', 'IMAGE_INPUT_FAILED', 'IMAGE_INPUT_TOO_MANY'])('encrypted, streaming and not: %s', async (code) => {
    for (const onToken of [() => {}, undefined]) {
      const { mgr, ws } = manager({ features: [] });   // unknown: sent, the host refuses
      hostRefuses(mgr, ws, code);
      const err: any = await mgr.sendPromptStreaming(A, 'look', onToken, { images: IMG }).catch((e: any) => e);
      expect(err).toMatchObject({ code, details: expect.objectContaining({ nodeCode: code, retryable: false }) });
      expect(err.message).toContain(`${code} from the host`);
      expect(mgr.getSession('1433').status).toBe('active');
    }
  });

  it('plaintext: the WS_REQUEST_ERROR carrying the frame becomes the typed error', async () => {
    const { mgr, ws } = manager({ features: [] });
    mgr.getSession('1433').encryption = false;
    vi.spyOn(mgr, 'sendPlaintextInit').mockResolvedValue(undefined);
    const frame = { type: 'error', code: 'IMAGE_INPUT_TOO_MANY', session_id: '1433', message: 'too many', id: 'msg-1' };
    ws.sendMessage = vi.fn(async () => { throw new SDKError('too many', 'WS_REQUEST_ERROR', { originalError: frame }); });
    const err: any = await mgr.sendPromptStreaming(A, 'look', () => {}, { images: IMG }).catch((e: any) => e);
    expect(err).toMatchObject({ code: 'IMAGE_INPUT_TOO_MANY', details: expect.objectContaining({ nodeCode: 'IMAGE_INPUT_TOO_MANY' }) });
  });

  it('other host errors are unchanged (still WS_PROMPT_ERROR)', async () => {
    const { mgr, ws } = manager({ features: [] });
    hostRefuses(mgr, ws, 'SOMETHING_ELSE');
    await expect(mgr.sendPromptStreaming(A, 'hi', () => {})).rejects.toMatchObject({ code: 'WS_PROMPT_ERROR' });
  });
});

describe('IMAGE_INPUT_BUSY (1.39.46 V1/V2; node 8.69.0): typed, and the one image refusal worth retrying', () => {
  it('B1 encrypted, streaming and not: own code, nodeCode, retryable true, the host\'s message, session still active', async () => {
    for (const onToken of [() => {}, undefined]) {
      const { mgr, ws } = manager({ features: [] });
      hostRefuses(mgr, ws, 'IMAGE_INPUT_BUSY');
      const err: any = await mgr.sendPromptStreaming(A, 'look', onToken, { images: IMG }).catch((e: any) => e);
      expect(err).toBeInstanceOf(SDKError);
      expect(err).toMatchObject({ code: 'IMAGE_INPUT_BUSY', details: expect.objectContaining({ nodeCode: 'IMAGE_INPUT_BUSY', retryable: true }) });
      expect(err.message).toContain('IMAGE_INPUT_BUSY from the host');
      expect(mgr.getSession('1433').status).toBe('active');
    }
  });

  it('B2 plaintext: the WS_REQUEST_ERROR carrying the frame becomes IMAGE_INPUT_BUSY, retryable', async () => {
    const { mgr, ws } = manager({ features: [] });
    mgr.getSession('1433').encryption = false;
    vi.spyOn(mgr, 'sendPlaintextInit').mockResolvedValue(undefined);
    const frame = { type: 'error', code: 'IMAGE_INPUT_BUSY', session_id: '1433', message: 'This host is busy reading other images.', id: 'msg-1' };
    ws.sendMessage = vi.fn(async () => { throw new SDKError('busy', 'WS_REQUEST_ERROR', { originalError: frame }); });
    const err: any = await mgr.sendPromptStreaming(A, 'look', () => {}, { images: IMG }).catch((e: any) => e);
    expect(err).toMatchObject({ code: 'IMAGE_INPUT_BUSY', details: expect.objectContaining({ nodeCode: 'IMAGE_INPUT_BUSY', retryable: true }) });
  });

  it('B2 the frame\'s error_code form is read too', () => {
    const typed = imageInputRefusal(new SDKError('x', 'WS_REQUEST_ERROR', { originalError: { type: 'error', error_code: 'IMAGE_INPUT_BUSY', message: 'busy' } }));
    expect(typed).toMatchObject({ code: 'IMAGE_INPUT_BUSY', details: { nodeCode: 'IMAGE_INPUT_BUSY', retryable: true } });
  });

  it.each(['IMAGE_INPUT_UNAVAILABLE', 'IMAGE_INPUT_FAILED', 'IMAGE_INPUT_TOO_MANY'])('B3 %s stays retryable false', (code) => {
    const typed = imageInputRefusal(new SDKError('x', 'REQUEST_ERROR', { nodeCode: code }));
    expect(typed).toMatchObject({ code, details: { nodeCode: code, retryable: false } });
  });

  it('B4 IMAGE_INPUT_CODES holds exactly the four host refusals', () => {
    expect([...IMAGE_INPUT_CODES].sort()).toEqual(['IMAGE_INPUT_BUSY', 'IMAGE_INPUT_FAILED', 'IMAGE_INPUT_TOO_MANY', 'IMAGE_INPUT_UNAVAILABLE']);
  });

  it('B5 a BUSY refusal stores no exchange: sending it again duplicates nothing', async () => {
    const { mgr, ws } = manager({ features: [] });
    hostRefuses(mgr, ws, 'IMAGE_INPUT_BUSY');
    const before = mgr.getSession('1433').responses.length;
    await mgr.sendPromptStreaming(A, 'look', () => {}, { images: IMG }).catch(() => {});
    // session.prompts records every prompt once sent, refused or not (pre-existing, every host error); no reply is kept
    expect(mgr.getSession('1433').responses.length).toBe(before);
    expect(mgr.storageManager.appendMessages).not.toHaveBeenCalled();
    expect(mgr.storageManager.storeConversation).not.toHaveBeenCalled();
  });

  it('B6 an SDKError already coded IMAGE_INPUT_BUSY passes through as itself', () => {
    const own = new SDKError('busy', 'IMAGE_INPUT_BUSY', { nodeCode: 'IMAGE_INPUT_BUSY', retryable: true });
    expect(imageInputRefusal(own)).toBe(own);
  });
});

describe('review round 1 (1.39.46 R1, R3)', () => {
  /** Images totalling `chars` base64 characters, in pieces the SDK's per-image cap accepts (one shared string). */
  const bigImages = (count: number, chars: number) => { const data = 'A'.repeat(chars); return Array.from({ length: count }, () => ({ data, format: 'png' as const })); };

  it('R1 images whose encrypted message would pass the host\'s 128 MiB socket limit: refused before anything is sent', async () => {
    const { mgr, ws } = manager({ features: [] });
    const sent = vi.spyOn(ws, 'sendWithoutResponse');
    const indexBefore = mgr.sessionCrypto.get('1433').messageIndex;
    const err: any = await mgr.sendEncryptedMessage('1433', 'look', undefined, bigImages(6, 12_000_000)).catch((e: any) => e);
    expect(err).toBeInstanceOf(SDKError);
    expect(err).toMatchObject({ code: 'IMAGE_INPUT_TOO_MANY', details: expect.objectContaining({ source: 'sdk', reason: 'MESSAGE_TOO_LARGE', retryable: false }) });
    expect(err.message).toMatch(/Nothing was sent/);
    expect(sent).not.toHaveBeenCalled();
    expect(mgr.sessionCrypto.get('1433').messageIndex).toBe(indexBefore);   // no nonce index spent on a message never sent
  }, 60_000);

  it('R1 just under the limit is sent as before', async () => {
    const { mgr, ws } = manager({ features: [] });
    const sent = vi.spyOn(ws, 'sendWithoutResponse');
    await mgr.sendEncryptedMessage('1433', 'look', undefined, bigImages(5, 13_000_000));   // 65 M chars: ~130 M on the wire < 134.2 M
    expect(sent).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('R1 through sendPromptStreaming the refusal reaches the caller typed, and the session stays active', async () => {
    const { mgr } = manager({ features: [] });
    const err: any = await mgr.sendPromptStreaming(A, 'look', () => {}, { images: bigImages(6, 12_000_000) }).catch((e: any) => e);
    expect(err).toMatchObject({ code: 'IMAGE_INPUT_TOO_MANY', details: expect.objectContaining({ reason: 'MESSAGE_TOO_LARGE' }) });
    expect(mgr.getSession('1433').status).toBe('active');
  }, 60_000);

  it('R1 the non-streamed call (no onToken) gets the same typed refusal', async () => {
    const { mgr } = manager({ features: [] });
    const err: any = await mgr.sendPromptStreaming(A, 'look', undefined, { images: bigImages(6, 12_000_000) }).catch((e: any) => e);
    expect(err).toMatchObject({ code: 'IMAGE_INPUT_TOO_MANY', details: expect.objectContaining({ source: 'sdk', reason: 'MESSAGE_TOO_LARGE' }) });
    expect(mgr.getSession('1433').status).toBe('active');
  }, 60_000);

  it('R3 plaintext, no onToken: a refused send leaves no usage listener behind', async () => {
    const { mgr, ws } = manager({ features: [] });
    mgr.getSession('1433').encryption = false;
    vi.spyOn(mgr, 'sendPlaintextInit').mockResolvedValue(undefined);
    ws.sendMessage = vi.fn(async () => { throw new SDKError('no', 'WS_REQUEST_ERROR', { originalError: { type: 'error', code: 'IMAGE_INPUT_UNAVAILABLE', session_id: '1433' } }); });
    const onTokenUsage = vi.fn();
    const err: any = await mgr.sendPromptStreaming(A, 'look', undefined, { images: IMG, onTokenUsage }).catch((e: any) => e);
    expect(err.code).toBe('IMAGE_INPUT_UNAVAILABLE');
    ws.emit({ type: 'stream_end', session_id: '1433', reason: 'error', tokens_used: 0 });
    await new Promise((r) => setTimeout(r, 5));
    expect(onTokenUsage).not.toHaveBeenCalled();
    expect(mgr.getLastTokenUsage(A)).toBeUndefined();
  });

  it('R3 plaintext, streamed (onToken): a refused send leaves no chunk or usage listener behind', async () => {
    const { mgr, ws } = manager({ features: [] });
    mgr.getSession('1433').encryption = false;
    vi.spyOn(mgr, 'sendPlaintextInit').mockResolvedValue(undefined);
    ws.sendMessage = vi.fn(async () => { throw new SDKError('no', 'WS_REQUEST_ERROR', { originalError: { type: 'error', code: 'IMAGE_INPUT_UNAVAILABLE', session_id: '1433' } }); });
    const onToken = vi.fn();
    const onTokenUsage = vi.fn();
    const err: any = await mgr.sendPromptStreaming(A, 'look', onToken, { images: IMG, onTokenUsage }).catch((e: any) => e);
    expect(err.code).toBe('IMAGE_INPUT_UNAVAILABLE');
    ws.emit({ type: 'stream_chunk', session_id: '1433', content: 'a later turn' });
    ws.emit({ type: 'stream_end', session_id: '1433', reason: 'error', tokens_used: 0 });
    await new Promise((r) => setTimeout(r, 5));
    expect(onToken).not.toHaveBeenCalled();
    expect(onTokenUsage).not.toHaveBeenCalled();
  });
});

describe('sendPrompt (REST) with images (I6)', () => {
  it('refused IMAGES_NOT_SUPPORTED before any request: the REST route never reads images', async () => {
    const { mgr } = manager({ features: [] });
    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockClear();
    await expect(mgr.sendPrompt(A, 'look', { images: IMG })).rejects.toMatchObject({ code: 'IMAGES_NOT_SUPPORTED' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mgr.getSession('1433').prompts).toEqual([]);
  });
});

it('capability flag imageInputSupport', () => {
  expect((SDK_CAPABILITIES as any).imageInputSupport).toBe(true);
});
