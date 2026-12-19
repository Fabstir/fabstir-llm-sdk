// A fake of the payment service for CK1 tests: a real express app on a loopback port, so timeouts, headers, Retry-After
// and exact body bytes are exercised. Each route answers from a script (one answer per call, the last one repeating),
// and every request is recorded.
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

export interface FakeAnswer {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** Wait this long before answering. */
  delayMs?: number;
  /** Never answer (the client's timeout must fire). */
  hang?: boolean;
  /** Close the connection without an answer. */
  destroy?: boolean;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  at: number;
}

type Script = FakeAnswer | ((req: RecordedRequest) => FakeAnswer);

export class FakeCardService {
  readonly requests: RecordedRequest[] = [];
  private readonly scripts = new Map<string, Script[]>();
  private server?: Server;
  private readonly hanging: any[] = [];
  url = '';

  /** Script a route: `on('POST', '/session', a1, a2, …)`; each call takes the next answer, the last one repeats. */
  on(method: string, path: string, ...answers: Script[]): this {
    this.scripts.set(`${method} ${path}`, answers);
    return this;
  }

  callsTo(method: string, path: string): RecordedRequest[] {
    return this.requests.filter((r) => r.method === method && r.path === path);
  }

  async start(): Promise<string> {
    const app = express();
    app.use(express.text({ type: '*/*', limit: '1mb' }));
    app.use(async (req, res) => {
      const rec: RecordedRequest = {
        method: req.method, path: req.path.replace(/^\/v1\/fiat/, ''), query: { ...req.query }, headers: { ...req.headers },
        rawBody: typeof req.body === 'string' ? req.body : '', at: Date.now(),
      };
      this.requests.push(rec);
      const list = this.scripts.get(`${req.method} ${rec.path}`)
        ?? (rec.path.startsWith('/session-key/') ? this.scripts.get(`${req.method} /session-key/*`) : undefined);
      if (!list || list.length === 0) { res.status(404).json({ error: 'not_found' }); return; }
      const script = list.length > 1 ? list.shift()! : list[0];
      const a = typeof script === 'function' ? script(rec) : script;
      if (a.delayMs) await new Promise((r) => setTimeout(r, a.delayMs));
      if (a.hang) { this.hanging.push(res); return; }
      if (a.destroy) { req.socket.destroy(); return; }
      for (const [k, v] of Object.entries(a.headers ?? {})) res.setHeader(k, v);
      res.status(a.status ?? 200);
      if (a.body === undefined) res.end();
      else if (typeof a.body === 'string') res.type('text/plain').send(a.body);
      else res.json(a.body);
    });
    await new Promise<void>((resolve) => { this.server = app.listen(0, '127.0.0.1', () => resolve()); });
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}/v1/fiat`;
    return this.url;
  }

  async stop(): Promise<void> {
    for (const res of this.hanging) { try { res.socket?.destroy(); } catch { /* gone */ } }
    if (!this.server) return;
    (this.server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }
}
