// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * T1 (1.39.37, plan H2–H4): the owner-signed region host list's format. The file is `{ payload, signature }`; the
 * signature is an EIP-191 personal_sign over the payload string exactly as it arrives, checked before anything is
 * parsed. Keys and addresses are derived here; nothing is written as a literal.
 */
import { describe, test, expect } from 'vitest';
import { Wallet, id, sha256, toUtf8Bytes, hashMessage, recoverAddress, keccak256, concat } from 'ethers';
import {
  parseSignedRegionHosts, RegionHostListError, REGION_HOST_LIST_MAX_LIFETIME_S, REGION_HOST_LIST_MAX_HOSTS,
  REGION_HOST_LIST_MAX_CHARS, REGION_HOST_LIST_MAX_AHEAD_S,
} from '../../src/config/region-host-list';

const signer = new Wallet(id('fabstir-test-region-signer'));
const stranger = new Wallet(id('fabstir-test-other-signer'));
const A = new Wallet(id('fabstir-test-host-a')).address;
const B = new Wallet(id('fabstir-test-host-b')).address;
const expectUk = { region: 'uk', signer: signer.address };

const T0 = 1_800_000_000;
const DAY = 86_400;
const body = (over: Record<string, unknown> = {}) => ({
  type: 'fabstir-region-hosts', version: 1, region: 'uk', issuedAt: T0, expiresAt: T0 + 30 * DAY,
  hosts: [{ address: A, apiOrigin: 'https://a.example' }], ...over,
});
/** A file whose payload is `payload` exactly, signed by `by`. */
const fileOf = (payload: string, by: Wallet = signer) => JSON.stringify({ payload, signature: by.signMessageSync(payload) });
const signed = (b: unknown, by: Wallet = signer) => fileOf(JSON.stringify(b), by);
const fault = (text: string, expected = expectUk): string => {
  try {
    parseSignedRegionHosts(text, expected);
  } catch (e) {
    expect(e).toBeInstanceOf(RegionHostListError);
    return (e as RegionHostListError).fault;
  }
  return 'ACCEPTED';
};
const without = (key: string) => { const b: Record<string, unknown> = body(); delete b[key]; return b; };

describe('the fixed vector', () => {
  const payload = `{"type":"fabstir-region-hosts","version":1,"region":"uk","issuedAt":1800000000,"expiresAt":1802592000,"hosts":[{"address":"${A}","apiOrigin":"https://a.example"},{"address":"${B}","apiOrigin":"https://b.example:8443"}]}`;
  const signature = signer.signMessageSync(payload);

  test('the payload text and its signature are what they were when the format was fixed', () => {
    expect(sha256(toUtf8Bytes(payload)).slice(2, 26)).toBe('0e18f5d103b38aaafd9e69bd');
    expect(sha256(toUtf8Bytes(signature)).slice(2, 26)).toBe('df71c4e82232e06d110c8747');
  });

  test('the scheme is EIP-191 personal_sign over the UTF-8 bytes of the payload string', () => {
    const bytes = toUtf8Bytes(payload);
    const digest = keccak256(concat([toUtf8Bytes(`\x19Ethereum Signed Message:\n${bytes.length}`), bytes]));
    expect(digest).toBe(hashMessage(payload));
    expect(recoverAddress(digest, signature)).toBe(signer.address);
  });

  test('parses to exactly its region, times and hosts, frozen', () => {
    const list = parseSignedRegionHosts(JSON.stringify({ payload, signature }), expectUk);
    expect(list).toEqual({
      region: 'uk', issuedAt: 1800000000, expiresAt: 1802592000,
      hosts: [{ address: A, apiOrigin: 'https://a.example' }, { address: B, apiOrigin: 'https://b.example:8443' }],
    });
    expect(Object.isFrozen(list)).toBe(true);
    expect(Object.isFrozen(list.hosts)).toBe(true);
    expect(list.hosts.every((h) => Object.isFrozen(h))).toBe(true);
  });

  test('the file may be laid out any way; the payload string may not change by one character', () => {
    const pretty = JSON.stringify({ signature, payload }, null, 2);   // other key order, other whitespace
    expect(parseSignedRegionHosts(pretty, expectUk).hosts).toHaveLength(2);
    expect(fault(JSON.stringify({ payload: payload.replace('a.example', 'c.example'), signature }))).toBe('SIGNATURE');
    expect(fault(JSON.stringify({ payload: payload.replace('"version":1,', '"version":1, '), signature }))).toBe('SIGNATURE');
  });
});

