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
import { readImageInputSupport } from '../../src/utils/host-image-input';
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
