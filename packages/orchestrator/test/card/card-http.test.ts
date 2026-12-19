// CK1 sections 3, 7 and 8 (plan D11, D29-D32): only local programs; how a refusal reaches the person; the status route.
import { describe, it, expect, vi, afterEach } from 'vitest';
import http from 'http';
import { OpenAIServer } from '../../src/openai/OpenAIServer';
import { makeLocalOnly, hostName } from '../../src/card/local-only';
import { makeCardGate } from '../../src/card/card-gate';
import { mountCardStatus, CARD_STATUS_PATH } from '../../src/card/status-route';
import { cardError } from '../../src/card/card-refusals';
import { hostRefusal, failureBody } from '../../src/openai/errors';
import { preparedForStream } from '../../src/openai/chat-completions';

const URL_ = 'https://buy.example/credits';
const servers: OpenAIServer[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await s.stop(); vi.restoreAllMocks(); });

async function serve(deps: Record<string, unknown> = {}, pool: any = { acquire: vi.fn(), release: vi.fn(), hasSessionFor: () => false }) {
  const server = new OpenAIServer({
    pool, modelRouter: { getAvailableModels: () => ['m'] } as any,
    config: { chainId: 84532, depositAmount: '2', defaultModel: 'm', imageModel: 'm' } as any, ...deps,
  });
  await server.start(0);
  servers.push(server);
  return { server, port: (server as any).server.address().port as number };
}

/** A raw request (fetch cannot set Host or a hostile body). */
function req(port: number, o: { method?: string; path: string; headers?: Record<string, string>; body?: string; setHost?: boolean }): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path, headers: o.headers, setHost: o.setHost ?? true }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
    r.on('error', reject);
    if (o.body !== undefined) r.write(o.body);
    r.end();
  });
}
const chatBody = (stream: boolean) => JSON.stringify({ model: 'm', stream, messages: [{ role: 'user', content: 'hi' }] });

describe('CK1 D11: only local programs', () => {
  it('the Host name, lower case, port removed; IPv6 kept bracketed', () => {
    expect(hostName('127.0.0.1:3457')).toBe('127.0.0.1');
    expect(hostName('LOCALHOST:1')).toBe('localhost');
    expect(hostName('localhost')).toBe('localhost');
    expect(hostName('[::1]:3457')).toBe('[::1]');
    expect(hostName('[::1')).toBeUndefined();
    expect(hostName('a:b:c')).toBeUndefined();
    expect(hostName(undefined)).toBeUndefined();
    expect(hostName('')).toBeUndefined();
  });

  const local = () => serve({ before: [makeLocalOnly(['host.openshell.internal'])] });

  for (const host of ['127.0.0.1:3457', '127.0.0.1:9999', 'localhost', 'LOCALHOST:3457', '[::1]:3457', 'host.openshell.internal:3457']) {
    it(`Host ${host}: served`, async () => {
      const { port } = await local();
      expect((await req(port, { path: '/v1/models', headers: { host } })).status).toBe(200);
    });
  }
  for (const host of ['evil.example:3457', '127.0.0.1.evil.example', 'localhost.evil.example:3457', 'other.openshell.internal']) {
    it(`Host ${host}: refused 403`, async () => {
      const { port } = await local();
      const r = await req(port, { path: '/v1/models', headers: { host } });
      expect(r.status).toBe(403);
      expect(JSON.parse(r.text).error.type).toBe('permission_error');
    });
  }
  it('the middleware itself refuses a request with no Host, or an empty one', () => {
    for (const headers of [{}, { host: '' }, { host: '   ' }]) {
      const r: any = { status: vi.fn(() => r), json: vi.fn() };
      const next = vi.fn();
      makeLocalOnly([])({ headers }, r, next);
      expect(next).not.toHaveBeenCalled();
      expect(r.status).toHaveBeenCalledWith(403);
    }
  });
  it('no Host header: refused (Node itself answers 400 before express; never served)', async () => {
    const { port } = await local();
    expect([400, 403]).toContain((await req(port, { path: '/v1/models', setHost: false })).status);
  });
  it('any Origin header is refused, on every route, before the body is read (no 400 for a bad body)', async () => {
    const { port } = await local();
    for (const [method, path] of [['GET', '/v1/models'], ['POST', '/v1/chat/completions'], ['POST', '/v1/images/generations'], ['GET', CARD_STATUS_PATH]]) {
      const r = await req(port, { method, path, headers: { host: '127.0.0.1:1', origin: 'null', 'content-type': 'application/json' }, body: method === 'POST' ? '{not json' : undefined });
      expect(r.status, `${method} ${path}`).toBe(403);
    }
  });
  it('a hostile Host with a bad body: 403, never parsed', async () => {
    const { port } = await local();
    const r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { host: 'evil.example', 'content-type': 'application/json' }, body: '{not json' });
    expect(r.status).toBe(403);
  });
});