describe('who signed it', () => {
  test('another key is refused, whatever the payload says', () => {
    expect(fault(signed(body(), stranger))).toBe('SIGNATURE');
  });
  test('the expected signer may be given in any case; a missing or malformed one refuses every file', () => {
    expect(fault(signed(body()), { region: 'uk', signer: signer.address.toLowerCase() })).toBe('ACCEPTED');
    expect(fault(signed(body()), { region: 'uk', signer: undefined as any })).toBe('SIGNER');
    expect(fault(signed(body()), { region: 'uk', signer: '' })).toBe('SIGNER');
    expect(fault(signed(body()), { region: 'uk', signer: 'not-an-address' })).toBe('SIGNER');
  });
  test('a signature that is not one is refused, not thrown as something else', () => {
    const payload = JSON.stringify(body());
    expect(fault(JSON.stringify({ payload, signature: '0x1234' }))).toBe('SIGNATURE');
    expect(fault(JSON.stringify({ payload, signature: 'nonsense' }))).toBe('SIGNATURE');
  });
  test('the signature is checked before the payload is read: an unsigned, malformed payload reports the signature', () => {
    expect(fault(JSON.stringify({ payload: 'not json', signature: stranger.signMessageSync('not json') }))).toBe('SIGNATURE');
  });
});

describe('the file', () => {
  test('not JSON, not an object, or not exactly { payload, signature } as strings', () => {
    expect(fault('')).toBe('FILE');
    expect(fault('<html>404</html>')).toBe('FILE');
    expect(fault('null')).toBe('FILE');
    expect(fault('[]')).toBe('FILE');
    const payload = JSON.stringify(body());
    const signature = signer.signMessageSync(payload);
    expect(fault(JSON.stringify({ payload }))).toBe('FILE');
    expect(fault(JSON.stringify({ signature }))).toBe('FILE');
    expect(fault(JSON.stringify({ payload, signature, extra: 1 }))).toBe('FILE');
    expect(fault(JSON.stringify({ payload: body(), signature }))).toBe('FILE');   // the payload as an object, not text
    expect(fault(JSON.stringify({ payload, signature: 7 }))).toBe('FILE');
  });
  test('text that is not a string, or longer than the limit, is refused before it is parsed', () => {
    expect(REGION_HOST_LIST_MAX_CHARS).toBe(64 * 1024);
    expect(fault(undefined as any)).toBe('TOO_LARGE');
    const big = signed(body({ hosts: [] })) + ' '.repeat(REGION_HOST_LIST_MAX_CHARS);
    expect(fault(big)).toBe('TOO_LARGE');
    const atLimit = signed(body({ hosts: [] }));
    expect(fault(atLimit + ' '.repeat(REGION_HOST_LIST_MAX_CHARS - atLimit.length))).toBe('ACCEPTED');
  });
});

