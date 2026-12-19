// CK1 D2-D5: the two secrets of card mode, each in its own file. The card key says which account pays (the payment
// service sees it on every request); the identity key signs the session init and is never derived from the card key.
// Neither, nor the card key's full hash, ever appears in an error, a log line or an answer: only paths and codes.
import { createHash, randomBytes } from 'crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { SigningKey } from 'ethers';

export const CARD_KEY_RE = /^fc1_[0-9a-f]{64}$/;
const IDENTITY_KEY_RE = /^0x[0-9a-f]{64}$/;

export class SecretFileError extends Error {
  constructor(readonly code: 'SECRET_FILE_UNSAFE' | 'CARD_KEY_INVALID' | 'IDENTITY_KEY_INVALID', message: string) {
    super(message);
    this.name = 'SecretFileError';
  }
}

export function defaultCardKeyPath(home: string = homedir()): string {
  return join(home, '.fabstir', 'card.key');
}

export function defaultIdentityKeyPath(home: string = homedir()): string {
  return join(home, '.fabstir', 'identity.key');
}

/** `fc1_` + 32 bytes from the system's random generator as 64 lower-case hex. */
export function newCardKey(): string {
  return `fc1_${randomBytes(32).toString('hex')}`;
}

/** SHA-256 of the WHOLE key string (prefix included) as UTF-8, 64 lower-case hex: all the service ever stores. */
export function cardKeyHash(key: string): string {
  return createHash('sha256').update(Buffer.from(key, 'utf8')).digest('hex');
}

/** The short id the service and the user see: the first 12 characters of the hash. */
export function shortId(hash: string): string {
  return hash.slice(0, 12);
}

/** One line for a Windows start-up (D5): POSIX modes cannot be checked there. */
export function windowsNotice(platform: NodeJS.Platform = process.platform): string | undefined {
  return platform === 'win32'
    ? 'Card mode on Windows: the key files are not checked for permissions; they rely on your user profile\'s permissions.'
    : undefined;
}

/** Write a secret: folder 0700 when made, file 0600 (written aside and renamed, so a reader never sees half a key). */
export function writeSecretFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  chmodSync(tmp, 0o600); // a umask cannot widen it
  renameSync(tmp, path);
}

export function deleteSecretFile(path: string): void {
  rmSync(path, { force: true });
}

/** The file's text, or undefined when there is none. Refused: not a regular file, or (POSIX) group/others may read it. */
function readSecret(path: string, platform: NodeJS.Platform): string | undefined {
  if (!existsSync(path)) return undefined;
  const st = lstatSync(path);
  if (!st.isFile()) throw new SecretFileError('SECRET_FILE_UNSAFE', `${path} is not a regular file`);
  if (platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new SecretFileError('SECRET_FILE_UNSAFE', `${path} can be read by other users: run chmod 600 ${path}`);
  }
  return readFileSync(path, 'utf8').trim();
}

export function readCardKey(path: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const key = readSecret(path, platform);
  if (key !== undefined && !CARD_KEY_RE.test(key)) {
    throw new SecretFileError('CARD_KEY_INVALID', `${path} does not hold a card key: run connect again`);
  }
  return key;
}

function validIdentity(key: string): boolean {
  if (!IDENTITY_KEY_RE.test(key)) return false;
  try { SigningKey.computePublicKey(key); return true; } catch { return false; }   // throws unless 0 < k < n
}

/** The identity key (D3): made once from 32 random bytes, kept across restarts, sent to nobody. */
export function loadOrCreateIdentityKey(path: string, platform: NodeJS.Platform = process.platform): string {
  const existing = readSecret(path, platform);
  if (existing !== undefined) {
    if (!validIdentity(existing)) throw new SecretFileError('IDENTITY_KEY_INVALID', `${path} does not hold a valid identity key`);
    return existing;
  }
  let key: string;
  do { key = `0x${randomBytes(32).toString('hex')}`; } while (!validIdentity(key));
  writeSecretFile(path, key);
  return key;
}