describe('CK1 D29: the card gate', () => {
  function res() {
    const r: any = {};
    r.status = vi.fn(() => r); r.json = vi.fn((o: any) => { r.body = o; return r; });
    return r;
  }
  const gate = (o: Partial<Parameters<typeof makeCardGate>[0]> = {}) => makeCardGate({
    readiness: () => undefined, hasOpenSession: () => false, resolve: (m) => (typeof m === 'string' ? m : 'm'), check: vi.fn(async () => undefined), ...o,
  });
  const run = async (g: any, model: unknown = 'm') => { const r = res(); const next = vi.fn(); await g({ body: { model } }, r, next); return { r, next }; };

  it('a live session of the request\'s model passes, nothing read, even when not ready', async () => {
    const check = vi.fn();
    const { next } = await run(gate({ hasOpenSession: (m) => m === 'm', check, readiness: () => cardError('CARD_DISCONNECTED') }));
    expect(next).toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });
  it('not ready: its own answer', async () => {
    const { r, next } = await run(gate({ readiness: () => cardError('CARD_NOT_READY', { why: 'waiting for approval' }) }));
    expect(next).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(503);
    expect(r.body.error).toMatchObject({ code: 'CARD_NOT_READY', type: 'server_error' });
    expect(r.body.error.message).toContain('waiting for approval');
  });
  it('the check\'s refusal with its status, type, code and message', async () => {
    const { r } = await run(gate({ check: async () => cardError('CARD_NO_CREDITS', {}, URL_) }));
    expect(r.status).toHaveBeenCalledWith(402);
    expect(r.body.error).toEqual({ message: `You have no card credits left: buy credits at ${URL_}.`, type: 'payment_required', code: 'CARD_NO_CREDITS' });
  });
  it('the check passes: next; the alias-resolved model is the one checked', async () => {
    const check = vi.fn(async () => undefined);
    const { next } = await run(gate({ check, resolve: () => 'full:id' }), 'deep');
    expect(next).toHaveBeenCalled();
    expect(check).toHaveBeenCalledWith('full:id');
  });
  it('no model to check: the handler answers it (400)', async () => {
    const check = vi.fn();
    const { next } = await run(gate({ check, resolve: () => undefined }), undefined);
    expect(next).toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });
  it('a check that throws fails closed: 503', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { r, next } = await run(gate({ check: async () => { throw new Error('boom'); } }));
    expect(next).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(503);
  });
});

describe('CK1 D31: card codes in the status table', () => {
  it('hostRefusal and failureBody carry them', () => {
    const e = cardError('CARD_DAILY_CAP');
    expect(hostRefusal(e)).toMatchObject({ status: 429, type: 'rate_limit_error' });
    expect(failureBody(e)).toEqual({ message: e.message, type: 'rate_limit_error', code: 'CARD_DAILY_CAP' });
    expect(hostRefusal(cardError('CARD_DISCONNECTED'))?.status).toBe(401);
    expect(hostRefusal(cardError('CARD_SESSION_SETUP_FAILED'))?.status).toBe(502);
  });
});

