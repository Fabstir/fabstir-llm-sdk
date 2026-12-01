// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * prepack: refuse to pack a tarball whose bundles do not carry the UK host list's signing address (1.39.37, plan H5).
 * Every bundle in dist that holds the region table must have the build-time constant replaced by the address in
 * REGION_HOST_LIST_SIGNER_UK — a bundle built another way would ship a UK region that can verify no list.
 * Usage: node scripts/check-region-signer.mjs
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { regionSignerDefines } from './esbuild-define.mjs';

const TOKEN = '__REGION_HOST_LIST_SIGNER_UK__';
const TABLE_MARK = 'region-hosts/uk.json';
const MAIN = ['dist/index.mjs', 'dist/index.js'];

/** What is wrong with `bundles` (path → text) for `signer`; empty when nothing is. */
export function bundleFaults(bundles, signer) {
  const faults = [];
  for (const path of MAIN) {
    if (!(path in bundles)) faults.push(`${path}: missing`);
    else if (!bundles[path].includes(TABLE_MARK)) faults.push(`${path}: the region table is not in it`);
  }
  for (const [path, text] of Object.entries(bundles)) {
    if (!text.includes(TABLE_MARK)) continue;
    if (text.includes(TOKEN)) faults.push(`${path}: the build-time constant ${TOKEN} was left in (built without scripts/esbuild-define.mjs)`);
    else if (!text.includes(`"${signer}"`)) faults.push(`${path}: the signing address in it is not ${signer}`);
  }
  return faults;
}

const scripts = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? scripts(join(dir, e.name)) : /\.m?js$/.test(e.name) ? [join(dir, e.name)] : []);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const envFile = join(root, '../../.env.test');
  let faults;
  try {
    const [define] = regionSignerDefines(process.env, existsSync(envFile) ? readFileSync(envFile, 'utf8') : undefined);
    const signer = JSON.parse(define.slice(define.indexOf('=') + 1));
    const dist = join(root, 'dist');
    const files = existsSync(dist) ? scripts(dist) : [];
    faults = bundleFaults(Object.fromEntries(files.map((f) => [f.slice(root.length + 1), readFileSync(f, 'utf8')])), signer);
  } catch (error) {
    faults = [error.message];
  }
  if (faults.length) {
    console.error(`Refusing to pack: the UK host list's signing address is not in the bundles:\n  ${faults.join('\n  ')}`);
    process.exit(1);
  }
}
