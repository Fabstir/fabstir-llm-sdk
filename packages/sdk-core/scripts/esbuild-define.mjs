// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * esbuild, with the build-time constants every SDK bundle needs (1.39.37, plan H5). The UK host list's signing address
 * is never written in source: it comes from REGION_HOST_LIST_SIGNER_UK in the environment, or in the repository's
 * .env.test when that file is there. No value, or one that is not a checksummed address, and there is no build — never
 * a bundle whose UK region has no signer. Usage: node scripts/esbuild-define.mjs <esbuild arguments>
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getAddress } from 'ethers';

const NAME = 'REGION_HOST_LIST_SIGNER_UK';
const TOKEN = '__REGION_HOST_LIST_SIGNER_UK__';

/** KEY=value lines, as tests/setup-polyfills.ts reads them (comments skipped, one pair of quotes removed). */
export function parseEnvFile(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const at = trimmed.indexOf('=');
    out[trimmed.slice(0, at).trim()] = trimmed.slice(at + 1).trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

/** The `--define` arguments, from the environment and (when given) the .env.test text. Throws when there is no usable address. */
export function regionSignerDefines(env, envFileText) {
  const fromEnv = env[NAME] || undefined;
  const fromFile = (envFileText === undefined ? {} : parseEnvFile(envFileText))[NAME] || undefined;
  if (fromEnv && fromFile && fromEnv !== fromFile) {
    throw new Error(`${NAME} differs between the environment (${fromEnv}) and .env.test (${fromFile}); refusing to choose`);
  }
  const value = fromEnv ?? fromFile;
  if (!value) throw new Error(`${NAME} is not set (environment or .env.test): the SDK is not built without the UK host list's signing address`);
  let checksummed;
  try {
    checksummed = getAddress(value);
  } catch {
    checksummed = undefined;
  }
  if (checksummed !== value) throw new Error(`${NAME} must be a checksummed address, got ${value}`);
  return [`--define:${TOKEN}=${JSON.stringify(value)}`];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const envFile = join(dirname(fileURLToPath(import.meta.url)), '../../../.env.test');
  let defines;
  try {
    defines = regionSignerDefines(process.env, existsSync(envFile) ? readFileSync(envFile, 'utf8') : undefined);
  } catch (error) {
    console.error(`Build refused: ${error.message}`);
    process.exit(1);
  }
  const run = spawnSync('esbuild', [...process.argv.slice(2), ...defines], { stdio: 'inherit', shell: process.platform === 'win32' });
  if (run.error) console.error(`Build refused: esbuild did not start: ${run.error.message}`);
  process.exit(run.status ?? 1);
}
