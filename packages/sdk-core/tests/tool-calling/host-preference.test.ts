// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * startSession({ preferHostCapability: 'toolCalling' }) (1.39.48; IMPLEMENTATION-TOOL-CALLING-V1.md S7): AUTO selection
 * prefers a host whose /v1/version says capabilities.toolCalling true, before any funding. With none, it chooses as
 * before (a ChatML host still serves an agent through the old layout). An explicit host or endpoint is never overridden.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { SessionManager } from '../../src/managers/SessionManager';
import { HostSelectionMode } from '../../src/types/settings.types';
import { readToolCallingSupport } from '../../src/utils/host-tool-calling';

vi.mock('../../src/utils/host-tool-calling', async (o) => {
  const actual: any = await o();
  return { ...actual, readToolCallingSupport: vi.fn() };
});

const MODEL = '0x' + 'a'.repeat(64);
const TOKEN = '0x' + '2'.repeat(40);
const CHEAP = '0x' + '1'.repeat(40);
const TOOLS = '0x' + '3'.repeat(40);
const ALSO = '0x' + '5'.repeat(40);
const host = (address: string, apiUrl: string) => ({
  address, apiUrl, isRegistered: true, isActive: true, supportedModels: [MODEL], stake: 1n,
  metadata: {}, minPricePerTokenNative: 1n, minPricePerTokenStable: 2000n,
});

function rig(hosts: any[], caps: Record<string, 'supported' | 'unsupported' | 'unknown'>, health: Record<string, string> = {}) {
  vi.mocked(readToolCallingSupport).mockReset().mockImplementation(async (url: string) => ({ support: caps[url] ?? 'unknown', answered: caps[url] !== undefined }));
  const paymentManager: any = { isInitialized: () => true, initialize: vi.fn(), createSessionJob: vi.fn(async () => 123) };
  const storage: any = {
    isInitialized: () => true, initialize: vi.fn(),
    getHostSelectionMode: vi.fn(async () => HostSelectionMode.AUTO),
    getUserSettings: vi.fn(async () => null), updateUserSettings: vi.fn(async () => {}),
    storeConversation: vi.fn(async () => ({})), assertConversationLogWritable: vi.fn(),
  };
  const hostManager: any = { getModelPricing: vi.fn(async () => 2000n), getHostInfo: vi.fn(async (a: string) => hosts.find((h) => h.address === a)) };
  const selection: any = {
    // ranked: the first host not excluded wins (the cheapest first)
    selectHostForModel: vi.fn(async (_m: string, _mode: any, _p?: string, exclude: readonly string[] = []) => hosts.find((h) => !exclude.includes(h.address)) ?? null),
    getRankedHostsForModel: vi.fn(async () => []), calculateHostScore: vi.fn(() => 0.5), setHostManager: vi.fn(),
  };
  const sm: any = new SessionManager(paymentManager, storage, hostManager);
  sm.setHostSelectionService(selection);
  vi.spyOn(sm, '_checkHostHealth').mockImplementation(async (e: any) => ({ status: health[e] ?? 'healthy', issues: [], checkedAt: 0 }));
  return { sm, paymentManager };
}
const start = (sm: any, over: Record<string, unknown> = {}) =>
  sm.startSession({ modelId: MODEL, chainId: 84532, paymentMethod: 'deposit', depositAmount: '1', paymentToken: TOKEN, encryption: false, ...over });
const providerOf = (sm: any, id: bigint) => sm.sessions.get(String(id)).provider;

afterEach(() => vi.restoreAllMocks());

describe('S7: preferHostCapability toolCalling', () => {
  it('the best-ranked host that does tool calling is chosen over a cheaper one that does not', async () => {
    const r = rig([host(CHEAP, 'https://cheap.example'), host(TOOLS, 'https://tools.example')], { 'https://cheap.example': 'unsupported', 'https://tools.example': 'supported' });
    await r.sm.initialize();
    const { sessionId } = await start(r.sm, { preferHostCapability: 'toolCalling' });
    expect(providerOf(r.sm, sessionId)).toBe(TOOLS);
  });

  it('a host whose answer is unknown (before 8.71.0, or unreadable) counts as not doing it', async () => {
    const r = rig([host(CHEAP, 'https://cheap.example'), host(TOOLS, 'https://tools.example')], { 'https://tools.example': 'supported' });
    await r.sm.initialize();
    const { sessionId } = await start(r.sm, { preferHostCapability: 'toolCalling' });
    expect(providerOf(r.sm, sessionId)).toBe(TOOLS);
  });

  it('with no host that does it, the choice is today\'s (the best-ranked healthy host)', async () => {
    const r = rig([host(CHEAP, 'https://cheap.example'), host(ALSO, 'https://also.example')], { 'https://cheap.example': 'unsupported', 'https://also.example': 'unsupported' });
    await r.sm.initialize();
    const { sessionId } = await start(r.sm, { preferHostCapability: 'toolCalling' });
    expect(providerOf(r.sm, sessionId)).toBe(CHEAP);
  });

  it('an unreachable host stays excluded when the preference is relaxed', async () => {
    const r = rig([host(CHEAP, 'https://cheap.example'), host(ALSO, 'https://also.example')], {}, { 'https://cheap.example': 'unreachable' });
    await r.sm.initialize();
    const { sessionId } = await start(r.sm, { preferHostCapability: 'toolCalling' });
    expect(providerOf(r.sm, sessionId)).toBe(ALSO);
  });

  it('without the option nothing is read and the choice is unchanged', async () => {
    const r = rig([host(CHEAP, 'https://cheap.example'), host(TOOLS, 'https://tools.example')], { 'https://tools.example': 'supported' });
    await r.sm.initialize();
    const { sessionId } = await start(r.sm);
    expect(providerOf(r.sm, sessionId)).toBe(CHEAP);
    expect(readToolCallingSupport).not.toHaveBeenCalled();
  });

  it('an explicit host is never overridden, and not probed for it', async () => {
    const r = rig([host(CHEAP, 'https://cheap.example'), host(TOOLS, 'https://tools.example')], { 'https://tools.example': 'supported' });
    await r.sm.initialize();
    const { sessionId } = await start(r.sm, { host: CHEAP, preferHostCapability: 'toolCalling' });
    expect(providerOf(r.sm, sessionId)).toBe(CHEAP);
    expect(readToolCallingSupport).not.toHaveBeenCalled();
  });

  it('the answer read during selection is kept for the session', async () => {
    const r = rig([host(TOOLS, 'https://tools.example')], { 'https://tools.example': 'supported' });
    await r.sm.initialize();
    const { sessionId } = await start(r.sm, { preferHostCapability: 'toolCalling' });
    expect(await r.sm.getToolCallingSupport(sessionId)).toBe('supported');
    expect(readToolCallingSupport).toHaveBeenCalledTimes(1);
  });
});
