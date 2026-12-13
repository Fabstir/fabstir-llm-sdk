import { describe, it, expect, vi } from 'vitest';
import { OpenAIServer } from '../../src/openai/OpenAIServer';

/** 0.10.4 CS1 O1: the route is registered, behind the gate, and shares the chat completions' queue. */
const pool: any = { acquire: vi.fn(), release: vi.fn() };
const serve = async (gate?: any) => {
  const server = new OpenAIServer({ pool, modelRouter: { getAvailableModels: () => [] } as any, config: { chainId: 84532, depositAmount: '1' } as any, gate });
  await server.start(0);
  return { server, url: `http://127.0.0.1:${(server as any).server.address().port}` };
};

describe('POST /v1/conversation/summary through the server', () => {
  it('behind the authorisation gate: 402 when the delegate is not authorised, no session taken', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { server, url } = await serve({ check: async () => ({ authorized: false, allowanceRemaining: 0n }) });
    try {
      const r = await fetch(`${url}/v1/conversation/summary`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }) });
      expect(r.status).toBe(402);
      expect(pool.acquire).not.toHaveBeenCalled();
    } finally { await server.stop(); err.mockRestore(); }
  });

  it('one queue for both routes', async () => {
    const { server } = await serve();
    try {
      expect((server as any).summary.deps.queue).toBe((server as any).chat.queue);
    } finally { await server.stop(); }
  });
});