describe('CK1 D30: the open before the first byte', () => {
  it('preparedForStream: true with no prepare or a prepared session; false (answered) on a refusal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const r: any = { headersSent: false, status: vi.fn(() => r), json: vi.fn() };
    expect(await preparedForStream(undefined, 'm', r, 'x')).toBe(true);
    expect(await preparedForStream(async () => {}, 'm', r, 'x')).toBe(true);
    expect(r.status).not.toHaveBeenCalled();
    expect(await preparedForStream(async () => { throw cardError('CARD_DAILY_CAP'); }, 'm', r, 'x')).toBe(false);
    expect(r.status).toHaveBeenCalledWith(429);
  });
  it('a streamed chat whose open is refused gets the refusal\'s own status, not a 200 stream', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const prepare = vi.fn(async () => { throw cardError('CARD_CREDITS_HELD'); });
    const pool = { acquire: vi.fn(), release: vi.fn(), hasSessionFor: () => false };
    const { port } = await serve({ prepare }, pool);
    const r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body: chatBody(true) });
    expect(r.status).toBe(402);
    expect(r.headers['content-type']).toMatch(/json/);
    expect(JSON.parse(r.text).error.code).toBe('CARD_CREDITS_HELD');
    expect(prepare).toHaveBeenCalledWith('m');
    await new Promise((r) => setTimeout(r, 50));
    expect(pool.acquire).not.toHaveBeenCalled();   // nothing goes on after the refusal
  });
  it('a refusal after the stream started: an error event with the same message and code', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const e = cardError('CARD_NO_CREDITS', {}, URL_);
    const pool = { acquire: vi.fn(async () => { throw e; }), release: vi.fn(), hasSessionFor: () => false };
    const { port } = await serve({ prepare: async () => {} }, pool);
    const r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body: chatBody(true) });
    expect(r.status).toBe(200);
    const event = r.text.split('\n\n').find((l) => l.includes('"error"'))!;
    expect(JSON.parse(event.replace(/^data: /, '')).error).toMatchObject({ code: 'CARD_NO_CREDITS', message: e.message });
  });
  it('a non-streamed chat needs no prepare: the open\'s refusal has its status', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const prepare = vi.fn();
    const pool = { acquire: vi.fn(async () => { throw cardError('CARD_DAILY_CAP'); }), release: vi.fn(), hasSessionFor: () => false };
    const { port } = await serve({ prepare }, pool);
    const r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body: chatBody(false) });
    expect(r.status).toBe(429);
    expect(JSON.parse(r.text).error.code).toBe('CARD_DAILY_CAP');
    expect(prepare).not.toHaveBeenCalled();
  });
  it('a streamed responses request whose open is refused gets its status', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { port } = await serve({ prepare: async () => { throw cardError('CARD_PAUSED'); } });
    const r = await req(port, { method: 'POST', path: '/v1/responses', headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', input: 'hi', stream: true }) });
    expect(r.status).toBe(503);
    expect(JSON.parse(r.text).error.code).toBe('CARD_PAUSED');
  });
  it('images and the summary answer a card refusal with its status', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const pool = { acquire: vi.fn(async () => { throw cardError('CARD_DISCONNECTED'); }), release: vi.fn(), hasSessionFor: () => false };
    const { port } = await serve({}, pool);
    const img = await req(port, { method: 'POST', path: '/v1/images/generations', headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'a cat', model: 'm' }) });
    expect(img.status).toBe(401);
    expect(JSON.parse(img.text).error.code).toBe('CARD_DISCONNECTED');
    const sum = await req(port, { method: 'POST', path: '/v1/conversation/summary', headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }) });
    expect(sum.status).toBe(401);
  });
  it('images: a delegate allowance refusal stays 402 and anything else stays 500 (delegate mode unchanged)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const pool = { acquire: vi.fn(), release: vi.fn(), hasSessionFor: () => false };
    pool.acquire.mockRejectedValueOnce(Object.assign(new Error('allowance'), { code: 'CAP_EXCEEDED_ALLOWANCE' })).mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'HOST_PRIVATE' }));
    const { port } = await serve({}, pool);
    const body = JSON.stringify({ prompt: 'a cat', model: 'm' });
    expect((await req(port, { method: 'POST', path: '/v1/images/generations', headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body })).status).toBe(402);
    expect((await req(port, { method: 'POST', path: '/v1/images/generations', headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body })).status).toBe(500);
  });
  it('the card gate replaces the delegate gate on all four inference routes, not on /v1/models', async () => {
    const cardGate = vi.fn((_q: any, r: any) => r.status(503).json({ error: { message: 'gated', type: 'server_error' } }));
    const { port } = await serve({ cardGate });
    for (const path of ['/v1/chat/completions', '/v1/images/generations', '/v1/responses', '/v1/conversation/summary']) {
      expect((await req(port, { method: 'POST', path, headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body: '{}' })).status, path).toBe(503);
    }
    expect((await req(port, { path: '/v1/models', headers: { host: '127.0.0.1' } })).status).toBe(200);
    expect(cardGate).toHaveBeenCalledTimes(4);
  });
});

