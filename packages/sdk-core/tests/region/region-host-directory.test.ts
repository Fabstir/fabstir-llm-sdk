// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * T2 (1.39.37, plan H4, H6–H8, H14): the holder of a region's signed host list. It fetches, verifies, keeps the newest
 * list seen, never goes back to an older one, expires by the clock alone, refreshes on a timer while an SDK is signed
 * in, and keeps a verified copy in browser storage. Fetch, clock, timers and storage are all injected or faked.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { Wallet, id } from 'ethers';
import {
  RegionHostDirectory, REGION_HOST_LIST_REFRESH_MS, REGION_HOST_LIST_RETRY_MS, REGION_HOST_LIST_REUSE_MS,
  REGION_HOST_LIST_FETCH_TIMEOUT_MS, regionHostListStorageKey,
} from '../../src/utils/region-host-directory';
import { REGION_HOST_LIST_MAX_CHARS, REGION_HOST_LIST_MAX_AHEAD_S } from '../../src/config/region-host-list';

const signer = new Wallet(id('fabstir-test-region-signer'));
const stranger = new Wallet(id('fabstir-test-other-signer'));
const A = new Wallet(id('fabstir-test-host-a')).address;
const B = new Wallet(id('fabstir-test-host-b')).address;
const URL_ = 'https://lists.example/region-hosts/uk.json';
const DAY = 86_400;
const NOW_S = 1_800_000_000;

const file = (over: Record<string, unknown> = {}, by: Wallet = signer) => {
  const payload = JSON.stringify({
    type: 'fabstir-region-hosts', version: 1, region: 'uk', issuedAt: NOW_S - 100, expiresAt: NOW_S + 30 * DAY,
    hosts: [{ address: A, apiOrigin: 'https://a.example' }], ...over,
  });
  return JSON.stringify({ payload, signature: by.signMessageSync(payload) });
};
const memoryStorage = () => {
  const m = new Map<string, string>();
  return { m, getItem: vi.fn((k: string) => (m.has(k) ? m.get(k)! : null)), setItem: vi.fn((k: string, v: string) => { m.set(k, v); }) };
};
/** A directory whose fetch answers from `answers` in turn (a string resolves, an Error rejects); the last one repeats. */
const dir = (answers: Array<string | Error>, opts: { storage?: any } = {}) => {
  let i = 0;
  const fetchText = vi.fn(async (_url: string) => {
    const a = answers[Math.min(i++, answers.length - 1)];
    if (a instanceof Error) throw a;
    return a;
  });
  const d = new RegionHostDirectory({ region: 'uk', url: URL_, signer: signer.address, fetchText, storage: opts.storage ?? null });
  return { d, fetchText };
};

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW_S * 1000); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('loading', () => {
  test('before any load: unavailable, NOT_LOADED, no hosts, and nothing fetched', () => {
    const { d, fetchText } = dir([file()]);
    expect(d.status()).toEqual({ region: 'uk', state: 'unavailable', reason: 'NOT_LOADED' });
    expect(d.current()).toBeUndefined();
    expect(fetchText).not.toHaveBeenCalled();
  });
  test('a signed list from the fixed URL: loaded, with its hosts and times', async () => {
    const { d, fetchText } = dir([file()]);
    const status = await d.load();
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(fetchText).toHaveBeenCalledWith(URL_);
    expect(status).toEqual({ region: 'uk', state: 'loaded', hosts: [{ address: A, apiOrigin: 'https://a.example' }], issuedAt: NOW_S - 100, expiresAt: NOW_S + 30 * DAY });
    expect(d.status()).toEqual(status);
    expect(d.current()).toEqual([{ address: A, apiOrigin: 'https://a.example' }]);
  });
  test('a fetch that fails: FETCH_FAILED with the cause; load never rejects', async () => {
    const { d } = dir([new Error('HTTP 404')]);
    await expect(d.load()).resolves.toEqual({ region: 'uk', state: 'unavailable', reason: 'FETCH_FAILED', detail: 'HTTP 404' });
    expect(d.current()).toBeUndefined();
  });
  test.each([
    ['another signer', () => file({}, stranger), /SIGNATURE/],
    ['another region', () => file({ region: 'eu' }), /REGION/],
    ['not a list at all', () => '<html>502</html>', /FILE/],
    ['too large', () => file() + ' '.repeat(REGION_HOST_LIST_MAX_CHARS), /TOO_LARGE/],
  ])('a file that does not verify (%s): INVALID, no hosts', async (_name, make, detail) => {
    const { d } = dir([make()]);
    const status: any = await d.load();
    expect(status).toMatchObject({ state: 'unavailable', reason: 'INVALID' });
    expect(status.detail).toMatch(detail);
    expect(d.current()).toBeUndefined();
  });
  test('no signer configured (an unbuilt copy of the SDK): every file is INVALID', async () => {
    const d = new RegionHostDirectory({ region: 'uk', url: URL_, signer: undefined, fetchText: async () => file(), storage: null });
    expect(await d.load()).toMatchObject({ state: 'unavailable', reason: 'INVALID', detail: expect.stringMatching(/SIGNER/) });
  });
  test('an empty signed list is loaded: the region is closed, not unavailable', async () => {
    const { d } = dir([file({ hosts: [] })]);
    expect(await d.load()).toMatchObject({ state: 'loaded', hosts: [] });
    expect(d.current()).toEqual([]);
  });
});

