// Why a request failed (0.9.2 E1/E2, IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON Addendum 2). SDK errors carry their
// real reason in a cause (`cause`, or `details.cause`), so the top message alone can say little: the chain goes into
// the reply and into one stderr line per failed request, with any session / job id. Prompts and keys are never logged.
import { CARD_ANSWERS, CardError } from '../card/card-refusals';

export interface FailureDescription {
  message: string;
  code?: string;
  causes: string[];
  ids: Record<string, string>;
}

const MAX_DEPTH = 5;
const ID_KEYS = ['sessionId', 'jobId', 'txHash'] as const;

/**
 * URLs cut to their origin (0.9.2 review): an RPC URL can carry an API key in its path, query or credentials, and ethers
 * puts the request URL in its error messages. Any case, JSON-escaped slashes, user:pass@ dropped; trailing
 * punctuation stays outside the cut.
 */
const URL_RE = /\b((?:https?|wss?):(?:\\?\/){2})(?:[^\s\/\\@"']+@)?(\[[^\]\s]+\]|[^\s\/\\"'?#:,@]+)(:\d+)?((?:\\?\/|[?#])[^\s"']*)?/gi;
export function redactUrls(text: string): string {
  return text.replace(URL_RE, (_m, scheme: string, host: string, port?: string, rest?: string) => {
    const tail = rest ?? '';
    const trail = /[.,;:!)\]}]+$/.exec(tail)?.[0] ?? '';
    const path = tail.slice(0, tail.length - trail.length);
    const kept = path === '' || path === '/' || path === '\\/' ? path : '/…';
    return `${scheme}${host}${port ?? ''}${kept}${trail}`;
  });
}

function textOf(err: any): string {
  if (typeof err?.message === 'string' && err.message) return err.message;
  try { return String(err); } catch { return 'unprintable error'; }
}

function one(err: any): string {
  const message = redactUrls(textOf(err));
  return typeof err?.code === 'string' || typeof err?.code === 'number' ? `${message} (${err.code})` : message;
}

/** Never throws: reporting a failure must not become a second failure (0.9.2 review). */
export function describeFailure(err: any): FailureDescription {
  try {
    const causes: string[] = [];
    const ids: Record<string, string> = {};
    const seen = new Set<any>();
    let current: any = err;
    for (let depth = 0; current && depth <= MAX_DEPTH && !seen.has(current); depth++) {
      seen.add(current);
      for (const k of ID_KEYS) {
        const v = current?.details?.[k] ?? current?.[k];
        if (v !== undefined && v !== null && ids[k] === undefined) ids[k] = redactUrls(String(v));
      }
      if (depth > 0) causes.push(one(current));
      try { current = current?.cause ?? current?.details?.cause; } catch { current = undefined; }
    }
    const message = err === undefined || err === null ? 'Internal error' : redactUrls(textOf(err)) || 'Internal error';
    return { message, code: typeof err?.code === 'string' ? err.code : undefined, causes, ids };
  } catch {
    return { message: 'Internal error (the error could not be described)', causes: [], ids: {} };
  }
}

/** The message a client sees: the error's own, then what caused it. */
export function failureMessage(d: FailureDescription): string {
  return d.causes.length ? `${d.message} — caused by: ${d.causes.join('; ')}` : d.message;
}

/**
 * The host's refusals that ran nothing and left the session open (0.9.5 O1, IMPLEMENTATION-QWEN4-HOST2): nothing billed,
 * so the client is answered as for a request the host will not take, not 500 (which OpenAI clients retry), and the
 * session goes back to the pool. TOOL_CALLING_UNAVAILABLE: a host that does not take tools (node 8.70.0, qwen4).
 * IMAGE_INPUT_BUSY is worth sending again in a moment. Read only from the error's own code, as sdk-core types them.
 */