describe('the signed payload: strict, all or nothing', () => {
  test('signed text that is not a JSON object', () => {
    expect(fault(fileOf('not json'))).toBe('PAYLOAD');
    expect(fault(fileOf('[]'))).toBe('PAYLOAD');
    expect(fault(fileOf('null'))).toBe('PAYLOAD');
  });
  test.each(['type', 'version', 'region', 'issuedAt', 'expiresAt', 'hosts'])('missing %s', (key) => {
    expect(fault(signed(without(key)))).toBe('PAYLOAD');
  });
  test('an extra key (a later format) is refused, not half-read', () => {
    expect(fault(signed(body({ sequence: 3 })))).toBe('PAYLOAD');
  });
  test.each(['type', 'version', 'region', 'issuedAt', 'expiresAt', 'hosts'])('%s under another name (the same number of keys) is refused as a malformed payload', (key) => {
    const b: Record<string, unknown> = body();
    b[`${key}2`] = b[key];
    delete b[key];
    expect(fault(signed(b))).toBe('PAYLOAD');
  });
  test('type, version and region must be exactly the expected ones', () => {
    expect(fault(signed(body({ type: 'fabstir-region-host' })))).toBe('TYPE');
    expect(fault(signed(body({ version: 2 })))).toBe('TYPE');
    expect(fault(signed(body({ version: '1' })))).toBe('TYPE');
    expect(fault(signed(body({ region: 'eu' })))).toBe('REGION');
    expect(fault(signed(body({ region: 'UK' })))).toBe('REGION');
    expect(fault(signed(body({ region: 'eu' })), { region: 'eu', signer: signer.address })).toBe('ACCEPTED');
    expect(fault(signed(body()), { region: 'eu', signer: signer.address })).toBe('REGION');
  });
  test('times: positive integers, issued before expiry, valid for at most the cap', () => {
    expect(REGION_HOST_LIST_MAX_LIFETIME_S).toBe(90 * DAY);
    expect(fault(signed(body({ issuedAt: String(T0) })))).toBe('TIMES');
    expect(fault(signed(body({ issuedAt: T0 + 0.5 })))).toBe('TIMES');
    expect(fault(signed(body({ issuedAt: 0 })))).toBe('TIMES');
    expect(fault(signed(body({ issuedAt: -1 })))).toBe('TIMES');
    expect(fault(signed(body({ expiresAt: null })))).toBe('TIMES');
    expect(fault(signed(body({ expiresAt: T0 + 0.5 })))).toBe('TIMES');
    expect(fault(signed(body({ expiresAt: T0 })))).toBe('TIMES');        // issued at its own expiry
    expect(fault(signed(body({ expiresAt: T0 - 1 })))).toBe('TIMES');
    expect(fault(signed(body({ expiresAt: T0 + 1 })))).toBe('ACCEPTED');
    expect(fault(signed(body({ expiresAt: T0 + REGION_HOST_LIST_MAX_LIFETIME_S })))).toBe('ACCEPTED');
    expect(fault(signed(body({ expiresAt: T0 + REGION_HOST_LIST_MAX_LIFETIME_S + 1 })))).toBe('LIFETIME');
  });
  test('hosts: an array of at most the limit; an empty one is valid (the region closed)', () => {
    expect(REGION_HOST_LIST_MAX_HOSTS).toBe(64);
    expect(fault(signed(body({ hosts: { 0: { address: A, apiOrigin: 'https://a.example' } } })))).toBe('HOSTS');
    expect(fault(signed(body({ hosts: 'none' })))).toBe('HOSTS');
    expect(parseSignedRegionHosts(signed(body({ hosts: [] })), expectUk).hosts).toEqual([]);
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ address: A, apiOrigin: `https://h${i}.example` }));
    expect(parseSignedRegionHosts(signed(body({ hosts: many(64) })), expectUk).hosts).toHaveLength(64);
    expect(fault(signed(body({ hosts: many(65) })))).toBe('HOSTS');
  });
  test('a host is exactly { address, apiOrigin }', () => {
    const host = (h: unknown) => fault(signed(body({ hosts: [{ address: A, apiOrigin: 'https://a.example' }, h] })));
    expect(host(null)).toBe('HOST');
    expect(host('https://a.example')).toBe('HOST');
    expect(host([A, 'https://a.example'])).toBe('HOST');
    expect(host({ address: B })).toBe('HOST');
    expect(host({ apiOrigin: 'https://b.example' })).toBe('HOST');
    expect(host({ address: B, apiOrigin: 'https://b.example', note: 'x' })).toBe('HOST');
    expect(host({ address: 7, apiOrigin: 'https://b.example' })).toBe('HOST');
    expect(host({ address: B, apiOrigin: 7 })).toBe('HOST');
    expect(host({ address: B, apiOrigin: 'https://b.example' })).toBe('ACCEPTED');
  });
  test('the address must be in its checksummed form', () => {
    const host = (address: string) => fault(signed(body({ hosts: [{ address, apiOrigin: 'https://a.example' }] })));
    expect(host(A)).toBe('ACCEPTED');
    expect(host(A.toLowerCase())).toBe('HOST_ADDRESS');
    expect(host(A.toUpperCase().replace('0X', '0x'))).toBe('HOST_ADDRESS');
    expect(host(A.slice(0, -1))).toBe('HOST_ADDRESS');
    expect(host(A.slice(2))).toBe('HOST_ADDRESS');
    expect(host('')).toBe('HOST_ADDRESS');
  });
  test('the origin must be https, with no path, in its own canonical form', () => {
    const host = (apiOrigin: string) => fault(signed(body({ hosts: [{ address: A, apiOrigin }] })));
    expect(host('https://a.example')).toBe('ACCEPTED');
    expect(host('https://a.example:8443')).toBe('ACCEPTED');
    expect(host('http://a.example')).toBe('HOST_ORIGIN');
    expect(host('wss://a.example')).toBe('HOST_ORIGIN');
    expect(host('https://a.example/')).toBe('HOST_ORIGIN');
    expect(host('https://a.example/v1')).toBe('HOST_ORIGIN');
    expect(host('https://A.example')).toBe('HOST_ORIGIN');
    expect(host('https://a.example:443')).toBe('HOST_ORIGIN');
    expect(host('https://user@a.example')).toBe('HOST_ORIGIN');
    expect(host('a.example')).toBe('HOST_ORIGIN');
    expect(host('')).toBe('HOST_ORIGIN');
  });
  test('one bad host refuses the whole list', () => {
    expect(fault(signed(body({ hosts: [{ address: A, apiOrigin: 'https://a.example' }, { address: B, apiOrigin: 'http://b.example' }] })))).toBe('HOST_ORIGIN');
  });
  test('the same address at two origins is allowed', () => {
    const list = parseSignedRegionHosts(signed(body({ hosts: [{ address: A, apiOrigin: 'https://a.example' }, { address: A, apiOrigin: 'https://a2.example' }] })), expectUk);
    expect(list.hosts.map((h) => h.apiOrigin)).toEqual(['https://a.example', 'https://a2.example']);
  });
  test('no clock: a list long expired still parses (expiry is the holder\'s check, at each use)', () => {
    expect(parseSignedRegionHosts(signed(body({ issuedAt: 1000, expiresAt: 2000 })), expectUk).expiresAt).toBe(2000);
  });
  test('with a clock given: a list issued more than a day ahead of it is refused (ISSUED_AHEAD); a day ahead exactly is accepted', () => {
    expect(REGION_HOST_LIST_MAX_AHEAD_S).toBe(86_400);
    const text = signed(body());                                                    // issued at T0
    expect(fault(text, { ...expectUk, now: T0 - 86_400 } as any)).toBe('ACCEPTED');
    expect(fault(text, { ...expectUk, now: T0 - 86_400 - 1 } as any)).toBe('ISSUED_AHEAD');
    expect(fault(text, { ...expectUk, now: T0 + 10 * 365 * DAY } as any)).toBe('ACCEPTED');   // expiry is not this check
    expect(fault(signed(body({ issuedAt: T0 * 1000, expiresAt: T0 * 1000 + DAY })), { ...expectUk, now: T0 } as any)).toBe('ISSUED_AHEAD');
  });
  test('the error names the fault and says the list was refused', () => {
    try {
      parseSignedRegionHosts(signed(body({ region: 'eu' })), expectUk);
      expect.unreachable();
    } catch (e: any) {
      expect(e.name).toBe('RegionHostListError');
      expect(e.message).toMatch(/^Region host list refused \(REGION\): /);
    }
  });
});
