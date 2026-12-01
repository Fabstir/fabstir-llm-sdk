// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Storage regions (1.39.27). A client who chooses a region other than 'global' has all of its storage on that region's
 * S5 portal and all of its jobs on that region's hosts, with no fallback to another region, ever. Regional portals do
 * not peer with the Global one or with each other, so a file stored in a region can only be fetched there.
 *
 * The portals and peers are SDK configuration, versioned with the release. A region's host list is not (1.39.37): the
 * table names where the owner-signed list is fetched and whose signature it must carry (config/region-host-list.ts).
 * Plans: docs/development/IMPLEMENTATION-STORAGE-REGION.md (R1, R10), IMPLEMENTATION-SIGNED-HOST-LIST.md (H5).
 */

import { SDKError } from '../types';

export type StorageRegion = 'global' | 'uk' | 'eu';
/** The regions that exist in this release. */
export type BuiltStorageRegion = 'global' | 'uk';

/** One host trusted with a region's jobs: its address and the API origin (scheme://host[:port]) it is reached at. */
export interface RegionHost {
  readonly address: string;
  readonly apiOrigin: string;
}

/** Where a region's owner-signed host list is fetched, and the address whose signature it must carry. */
export interface RegionHostListSource {
  readonly url: string;
  /** Set when the SDK is built (never written in source); undefined in an unbuilt copy, where no list can verify. */
  readonly signer: string | undefined;
}

/** The UK list's signing address: a build-time constant (scripts/esbuild-define.mjs, from REGION_HOST_LIST_SIGNER_UK). */
declare const __REGION_HOST_LIST_SIGNER_UK__: string | undefined;
const UK_HOST_LIST_SIGNER = typeof __REGION_HOST_LIST_SIGNER_UK__ === 'string' ? __REGION_HOST_LIST_SIGNER_UK__ : undefined;

export interface StorageRegionEntry {
  /** The region's S5 portal (HTTP API: registration, uploads). */
  readonly portalUrl: string;
  /** The portal's host name, as signed into the registration challenge. */
  readonly portalHost: string;
  /** The region's one S5 peer (`initialPeers`). */
  readonly peer: string;
  /** Global only: `null`, hosts unrestricted, as before. A region has `hostList` instead; no host is built in. */
  readonly hosts?: null;
  /** A region's signed host list (1.39.37). Global has none. */
  readonly hostList?: RegionHostListSource;
}

const entry = (e: StorageRegionEntry): StorageRegionEntry =>
  Object.freeze({ ...e, ...(e.hostList ? { hostList: Object.freeze({ ...e.hostList }) } : {}) });

export const STORAGE_REGIONS: Readonly<Record<BuiltStorageRegion, StorageRegionEntry>> = Object.freeze({
  global: entry({
    portalUrl: 'https://s5.platformlessai.ai',
    portalHost: 's5.platformlessai.ai',
    peer: 'wss://z2DcjTLqfj6PTMsDbFfgtuHtYmrKeibFTkvqY8QZeyR3YmE@s5.platformlessai.ai/s5/p2p',
    hosts: null,
  }),
  uk: entry({
    portalUrl: 'https://s5-uk.platformlessai.ai',
    portalHost: 's5-uk.platformlessai.ai',
    peer: 'wss://z2DXG8VjbxzY23kt6nJuYPriFEjQKHXJSpnWGSc7SPCgwvc@s5-uk.platformlessai.ai/s5/p2p',
    // No host is built in (1.39.37): the UK list is the owner-signed file at this URL, verified against this signer.
    // Served by the region's own portal (1.39.38), so a UK session contacts no origin but its portal and the chain.
    hostList: { url: 'https://s5-uk.platformlessai.ai/region-hosts/uk.json', signer: UK_HOST_LIST_SIGNER },
  }),
});

/** Regions that are named but not built: chosen, they are refused at construction. */
const UNBUILT: readonly string[] = ['eu'];

/** The region a configuration names: default 'global'; an unbuilt one is STORAGE_REGION_UNAVAILABLE; anything else
 *  STORAGE_REGION_INVALID. Never a fallback: a wrong value is an error, not Global. */
export function resolveStorageRegion(value: unknown): BuiltStorageRegion {
  if (value === undefined) return 'global';
  if (typeof value === 'string' && UNBUILT.includes(value)) {
    throw new SDKError(`Storage region '${value}' is not available in this release`, 'STORAGE_REGION_UNAVAILABLE', { region: value, retryable: false });
  }
  if (typeof value !== 'string' || !Object.prototype.hasOwnProperty.call(STORAGE_REGIONS, value)) {
    throw new SDKError(`storageRegion must be one of ${Object.keys(STORAGE_REGIONS).join(', ')}; got ${String(value)}`, 'STORAGE_REGION_INVALID', { region: value, retryable: false });
  }
  return value as BuiltStorageRegion;
}

/** The table entry of a built region. */
export function storageRegionEntry(region: BuiltStorageRegion): StorageRegionEntry {
  return STORAGE_REGIONS[region];
}

/** A regional seed is never handed back or replaced by a legacy seed path (owner §0 S5): fed in again as seedPhrase it
 *  would derive a third identity, and the user's files would appear lost. */
export function regionalSeedSealed(region: string): SDKError {
  return new SDKError(`storageRegion '${region}': the S5 seed is not handed out or replaced in a regional session; supply the base seed as s5Config.seedPhrase`,
    'STORAGE_REGION_SEED_SEALED', { region, retryable: false });
}

/** The configuration refusals a sign-in can raise in a region: they reach `authenticate()`'s caller with their own code. */
export const STORAGE_REGION_REFUSALS: ReadonlySet<string> = new Set([
  'STORAGE_REGION_INVALID', 'STORAGE_REGION_UNAVAILABLE', 'STORAGE_REGION_CONFIG_REFUSED',
  'STORAGE_REGION_SEED_REQUIRED', 'STORAGE_REGION_SEED_REFUSED', 'STORAGE_REGION_SEED_SEALED',
  'STORAGE_REGION_REGISTRATION_REFUSED',   // 1.39.28: the backend's replies did not echo the region
]);