const HOST_REFUSALS: ReadonlyMap<string, { status: number; type: string; code?: string; retire?: boolean }> = new Map<string, { status: number; type: string; code?: string; retire?: boolean }>([
  // 0.10.2 O1 (node 8.75.0 deposit guard): a used-up deposit takes no more turns, so the session goes and the client's
  // retry (503) gets a new one; a deposit the host could not read is read again next turn, on the same session.
  ['DEPOSIT_EXHAUSTED', { status: 503, type: 'server_error', retire: true }],
  ['DEPOSIT_CHECK_FAILED', { status: 503, type: 'server_error' }],
  // 0.10.3 H1 (node 8.76.0 access rule): the host will refuse every turn on this session, so it goes (sdk-core ends it
  // and returns its deposit), and 403 tells the client not to retry
  ['HOST_PRIVATE', { status: 403, type: 'permission_error', retire: true }],
  ['SESSION_WRONG_HOST', { status: 403, type: 'permission_error', retire: true }],
  ['TOOL_CALLING_UNAVAILABLE', { status: 400, type: 'invalid_request_error' }],
  // 0.10.3 G1: not the host's, the pool's own: a new session the payer's remaining allowance cannot fund (no session
  // exists yet, so there is nothing to keep or retire). As the gate answers it.
  ['CAP_EXCEEDED_ALLOWANCE', { status: 402, type: 'authorization_required' }],
  // 0.10.0 O6 (contract v1 section 5): a messages request the host will not take as sent
  ['TOOL_CALLING_INVALID_REQUEST', { status: 400, type: 'invalid_request_error' }],
  // 0.10.0 O6: the conversation no longer fits the model's window, refused before anything is generated. OpenAI's own code,
  // which agent clients read as "shorten the conversation".
  ['TOKEN_LIMIT_EXCEEDED', { status: 400, type: 'invalid_request_error', code: 'context_length_exceeded' }],
  ['IMAGE_INPUT_UNAVAILABLE', { status: 400, type: 'invalid_request_error' }],
  ['IMAGE_INPUT_FAILED', { status: 400, type: 'invalid_request_error' }],
  ['IMAGE_INPUT_TOO_MANY', { status: 400, type: 'invalid_request_error' }],
  ['IMAGE_INPUT_BUSY', { status: 429, type: 'rate_limit_error' }],
  // CK1 D31 (card mode, 0.11.0): the payment service's refusals and the daemon's own, before any session exists
  ...Object.entries(CARD_ANSWERS).map(([code, a]) => [code, { status: a.status, type: a.type }] as [string, { status: number; type: string }]),
]);

/** The answer for a host refusal (`hostRefusal(err) !== undefined` also means: keep the session), else undefined. */
export function hostRefusal(err: any): { status: number; type: string; code?: string; retire?: boolean } | undefined {
  // A request found unfit before anything was sent (0.10.0: e.g. an assistant message last on the tool-calling path)
  if (err instanceof RequestError) return { status: 400, type: 'invalid_request_error' };
  try { return typeof err?.code === 'string' ? HOST_REFUSALS.get(err.code) : undefined; } catch { return undefined; }
}

/** OpenAI's error object: `{message, type, code}`. */
export function failureBody(err: any): { message: string; type: string; code?: string } {
  const d = describeFailure(err);
  const refusal = hostRefusal(err);
  const code = refusal?.code ?? d.code;
  // A card refusal's text is ours (fixed words, the configured credits page, the service's reason word): sent whole, so
  // "buy credits at <FABSTIR_CREDITS_URL>" keeps its address (CK1 D31). Logs still redact it.
  let message = err instanceof CardError ? err.message : failureMessage(d);
  // The two counts of a context refusal (sdk-core ContextLimitError), so the client can tell how much to cut
  if (d.code === 'TOKEN_LIMIT_EXCEEDED' && Number.isFinite(err?.promptTokens) && Number.isFinite(err?.contextWindowSize)) {
    message = `${message} (the conversation is ${err.promptTokens} tokens; the model's window is ${err.contextWindowSize})`;
  }
  return { message, type: refusal?.type ?? 'server_error', ...(code ? { code } : {}) };
}

/** One line on stderr per failed request: route, model, code, message with its causes, and any ids. */
export function logFailure(route: string, model: unknown, err: any): void {
  try {
    const d = describeFailure(err);
    const ids = Object.entries(d.ids).map(([k, v]) => ` ${k}=${v}`).join('');
    // A model that is not a string (a hostile body) is named by its type: converting it could throw (0.9.2 review).
    const name = typeof model === 'string' ? model : model === undefined ? '?' : `<${typeof model}>`;
    console.error(`[fabstir-openai] ${route} failed (model ${name}): ${d.code ?? 'ERROR'}: ${failureMessage(d)}${ids}`);
  } catch {
    // Logging must never become a second failure.
  }
}

/** A problem with the request itself, found while working on it: answered 400 invalid_request_error (0.9.2). */
export class RequestError extends Error {
  readonly httpStatus = 400;
  constructor(message: string) {
    super(message);
    this.name = 'RequestError';
  }
}

/**
 * Express 4 does not catch a rejected async handler, and an unhandled rejection ends the process (Node ≥ 15): one bad
 * request or one failed RPC read would take the daemon down. Every route is wrapped: the failure is logged and
 * answered (`status`, default 500) with the redacted cause, or a started response is ended (0.9.2 review).
 */
export function answered(route: string, handler: (req: any, res: any) => Promise<void> | void, status = 500) {
  return (req: any, res: any) => {
    let pending: Promise<void>;
    try { pending = Promise.resolve(handler(req, res)); } catch (err) { pending = Promise.reject(err); }
    pending.catch((err) => {
      try {
        logFailure(route, req?.body?.model, err);
        if (res.headersSent) res.end();
        else if (err instanceof RequestError) res.status(400).json({ error: { message: redactUrls(err.message), type: 'invalid_request_error' } });
        else res.status(status).json({ error: failureBody(err) });
      } catch {
        try { res.end(); } catch { /* the socket is gone: nothing more to do */ }
      }
    });
  };
}
