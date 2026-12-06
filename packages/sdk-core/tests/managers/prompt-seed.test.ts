// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.42 (IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON Addendum 4, S1): PromptOptions.seed reaches the node as "seed"
 * (node 8.67.11 reads it on every chat path). A value the node would ignore is refused before any contact.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import 'fake-indexeddb/auto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { SessionManager } from '../../src/managers/SessionManager';
import { seedField } from '../../src/config/llm-config';
import { SDK_CAPABILITIES } from '../../src/capabilities';

// The node keeps 32 bits and llama.cpp reads 4294967295 as "random": 0..4294967294 is what reproduces (1.39.42 review).
const MAX_SEED = 4294967294;
const INVALID = [-1, 1.5, Number.NaN, MAX_SEED + 1, 2 ** 32, Number.MAX_SAFE_INTEGER, '7' as any, null as any];

function makeManager() {
  const m = new SessionManager(
    { signer: { address: '0x1234567890abcdef1234567890abcdef12345678', getAddress: vi.fn().mockResolvedValue('0x1234567890abcdef1234567890abcdef12345678') } } as any,
    { appendMessage: vi.fn().mockResolvedValue(undefined), loadConversation: vi.fn().mockResolvedValue(null) } as any,
    { getHostPublicKey: vi.fn().mockResolvedValue('02' + 'ab'.repeat(32)), getHostInfo: vi.fn().mockResolvedValue({ address: '0xhost', apiUrl: 'http://localhost:8080' }) } as any,
  );
  (m as any).initialized = true;
  return m;
}

describe('seedField', () => {
  test('a whole number 0..4294967294 is sent; absent sends nothing; anything else is refused', () => {
    expect(seedField(undefined)).toEqual({});
    expect(seedField(0)).toEqual({ seed: 0 });
    expect(seedField(42)).toEqual({ seed: 42 });
    expect(seedField(MAX_SEED)).toEqual({ seed: MAX_SEED });
    for (const bad of INVALID) expect(() => seedField(bad)).toThrow(expect.objectContaining({ code: 'INVALID_PARAMETER' }));
  });

  test('every send site carries it (encrypted WS, two plaintext WS, two REST) and the stream path checks it up front', () => {
    const src = readFileSync(join(__dirname, '../../src/managers/SessionManager.ts'), 'utf8');
    expect(src.match(/\.\.\.seedField\(/g)?.length).toBe(3); // encrypted + two plaintext WS payloads
    expect(src.match(/\.\.\.seed,/g)?.length).toBe(2);       // the two REST bodies (validated up front)
    expect(src).toMatch(/seedField\(options\?\.seed\);\s+\/\/ refused before contact/);
    // sendPromptStreaming's two calls into the encrypted sender (streaming and not) hand the seed on
    expect(src.match(/maxTokens: options\?\.maxTokens, seed: options\?\.seed[ ,]/g)?.length).toBe(2);   // 1.39.50: the mark follows
  });

  test('flag', () => {
    expect(SDK_CAPABILITIES.promptSeed).toBe(true);
  });
});

describe('encrypted WS payload', () => {
  let m: SessionManager;
  let sent: string | undefined;
  beforeEach(() => {
    sent = undefined;
    m = makeManager();
    (m as any).encryptionManager = {
      encryptMessage: vi.fn((_k: any, message: string) => { sent = message; return { ciphertextHex: 'c', nonceHex: 'n', aadHex: 'a' }; }),
      encryptSessionKey: vi.fn().mockReturnValue('k'), getRecoveryPublicKey: vi.fn().mockReturnValue('04' + 'cd'.repeat(32)),
    };
    (m as any).sessionKey = new Uint8Array(32);
    (m as any).messageIndex = 0;
    (m as any).wsClient = { sendWithoutResponse: vi.fn().mockResolvedValue(undefined), sendMessage: vi.fn(), onMessage: vi.fn().mockReturnValue(() => {}), isConnected: vi.fn().mockReturnValue(true) };
    (m as any).sessions.set('42', { sessionId: 42n, jobId: 100n, chainId: 84532, model: 'm', provider: 'h', status: 'active', prompts: [], responses: [], checkpoints: [], totalTokens: 0, startTime: Date.now(), encryption: true });
  });

  test('seed present → "seed"; absent → no key', async () => {
    await (m as any).sendEncryptedMessage('42', 'Hi', undefined, undefined, undefined, { seed: 7 });
    expect(JSON.parse(sent!).seed).toBe(7);
    await (m as any).sendEncryptedMessage('42', 'Hi');
    expect(JSON.parse(sent!)).not.toHaveProperty('seed');
  });

  test('sendPromptStreaming refuses an invalid seed before any contact', async () => {
    const settled = vi.fn();
    (m as any).refuseIfSettledOnChain = settled;
    (m as any).sessions.get('42').endpoint = 'http://localhost:8080';
    for (const bad of INVALID) {
      await expect(m.sendPromptStreaming(42n, 'hi', () => {}, { seed: bad })).rejects.toMatchObject({ code: 'INVALID_PARAMETER' });
    }
    expect(settled).not.toHaveBeenCalled();
    expect((m as any).wsClient.sendWithoutResponse).not.toHaveBeenCalled();
  });
});

describe('REST /v1/inference', () => {
  let m: SessionManager;
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    m = makeManager();
    (m as any).sessions.set('42', { sessionId: 42n, jobId: 100n, chainId: 84532, model: 'm', endpoint: 'http://localhost:8080', provider: 'h', status: 'active', prompts: [], responses: [], checkpoints: [], totalTokens: 0, startTime: Date.now() });
    fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ content: 'ok' }) }) as any);
    vi.stubGlobal('fetch', fetchMock);
  });

  test('sendPrompt and streamResponse carry the seed; absent → no key', async () => {
    await m.sendPrompt(42n, 'hi', { seed: 9 });
    expect(JSON.parse((fetchMock.mock.calls[0] as any)[1].body).seed).toBe(9);
    await m.sendPrompt(42n, 'hi');
    expect(JSON.parse((fetchMock.mock.calls[1] as any)[1].body)).not.toHaveProperty('seed');
    await m.streamResponse(42n, 'hi', () => {}, { seed: 11 }).catch(() => undefined);
    expect(JSON.parse((fetchMock.mock.calls[2] as any)[1].body).seed).toBe(11);
  });

  test('an invalid seed is refused before fetch and before the prompt is recorded', async () => {
    await expect(m.sendPrompt(42n, 'hi', { seed: -1 })).rejects.toMatchObject({ code: 'INVALID_PARAMETER' });
    await expect(m.streamResponse(42n, 'hi', () => {}, { seed: 1.5 })).rejects.toMatchObject({ code: 'INVALID_PARAMETER' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((m as any).sessions.get('42').prompts).toEqual([]);
  });
});