describe('expiry is the clock alone, read at each use', () => {
  test('usable until the second it expires, then EXPIRED with no fetch and no timer', async () => {
    const { d, fetchText } = dir([file({ expiresAt: NOW_S + 60 })]);
    await d.load();
    vi.setSystemTime((NOW_S + 60) * 1000 - 1);
    expect(d.current()).toHaveLength(1);
    vi.setSystemTime((NOW_S + 60) * 1000);
    expect(d.current()).toBeUndefined();
    expect(d.status()).toEqual({ region: 'uk', state: 'unavailable', reason: 'EXPIRED' });
    expect(fetchText).toHaveBeenCalledTimes(1);
  });
  test('a list already expired when fetched gives EXPIRED, not hosts', async () => {
    const { d } = dir([file({ issuedAt: NOW_S - 40 * DAY, expiresAt: NOW_S - 10 * DAY })]);
    expect(await d.load()).toEqual({ region: 'uk', state: 'unavailable', reason: 'EXPIRED' });
    expect(d.current()).toBeUndefined();
  });
});

describe('never back to an older list (H4)', () => {
  const older = () => file({ issuedAt: NOW_S - 500, hosts: [{ address: A, apiOrigin: 'https://a.example' }, { address: B, apiOrigin: 'https://b.example' }] });
  const newer = () => file({ issuedAt: NOW_S - 100, hosts: [{ address: A, apiOrigin: 'https://a.example' }] });   // B removed

  test('an older list served after a newer one is refused; the newer one stays', async () => {
    const { d } = dir([newer(), older()]);
    await d.refresh();
    const status = await d.refresh();
    expect(status).toMatchObject({ state: 'loaded', issuedAt: NOW_S - 100 });
    expect(d.current()!.map((h) => h.address)).toEqual([A]);
  });
  test('a newer list replaces the one held', async () => {
    const { d } = dir([older(), newer()]);
    await d.refresh();
    expect(d.current()).toHaveLength(2);
    await d.refresh();
    expect(d.current()!.map((h) => h.address)).toEqual([A]);
  });
  test('the same issue time with other contents: the one held stays', async () => {
    const { d } = dir([newer(), file({ issuedAt: NOW_S - 100, hosts: [{ address: B, apiOrigin: 'https://b.example' }] })]);
    await d.refresh();
    await d.refresh();
    expect(d.current()!.map((h) => h.address)).toEqual([A]);
  });
  test('a newer list that has itself expired ends the older one: EXPIRED, and the older one is never used again', async () => {
    const live = file({ issuedAt: NOW_S - 500 });
    const deadButNewer = file({ issuedAt: NOW_S - 200, expiresAt: NOW_S - 50 });
    const { d } = dir([live, deadButNewer, live]);
    await d.refresh();
    expect(d.current()).toHaveLength(1);
    expect(await d.refresh()).toEqual({ region: 'uk', state: 'unavailable', reason: 'EXPIRED' });
    expect(await d.refresh()).toEqual({ region: 'uk', state: 'unavailable', reason: 'EXPIRED' });   // the older one, offered again
    expect(d.current()).toBeUndefined();
  });
  test('the held list outlives a failed or invalid refresh, until its own expiry', async () => {
    const { d } = dir([file({ expiresAt: NOW_S + 600 }), new Error('network'), file({}, stranger)]);
    await d.refresh();
    expect(await d.refresh()).toMatchObject({ state: 'loaded' });
    expect(await d.refresh()).toMatchObject({ state: 'loaded' });
    vi.setSystemTime((NOW_S + 600) * 1000);
    expect(d.status()).toEqual({ region: 'uk', state: 'unavailable', reason: 'EXPIRED' });
  });
});

