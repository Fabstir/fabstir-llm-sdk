import { describe, it, expect, vi } from 'vitest';
import { SessionAdapter } from '../../src/core/SessionAdapter';

/**
 * 0.10.1 (docs/development/IMPLEMENTATION-CLIENT-HELD-MARK.md M3): every old-path prompt the daemon sends is a whole
 * conversation it holds, so it is marked client_held_conversation (sdk-core 1.39.50; node 8.72.0). Without the mark a
 * one-message request was answered over the session's earlier ones.
 */
function adapterWith() {
  const sessionManager = { sendPromptStreaming: vi.fn().mockResolvedValue('ok') };
  const sdk = { getSessionManager: () => sessionManager };
  return { adapter: new SessionAdapter(sdk as any), sessionManager };
}

describe('M3 clientHeldConversation on every old-path prompt', () => {
  it('is set by default', async () => {
    const { adapter, sessionManager } = adapterWith();
    await adapter.sendPrompt(7n, '<|im_start|>user\nhi<|im_end|>\n<|im_start|>assistant\n');
    expect(sessionManager.sendPromptStreaming.mock.calls[0][3]).toMatchObject({ clientHeldConversation: true, imageIntent: false });
  });

  it('with the caller\'s other options kept', async () => {
    const { adapter, sessionManager } = adapterWith();
    await adapter.sendPrompt(7n, 'hi', undefined, undefined, { temperature: 0.2, seed: 5 });
    expect(sessionManager.sendPromptStreaming.mock.calls[0][3]).toMatchObject({ clientHeldConversation: true, temperature: 0.2, seed: 5 });
  });

  it('a caller\'s explicit false wins', async () => {
    const { adapter, sessionManager } = adapterWith();
    await adapter.sendPrompt(7n, 'hi', undefined, undefined, { clientHeldConversation: false });
    expect(sessionManager.sendPromptStreaming.mock.calls[0][3].clientHeldConversation).toBe(false);
  });
});
