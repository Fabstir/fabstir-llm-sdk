// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * The holder of a region's owner-signed host list (1.39.37). One per region per process: it fetches the file from the
 * URL the region table names, verifies it (config/region-host-list.ts) and keeps the newest list it has seen.
 *
 * Invariant: `current()` returns hosts only from a list that carries the owner's signature, names this region, has not
 * expired at the moment of the call, and is not older than any list seen before. Otherwise it returns undefined, and
 * the region's gate refuses every host. There is no built-in list, and nothing is ever used in place of a signed one.
 * Plan: docs/development/IMPLEMENTATION-SIGNED-HOST-LIST.md (H4, H6–H8, H14).
 */

import { parseSignedRegionHosts, RegionHostListError, REGION_HOST_LIST_MAX_CHARS, type RegionHostList } from '../config/region-host-list';
import { storageRegionEntry, type BuiltStorageRegion, type RegionHost } from '../config/storage-regions';
import { fetchWithTimeout } from './with-timeout';

/** How often a held list is read again while an SDK is signed in (owner, 2026-11-29). */
export const REGION_HOST_LIST_REFRESH_MS = 15 * 60_000;
/** While no usable list is held: the waits before each retry; the last one repeats. */
export const REGION_HOST_LIST_RETRY_MS: readonly number[] = Object.freeze([5_000, 15_000, 30_000, 60_000]);
/** A sign-in this soon after a good fetch uses its result (one SDK per job, as the orchestrator makes them). */
export const REGION_HOST_LIST_REUSE_MS = 60_000;
export const REGION_HOST_LIST_FETCH_TIMEOUT_MS = 10_000;

export type RegionHostListUnavailable = 'NOT_LOADED' | 'FETCH_FAILED' | 'INVALID' | 'EXPIRED';
export type RegionHostListStatus =
  | { readonly region: string; readonly state: 'unrestricted' }
  | { readonly region: string; readonly state: 'loaded'; readonly hosts: readonly RegionHost[]; readonly issuedAt: number; readonly expiresAt: number }
  | { readonly region: string; readonly state: 'unavailable'; readonly reason: RegionHostListUnavailable; readonly detail?: string };

type ListStorage = Pick<Storage, 'getItem' | 'setItem'>;

export interface RegionHostDirectoryOptions {
  region: string;
  url: string;
  signer: string | undefined;
  /** The file's text from `url`. Default: the bounded request below. */
  fetchText?: (url: string) => Promise<string>;
  /** Where the last verified file is kept. Default: the page's localStorage when there is one; `null`: nowhere. */
  storage?: ListStorage | null;
}

export const regionHostListStorageKey = (region: string): string => `fabstir-region-hosts:${region}`;

/** A plain GET that sends nothing of the user's and follows no redirect; headers and body both under one bound. A body
 *  announced as larger than a list may be is refused unread (one that does not say is bounded by the time, then by the
 *  verifier). */
const requestText = (url: string): Promise<string> =>
  fetchWithTimeout(url, { method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error' }, REGION_HOST_LIST_FETCH_TIMEOUT_MS,
    async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (Number(response.headers?.get('content-length')) > REGION_HOST_LIST_MAX_CHARS) {
        throw new RegionHostListError('TOO_LARGE', `the response announces more than ${REGION_HOST_LIST_MAX_CHARS} bytes`);
      }
      return response.text();
    });

export class RegionHostDirectory {
  readonly region: string;
  /** The newest verified list seen. It may have expired: it is still the floor no older list gets under. */
  private held?: RegionHostList;
  private fault?: { reason: 'FETCH_FAILED' | 'INVALID'; detail: string };
  private fetchedAt?: number;
  private inFlight?: Promise<void>;
  private retained = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private retries = 0;

  constructor(private readonly options: RegionHostDirectoryOptions) {
    this.region = options.region;
  }

  /** The hosts of the list in force at this moment, or undefined when there is none. */
  current(): readonly RegionHost[] | undefined {
    return this.held && Date.now() < this.held.expiresAt * 1000 ? this.held.hosts : undefined;
  }

  status(): RegionHostListStatus {
    const { region, held } = this;
    if (held && this.current()) return { region, state: 'loaded', hosts: held.hosts, issuedAt: held.issuedAt, expiresAt: held.expiresAt };
    if (held) return { region, state: 'unavailable', reason: 'EXPIRED' };
    if (this.fault) return { region, state: 'unavailable', ...this.fault };
    return { region, state: 'unavailable', reason: 'NOT_LOADED' };
  }

