// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * The region host gate (1.39.27, plan R10). Invariant: in a regional session no request, socket or funding step goes
 * to a host unless its address is on the region's list AND the URL is at the origin listed for it; with an empty list,
 * nothing goes to any host. One synchronous predicate for every path — those that know an address, those that know only
 * a URL, and those that know both (an address alone cannot check the URL it is reached at).
 *
 * From 1.39.37 a region's list is the owner-signed one its directory holds, read afresh at every check: with no usable
 * list (none loaded, none verified, expired) every check refuses REGION_HOST_LIST_UNAVAILABLE. Nothing is built in.
 */

import { SDKError } from '../types';
import { storageRegionEntry, type BuiltStorageRegion, type RegionHost } from '../config/storage-regions';
import { RegionHostDirectory, type RegionHostListStatus } from './region-host-directory';

export type RegionHostRefusal = 'NO_HOSTS' | 'HOST_NOT_LISTED' | 'ENDPOINT_NOT_LISTED';

/** `scheme://host[:port]`, lowercase, ws → http and wss → https (one host serves its API and its socket there). */
export function hostOrigin(url: string): string | undefined {
  try {
    const u = new URL(url.trim());
    const scheme = ({ 'ws:': 'http:', 'wss:': 'https:' } as Record<string, string>)[u.protocol] ?? u.protocol;
    if (scheme !== 'http:' && scheme !== 'https:') return undefined;
    return `${scheme}//${u.host}`.toLowerCase();
  } catch {
    return undefined;
  }
}

export class RegionPolicy {
  /** `null`: unrestricted (Global). A list: explicit, for tests. `undefined`: the region's directory, or nothing at all. */
  private readonly fixed: readonly RegionHost[] | null | undefined;
  private readonly directory?: RegionHostDirectory;

  /** `hosts`: the region's signed-list directory; an explicit list is for tests only. Left out: Global is unrestricted,
   *  and a region has no list, so everything is refused. */
  constructor(readonly region: BuiltStorageRegion, hosts?: readonly RegionHost[] | null | RegionHostDirectory) {
    if (hosts instanceof RegionHostDirectory) this.directory = hosts;
    else this.fixed = hosts !== undefined ? hosts : storageRegionEntry(region).hosts === null ? null : undefined;
  }

  /** The list in force at this moment: `null` unrestricted, `undefined` none usable. */
  private list(): readonly RegionHost[] | null | undefined {
    return this.directory ? this.directory.current() : this.fixed;
  }

  /** A region other than 'global' (web search is refused there whatever the host list says). */
  get regional(): boolean {
    return this.region !== 'global';
  }

  /** Whether hosts are restricted at all ('global': no). */
  get restricted(): boolean {
    return this.directory !== undefined || this.fixed !== null;
  }

  /** Refuses when the region lists no host at all (`NO_HOSTS`) or holds no usable list — before even choosing one. */
  assertOpen(job: string): void {
    const hosts = this.list();
    if (hosts === undefined) throw this.unavailable({ job });
    if (hosts !== null && hosts.length === 0) this.assertHost({ job });
  }

  /** Refuses only when the region holds no usable list: for reads that filter by it (an empty list filters to none). */
  assertLoaded(job: string): void {
    if (this.list() === undefined) throw this.unavailable({ job });
  }

  /** The refusal when none of a job's candidates is on the list — or, with no usable list, that instead. */
  noneListed(job: string, why: string): SDKError {
    if (this.list() === undefined) return this.unavailable({ job });
    return new SDKError(`storageRegion '${this.region}': ${why}`, 'REGION_HOST_NOT_ALLOWED',
      { region: this.region, reason: 'HOST_NOT_LISTED', job, retryable: false });
  }

  /** `filter`, for a read whose answer is "which hosts": with no usable list it refuses instead of answering "none".
   *  One read of the list, so it cannot expire between the check and the filter. */
  filterLoaded<T extends { address: string; apiUrl?: string }>(job: string, candidates: readonly T[], transform?: (url: string) => string): T[] {
    const hosts = this.list();
    if (hosts === undefined) throw this.unavailable({ job });
    return candidates.filter((c) => RegionPolicy.refusal(hosts, { address: c.address, endpoint: c.apiUrl }, transform) === undefined);
  }

  /** The hosts of `candidates` this region allows (their own apiUrl at the listed origin when they carry one). */
  filter<T extends { address: string; apiUrl?: string }>(candidates: readonly T[], transform?: (url: string) => string): T[] {
    return candidates.filter((c) => this.allows({ address: c.address, endpoint: c.apiUrl }, transform));
  }

