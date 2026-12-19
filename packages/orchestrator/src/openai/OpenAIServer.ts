// OpenAI-compatible HTTP surface — a sibling express app that owns its own
// SessionPool + ModelRouter directly (NOT via OrchestratorManager.initialize(),
// which forces a planning model + maxConcurrentSessions≥2 a chat daemon needn't).
import { ConversationSummaryHandler } from './conversation-summary';
import { ModelQueue } from './model-queue';
import express from 'express';
import type { Express, Request, Response } from 'express';
import type { Server } from 'http';
import type { SessionPool } from '../core/SessionPool';
import type { ModelRouter } from '../core/ModelRouter';
import { ChatCompletionsHandler, ChatHandlerConfig } from './chat-completions';
import { ImagesHandler, ImagesConfig } from './images';
import { ResponsesHandler, ResponsesConfig } from './responses';
import { makeAuthGate, AuthGate } from './gating';
import { listedAliases } from './model-alias';
import { answered, failureBody, logFailure } from './errors';

export interface OpenAIServerDeps {
  pool: SessionPool;
  modelRouter: Pick<ModelRouter, 'getAvailableModels'>;
  config: ChatHandlerConfig & Pick<ImagesConfig, 'imageModel'> & Pick<ResponsesConfig, 'defaultModel'>;
  /** Optional authorize-gate; when set, gates the inference routes (5.3). */
  gate?: AuthGate;
  /** Card mode (CK1 D29): this gate on the inference routes instead of `gate`. */
  cardGate?: (req: any, res: any, next: () => void) => void | Promise<void>;
  /** Run before anything else, the body parser included (CK1 D11: only local programs). */
  before?: Array<(req: any, res: any, next: () => void) => void>;
  /** Card mode (CK1 D30): have a session of the model ready before a streamed answer's first byte. */
  prepare?: (model: string) => Promise<void>;
}

export class OpenAIServer {
  readonly app: Express;
  private readonly chat: ChatCompletionsHandler;
  private readonly images: ImagesHandler;
  private readonly responses: ResponsesHandler;
  private readonly summary: ConversationSummaryHandler;
  private server: Server | null = null;

  constructor(private readonly deps: OpenAIServerDeps) {
    // One model queue for chat completions and conversation summaries: both run on the model's pooled session (0.10.4 CS1)
    const queue = new ModelQueue();
    this.chat = new ChatCompletionsHandler({ pool: deps.pool, config: deps.config, queue, prepare: deps.prepare });
    this.summary = new ConversationSummaryHandler({ pool: deps.pool, config: deps.config, queue });
    this.images = new ImagesHandler({ pool: deps.pool, config: deps.config });
    this.responses = new ResponsesHandler({ pool: deps.pool, config: deps.config, prepare: deps.prepare });
    this.app = express();
    for (const m of deps.before ?? []) this.app.use(m);
    // Room for an agent's resent conversation with more images than are kept: up to 64 MB of body (about 48 MB of inline
    // images decoded) reaches dropOldestImages, which keeps the newest 10 within 20 MB (0.10.3 M1; 10 MB refused them 413
    // before that ran). A larger body is refused 413. The daemon binds loopback by default.
    this.app.use(express.json({ limit: '64mb' }));
    this.registerRoutes();
  }

  private registerRoutes(): void {
    // Gate inference routes (NOT /v1/models or the control plane) until authorized.
    const gated = this.deps.cardGate ? [this.deps.cardGate] : this.deps.gate ? [makeAuthGate(this.deps.gate)] : [];
    this.app.post('/v1/chat/completions', ...gated, answered('chat.completions', (req, res) => this.chat.handle(req, res)));
    this.app.post('/v1/images/generations', ...gated, answered('images', (req, res) => this.images.handle(req, res)));
    this.app.post('/v1/responses', ...gated, answered('responses', (req, res) => this.responses.handle(req, res)));
    // OpenCode's Compact session written by the host (0.10.4 CS1): behind the same gate
    this.app.post('/v1/conversation/summary', ...gated, answered('conversation.summary', (req, res) => this.summary.handle(req, res)));
    this.app.get('/v1/models', answered('models', (req, res) => this.handleModels(req, res)));
    // A body that is not JSON (or too large) answers OpenAI-shaped, never express's HTML page with a stack (0.9.2).
    this.app.use((err: any, req: any, res: any, next: (e?: any) => void) => {
      if (res.headersSent) return next(err);
      if (err?.type === 'entity.parse.failed') {
        res.status(400).json({ error: { message: 'The request body is not valid JSON', type: 'invalid_request_error' } });
      } else if (err?.type === 'entity.too.large') {
        res.status(413).json({ error: { message: 'The request body is too large', type: 'invalid_request_error' } });
      } else {
        logFailure(String(req?.path ?? 'request'), undefined, err);
        res.status(500).json({ error: failureBody(err) });
      }
    });
  }

  /** GET /v1/models — the models the pool can actually serve (≥1 host), OpenAI-shaped, then their aliases (0.9.0 A2). */
  async handleModels(_req: any, res: any): Promise<void> {
    const created = Math.floor(Date.now() / 1000);
    const available = this.deps.modelRouter.getAvailableModels();
    const data = [...available, ...listedAliases(this.deps.config.aliases, available)].map(id => ({
      id, object: 'model', created, owned_by: 'fabstir',
    }));
    res.status(200).json({ object: 'list', data });
  }

  async start(port: number, host = '127.0.0.1'): Promise<void> {
    await new Promise<void>(resolve => { this.server = this.app.listen(port, host, () => resolve()); });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => this.server!.close(err => (err ? reject(err) : resolve())));
    this.server = null;
  }
}