  /** For a sign-in: the list, fetched unless a good fetch just happened. Never rejects. */
  load(): Promise<RegionHostListStatus> {
    const fresh = this.fetchedAt !== undefined && Date.now() - this.fetchedAt < REGION_HOST_LIST_REUSE_MS;
    return fresh && this.current() ? Promise.resolve(this.status()) : this.refresh();
  }

  /** Fetch now (one request at a time, shared by concurrent callers). Never rejects. */
  refresh(): Promise<RegionHostListStatus> {
    this.inFlight ??= this.fetchOnce().finally(() => {
      this.inFlight = undefined;
      // Every fetch re-arms the timer from what is held now: a shorter-lived list is read again by its own expiry.
      clearTimeout(this.timer);
      this.timer = undefined;
      this.schedule();
    });
    return this.inFlight.then(() => this.status());
  }

  /** Keep the list fresh until the returned release is called: one timer, however many holders. */
  retain(): () => void {
    this.retained++;
    this.schedule();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.retained > 0) return;
      clearTimeout(this.timer);
      this.timer = undefined;
    };
  }

  /** One fetch and its verdict. Total: whatever goes wrong becomes the fault on record, never a rejection — a sign-in
   *  and the timer both wait on this. A file the verifier refuses is INVALID; anything else is FETCH_FAILED. */
  private async fetchOnce(): Promise<void> {
    this.readStored();
    try {
      const text = await (this.options.fetchText ?? requestText)(this.options.url);
      this.readStored();   // again: another tab may have stored a newer list while this fetch was in flight
      if (this.offer(text)) this.store(text);
      this.fetchedAt = Date.now();
    } catch (error: any) {
      this.fault = { reason: error instanceof RegionHostListError ? 'INVALID' : 'FETCH_FAILED', detail: String(error?.message ?? error) };
    }
  }

  /** Verify `text` and take it if it is newer than the list held. Throws when it does not verify. */
  private offer(text: string): boolean {
    // The device's clock is given, so a list dated more than a day ahead of it is refused (ISSUED_AHEAD).
    const list = parseSignedRegionHosts(text, { region: this.region, signer: this.options.signer, now: Date.now() / 1000 });
    if (this.held && list.issuedAt <= this.held.issuedAt) return false;   // older, or the same issue: the one held stays
    this.held = list;
    return true;
  }

  private get storage(): ListStorage | undefined {
    if (this.options.storage !== undefined) return this.options.storage ?? undefined;
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  }

  /** The browser's copy, at every fetch: verified exactly as a fetched file is, and ignored when it does not verify or
   *  cannot be read. Another tab may have stored a newer list since the last look; taking it first means this one never
   *  accepts, or writes back, a list older than the newest any tab has seen. */
  private readStored(): void {
    try {
      const text = this.storage?.getItem(regionHostListStorageKey(this.region));
      if (typeof text === 'string') this.offer(text);
    } catch {
      // No usable copy. The fetch decides.
    }
  }

  private store(text: string): void {
    try {
      this.storage?.setItem(regionHostListStorageKey(this.region), text);
    } catch {
      // Storage blocked or full: the list is held in memory all the same.
    }
  }

  /** At most one timer, none while a fetch is in flight (its end schedules the next), none with no holder. */
  private schedule(): void {
    if (this.retained === 0 || this.timer !== undefined || this.inFlight) return;
    const usable = this.current() !== undefined;
    // A held list is read again at the refresh interval, and no later than its own expiry (never sooner than 1 s).
    const wait = usable
      ? Math.min(REGION_HOST_LIST_REFRESH_MS, Math.max(1_000, this.held!.expiresAt * 1000 - Date.now()))
      : REGION_HOST_LIST_RETRY_MS[Math.min(this.retries, REGION_HOST_LIST_RETRY_MS.length - 1)];
    this.retries = usable ? 0 : this.retries + 1;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, wait);
    (this.timer as { unref?: () => void }).unref?.();   // a pending refresh must not keep a Node process alive
  }
}

const shared = new Map<string, RegionHostDirectory>();

/** The one directory of a region in this process; undefined for a region with no signed list (Global: unrestricted). */
export function regionHostDirectory(region: BuiltStorageRegion): RegionHostDirectory | undefined {
  const source = storageRegionEntry(region).hostList;
  if (!source) return undefined;
  let directory = shared.get(region);
  if (!directory) shared.set(region, directory = new RegionHostDirectory({ region, url: source.url, signer: source.signer }));
  return directory;
}

/** Tests only: put `directory` in a region's place, or (undefined) start that region afresh. */
export function replaceRegionHostDirectory(region: string, directory: RegionHostDirectory | undefined): void {
  if (directory) shared.set(region, directory);
  else shared.delete(region);
}