  /** Whether the region allows this host — `assertHost` without the refusal. */
  allows(target: { address?: string; endpoint?: string }, transform?: (url: string) => string): boolean {
    const hosts = this.list();   // read once: a list cannot expire between the check and its verdict
    return hosts !== undefined && RegionPolicy.refusal(hosts, target, transform) === undefined;
  }

  /**
   * Refuses (`REGION_HOST_NOT_ALLOWED`) unless the host is allowed. `address` and `endpoint` are each checked when given:
   * the address must be listed, and the endpoint's origin must be the listed origin of that address (of any listed host
   * when only a URL is known). `transform`: the SDK's endpoint transform — its output for a listed origin is accepted too.
   */
  assertHost(target: { address?: string; endpoint?: string; job: string }, transform?: (url: string) => string): void {
    const hosts = this.list();
    if (hosts === undefined) throw this.unavailable(target);
    const refused = RegionPolicy.refusal(hosts, target, transform);
    if (!refused) return;
    const { address, endpoint, job } = target;
    throw new SDKError(`storageRegion '${this.region}': ${refused.why} — no ${job} request sent`, 'REGION_HOST_NOT_ALLOWED',
      { region: this.region, reason: refused.reason, host: address, endpoint, job, retryable: false });
  }

  /** `REGION_HOST_LIST_UNAVAILABLE`: no usable signed list, so nothing goes to any host. Retryable: the list is fetched
   *  again on its own, and the same call can then succeed. */
  private unavailable(target: { address?: string; endpoint?: string; job: string }): SDKError {
    const status: RegionHostListStatus = this.directory?.status() ?? { region: this.region, state: 'unavailable', reason: 'NOT_LOADED' };
    const { reason, detail } = status as Extract<RegionHostListStatus, { state: 'unavailable' }>;
    const { address, endpoint, job } = target;
    return new SDKError(
      `storageRegion '${this.region}': the region's signed host list is not available (${reason}${detail ? `: ${detail}` : ''}) — no ${job} request sent`,
      'REGION_HOST_LIST_UNAVAILABLE',
      { region: this.region, reason, ...(detail === undefined ? {} : { detail }), host: address, endpoint, job, retryable: true });
  }

  /** Why `hosts` refuses the host, or undefined when it is allowed (`null`, unrestricted: always allowed). */
  private static refusal(hosts: readonly RegionHost[] | null, target: { address?: string; endpoint?: string }, transform?: (url: string) => string): { reason: RegionHostRefusal; why: string } | undefined {
    if (hosts === null) return undefined;
    const { address, endpoint } = target;
    if (hosts.length === 0) return { reason: 'NO_HOSTS', why: 'no host is listed for this region, so every job is refused' };
    if (address === undefined && endpoint === undefined) return { reason: 'HOST_NOT_LISTED', why: 'no host named' };
    const listed = address !== undefined ? hosts.filter((h) => h.address.toLowerCase() === String(address).toLowerCase()) : hosts;
    if (listed.length === 0) return { reason: 'HOST_NOT_LISTED', why: `host ${address} is not on this region's host list` };
    if (endpoint === undefined) return undefined;
    const origin = hostOrigin(endpoint);
    const allowed = listed.flatMap((h) => [hostOrigin(h.apiOrigin), transform ? hostOrigin(transform(h.apiOrigin)) : undefined]);
    if (origin && allowed.includes(origin)) return undefined;
    return { reason: 'ENDPOINT_NOT_LISTED', why: `${endpoint} is not a listed origin${address ? ` for host ${address}` : ''}` };
  }
}

/** The storage region's two refusals: a host not on the list, and no usable list (1.39.37). Relayed alike, each as itself. */
export const REGION_GATE_CODES: ReadonlySet<string> = new Set(['REGION_HOST_NOT_ALLOWED', 'REGION_HOST_LIST_UNAVAILABLE']);

/** The SDK's host-gate refusals, relayed by the job managers as their own error types with the code unchanged. */
export const HOST_GATE_CODES: ReadonlySet<string> = new Set(['CONFIDENTIAL_HOST_NOT_ALLOWED', ...REGION_GATE_CODES]);

/** Web search sends prompt text to a provider outside any region: refused in a regional session (plan R12). */
export function webSearchRefusedInRegion(region: string, where: string): SDKError {
  return new SDKError(`storageRegion '${region}': web search is refused in a regional session (${where})`, 'WEB_SEARCH_REFUSED_IN_REGION',
    { region, retryable: false });
}