describe('CK1 D32: GET /v1/card/status', () => {
  const deps = (o: Record<string, unknown> = {}) => ({
    ready: () => true, reason: () => undefined, version: () => '0.11.0', account: () => 'acct-7', keyId: () => 'a1b2c3d4e5f6',
    headroom: () => ({ availableMicro: 2_500_000n, heldMicro: 1n, spentInWindowMicro: 4_000_000n, dailyCapMicro: 20_000_000n, sessionCapMicro: 5_000_000n }),
    sessions: () => [{ jobId: '9', model: 'm', depositMicro: '2000000', openedAt: 5 }], ...o,
  });
  it('the shape the start script waits on', async () => {
    const { server, port } = await serve();
    mountCardStatus(server.app, deps());
    const r = await req(port, { path: CARD_STATUS_PATH, headers: { host: '127.0.0.1' } });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({
      mode: 'card', ready: true, version: '0.11.0', account: 'acct-7', keyId: 'a1b2c3d4e5f6', availableMicro: '2500000', sessionCapMicro: '5000000',
      dayLeftMicro: '16000000', openSessions: [{ jobId: '9', model: 'm', depositMicro: '2000000', openedAt: 5 }],
    });
  });
  it('not ready, and no headroom copy: the reason, nulls, a background refresh, never a wait; the day left never below zero', async () => {
    const { server, port } = await serve();
    const refresh = vi.fn();
    mountCardStatus(server.app, deps({ ready: () => false, reason: () => 'waiting for the payment service', account: () => undefined, keyId: () => undefined, headroom: () => undefined, refresh, sessions: () => [] }));
    expect(JSON.parse((await req(port, { path: CARD_STATUS_PATH, headers: { host: '127.0.0.1' } })).text)).toEqual({
      mode: 'card', ready: false, reason: 'waiting for the payment service', version: '0.11.0', account: null, keyId: null,
      availableMicro: null, sessionCapMicro: null, dayLeftMicro: null, openSessions: [],
    });
    expect(refresh).toHaveBeenCalled();
    const s2 = await serve();
    mountCardStatus(s2.server.app, deps({ headroom: () => ({ availableMicro: 0n, heldMicro: 0n, spentInWindowMicro: 9n, dailyCapMicro: 5n, sessionCapMicro: 0n }) }));
    expect(JSON.parse((await req(s2.port, { path: CARD_STATUS_PATH, headers: { host: '127.0.0.1' } })).text).dayLeftMicro).toBe('0');
  });
});
