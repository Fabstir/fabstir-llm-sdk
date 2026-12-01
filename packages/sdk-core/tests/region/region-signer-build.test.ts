// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1.39.37, plan H5 (owner O1): the UK host list's signing address is never written in source. The build takes it from
 * REGION_HOST_LIST_SIGNER_UK (the environment, or .env.test) and refuses to build without it; prepack refuses a bundle
 * that does not carry it. Addresses here are derived, never literal.
 */
import { describe, test, expect } from 'vitest';
import { Wallet, id, getAddress } from 'ethers';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-ignore — plain .mjs build scripts
import { regionSignerDefines, parseEnvFile } from '../../scripts/esbuild-define.mjs';
// @ts-ignore
import { bundleFaults } from '../../scripts/check-region-signer.mjs';
import { STORAGE_REGIONS } from '../../src/config/storage-regions';

const ADDR = new Wallet(id('fabstir-test-region-signer')).address;
const OTHER = new Wallet(id('fabstir-test-other-signer')).address;
const NAME = 'REGION_HOST_LIST_SIGNER_UK';
const TOKEN = '__REGION_HOST_LIST_SIGNER_UK__';

describe('the build wrapper: the address comes from the environment or .env.test, or there is no build', () => {
  test('from the environment', () => {
    expect(regionSignerDefines({ [NAME]: ADDR }, undefined)).toEqual([`--define:${TOKEN}="${ADDR}"`]);
  });
  test('from .env.test when the environment has none (quotes and comments as the test setup reads them)', () => {
    const file = `# comment\nOTHER=1\n${NAME}="${ADDR}"\n`;
    expect(parseEnvFile(file)[NAME]).toBe(ADDR);
    expect(regionSignerDefines({}, file)).toEqual([`--define:${TOKEN}="${ADDR}"`]);
    expect(regionSignerDefines({ [NAME]: ADDR }, file)).toEqual([`--define:${TOKEN}="${ADDR}"`]);   // both, the same
  });
  test('an empty value in the environment (an unset Docker build argument) is no value: .env.test is used, or the build is refused', () => {
    expect(regionSignerDefines({ [NAME]: '' }, `${NAME}=${ADDR}\n`)).toEqual([`--define:${TOKEN}="${ADDR}"`]);
    expect(() => regionSignerDefines({ [NAME]: '' }, `${NAME}=\n`)).toThrow(/not set/);
  });
  test('.env.test lines: a commented-out line is not a value', () => {
    expect(parseEnvFile(`# A=1\n  # ${NAME}=${OTHER}\nB=2\n\nnot a pair\nC='x=y'\n`)).toEqual({ B: '2', C: 'x=y' });
  });
  test('missing everywhere: refused, naming the variable', () => {
    expect(() => regionSignerDefines({}, undefined)).toThrow(new RegExp(`${NAME}.*not set`));
    expect(() => regionSignerDefines({}, 'OTHER=1\n')).toThrow(new RegExp(`${NAME}.*not set`));
    expect(() => regionSignerDefines({ [NAME]: '' }, undefined)).toThrow(new RegExp(`${NAME}.*not set`));
  });
  test('the environment and .env.test disagreeing: refused, never one silently preferred', () => {
    expect(() => regionSignerDefines({ [NAME]: ADDR }, `${NAME}=${OTHER}\n`)).toThrow(/differs/);
  });
  test('not a checksummed address: refused', () => {
    expect(() => regionSignerDefines({ [NAME]: ADDR.toLowerCase() }, undefined)).toThrow(/checksummed/);
    expect(() => regionSignerDefines({ [NAME]: ADDR.slice(0, -2) }, undefined)).toThrow(/checksummed/);
    expect(() => regionSignerDefines({ [NAME]: 'host2' }, undefined)).toThrow(/checksummed/);
  });
});

describe('prepack: every bundle that holds the region table carries the address', () => {
  const MARK = 'region-hosts/uk.json';
  const good = `x={url:"https://s5-uk.platformlessai.ai/${MARK}",signer:"${ADDR}"}`;
  test('a bundle with the address in place of the constant passes', () => {
    expect(bundleFaults({ 'dist/index.mjs': good, 'dist/index.js': good }, ADDR)).toEqual([]);
  });
  test('the constant left in, or another address, is a fault', () => {
    const left = `x={url:"https://s5-uk.platformlessai.ai/${MARK}",signer:typeof ${TOKEN}==="string"?${TOKEN}:void 0}`;
    expect(bundleFaults({ 'dist/index.mjs': left, 'dist/index.js': good }, ADDR)).toEqual([expect.stringMatching(/dist\/index\.mjs.*constant/)]);
    const wrong = good.replace(ADDR, OTHER);
    expect(bundleFaults({ 'dist/index.mjs': good, 'dist/index.js': wrong }, ADDR)).toEqual([expect.stringMatching(/dist\/index\.js.*address/)]);
  });
  test('both main bundles must be there and hold the table', () => {
    expect(bundleFaults({ 'dist/index.mjs': good }, ADDR)).toEqual([expect.stringMatching(/dist\/index\.js.*missing/)]);
    expect(bundleFaults({ 'dist/index.mjs': good, 'dist/index.js': 'nothing' }, ADDR)).toEqual([expect.stringMatching(/dist\/index\.js.*table/)]);
  });
  test('a bundle without the table (embeddings) is not checked', () => {
    expect(bundleFaults({ 'dist/index.mjs': good, 'dist/index.js': good, 'dist/embeddings/index.mjs': 'nothing' }, ADDR)).toEqual([]);
  });
});

describe('the region table', () => {
  test('UK names where its signed list is: a fixed https URL on its own portal (1.39.38)', () => {
    expect(STORAGE_REGIONS.uk.hostList!.url).toBe('https://s5-uk.platformlessai.ai/region-hosts/uk.json');
    expect(Object.isFrozen(STORAGE_REGIONS.uk.hostList)).toBe(true);
    expect(STORAGE_REGIONS.global.hostList).toBeUndefined();
    expect(STORAGE_REGIONS.global.hosts).toBeNull();   // Global: unrestricted, exactly as before
  });
  test('its signer is the address the owner put in .env.test (RED until the owner adds REGION_HOST_LIST_SIGNER_UK)', () => {
    const signer = STORAGE_REGIONS.uk.hostList!.signer;
    expect(signer).toBe(process.env[NAME]);
    expect(getAddress(signer as string)).toBe(signer);
  });
  test('the source names the build-time constant and holds no address', () => {
    const src = readFileSync(join(__dirname, '../../src/config/storage-regions.ts'), 'utf8');
    expect(src).toContain(TOKEN);
    expect(src).not.toMatch(/signer:\s*['"]0x/);
  });
  test('package.json: every bundle of the SDK core goes through the wrapper, and prepack runs the check', () => {
    const scripts = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')).scripts as Record<string, string>;
    for (const name of ['build:esm', 'build:cjs', 'build:managers:esm', 'build:managers:cjs', 'build:browser:esm', 'build:browser:cjs']) {
      expect(scripts[name], name).toMatch(/^node scripts\/esbuild-define\.mjs src\//);
    }
    expect(scripts.prepack).toContain('check-region-signer.mjs');
    expect(scripts.prepack).toContain('check-pack-deps.mjs');
  });
});