describe('a list dated in the future (review 2, H20)', () => {
  test('issued more than a day ahead of this device\'s clock: refused (INVALID), from the network or from storage', async () => {
    expect(REGION_HOST_LIST_MAX_AHEAD_S).toBe(86_400);
    const future = file({ issuedAt: NOW_S + 86_400 + 1, expiresAt: NOW_S + 86_400 + 1 + 30 * DAY });
    const { d } = dir([future]);
    expect(await d.load()).toMatchObject({ state: 'unavailable', reason: 'INVALID', detail: expect.stringMatching(/ISSUED_AHEAD/) });
    expect(d.current()).toBeUndefined();
    const storage = memoryStorage();
    storage.m.set(regionHostListStorageKey('uk'), future);
    const stored = dir([new Error('down')], { storage });
    expect(await stored.d.load()).toMatchObject({ state: 'unavailable', reason: 'FETCH_FAILED' });
  });
  test('exactly a day ahead is accepted (clocks differ)', async () => {
    const { d } = dir([file({ issuedAt: NOW_S + 86_400, expiresAt: NOW_S + 86_400 + 30 * DAY })]);
    expect(await d.load()).toMatchObject({ state: 'loaded' });
  });
  test('a far-future list never becomes the floor: a correctly dated list after it is accepted', async () => {
    const years = 5 * 365 * DAY;
    const { d } = dir([file({ issuedAt: NOW_S + years, expiresAt: NOW_S + years + 90 * DAY }), file({ issuedAt: NOW_S - 100 })]);
    await d.refresh();
    expect(d.current()).toBeUndefined();
    expect(await d.refresh()).toMatchObject({ state: 'loaded', issuedAt: NOW_S - 100 });
  });
  test('times written in milliseconds are refused', async () => {
    const { d } = dir([file({ issuedAt: NOW_S * 1000, expiresAt: NOW_S * 1000 + 30 * DAY })]);
    expect(await d.load()).toMatchObject({ state: 'unavailable', reason: 'INVALID' });
  });
});

describe('one fetch at a time; a sign-in soon after a good fetch reuses it (H7)', () => {
  test('concurrent loads and refreshes share one request', async () => {
    let release!: (text: string) => void;
    const fetchText = vi.fn(() => new Promise<string>((r) => { release = r; }));
    const d = new RegionHostDirectory({ region: 'uk', url: URL_, signer: signer.address, fetchText, storage: null });
    const all = [d.load(), d.refresh(), d.load()];
    release(file());
    const results = await Promise.all(all);
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r.state === 'loaded')).toBe(true);
  });
  test('load within the reuse window of a good fetch does not fetch; at the window it does; refresh always does', async () => {
    const { d, fetchText } = dir([file()]);
    await d.load();
    vi.setSystemTime(NOW_S * 1000 + REGION_HOST_LIST_REUSE_MS - 1);
    await d.load();
    expect(fetchText).toHaveBeenCalledTimes(1);
    await d.refresh();
    expect(fetchText).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW_S * 1000 + 2 * REGION_HOST_LIST_REUSE_MS);
    await d.load();
    expect(fetchText).toHaveBeenCalledTimes(3);
  });
  test('load after a failed fetch fetches again at once', async () => {
    const { d, fetchText } = dir([new Error('down'), file()]);
    await d.load();
    expect(await d.load()).toMatchObject({ state: 'loaded' });
    expect(fetchText).toHaveBeenCalledTimes(2);
  });
  test('a failed refresh does not make the next load reuse: the reuse window counts good fetches only', async () => {
    const { d, fetchText } = dir([file(), new Error('down'), file()]);
    await d.load();
    vi.setSystemTime(NOW_S * 1000 + REGION_HOST_LIST_REUSE_MS);
    await d.refresh();                       // fails; the held list is still valid
    await d.load();
    expect(fetchText).toHaveBeenCalledTimes(3);
  });
});

