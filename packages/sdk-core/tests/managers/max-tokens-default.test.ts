// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.40 (IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON addendum, M1-M4; owner decision 2026-11-30): with no limit from
 * the caller the SDK sends max_tokens 32768 (was 4000); maxTokens: null sends none (the node's own default); REST
 * /v1/inference, whose node type requires the field, refuses null before sending; an invalid LLM_MAX_TOKENS throws.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import 'fake-indexeddb/auto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { SessionManager } from '../../src/managers/SessionManager';
import { LLM_MAX_TOKENS, DEFAULT_LLM_MAX_TOKENS, maxTokensFromEnv, maxTokensField, requiredMaxTokens } from '../../src/config/llm-config';
import { SDK_CAPABILITIES } from '../../src/capabilities';

describe('M1: the default and the env override', () => {
  test('no env → 32768', () => {
    expect(DEFAULT_LLM_MAX_TOKENS).toBe(32768);
    expect(maxTokensFromEnv({})).toBe(32768);
  });

  test('LLM_MAX_TOKENS, else NEXT_PUBLIC_LLM_MAX_TOKENS; no upper bound (the node clamps to the context window)', () => {
    expect(maxTokensFromEnv({ LLM_MAX_TOKENS: '4000' })).toBe(4000);
    expect(maxTokensFromEnv({ NEXT_PUBLIC_LLM_MAX_TOKENS: '65536' })).toBe(65536);
    expect(maxTokensFromEnv({ LLM_MAX_TOKENS: '1', NEXT_PUBLIC_LLM_MAX_TOKENS: '9' })).toBe(1);
  });

  test('an invalid value throws, naming the variable (it used to warn and send NaN)', () => {
    for (const bad of ['abc', '0', '-5', '1.5', '12abc']) {
      expect(() => maxTokensFromEnv({ LLM_MAX_TOKENS: bad })).toThrow(/LLM_MAX_TOKENS/);
    }
  });

  test('the module value follows the env the tests run with', () => {
    expect(LLM_MAX_TOKENS).toBe(maxTokensFromEnv(process.env));
  });
});

describe('M2: the max_tokens field', () => {
  test('a number is sent as is, undefined sends the default, null sends no field', () => {
    expect(maxTokensField(512)).toEqual({ max_tokens: 512 });
    expect(maxTokensField(undefined)).toEqual({ max_tokens: LLM_MAX_TOKENS });
    expect(maxTokensField(null)).toEqual({});
  });

  test('every send site builds the field through the helper (no `?? LLM_MAX_TOKENS` left)', () => {
    const src = readFileSync(join(__dirname, '../../src/managers/SessionManager.ts'), 'utf8');
    expect(src).not.toMatch(/max_tokens:\s*\S*maxTokens\s*\?\?\s*LLM_MAX_TOKENS/);
    expect(src.match(/\.\.\.maxTokensField\(/g)?.length).toBe(1); // the encrypted WS site only
    // The two REST sites, the two plaintext WS sites, and the up-front refusal in sendPromptStreaming
    expect(src.match(/requiredMaxTokens\(/g)?.length).toBe(5);
  });
});

function makeManager() {
  const pm = {
    initialize: vi.fn(), isInitialized: vi.fn().mockReturnValue(true),
    signer: { address: '0x1234567890abcdef1234567890abcdef12345678', getAddress: vi.fn().mockResolvedValue('0x1234567890abcdef1234567890abcdef12345678') },
  } as any;
  const sm = {
    initialize: vi.fn(), isInitialized: vi.fn().mockReturnValue(true),
    appendMessage: vi.fn().mockResolvedValue(undefined), loadConversation: vi.fn().mockResolvedValue(null),
  } as any;
  const hm = {
    getHostPublicKey: vi.fn().mockResolvedValue('02' + 'ab'.repeat(32)),
    getHostInfo: vi.fn().mockResolvedValue({ address: '0xhost', apiUrl: 'http://localhost:8080' }),
  } as any;
  const m = new SessionManager(pm, sm, hm);
  (m as any).initialized = true;
  return m;
}

describe('M2: encrypted WS payload (the daemon\'s path)', () => {
  let manager: SessionManager;
  let sent: string | undefined;
  beforeEach(() => {
    sent = undefined;
    manager = makeManager();
    (manager as any).encryptionManager = {
      encryptMessage: vi.fn((_k: any, message: string) => { sent = message; return { ciphertextHex: 'c', nonceHex: 'n', aadHex: 'a' }; }),
      encryptSessionKey: vi.fn().mockReturnValue('k'),
      getRecoveryPublicKey: vi.fn().mockReturnValue('04' + 'cd'.repeat(32)),
    };
    (manager as any).sessionKey = new Uint8Array(32);
    (manager as any).messageIndex = 0;
    (manager as any).wsClient = {
      sendWithoutResponse: vi.fn().mockResolvedValue(undefined), sendMessage: vi.fn().mockResolvedValue('r'),
      onMessage: vi.fn().mockReturnValue(() => {}), isConnected: vi.fn().mockReturnValue(true),
    };
    (manager as any).sessions.set('42', {
      sessionId: 42n, jobId: 100n, chainId: 84532, model: 'm', provider: 'h', status: 'active',
      prompts: [], responses: [], checkpoints: [], totalTokens: 0, startTime: Date.now(), encryption: true,
    });
  });

  test('null → no max_tokens key; undefined → the default; a number → that number', async () => {
    await (manager as any).sendEncryptedMessage('42', 'Hi', undefined, undefined, undefined, { maxTokens: null });
    expect(JSON.parse(sent!)).not.toHaveProperty('max_tokens');
    await (manager as any).sendEncryptedMessage('42', 'Hi');
    expect(JSON.parse(sent!).max_tokens).toBe(LLM_MAX_TOKENS);
    await (manager as any).sendEncryptedMessage('42', 'Hi', undefined, undefined, undefined, { maxTokens: 1234 });
    expect(JSON.parse(sent!).max_tokens).toBe(1234);
  });
});

describe('M3: REST /v1/inference refuses null before sending', () => {
  let manager: SessionManager;
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    manager = makeManager();
    (manager as any).injectRAGContext = vi.fn(async (_id: string, p: string) => p);
    (manager as any).sessions.set('42', {
      sessionId: 42n, jobId: 100n, chainId: 84532, model: 'm', endpoint: 'http://localhost:8080', provider: 'h',
      status: 'active', prompts: [], responses: [], checkpoints: [], totalTokens: 0, startTime: Date.now(),
    });
    fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ content: 'ok' }) }) as any);
    vi.stubGlobal('fetch', fetchMock);
  });

  test('sendPrompt', async () => {
    await expect(manager.sendPrompt(42n, 'hi', { maxTokens: null })).rejects.toMatchObject({ code: 'MAX_TOKENS_REQUIRED' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((manager as any).sessions.get('42').prompts).toEqual([]);
  });

  test('streamResponse', async () => {
    await expect(manager.streamResponse(42n, 'hi', () => {}, { maxTokens: null })).rejects.toMatchObject({ code: 'MAX_TOKENS_REQUIRED' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((manager as any).sessions.get('42').prompts).toEqual([]);
  });

  test('a number still reaches the body; undefined sends the default', async () => {
    await manager.sendPrompt(42n, 'hi', { maxTokens: 77 });
    expect(JSON.parse((fetchMock.mock.calls[0] as any)[1].body).max_tokens).toBe(77);
    await manager.sendPrompt(42n, 'hi');
    expect(JSON.parse((fetchMock.mock.calls[1] as any)[1].body).max_tokens).toBe(LLM_MAX_TOKENS);
  });
});

describe('M3b: an unencrypted session refuses null (the node drops a plaintext request without max_tokens, no error)', () => {
  test('requiredMaxTokens', () => {
    expect(requiredMaxTokens(9)).toBe(9);
    expect(requiredMaxTokens(undefined)).toBe(LLM_MAX_TOKENS);
    expect(() => requiredMaxTokens(null)).toThrow(expect.objectContaining({ code: 'MAX_TOKENS_REQUIRED' }));
  });

  test('sendPromptStreaming on a plaintext session refuses null before any contact', async () => {
    const manager = makeManager();
    const ws = { sendWithoutResponse: vi.fn(), sendMessage: vi.fn(), onMessage: vi.fn(), isConnected: vi.fn().mockReturnValue(true), connect: vi.fn() };
    (manager as any).wsClient = ws;
    (manager as any).sessions.set('42', {
      sessionId: 42n, jobId: 100n, chainId: 84532, model: 'm', endpoint: 'http://localhost:8080', provider: 'h',
      status: 'active', prompts: [], responses: [], checkpoints: [], totalTokens: 0, startTime: Date.now(), encryption: false,
    });
    const settled = vi.fn();
    (manager as any).refuseIfSettledOnChain = settled;
    await expect(manager.sendPromptStreaming(42n, 'hi', () => {}, { maxTokens: null })).rejects.toMatchObject({ code: 'MAX_TOKENS_REQUIRED' });
    expect(settled).not.toHaveBeenCalled();
    expect(ws.sendWithoutResponse).not.toHaveBeenCalled();
    expect(ws.sendMessage).not.toHaveBeenCalled();
    expect((manager as any).sessions.get('42').prompts).toEqual([]);
  });
});

describe('M4: capability flag', () => {
  test('maxTokensNoLimit', () => {
    expect(SDK_CAPABILITIES.maxTokensNoLimit).toBe(true);
  });
});

describe('review round 2 (pre-existing): completeSession restores the encryption preference', () => {
  test('a session restored by a completion that then fails stays encrypted unless its log says otherwise', async () => {
    for (const [stored, expected] of [[undefined, true], [true, true], [false, false]] as const) {
      const manager = makeManager();
      (manager as any).storageManager.loadConversation = vi.fn().mockResolvedValue({
        id: '42', messages: [], createdAt: Date.now(),
        metadata: { jobId: '100', model: 'm', provider: 'h', endpoint: 'http://localhost:8080', status: 'active', ...(stored === undefined ? {} : { encryption: stored }) },
      });
      (manager as any).paymentManager.completeSessionJob = vi.fn().mockRejectedValue(new Error('chain down'));
      await manager.completeSession(42n, 10, '0x').catch(() => {});
      const restored = (manager as any).sessions.get('42');
      expect(restored).toBeDefined();
      expect(restored.encryption).toBe(expected);
    }
  });
});
