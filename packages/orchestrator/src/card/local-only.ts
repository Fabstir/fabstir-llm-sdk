// CK1 section 3 (plan D11): in card mode only local programs may call the daemon. A web page the user visits could point
// its own domain at 127.0.0.1 and call the daemon as the same site, spending the user's credits. Such a page's request
// carries its own domain in Host (whatever the port) and an Origin header; OpenCode, curl and our scripts send neither.
// Registered before the body parser: a refused request's body is never read.

const LOCAL_NAMES = ['127.0.0.1', 'localhost', '[::1]'];

/**
 * The name in a Host header: lower case, the port removed, one trailing dot removed; IPv6 kept in brackets. Undefined
 * when it is not a Host form (anything after `]` but a port, a port that is not digits, more than one colon).
 */
export function hostName(header: string | undefined): string | undefined {
  if (typeof header !== 'string') return undefined;
  const h = header.trim().toLowerCase();
  const m = h.startsWith('[') ? /^(\[[0-9a-f:.]+\])(?::\d*)?$/.exec(h) : /^([^:\[\]]+?)\.?(?::\d*)?$/.exec(h);
  return m ? m[1] : undefined;
}

/** FABSTIR_ALLOWED_HOSTNAMES: a comma list of names (a port, if written, is ignored); an entry that cannot be a Host name is reported. */
export function allowedHostnames(setting: string | undefined, onDropped: (entry: string) => void = () => {}): string[] {
  const out: string[] = [];
  for (const raw of (setting ?? '').split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    const name = hostName(entry);
    if (name) out.push(name); else onDropped(entry);
  }
  return out;
}

/** A client header as it may be shown: printable, at most 100 characters. */
const shown = (v: unknown) => String(v).replace(/[^\x20-\x7e]/g, '?').slice(0, 100);

export function makeLocalOnly(allowed: readonly string[]) {
  const names = new Set([...LOCAL_NAMES, ...allowed.map((a) => hostName(a)).filter((a): a is string => !!a)]);
  const refuse = (res: any, message: string) => {
    console.error(`[fabstir-card] ${message}`);   // one line per refusal: what was refused, never a body
    res.status(403).json({ error: { message, type: 'permission_error', code: 'CARD_LOCAL_ONLY' } });
  };
  return (req: any, res: any, next: () => void): void => {
    if (req.headers?.origin !== undefined) {
      refuse(res, `Refused a request from a web page (Origin ${shown(req.headers.origin)}): only programs on this computer may use the card daemon.`);
      return;
    }
    const name = hostName(req.headers?.host);
    if (!name || !names.has(name)) {
      refuse(res, `Refused a request for Host ${shown(req.headers?.host ?? '(none)')}: only programs on this computer may use the card daemon `
        + '(127.0.0.1, localhost, [::1], or a name in FABSTIR_ALLOWED_HOSTNAMES).');
      return;
    }
    next();
  };
}