describe('the refresh timer runs only while an SDK is signed in (H7, H8)', () => {
  test('the constants are the owner\'s 15 minutes and the 5/15/30/60 s retries', () => {
    expect(REGION_HOST_LIST_REFRESH_MS).toBe(15 * 60_000);
    expect(REGION_HOST_LIST_RETRY_MS).toEqual([5_000, 15_000, 30_000, 60_000]);
    expect(REGION_HOST_LIST_REUSE_MS).toBe(60_000);
    expect(REGION_HOST_LIST_FETCH_TIMEOUT_MS).toBe(10_000);
  });
  test('no timer without a retain', async () => {
    const { d, fetchText } = dir([file()]);
    await d.load();
    await vi.advanceTimersByTimeAsync(3 * REGION_HOST_LIST_REFRESH_MS);
    expect(fetchText).toHaveBeenCalledTimes(1);
  });
  test('while a list is held: one fetch every 15 minutes', async () => {
    const { d, fetchText } = dir([file()]);
    await d.load();
    const release = d.retain();
    await vi.advanceTimersByTimeAsync(REGION_HOST_LIST_REFRESH_MS - 1);
    expect(fetchText).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchText).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * REGION_HOST_LIST_REFRESH_MS);
    expect(fetchText).toHaveBeenCalledTimes(4);
    release();
  });
  test('a held list is read again no later than its own expiry (review 10)', async () => {
    const soon = file({ issuedAt: NOW_S - 500, expiresAt: NOW_S + 60 });
    const next = file({ issuedAt: NOW_S - 10 });
    const { d, fetchText } = dir([soon, next]);
    await d.load();
    const release = d.retain();
    await vi.advanceTimersByTimeAsync(60_000 - 1);
    expect(fetchText).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchText).toHaveBeenCalledTimes(2);            // at the expiry, not 14 minutes later
    expect(d.status()).toMatchObject({ state: 'loaded', issuedAt: NOW_S - 10 });
    release();
  });
  test('a list about to expire is not fetched in a tight loop: never sooner than 1 s', async () => {
    const { d, fetchText } = dir([file({ expiresAt: NOW_S + 3600 })]);
    await d.load();
    vi.setSystemTime((NOW_S + 3600) * 1000 - 200);          // 200 ms of validity left when the timer is set
    const release = d.retain();
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchText).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchText).toHaveBeenCalledTimes(2);
    release();
  });
  test('a fetch outside the timer re-arms it: a shorter-lived list brought in by refresh() is read again at its expiry (review 2)', async () => {
    const { d, fetchText } = dir([file({ issuedAt: NOW_S - 500 }), file({ issuedAt: NOW_S - 100, expiresAt: NOW_S + 120 }), file({ issuedAt: NOW_S - 10 })]);
    await d.load();
    const release = d.retain();                              // timer set for 15 minutes
    await vi.advanceTimersByTimeAsync(60_000);
    await d.refresh();                                       // brings in a list with 60 s left
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000 - 1);
    expect(fetchText).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchText).toHaveBeenCalledTimes(3);
    release();
  });
  test('while none is held: retries after 5, 15, 30, 60, 60 s; back to 15 minutes once one loads', async () => {
    const down = new Error('down');
    const { d, fetchText } = dir([down, down, down, down, down, down, file()]);
    await d.load();                                         // 1: fails
    const release = d.retain();
    for (const [wait, calls] of [[5_000, 2], [15_000, 3], [30_000, 4], [60_000, 5], [60_000, 6]] as const) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(fetchText).toHaveBeenCalledTimes(calls - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchText).toHaveBeenCalledTimes(calls);
    }
    await vi.advanceTimersByTimeAsync(60_000);              // 7: loads
    expect(d.status().state).toBe('loaded');
    await vi.advanceTimersByTimeAsync(REGION_HOST_LIST_REFRESH_MS - 1);
    expect(fetchText).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchText).toHaveBeenCalledTimes(8);
    release();
  });
  test('after a list loads and is later lost, the retries start from 5 s again', async () => {
    const { d, fetchText } = dir([new Error('down'), new Error('down'), file({ expiresAt: NOW_S + 100 }), new Error('down')]);
    await d.load();
    const release = d.retain();
    await vi.advanceTimersByTimeAsync(5_000);               // 2: fails
    await vi.advanceTimersByTimeAsync(15_000);              // 3: loads, expires 100 s after NOW_S (80 s from here)
    expect(d.status().state).toBe('loaded');
    await vi.advanceTimersByTimeAsync(80_000 - 1);
    expect(fetchText).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);                    // 4: at the list's expiry; fails
    expect(fetchText).toHaveBeenCalledTimes(4);
    expect(d.status()).toMatchObject({ reason: 'EXPIRED' });
    await vi.advanceTimersByTimeAsync(5_000 - 1);
    expect(fetchText).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchText).toHaveBeenCalledTimes(5);
    release();
  });
  test('two retains, one timer; it stops with the last release, and a release counts once', async () => {
    const { d, fetchText } = dir([file()]);
    await d.load();
    const r1 = d.retain();
    const r2 = d.retain();
    await vi.advanceTimersByTimeAsync(REGION_HOST_LIST_REFRESH_MS);
    expect(fetchText).toHaveBeenCalledTimes(2);             // one timer, not two
    r1();
    r1();                                                   // a second call releases nothing more
    await vi.advanceTimersByTimeAsync(REGION_HOST_LIST_REFRESH_MS);
    expect(fetchText).toHaveBeenCalledTimes(3);             // r2 still holds it
    r2();
    await vi.advanceTimersByTimeAsync(3 * REGION_HOST_LIST_REFRESH_MS);
    expect(fetchText).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    expect(d.current()).toHaveLength(1);                    // the list is kept: it is not identity data
  });
  test('a retain during a fetch schedules after it, once', async () => {
    let release!: (text: string) => void;
    const fetchText = vi.fn(() => new Promise<string>((r) => { release = r; }));
    const d = new RegionHostDirectory({ region: 'uk', url: URL_, signer: signer.address, fetchText, storage: null });
    const loading = d.load();
    const done = d.retain();
    expect(vi.getTimerCount()).toBe(0);
    release(file());
    await loading;
    expect(vi.getTimerCount()).toBe(1);
    done();
  });
  test('the timer does not keep a Node process alive', async () => {
    const unref = vi.fn();
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms: any) => Object.assign(real(fn, ms) as any, { unref })) as any);
    const { d } = dir([file()]);
    await d.load();
    const release = d.retain();
    expect(unref).toHaveBeenCalledTimes(1);
    release();
  });
});

