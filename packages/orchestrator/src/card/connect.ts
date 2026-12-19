// CK1 section 2 (plan D7-D9): connect and disconnect. connect makes the card key, sends the service only its hash, shows
// the code the user types on the web page, and waits for approval. The key never leaves this computer except as the
// bearer of later calls, and it is never printed.
import { randomInt } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import type { CardService, ConnectStart, ConnectStatus } from './card-service';
import { CardServiceError } from './card-service';
import { cardKeyHash, deleteSecretFile, newCardKey, readCardKey, shortId, writeSecretFile } from './secrets';

/** The whole of one connect run (message section 2: "for up to 30 minutes in all"). */
export const CONNECT_WINDOW_MS = 30 * 60_000;
const MIN_POLL_MS = 2_000;     // the service answers 429 to more than one status read in two seconds
const START_RETRY_MS = 5_000;

export interface CardCommandDeps {
  service: Pick<CardService, 'connectInfo' | 'connectStart' | 'connectStatus' | 'selfRemove'>;
  keyPath: string;
  platform?: NodeJS.Platform;
  /** FABSTIR_DEVICE_LABEL. */
  labelSetting?: string;
  out: (line: string) => void;
  err: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  randomLetters?: () => string;
}

const FAMILY: Partial<Record<NodeJS.Platform, string>> = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };

const CONSONANTS = 'BCDFGHJKLMNPQRSTVWXZ';   // never spells a word (as the node dev's kit script)

function fourLetters(): string {
  let s = '';
  for (let i = 0; i < 4; i++) s += CONSONANTS[randomInt(CONSONANTS.length)];
  return s;
}

