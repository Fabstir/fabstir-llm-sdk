// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.51 W1 (docs/development/IMPLEMENTATION-COMBINED-1-39-51.md; node 8.73.0 `web-search-in-region`): in a regional
 * session an EXPLICIT web search is allowed when the session's host reports capabilities.webSearchInRegion true (it
 * searches through an in-region provider alone). Otherwise it is refused as before; automatic detection stays off, and
 * a session-level forceEnabled stays refused.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionManager } from '../../src/managers/SessionManager';
import { RegionPolicy } from '../../src/utils/region-policy';
import { SDK_CAPABILITIES } from '../../src/capabilities';
import { FakeWs, makeFakeEncryptionManager, fakeHostManager } from '../helpers/session-doubles';

const HOST = '0x' + '4'.repeat(40);
const MODEL = '0x' + 'ab'.repeat(32);
const ENDPOINT = 'https://host2.example';
const A = 1433n;
const KEY = new Uint8Array(32).fill(1);
const SEARCH = { results: [{ title: 't', url: 'u', snippet: 's' }], resultCount: 1, provider: 'mojeek', searchTimeMs: 5, cached: false };

function manager(capabilities: unknown) {
  const calls: string[] = [];
  const restBodies: any[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
    calls.push(String(url));
    if (String(url).endsWith('/v1/version')) {
      if (capabilities === 'network') throw new TypeError('fetch failed');
      return { ok: true, status: 200, json: async () => ({ features: [], capabilities }) } as any;
    }
    if (String(url).endsWith('/v1/search')) return { ok: true, status: 200, json: async () => SEARCH } as any;
    if (String(url).endsWith('/v1/inference')) { restBodies.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ content: 'ok' }), text: async () => '' } as any; }
    throw new Error(`unexpected fetch ${url}`);
  }));
  const storage = { storeConversation: vi.fn(), updateConversationMetadata: vi.fn(async () => {}), appendMessages: vi.fn(async () => {}), loadConversation: vi.fn(async () => null) };
  const mgr: any = new SessionManager({ completeSession: vi.fn(), signer: { getAddress: async () => HOST } } as any, storage as any);
  mgr.setRegionPolicy(new RegionPolicy('uk', [{ address: HOST, apiOrigin: ENDPOINT }]));
  mgr.initialized = true;
  mgr.encryptionManager = makeFakeEncryptionManager();
  mgr.hostManager = fakeHostManager();
  mgr.setSessionJobReader(() => ({ getSessionJobOnChain: async () => ({ status: 0, startTime: BigInt(Math.floor(Date.now() / 1000)), maxDuration: 3600n }) }));
  mgr.registerExternalSession({ sessionId: A, jobId: 1850n, endpoint: ENDPOINT, hostAddress: HOST, model: MODEL, chainId: 84532, conversationLog: false });
  const ws: any = new FakeWs();
  ws.disconnect = vi.fn(async () => {});
  ws.frames = [] as any[];
  ws.sendWithoutResponse = vi.fn(async (m: any) => {
    ws.frames.push(m);
    if (m.type === 'encrypted_message') {
      // In order: the end is scheduled only after the chunk was emitted (timers of different delays are not ordered)
      setTimeout(() => { ws.emit({ type: 'encrypted_chunk', session_id: '1433', id: m.id, payload: { ciphertextHex: 'c', nonceHex: 'n', aadHex: 'a' } }); setTimeout(() => ws.emit({ type: 'stream_end', id: m.id, tokens_used: 1 }), 1); }, 0);
    }
  });
  mgr.wsClient = ws; mgr.wsSessionId = '1433'; mgr.sessionKey = KEY;
  mgr.watchConnectionIdentity(ws);
  mgr.sessionKeyGeneration = 1; mgr.sessionKeyClient = ws;
  mgr.sessionCrypto.set('1433', { key: KEY, messageIndex: 0 });
  vi.spyOn(mgr, 'sendEncryptedInit').mockResolvedValue(KEY);
  return { mgr, ws, calls, restBodies };
}
const outer = (ws: any) => ws.frames.find((f: any) => f.type === 'encrypted_message');
const IN_REGION = { webSearch: true, webSearchInRegion: true };

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('W1 an explicit search in a regional session', () => {
  it('on a host that searches in region: sent with web_search true', async () => {
    const { mgr, ws } = manager(IN_REGION);
    await mgr.sendPromptStreaming(A, 'latest UK rail news', () => {}, { webSearch: true });
    expect(outer(ws)).toMatchObject({ web_search: true });
    expect(outer(ws).max_searches).toBeGreaterThan(0);
  });

  it.each([
    ['webSearchInRegion false', { webSearch: true, webSearchInRegion: false }],
    ['the field absent (a host before 8.73.0)', { webSearch: true }],
    ['/v1/version unreadable', 'network'],
  ])('%s: refused WEB_SEARCH_REFUSED_IN_REGION, nothing sent', async (_n, caps) => {
    const { mgr, ws } = manager(caps);
    await expect(mgr.sendPromptStreaming(A, 'x', () => {}, { webSearch: true })).rejects.toMatchObject({ code: 'WEB_SEARCH_REFUSED_IN_REGION' });
    expect(outer(ws)).toBeUndefined();
  });

  it('no explicit ask: no search, and the capability is never read (automatic detection stays off)', async () => {
    const { mgr, ws, calls } = manager(IN_REGION);
    await mgr.sendPromptStreaming(A, 'search the web for the latest news today', () => {});
    expect(outer(ws)).toMatchObject({ web_search: false });
    expect(calls.filter((c) => c.endsWith('/v1/version') && c.startsWith(ENDPOINT)).length).toBeLessThanOrEqual(1);   // other probes may read it, never for search
  });

  it('read once per session', async () => {
    const { mgr, calls } = manager(IN_REGION);
    await mgr.sendPromptStreaming(A, 'a', () => {}, { webSearch: true });
    const after1 = calls.filter((c) => c.endsWith('/v1/version')).length;
    await mgr.sendPromptStreaming(A, 'b', () => {}, { webSearch: true });
    expect(calls.filter((c) => c.endsWith('/v1/version')).length).toBe(after1);
  });

  it('REST sendPrompt: allowed → web_search true in the body; otherwise refused before contact', async () => {
    const ok = manager(IN_REGION);
    await ok.mgr.sendPrompt(A, 'x', { webSearch: true });
    expect(ok.restBodies[0]).toMatchObject({ web_search: true });
    const no = manager({ webSearch: true });
    await expect(no.mgr.sendPrompt(A, 'x', { webSearch: true })).rejects.toMatchObject({ code: 'WEB_SEARCH_REFUSED_IN_REGION' });
    expect(no.restBodies).toHaveLength(0);
  });

  it('webSearch(sessionId): allowed on such a host, refused on another', async () => {
    await expect(manager(IN_REGION).mgr.webSearch(A, 'q')).resolves.toMatchObject({ provider: 'mojeek' });
    await expect(manager({ webSearch: true }).mgr.webSearch(A, 'q')).rejects.toMatchObject({ code: 'WEB_SEARCH_REFUSED_IN_REGION' });
  });

  it('searchDirect(hostUrl): a listed host that searches in region is allowed; an unlisted host is never contacted', async () => {
    await expect(manager(IN_REGION).mgr.searchDirect(ENDPOINT, 'q')).resolves.toMatchObject({ provider: 'mojeek' });
    const { mgr, calls } = manager(IN_REGION);
    await expect(mgr.searchDirect('https://elsewhere.example', 'q')).rejects.toMatchObject({ code: expect.stringMatching(/REGION_HOST_NOT_ALLOWED|WEB_SEARCH_REFUSED_IN_REGION/) });
    expect(calls.some((c) => c.startsWith('https://elsewhere.example'))).toBe(false);
  });

  it('a session-level forceEnabled stays refused (it is decided before the host)', async () => {
    const { mgr } = manager(IN_REGION);
    mgr.getSession('1433').webSearch = { forceEnabled: true };
    await expect(mgr.sendPromptStreaming(A, 'x', () => {})).rejects.toMatchObject({ code: 'WEB_SEARCH_REFUSED_IN_REGION' });
  });
});

it('capability flag webSearchInRegion', () => {
  expect((SDK_CAPABILITIES as any).webSearchInRegion).toBe(true);
});

it('1.39.51 review: with images attached, an allowed regional search is off, as in Global (the model reads the images)', async () => {
  const { mgr, ws } = manager(IN_REGION);
  await mgr.sendPromptStreaming(A, 'what is this?', () => {}, { webSearch: true, images: [{ data: 'iVBORw0KGgo=', format: 'png' }] }).catch(() => {});
  const f = outer(ws);
  if (f) expect(f.web_search).toBe(false);
});