describe('the browser copy (H14): only verified text is stored, and a stored copy is verified like any other', () => {
  const key = regionHostListStorageKey('uk');
  test('the key names the region', () => {
    expect(key).toBe('fabstir-region-hosts:uk');
  });
  test('a verified fetch is stored as fetched; an invalid one is not', async () => {
    const storage = memoryStorage();
    const text = file();
    const { d } = dir([text, file({}, stranger)], { storage });
    await d.refresh();
    expect(storage.m.get(key)).toBe(text);
    storage.setItem.mockClear();
    await d.refresh();
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.m.get(key)).toBe(text);
  });
  test('an older or equal list is not written over the stored one', async () => {
    const storage = memoryStorage();
    const newer = file({ issuedAt: NOW_S - 100 });
    const { d } = dir([newer, file({ issuedAt: NOW_S - 500 }), newer], { storage });
    await d.refresh();
    storage.setItem.mockClear();
    await d.refresh();
    await d.refresh();
    expect(storage.setItem).not.toHaveBeenCalled();
  });
  test('two tabs, one storage: a newer list stored while this tab\'s fetch is in flight is not overwritten by an older answer (review 2)', async () => {
    const storage = memoryStorage();
    const both = [{ address: A, apiOrigin: 'https://a.example' }, { address: B, apiOrigin: 'https://b.example' }];
    const L0 = file({ issuedAt: NOW_S - 900, hosts: both });
    const L1 = file({ issuedAt: NOW_S - 500, hosts: both });
    const L2 = file({ issuedAt: NOW_S - 100, hosts: [{ address: A, apiOrigin: 'https://a.example' }] });
    let answer!: (text: string) => void;
    let first = true;
    const tabB = new RegionHostDirectory({ region: 'uk', url: URL_, signer: signer.address, storage,
      fetchText: () => (first ? (first = false, Promise.resolve(L0)) : new Promise<string>((r) => { answer = r; })) });
    await tabB.refresh();                                    // tab B holds L0
    const waiting = tabB.refresh();                          // …has read storage, and waits on the network
    await Promise.resolve();
    await dir([L2], { storage }).d.refresh();                // tab A stores L2 meanwhile
    answer(L1);                                              // tab B is answered with the replayed L1
    await waiting;
    expect(storage.m.get(key)).toBe(L2);
    expect(tabB.current()!.map((h) => h.address)).toEqual([A]);
  });
  test('with the list\'s server unreachable, a returning browser uses its stored list until it expires', async () => {
    const storage = memoryStorage();
    storage.m.set(key, file({ expiresAt: NOW_S + 600 }));
    const { d } = dir([new Error('down')], { storage });
    expect(await d.load()).toMatchObject({ state: 'loaded' });
    vi.setSystemTime((NOW_S + 600) * 1000);
    expect(d.status()).toEqual({ region: 'uk', state: 'unavailable', reason: 'EXPIRED' });
  });
  test('the stored list is the floor: an older list from the network is refused in a new page', async () => {
    const storage = memoryStorage();
    storage.m.set(key, file({ issuedAt: NOW_S - 100, hosts: [{ address: A, apiOrigin: 'https://a.example' }] }));
    const { d } = dir([file({ issuedAt: NOW_S - 500, hosts: [{ address: B, apiOrigin: 'https://b.example' }] })], { storage });
    await d.load();
    expect(d.current()!.map((h) => h.address)).toEqual([A]);
  });
  test('a stored copy that does not verify is ignored: tampered, another signer, or not a list', async () => {
    for (const planted of [file().replace('a.example', 'evil.example'), file({}, stranger), 'junk']) {
      const storage = memoryStorage();
      storage.m.set(key, planted);
      const { d } = dir([new Error('down')], { storage });
      expect(await d.load()).toMatchObject({ state: 'unavailable', reason: 'FETCH_FAILED' });
      expect(d.current()).toBeUndefined();
    }
  });
  test('the stored copy is read at every fetch, before it and again when the answer arrives; only its own key', async () => {
    const storage = memoryStorage();
    const { d } = dir([file()], { storage });
    await d.load();
    await d.refresh();
    expect(storage.getItem).toHaveBeenCalledTimes(4);
    expect(storage.getItem.mock.calls.every((c) => c[0] === key)).toBe(true);
    d.status(); d.current();
    expect(storage.getItem).toHaveBeenCalledTimes(4);      // never at a check
  });
  test('two tabs, one storage: a tab holding an old list does not write a replayed list over a newer stored one (review 1)', async () => {
    const storage = memoryStorage();
    const L0 = file({ issuedAt: NOW_S - 900, hosts: [{ address: A, apiOrigin: 'https://a.example' }, { address: B, apiOrigin: 'https://b.example' }] });
    const L1 = file({ issuedAt: NOW_S - 500, hosts: [{ address: A, apiOrigin: 'https://a.example' }, { address: B, apiOrigin: 'https://b.example' }] });
    const L2 = file({ issuedAt: NOW_S - 100, hosts: [{ address: A, apiOrigin: 'https://a.example' }] });   // the owner removed B
    const tabB = dir([L0, L1], { storage });
    await tabB.d.refresh();                                  // tab B holds L0
    const tabA = dir([L2], { storage });
    await tabA.d.refresh();                                  // tab A fetches L2 and stores it
    expect(storage.m.get(key)).toBe(L2);
    await tabB.d.refresh();                                  // the server replays L1 to tab B
    expect(storage.m.get(key)).toBe(L2);                     // the floor is not lowered
    expect(tabB.d.current()!.map((h) => h.address)).toEqual([A]);   // …and tab B has adopted L2 from the other tab
    const reloaded = dir([L1], { storage });                 // a new page, still served the replay
    await reloaded.d.load();
    expect(reloaded.d.current()!.map((h) => h.address)).toEqual([A]);
  });
  test('storage that throws (blocked, full) changes nothing: the fetched list rules', async () => {
    const storage = { getItem: vi.fn(() => { throw new Error('blocked'); }), setItem: vi.fn(() => { throw new Error('full'); }) };
    const { d } = dir([file()], { storage });
    expect(await d.load()).toMatchObject({ state: 'loaded' });
  });
  test('by default it is the page\'s localStorage when there is one, and nothing when there is none', async () => {
    const storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
    const d = new RegionHostDirectory({ region: 'uk', url: URL_, signer: signer.address, fetchText: async () => file() });
    await d.load();
    expect(storage.m.has(key)).toBe(true);
    // `storage: null` means nowhere, even with a localStorage on the page.
    const other = memoryStorage();
    vi.stubGlobal('localStorage', other);
    const nowhere = new RegionHostDirectory({ region: 'uk', url: URL_, signer: signer.address, fetchText: async () => file(), storage: null });
    await nowhere.load();
    expect(other.getItem).not.toHaveBeenCalled();
    expect(other.setItem).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    const none = new RegionHostDirectory({ region: 'uk', url: URL_, signer: signer.address, fetchText: async () => file() });
    expect(await none.load()).toMatchObject({ state: 'loaded' });
  });
});