/** The name on the approval screen: never the host name (it often carries a person's or employer's name). */
export function deviceLabel(setting: string | undefined, platform: NodeJS.Platform, letters: () => string = fourLetters): string {
  if (setting === undefined) return `${FAMILY[platform] ?? platform} ${letters()}`;
  // Exactly the payment service's set (UI dev, 18 Dec): a-z A-Z 0-9, space, . _ -; at most 40 characters. Letters of other
  // scripts are refused there (one alphabet can imitate another on an approval screen), so the terminal shows what it keeps.
  const kept = setting.replace(/[^A-Za-z0-9 ._-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40).trim();
  if (!kept) throw new Error('FABSTIR_DEVICE_LABEL has no letters, digits, spaces, dots, underscores or hyphens');
  return kept;
}

const said = (e: unknown, word: string) => e instanceof CardServiceError && (e.error === word || e.reason === word);
const statusOf = (e: unknown) => (e instanceof CardServiceError && e.kind === 'answer' ? e.status : undefined);

export async function runConnect(d: CardCommandDeps): Promise<number> {
  const platform = d.platform ?? process.platform;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = d.now ?? Date.now;

  let key: string | undefined;
  try { key = readCardKey(d.keyPath, platform); } catch (e: any) { d.err(e?.message ?? String(e)); return 1; }
  const labelPath = `${d.keyPath}.label`;

  const approved = (st: ConnectStatus, k: string): number => {
    if (st.keyId !== shortId(cardKeyHash(k))) {
      d.err(`The payment service approved key ${st.keyId}, but this computer's key is ${shortId(cardKeyHash(k))}. Nothing was changed.`);
      return 1;
    }
    d.out(`Connected: this computer (key ${st.keyId}) pays from ${st.account}.`);
    return 0;
  };
  const forget = () => { deleteSecretFile(d.keyPath); deleteSecretFile(labelPath); };

  // A key already here: its status first (approved needs nothing else, even while connecting is paused)
  if (key !== undefined) {
    let st: ConnectStatus | undefined;
    try { st = await d.service.connectStatus(key); } catch (e) { if (statusOf(e) === 401) st = { state: 'removed' }; }
    if (st?.state === 'approved') return approved(st, key);
    if (st?.state === 'removed' || st?.state === 'denied') { forget(); key = undefined; }
    // pending, expired, or not readable now: keep this key (a second key could revive a deleted one)
  }

  // connect/info, before a key is made or a code asked for (node dev, addition c)
  try {
    const info = await d.service.connectInfo();
    if (!info.enabled) { d.err('This payment service does not offer connecting a computer.'); return 1; }
    if (info.paused) { d.err('Card coding is paused by Platformless AI. Try again later.'); return 1; }
  } catch (e: any) {
    d.err(`Cannot reach the payment service (${e?.message ?? e}).`);
    return 1;
  }

  // The name: the user's setting; else the one stored with a kept key (a rerun shows the name already on the approval
  // screen; review round 1); else a new one. Stored beside the key, never inside it.
  let label: string;
  try {
    let stored: string | undefined;
    if (d.labelSetting === undefined && key !== undefined && existsSync(labelPath)) {
      try { stored = deviceLabel(readFileSync(labelPath, 'utf8').trim(), platform); } catch { stored = undefined; }
    }
    label = stored ?? deviceLabel(d.labelSetting, platform, d.randomLetters);
  } catch (e: any) {
    d.err(e?.message ?? String(e));
    return 1;
  }
  const fresh = (): string => {
    const k = newCardKey();
    writeSecretFile(d.keyPath, k);   // written before anything is sent
    writeSecretFile(labelPath, label);
    return k;
  };
  if (key === undefined) key = fresh();
  else writeSecretFile(labelPath, label);

  const startedAt = now();
  const left = () => CONNECT_WINDOW_MS - (now() - startedAt);
  while (left() > 0) {
    let start: ConnectStart;
    try {
      start = await d.service.connectStart(cardKeyHash(key), label);
    } catch (e) {
      if (said(e, 'already_connected')) {
        try {
          const st = await d.service.connectStatus(key);
          if (st.state === 'approved') return approved(st, key);
        } catch { /* read again below */ }
        d.out(`Connected: this computer (key ${shortId(cardKeyHash(key))}) is already approved.`);
        return 0;
      }
      if (said(e, 'key_retired')) { key = fresh(); continue; }
      if (said(e, 'agent_keys_paused')) { d.err('Card coding is paused by Platformless AI. Try again later.'); return 1; }
      if (statusOf(e) === 404) { d.err('This payment service does not offer connecting a computer.'); return 1; }
      if (statusOf(e) === 400) { d.err(`The payment service refused the request (${(e as Error).message}).`); return 1; }
      d.err(`The payment service did not answer as expected (${(e as Error).message}); trying again.`);
      const retryAfter = e instanceof CardServiceError ? e.retryAfterMs : undefined;
      await sleep(statusOf(e) === 429 ? retryAfter ?? 2 * START_RETRY_MS : START_RETRY_MS);
      continue;
    }

    const id = shortId(cardKeyHash(key));
    if (start.keyId !== id) {
      d.err(`The payment service named key ${start.keyId}, but this computer's key is ${id}. Nothing was changed; please report this.`);
      return 1;
    }
    d.out(`Connecting this computer as "${label}" (key ${id}). Name it with FABSTIR_DEVICE_LABEL.`);
    d.out(`Open ${start.verifyUrl} and type this code: ${start.userCode}`);
    const minutes = Math.max(1, Math.round(start.expiresIn / 60));   // what is left of this code (less on a repeated start)
    d.out(`The code lasts ${minutes} minute${minutes === 1 ? '' : 's'}. Only approve it if the name and the short id match. Waiting for approval...`);

    const interval = Math.max(MIN_POLL_MS, Math.round(start.interval * 1000));
    let wait = interval;
    let again: 'start' | undefined;
    while (left() > 0 && again === undefined) {
      await sleep(wait);
      wait = interval;
      let st: ConnectStatus;
      try {
        st = await d.service.connectStatus(key);
      } catch (e) {
        if (statusOf(e) === 401) st = { state: 'removed' };
        else { if (statusOf(e) === 429) wait = Math.max(interval, (e as CardServiceError).retryAfterMs ?? 2 * interval); continue; }
      }
      if (st.state === 'approved') return approved(st, key);
      if (st.state === 'denied') {
        d.err('The request was refused on the web page. Run connect again to ask once more.');
        forget();
        return 1;
      }
      if (st.state === 'expired') { d.out('The code expired; asking for a new one.'); again = 'start'; }
      if (st.state === 'removed') { key = fresh(); again = 'start'; }
    }
  }
  d.err('This computer was not approved within 30 minutes: run connect again.');
  return 1;
}

export async function runDisconnect(d: CardCommandDeps): Promise<number> {
  let key: string | undefined;
  try { key = readCardKey(d.keyPath, d.platform ?? process.platform); } catch (e: any) { d.err(e?.message ?? String(e)); return 1; }
  if (key === undefined) { d.out('This computer is not connected.'); return 0; }
  const a = await d.service.selfRemove(key);
  if (a.kind === 'answer' && ((a.status >= 200 && a.status <= 299) || a.status === 401)) {
    deleteSecretFile(d.keyPath);
    deleteSecretFile(`${d.keyPath}.label`);
    d.out('Disconnected: this computer no longer pays from your account.');
    return 0;
  }
  const why = a.kind === 'answer' ? `answered ${a.status}` : 'did not answer';
  d.err(`The payment service ${why}; the key is kept. Run disconnect again, or remove this computer on the web page.`);
  return 1;
}
