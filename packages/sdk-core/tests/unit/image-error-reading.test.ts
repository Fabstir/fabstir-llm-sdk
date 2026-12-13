// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.51 I1 (docs/development/IMPLEMENTATION-COMBINED-1-39-51.md): the image request reads the node's error as it is
 * sent. The encrypted image_generation_error carries error: { code, message }: before, the object became the text
 * "[object Object]" and every error the code IMAGE_GENERATION_FAILED. A deposit refusal (plain error frame, node 8.75.0)
 * keeps its own code.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { generateImageWs } from '../../src/utils/image-generation-ws';
import { ImageGenerationError } from '../../src/errors/image-generation-errors';

const SID = '1433';
function wsClient() {
  const handlers: Array<(d: any) => void> = [];
  return {
    isConnected: () => true,
    sendWithoutResponse: vi.fn().mockResolvedValue(undefined),
    onMessage: (h: (d: any) => void) => { handlers.push(h); return () => { const i = handlers.indexOf(h); if (i >= 0) handlers.splice(i, 1); }; },
    emit(d: any) { for (const h of [...handlers]) h(d); },
  };
}
const encryption = {
  encryptMessage: (_k: Uint8Array, p: string) => ({ ciphertextHex: Buffer.from(p).toString('hex'), nonceHex: '00', aadHex: '' }),
  decryptMessage: (_k: Uint8Array, payload: any) => Buffer.from(payload.ciphertextHex, 'hex').toString('utf-8'),
};
const limiter = { canGenerate: () => true, recordRequest: () => {}, getTimeUntilNextSlot: () => 0 };
const run = (ws: any) => generateImageWs({ wsClient: ws, encryptionManager: encryption as any, rateLimiter: limiter as any, sessionId: SID, sessionKey: new Uint8Array(32), messageIndex: { value: 0 }, prompt: 'a cat' });
const sealed = (o: unknown) => ({ type: 'encrypted_response', session_id: SID, payload: { ciphertextHex: Buffer.from(JSON.stringify(o)).toString('hex'), nonceHex: '00', aadHex: '' } });

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });

describe('I1 the encrypted image_generation_error', () => {
  it('error: { code, message } → that message and that code', async () => {
    const ws = wsClient();
    const p = run(ws);
    ws.emit(sealed({ type: 'image_generation_error', error: { code: 'PROMPT_BLOCKED', message: 'The prompt was blocked by the safety filter.' } }));
    const err: any = await p.catch((e: any) => e);
    expect(err).toBeInstanceOf(ImageGenerationError);
    expect(err).toMatchObject({ code: 'PROMPT_BLOCKED', message: 'The prompt was blocked by the safety filter.' });
    expect(String(err.message)).not.toContain('[object Object]');
  });

  it('an unknown code keeps the host\'s message, with IMAGE_GENERATION_FAILED', async () => {
    const ws = wsClient();
    const p = run(ws);
    ws.emit(sealed({ type: 'image_generation_error', error: { code: 'DIFFUSION_OOM', message: 'Out of memory.' } }));
    await expect(p).rejects.toMatchObject({ code: 'IMAGE_GENERATION_FAILED', message: 'Out of memory.' });
  });

  it('the flat form (error as text, code beside it) still reads', async () => {
    const ws = wsClient();
    const p = run(ws);
    ws.emit(sealed({ type: 'image_generation_error', error: 'Rate limited', code: 'RATE_LIMIT_EXCEEDED' }));
    await expect(p).rejects.toMatchObject({ code: 'RATE_LIMIT_EXCEEDED', message: 'Rate limited' });
  });
});

describe('I1/D1 a deposit refusal on an image request (plain error frame)', () => {
  it.each(['DEPOSIT_EXHAUSTED', 'DEPOSIT_CHECK_FAILED', 'DEPOSIT_BELOW_MINIMUM'])('%s keeps its code and the host\'s sentence', async (code) => {
    const ws = wsClient();
    const p = run(ws);
    ws.emit({ type: 'error', code, session_id: SID, message: `the host said ${code}` });
    await expect(p).rejects.toMatchObject({ code, message: `the host said ${code}` });
  });

  it('another plain error keeps IMAGE_GENERATION_FAILED', async () => {
    const ws = wsClient();
    const p = run(ws);
    ws.emit({ type: 'error', code: 'SOMETHING', message: 'nope' });
    await expect(p).rejects.toMatchObject({ code: 'IMAGE_GENERATION_FAILED', message: 'nope' });
  });
});

describe('1.39.52 I2 the host\'s access refusals on an image request keep their code', () => {
  it.each(['HOST_PRIVATE', 'SESSION_WRONG_HOST'])('%s, as a plain error frame and inside image_generation_error', async (code) => {
    for (const frame of [{ type: 'error', code, message: 'refused', session_id: SID }, sealed({ type: 'image_generation_error', error: { code, message: 'refused' } })]) {
      const ws = wsClient();
      const p = run(ws);
      ws.emit(frame);
      const err: any = await p.catch((e: any) => e);
      expect(err).toMatchObject({ code, message: 'refused' });
      expect(err.isRetryable).toBe(false);
    }
  });
});
