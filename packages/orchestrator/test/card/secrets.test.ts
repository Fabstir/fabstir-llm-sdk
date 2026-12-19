import { describe, it, expect, beforeEach } from 'vitest';
import { createHash } from 'crypto';
import { mkdtempSync, statSync, writeFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  newCardKey, cardKeyHash, shortId, writeSecretFile, readCardKey, deleteSecretFile,
  loadOrCreateIdentityKey, windowsNotice, defaultCardKeyPath, defaultIdentityKeyPath,
} from '../../src/card/secrets';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ck1-secrets-')); });
const mode = (p: string) => statSync(p).mode & 0o777;

describe('CK1 secrets: the card key', () => {
  it('is fc1_ and 64 lower-case hex, new every time', () => {
    const a = newCardKey();
    const b = newCardKey();
    expect(a).toMatch(/^fc1_[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it('hashes the WHOLE string, prefix included, as SHA-256 hex of its UTF-8 bytes', () => {
    const key = 'fc1_' + 'ab'.repeat(32);
    const expected = createHash('sha256').update(Buffer.from(key, 'utf8')).digest('hex');
    expect(cardKeyHash(key)).toBe(expected);
    expect(cardKeyHash(key)).toMatch(/^[0-9a-f]{64}$/);
    expect(cardKeyHash(key)).not.toBe(createHash('sha256').update('ab'.repeat(32)).digest('hex'));
  });

  it('short id is the first 12 characters of the hash', () => {
    const key = newCardKey();
    expect(shortId(cardKeyHash(key))).toBe(cardKeyHash(key).slice(0, 12));
    expect(shortId(cardKeyHash(key))).toMatch(/^[0-9a-f]{12}$/);
  });

  it('is written 0600 in a 0700 folder, and read back', () => {
    const path = join(dir, 'sub', 'card.key');
    const key = newCardKey();
    writeSecretFile(path, key);
    expect(mode(path)).toBe(0o600);
    expect(mode(join(dir, 'sub'))).toBe(0o700);
    expect(readCardKey(path, 'linux')).toBe(key);
  });

  it('a missing file is undefined', () => {
    expect(readCardKey(join(dir, 'none.key'), 'linux')).toBeUndefined();
  });

  it('a file group or others can read is refused on POSIX, without its content in the error', () => {
    const path = join(dir, 'card.key');
    const key = newCardKey();
    writeFileSync(path, key);
    chmodSync(path, 0o644);
    let err: any;
    try { readCardKey(path, 'linux'); } catch (e) { err = e; }
    expect(err?.code).toBe('SECRET_FILE_UNSAFE');
    expect(err.message).toContain(path);
    expect(err.message).not.toContain(key.slice(4, 20));
  });

  it('on Windows the mode is not checked (the files rely on the profile): the key is read', () => {
    const path = join(dir, 'card.key');
    const key = newCardKey();
    writeFileSync(path, key);
    chmodSync(path, 0o644);
    expect(readCardKey(path, 'win32')).toBe(key);
    expect(windowsNotice('win32')).toMatch(/permissions/);
    expect(windowsNotice('linux')).toBeUndefined();
    expect(windowsNotice('darwin')).toBeUndefined();
  });

  it('a malformed key is refused without echoing it', () => {
    const path = join(dir, 'card.key');
    writeSecretFile(path, 'fc1_NOTHEX-secretish-value');
    let err: any;
    try { readCardKey(path, 'linux'); } catch (e) { err = e; }
    expect(err?.code).toBe('CARD_KEY_INVALID');
    expect(err.message).not.toContain('secretish');
  });

  it('a folder in the key file\'s place is refused', () => {
    const path = join(dir, 'card.key');
    mkdirSync(path, { mode: 0o700 });
    let err: any;
    try { readCardKey(path, 'linux'); } catch (e) { err = e; }
    expect(err?.code).toBe('SECRET_FILE_UNSAFE');
  });

  it('delete removes the file; a missing one is fine', () => {
    const path = join(dir, 'card.key');
    writeSecretFile(path, newCardKey());
    deleteSecretFile(path);
    expect(existsSync(path)).toBe(false);
    expect(() => deleteSecretFile(path)).not.toThrow();
  });

  it('an existing file is replaced with mode 0600 (a new key after "removed")', () => {
    const path = join(dir, 'card.key');
    writeSecretFile(path, newCardKey());
    const second = newCardKey();
    writeSecretFile(path, second);
    expect(readCardKey(path, 'linux')).toBe(second);
    expect(mode(path)).toBe(0o600);
  });
});

describe('CK1 secrets: the identity key', () => {
  it('is made once (0x + 64 hex, 0600) and kept across loads', () => {
    const path = join(dir, 'identity.key');
    const a = loadOrCreateIdentityKey(path, 'linux');
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(mode(path)).toBe(0o600);
    expect(loadOrCreateIdentityKey(path, 'linux')).toBe(a);
    expect(readFileSync(path, 'utf8').trim()).toBe(a);
  });

  it('two new identities differ', () => {
    expect(loadOrCreateIdentityKey(join(dir, 'a.key'), 'linux')).not.toBe(loadOrCreateIdentityKey(join(dir, 'b.key'), 'linux'));
  });

  it('a loose mode is refused; malformed content is refused without echoing it', () => {
    const loose = join(dir, 'loose.key');
    writeFileSync(loose, '0x' + '11'.repeat(32));
    chmodSync(loose, 0o640);
    expect(() => loadOrCreateIdentityKey(loose, 'linux')).toThrow(expect.objectContaining({ code: 'SECRET_FILE_UNSAFE' }));
    const bad = join(dir, 'bad.key');
    writeSecretFile(bad, 'not-a-key-secretish');
    let err: any;
    try { loadOrCreateIdentityKey(bad, 'linux'); } catch (e) { err = e; }
    expect(err?.code).toBe('IDENTITY_KEY_INVALID');
    expect(err.message).not.toContain('secretish');
  });

  it('a value outside the curve order (all zeros) is refused', () => {
    const zero = join(dir, 'zero.key');
    writeSecretFile(zero, '0x' + '00'.repeat(32));
    expect(() => loadOrCreateIdentityKey(zero, 'linux')).toThrow(expect.objectContaining({ code: 'IDENTITY_KEY_INVALID' }));
  });

  it('default paths are ~/.fabstir/card.key and ~/.fabstir/identity.key under the given home', () => {
    expect(defaultCardKeyPath('/h')).toBe(join('/h', '.fabstir', 'card.key'));
    expect(defaultIdentityKeyPath('/h')).toBe(join('/h', '.fabstir', 'identity.key'));
  });
});
