// POST /v1/images/generations (ported from @fabstir/openai-bridge image-handler.ts,
// Constraint 9). Transport swapped to the delegate-aware SessionPool/SessionAdapter.
import type { SessionPool } from '../core/SessionPool';
import type { OpenAIImageRequest } from './types';
import { sendOpenAIError } from './chat-completions';
import { resolveModel, ModelAliases } from './model-alias';
import { failureBody, hostRefusal, logFailure, redactUrls } from './errors';
import { imageCountProblem, modelProblem } from './validate';

const SIZE_MAP: Record<string, string> = {
  '256x256': '256x256', '512x512': '512x512', '1024x1024': '1024x1024',
  '1024x1792': '768x1024', '1792x1024': '1024x768',
};
const QUALITY_STEPS: Record<string, number> = { standard: 4, hd: 20 };

export interface ImagesConfig {
  chainId: number;
  depositAmount: string;
  paymentToken?: string;
  /** Model used to acquire an image session when the request omits `model`. */
  imageModel?: string;
  /** `deep` / `fast` → the configured full ids (0.9.0 A1). */
  aliases?: ModelAliases;
}

export class ImagesHandler {
  constructor(private readonly deps: { pool: SessionPool; config: ImagesConfig }) {}

  async handle(req: any, res: any): Promise<void> {
    const body = req.body as OpenAIImageRequest;
    if (!body || !body.prompt || typeof body.prompt !== 'string') {
      return sendOpenAIError(res, 400, 'invalid_request_error', 'Missing required field: prompt');
    }
    if (body.prompt.length > 2000) {
      return sendOpenAIError(res, 400, 'invalid_request_error', 'Prompt must be 2000 characters or fewer');
    }
    const model = resolveModel(body.model || this.deps.config.imageModel, this.deps.config.aliases);
    if (!model) {
      return sendOpenAIError(res, 400, 'invalid_request_error', 'Missing required field: model');
    }

    const countProblem = modelProblem(body.model) ?? imageCountProblem(body.n);
    if (countProblem) return sendOpenAIError(res, 400, 'invalid_request_error', countProblem);
    const n = body.n || 1;
    const size = SIZE_MAP[body.size || '1024x1024'] || '1024x1024';
    const steps = QUALITY_STEPS[body.quality || 'standard'] || 4;

    const acquire = () => this.deps.pool.acquire(model, {
      chainId: this.deps.config.chainId,
      depositAmount: this.deps.config.depositAmount,
      paymentToken: this.deps.config.paymentToken,
    });
    let adapter: Awaited<ReturnType<typeof acquire>>['adapter'];
    let session: Awaited<ReturnType<typeof acquire>>['session'];
    try {
      ({ adapter, session } = await acquire());
    } catch (err: any) {
      // Before 0.9.2 this escaped the handler and the request never got an answer.
      logFailure('images', model, err);
      // 402: as the gate (0.10.3 G1). A card refusal (CK1 D31) with its own status; delegate answers unchanged.
      const card = typeof err?.code === 'string' && err.code.startsWith('CARD_') ? hostRefusal(err) : undefined;
      res.status(card?.status ?? (err?.code === 'CAP_EXCEEDED_ALLOWANCE' ? 402 : 500)).json({ error: failureBody(err) });
      return;
    }
    let holding = true; // guards against double-release if a re-acquire throws
    let retire = false; // the session's deposit cannot pay for images any more (0.10.2 O1)
    try {
      const data: any[] = [];
      for (let i = 0; i < n; i++) {
        try {
          const result = await adapter.generateImage(session.sessionId, body.prompt, { size, steps });
          data.push({ b64_json: result.image, revised_prompt: body.prompt });
        } catch (genErr: any) {
          const code = genErr?.code || '';
          const msg = genErr?.message || '';
          const isSessionErr = code === 'SESSION_NOT_FOUND' || code === 'SESSION_NOT_ACTIVE'
            || msg.includes('SESSION_NOT_FOUND') || msg.includes('SESSION_NOT_ACTIVE');
          if (!isSessionErr || i > 0) throw genErr;
          // Warm session expired — reset (release stale, re-acquire fresh) and retry once.
          await this.deps.pool.release(adapter, session, { retire: true }); // expired: never back into the cache
          holding = false; // released; don't let finally re-release if acquire throws
          ({ adapter, session } = await acquire());
          holding = true;
          const result = await adapter.generateImage(session.sessionId, body.prompt, { size, steps });
          data.push({ b64_json: result.image, revised_prompt: body.prompt });
        }
      }
      res.status(200).json({ created: Math.floor(Date.now() / 1000), data });
    } catch (err: any) {
      logFailure('images', model, err);
      const code = err?.code || '';
      const said = redactUrls(String(err?.message ?? ''));
      if (code === 'PROMPT_BLOCKED') res.status(400).json({ error: { message: said, type: 'invalid_request_error', code: 'content_policy_violation' } });
      else if (code === 'RATE_LIMIT_EXCEEDED') sendOpenAIError(res, 429, 'rate_limit_error', said);
      else if (code === 'DIFFUSION_SERVICE_UNAVAILABLE') sendOpenAIError(res, 503, 'server_error', said);
      // The deposit guard (node 8.75.0; 0.10.2 O1): a used-up deposit retires the session so a retry gets a new one; one
      // the host could not read is read again next time, on the same session
      else if (code === 'DEPOSIT_EXHAUSTED' || code === 'DEPOSIT_CHECK_FAILED') {
        retire = code === 'DEPOSIT_EXHAUSTED';
        res.status(503).json({ error: failureBody(err) });
      }
      else if (code === 'DEPOSIT_BELOW_MINIMUM') { retire = true; res.status(500).json({ error: failureBody(err) }); }
      // The host's access rule (node 8.76.0; 0.10.3 H1): every image request on this session would be refused again
      else if (code === 'HOST_PRIVATE' || code === 'SESSION_WRONG_HOST') { retire = true; res.status(403).json({ error: failureBody(err) }); }
      // A session the payer's remaining allowance cannot fund: as the gate and the chat route answer it (0.10.3 G1)
      else if (code === 'CAP_EXCEEDED_ALLOWANCE') res.status(402).json({ error: failureBody(err) });
      else res.status(500).json({ error: failureBody(err) }); // 0.9.2 E2
    } finally {
      if (holding) await this.deps.pool.release(adapter, session, ...(retire ? [{ retire: true }] : []));
    }
  }
}
