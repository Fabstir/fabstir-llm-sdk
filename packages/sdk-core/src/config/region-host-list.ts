// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * The owner-signed region host list (1.39.37). The file is `{ payload, signature }`: `payload` is JSON text, and
 * `signature` is an EIP-191 personal_sign over that text exactly as it arrives. The signature is checked first, against
 * the signer the region table names; only then is the payload parsed. Nothing is re-serialised, so there is no canonical
 * form to disagree about. Validation is all or nothing: a file that is wrong anywhere yields no host.
 *
 * Expiry is not judged here: it is the holder's check, at each use (utils/region-host-directory.ts). The one use of a
 * clock is optional (`expect.now`): a list dated ahead of it is refused.
 * Plan: docs/development/IMPLEMENTATION-SIGNED-HOST-LIST.md (H2–H4).
 */

import { verifyMessage, getAddress } from 'ethers';
import type { RegionHost } from './storage-regions';

export const REGION_HOST_LIST_TYPE = 'fabstir-region-hosts';
export const REGION_HOST_LIST_VERSION = 1;
/** The longest a list may be valid for: a signing slip cannot make one that outlives this. */
export const REGION_HOST_LIST_MAX_LIFETIME_S = 90 * 24 * 60 * 60;
export const REGION_HOST_LIST_MAX_HOSTS = 64;
/** With a clock given, a list issued further ahead of it than this is refused: a signing slip (a clock set ahead, times
 *  in milliseconds) must not put a list in force that outlives the lifetime cap and outranks every correct one after it. */
export const REGION_HOST_LIST_MAX_AHEAD_S = 86_400;
/** The longest file text accepted (a host is about 110 characters). */
export const REGION_HOST_LIST_MAX_CHARS = 64 * 1024;

/** A verified list: the hosts a region's jobs may go to, from `issuedAt` until `expiresAt` (unix seconds). */
export interface RegionHostList {
  readonly region: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly hosts: readonly RegionHost[];
}

export type RegionHostListFault =
  | 'TOO_LARGE' | 'FILE' | 'SIGNER' | 'SIGNATURE' | 'PAYLOAD' | 'TYPE' | 'REGION' | 'TIMES' | 'LIFETIME'
  | 'HOSTS' | 'HOST' | 'HOST_ADDRESS' | 'HOST_ORIGIN'
  | 'ISSUED_AHEAD';

export class RegionHostListError extends Error {
  constructor(readonly fault: RegionHostListFault, detail: string) {
    super(`Region host list refused (${fault}): ${detail}`);
    this.name = 'RegionHostListError';
  }
}

const refuse = (fault: RegionHostListFault, detail: string): never => {
  throw new RegionHostListError(fault, detail);
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const hasExactly = (o: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const parseJson = (text: string, fault: RegionHostListFault): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return refuse(fault, 'not JSON');
  }
};
const isTime = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

function checkedHost(h: unknown, i: number): RegionHost {
  if (!isObject(h) || !hasExactly(h, ['address', 'apiOrigin']) || typeof h.address !== 'string' || typeof h.apiOrigin !== 'string') {
    return refuse('HOST', `hosts[${i}] must be exactly { address, apiOrigin }, both strings`);
  }
  let checksummed: string | undefined;
  try {
    checksummed = getAddress(h.address);
  } catch {
    checksummed = undefined;
  }
  if (checksummed !== h.address) refuse('HOST_ADDRESS', `hosts[${i}].address must be a checksummed address`);
  let origin: URL | undefined;
  try {
    origin = new URL(h.apiOrigin);
  } catch {
    origin = undefined;
  }
  if (!origin || origin.protocol !== 'https:' || origin.origin !== h.apiOrigin) {
    refuse('HOST_ORIGIN', `hosts[${i}].apiOrigin must be an https origin with no path, as URL.origin writes it`);
  }
  return Object.freeze({ address: h.address, apiOrigin: h.apiOrigin });
}

/**
 * The list in `fileText`, if it carries `expect.signer`'s signature and is a well-formed list for `expect.region`.
 * Throws `RegionHostListError` otherwise; never returns part of a list.
 */
export function parseSignedRegionHosts(fileText: string, expect: { region: string; signer: string | undefined; now?: number }): RegionHostList {
  if (typeof fileText !== 'string' || fileText.length > REGION_HOST_LIST_MAX_CHARS) {
    return refuse('TOO_LARGE', `the file must be text of at most ${REGION_HOST_LIST_MAX_CHARS} characters`);
  }
  const file = parseJson(fileText, 'FILE');
  if (!isObject(file) || !hasExactly(file, ['payload', 'signature']) || typeof file.payload !== 'string' || typeof file.signature !== 'string') {
    return refuse('FILE', 'the file must be exactly { payload, signature }, both strings');
  }
  let wanted: string;
  try {
    wanted = getAddress(expect.signer as string);
  } catch {
    return refuse('SIGNER', `no signing address is configured for region '${expect.region}'`);
  }
  let signedBy: string;
  try {
    signedBy = verifyMessage(file.payload, file.signature);
  } catch {
    return refuse('SIGNATURE', 'the signature is malformed');
  }
  if (signedBy !== wanted) return refuse('SIGNATURE', `signed by ${signedBy}, not this region's signer`);

  const body = parseJson(file.payload, 'PAYLOAD');
  if (!isObject(body) || !hasExactly(body, ['type', 'version', 'region', 'issuedAt', 'expiresAt', 'hosts'])) {
    return refuse('PAYLOAD', 'the payload must be exactly { type, version, region, issuedAt, expiresAt, hosts }');
  }
  if (body.type !== REGION_HOST_LIST_TYPE || body.version !== REGION_HOST_LIST_VERSION) {
    return refuse('TYPE', `type must be '${REGION_HOST_LIST_TYPE}' and version ${REGION_HOST_LIST_VERSION}`);
  }
  if (body.region !== expect.region) return refuse('REGION', `the list is for region '${String(body.region)}', not '${expect.region}'`);
  const { issuedAt, expiresAt, hosts } = body;
  if (!isTime(issuedAt) || !isTime(expiresAt) || issuedAt >= expiresAt) {
    return refuse('TIMES', 'issuedAt and expiresAt must be unix seconds, issuedAt before expiresAt');
  }
  if (expiresAt - issuedAt > REGION_HOST_LIST_MAX_LIFETIME_S) {
    return refuse('LIFETIME', `a list may be valid for at most ${REGION_HOST_LIST_MAX_LIFETIME_S / 86_400} days`);
  }
  if (expect.now !== undefined && issuedAt > expect.now + REGION_HOST_LIST_MAX_AHEAD_S) {
    return refuse('ISSUED_AHEAD', `issued at ${issuedAt}, more than a day ahead of the clock (${Math.floor(expect.now)})`);
  }
  if (!Array.isArray(hosts) || hosts.length > REGION_HOST_LIST_MAX_HOSTS) {
    return refuse('HOSTS', `hosts must be an array of at most ${REGION_HOST_LIST_MAX_HOSTS}`);
  }
  return Object.freeze({ region: expect.region, issuedAt, expiresAt, hosts: Object.freeze(hosts.map(checkedHost)) });
}