describe('the request itself (H6)', () => {
  const withFetch = (impl: (...a: any[]) => any) => {
    const fetchMock = vi.fn(impl);
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, d: new RegionHostDirectory({ region: 'uk', url: URL_, signer: signer.address, storage: null }) };
  };
  test('a plain GET of the fixed URL: no store, no credentials, no redirects, no headers, no body', async () => {
    const { fetchMock, d } = withFetch(async () => ({ ok: true, status: 200, text: async () => file() }));
    expect(await d.load()).toMatchObject({ state: 'loaded' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(URL_);
    const { signal, ...rest } = init;
    expect(rest).toEqual({ method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error' });
    expect(signal).toBeInstanceOf(AbortSignal);
  });
  test('a body announced as larger than the limit is refused unread (INVALID, TOO_LARGE); one at the limit is read', async () => {
    const text = vi.fn(async () => file());
    const announced = (n: number) => ({ ok: true, status: 200, headers: { get: (h: string) => (h.toLowerCase() === 'content-length' ? String(n) : null) }, text });
    const over = withFetch(async () => announced(REGION_HOST_LIST_MAX_CHARS + 1));
    expect(await over.d.load()).toMatchObject({ state: 'unavailable', reason: 'INVALID', detail: expect.stringMatching(/TOO_LARGE/) });
    expect(text).not.toHaveBeenCalled();
    const at = withFetch(async () => announced(REGION_HOST_LIST_MAX_CHARS));
    expect(await at.d.load()).toMatchObject({ state: 'loaded' });
    expect(text).toHaveBeenCalledTimes(1);
  });
  test('a status that is not 2xx is a failed fetch; its body is never read', async () => {
    const text = vi.fn(async () => file());
    const { d } = withFetch(async () => ({ ok: false, status: 404, text }));
    expect(await d.load()).toEqual({ region: 'uk', state: 'unavailable', reason: 'FETCH_FAILED', detail: 'HTTP 404' });
    expect(text).not.toHaveBeenCalled();
  });
  test('headers that never come, or a body that never ends, fail after the bound', async () => {
    const hang = (signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    for (const impl of [
      (_u: string, init: any) => hang(init.signal),
      async (_u: string, init: any) => ({ ok: true, status: 200, text: () => hang(init.signal) }),
    ]) {
      const { d } = withFetch(impl);
      const loading = d.load();
      await vi.advanceTimersByTimeAsync(REGION_HOST_LIST_FETCH_TIMEOUT_MS - 1);
      let settled = false;
      void loading.then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await loading).toMatchObject({ state: 'unavailable', reason: 'FETCH_FAILED' });
    }
  });
});
