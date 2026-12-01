// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.41 (IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON Addendum 3, F5): PromptOptions.imageIntent: false keeps a prompt
 * away from image generation whatever its text. A coding agent's "Render a list of todos" must reach the model.
 */
import { describe, test, expect, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { SessionManager } from '../../src/managers/SessionManager';
import { SDK_CAPABILITIES } from '../../src/capabilities';

function manager() {
  const m = new SessionManager({ signer: { address: '0xabc', getAddress: vi.fn().mockResolvedValue('0xabc') } } as any,
    { appendMessage: vi.fn(), loadConversation: vi.fn().mockResolvedValue(null) } as any,
    { getHostInfo: vi.fn().mockResolvedValue({ address: '0xhost', apiUrl: 'http://localhost:8080' }) } as any);
  (m as any).initialized = true;
  (m as any).sessions.set('42', {
    sessionId: 42n, jobId: 100n, chainId: 84532, model: 'm', endpoint: 'http://localhost:8080', provider: 'h',
    status: 'active', prompts: [], responses: [], checkpoints: [], totalTokens: 0, startTime: Date.now(), encryption: true,
  });
  (m as any).refuseIfSettledOnChain = vi.fn();
  const generateImage = vi.fn().mockResolvedValue({ image: 'B64' });
  (m as any).generateImage = generateImage;
  return { m, generateImage };
}

describe('PromptOptions.imageIntent', () => {
  test('default: an image request is still routed to generateImage', async () => {
    const { m, generateImage } = manager();
    await expect(m.sendPromptStreaming(42n, 'Render a list of todos in React', () => {})).resolves.toBe('Image generated successfully');
    expect(generateImage).toHaveBeenCalledTimes(1);
  });

  test('imageIntent: false: the prompt is never routed to generateImage', async () => {
    const { m, generateImage } = manager();
    // Past the intent check it goes on to the LLM path, which this harness does not wire: any failure after is fine.
    await m.sendPromptStreaming(42n, 'Render a list of todos in React', () => {}, { imageIntent: false }).catch(() => undefined);
    expect(generateImage).not.toHaveBeenCalled();
  });

  test('capability flag', () => {
    expect(SDK_CAPABILITIES.promptImageIntentOptOut).toBe(true);
  });
});
