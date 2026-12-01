// Why a request failed (0.9.2 E1/E2, IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON Addendum 2). SDK errors carry their
// real reason in a cause (`cause`, or `details.cause`), so the top message alone can say little: the chain goes into
// the reply and into one stderr line per failed request, with any session / job id. Prompts and keys are never logged.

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

/** OpenAI's error object: `{message, type, code}`. */
export function failureBody(err: any): { message: string; type: string; code?: string } {
  const d = describeFailure(err);
  return { message: failureMessage(d), type: 'server_error', ...(d.code ? { code: d.code } : {}) };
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
