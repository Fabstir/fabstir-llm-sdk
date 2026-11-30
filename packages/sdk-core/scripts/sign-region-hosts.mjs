// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * The owner's tool for a storage region's signed host list (sdk-core 1.39.37, plan H13). Run from packages/sdk-core,
 * after a build (it checks its output with the SDK's own verifier from dist):
 *
 *   node scripts/sign-region-hosts.mjs new-key <keystore.json>
 *       Make the dedicated signing key, write it encrypted, print its address (for REGION_HOST_LIST_SIGNER_UK).
 *   node scripts/sign-region-hosts.mjs sign <hosts.json> --keystore <keystore.json> [--out uk.json] [--days 30]
 *       hosts.json is [{ "address": "0x…", "apiOrigin": "https://…" }]. Checks every host on-chain, refuses a list not
 *       newer than the published one, signs, verifies, writes the file to upload. The key may instead come from the
 *       REGION_SIGNER_KEY variable of the process environment (not .env.test). It is never taken from the command line.
 *   node scripts/sign-region-hosts.mjs sign <hosts.json> --prepare [--out uk.json]
 *   node scripts/sign-region-hosts.mjs sign --payload uk.json.payload --signature 0x… [--out uk.json]
 *       The same in two steps, for a key that never touches this machine: sign the prepared payload text with any
 *       wallet's personal_sign, then assemble.
 *   node scripts/sign-region-hosts.mjs verify <file or https URL> [--min-days N]
 *       Signature, format, every host on-chain, days left. Exit 1 on any fault, or with fewer than N days left.
 *
 * Options are written "--name value"; an unknown one is refused. --show-password (new-key, sign) shows the password as
 * you type it; otherwise it is hidden and only its length is reported. sign also takes --skip-chain-check (no host or clock
 * check against the chain) and --skip-published-check. The address in REGION_HOST_LIST_SIGNER_UK must be the one the
 * built SDK carries, or nothing is signed or verified.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ethers } from 'ethers';
import { parseEnvFile, regionSignerDefines } from './esbuild-define.mjs';

const DAY = 86_400;
export const DEFAULT_DAYS = 30;

/** The payload text that gets signed: one fixed key order, no whitespace. */
export function buildPayload({ region, hosts, issuedAt, days }) {
  return JSON.stringify({
    type: 'fabstir-region-hosts', version: 1, region, issuedAt, expiresAt: issuedAt + days * DAY,
    hosts: hosts.map((h) => ({ address: h.address, apiOrigin: h.apiOrigin })),
  });
}

/** What the chain says against each host: it must be an active node registered at exactly its listed origin. One read at a time. */
export async function chainFaults(hosts, registry) {
  const faults = [];
  for (const { address, apiOrigin } of hosts) {
    if (!(await registry.isActiveNode(address))) { faults.push(`${address}: not an active node`); continue; }
    const registered = await registry.getNodeApiUrl(address);
    let origin;
    try { origin = new URL(registered).origin; } catch { origin = undefined; }
    if (origin !== apiOrigin) faults.push(`${address}: registered at ${registered}, listed at ${apiOrigin}`);
  }
  return faults;
}

const days = (list, now) => Math.floor((list.expiresAt - now) / DAY);

/** Options that take a value (true) or stand alone (false). Anything else is refused: a mistyped option must not be skipped. */
const OPTIONS = {
  '--region': true, '--out': true, '--days': true, '--keystore': true, '--payload': true, '--signature': true, '--min-days': true,
  '--prepare': false, '--skip-chain-check': false, '--skip-published-check': false, '--show-password': false,
};
/** How far this machine's clock may be from the chain's, and a prepared payload's date from the clock, in seconds. */
export const CLOCK_TOLERANCE_S = 600;

function parseArgs(args) {
  const opts = {};
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) { files.push(arg); continue; }
    if (!(arg in OPTIONS)) throw new Error(`unknown option ${arg.split('=')[0]} (options are written "--name value")`);
    if (!OPTIONS[arg]) { opts[arg] = true; continue; }
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
    opts[arg] = value;
  }
  if (files.length > 1) throw new Error(`one file at a time, got ${files.join(', ')}`);
  return { opts, first: files[0] };
}

/**
 * One command. `deps`: verify (the SDK's parseSignedRegionHosts), signer (the region's address from .env.test),
 * builtSigner (the address the built SDK carries), listUrl, registry, chainTime (the latest block's time, unix s),
 * readText, writeText, exists, fetchText (resolves undefined for HTTP 404), wallet ({ fromKey, fromKeystore, create }),
 * env, now (unix s), ask (hidden prompt), log. Returns the exit code; every failure is one "Refused: …" line.
 */
export async function run(argv, deps) {
  try {
    return await command(argv, deps);
  } catch (error) {
    deps.log(`Refused: ${error?.message ?? error}`);
    return 1;
  }
}

async function command([name, ...args], deps) {
  const refuse = (message) => { throw new Error(message); };
  const { opts, first } = parseArgs(args);
  const region = opts['--region'] ?? 'uk';
  const out = opts['--out'] ?? `${region}.json`;
  // Judged as an SDK will judge it now: this machine's clock is given, so a list dated ahead of it is refused.
  const show = { show: opts['--show-password'] === true };   // type the password in the open
  const verified = (text) => deps.verify(text, { region, signer: deps.signer, now: deps.now() });
  const checkChain = async (hosts) => {
    const faults = await chainFaults(hosts, deps.registry);
    if (faults.length) refuse(`the chain disagrees:\n  ${faults.join('\n  ')}`);
  };

  if (name === 'new-key') {
    if (!first) refuse('name the keystore file to write');
    if (deps.exists(first)) refuse(`${first} already exists; a key is never overwritten`);
    const password = await deps.ask('Password for the new keystore: ', show);
    if (!password || password !== await deps.ask('Again: ', show)) refuse('the passwords are empty or differ');
    const wallet = deps.wallet.create();
    deps.writeText(first, await wallet.encrypt(password), { secret: true });
    deps.log(`Keystore written to ${first}. Keep it and its password off every server.`);
    deps.log(`Add to .env.test:  REGION_HOST_LIST_SIGNER_${region.toUpperCase()}=${wallet.address}`);
    return 0;
  }
  if (name !== 'sign' && name !== 'verify') refuse('commands: new-key, sign, verify (see the top of this file)');
  // The tool must judge a file exactly as shipped SDKs will: by the address the build put in the bundle.
  if (deps.builtSigner !== deps.signer) {
    refuse(`REGION_HOST_LIST_SIGNER_${region.toUpperCase()} is ${deps.signer}, but the built SDK carries ${deps.builtSigner}; rebuild sdk-core, or correct the variable`);
  }

  if (name === 'verify') {
    const min = opts['--min-days'];
    if (min !== undefined && !/^\d+$/.test(min)) refuse('--min-days must be a whole number of days');
    if (!first) refuse('name the file or URL to verify');
    const text = /^https:\/\//.test(first) ? await deps.fetchText(first) : deps.readText(first);
    if (text === undefined) refuse(`nothing is published at ${first}`);
    const list = verified(text);
    const left = days(list, deps.now());
    deps.log(`Signed by ${deps.signer} for region '${list.region}'. Issued ${new Date(list.issuedAt * 1000).toISOString()}, expires ${new Date(list.expiresAt * 1000).toISOString()} (${left} days left).`);
    for (const h of list.hosts) deps.log(`  ${h.address}  ${h.apiOrigin}`);
    await checkChain(list.hosts);
    if (left < 0) refuse('the list has expired');
    if (min !== undefined && left < Number(min)) refuse(`${left} days left, fewer than ${min}: sign a new list`);
    return 0;
  }

  // sign: the payload is built now from a hosts file, or was prepared earlier (the two-step path).
  let payload;
  let hosts;
  if (opts['--payload'] !== undefined) {
    payload = deps.readText(opts['--payload']);
    const body = JSON.parse(payload);
    hosts = body?.hosts;
    if (!Array.isArray(hosts)) refuse(`${opts['--payload']} is not a prepared payload (no hosts array)`);
    if (!(body.issuedAt <= deps.now() + CLOCK_TOLERANCE_S)) refuse(`the payload is issued at ${body.issuedAt}, ahead of this machine's clock (${deps.now()}); prepare it again`);
  } else {
    if (!first) refuse('name the hosts file');
    hosts = JSON.parse(deps.readText(first));
    if (!Array.isArray(hosts) || hosts.some((h) => typeof h !== 'object' || h === null)) refuse(`${first} must be an array of { address, apiOrigin }`);
    const length = Number(opts['--days'] ?? DEFAULT_DAYS);
    if (!Number.isInteger(length) || length < 1) refuse('--days must be a whole number of days');
    payload = buildPayload({ region, hosts, issuedAt: deps.now(), days: length });
  }
  if (!opts['--skip-chain-check']) {
    // The list is dated by this machine's clock, and a list dated ahead outranks every correct one after it.
    const drift = deps.now() - await deps.chainTime();
    if (Math.abs(drift) > CLOCK_TOLERANCE_S) refuse(`this machine's clock is ${Math.abs(drift)} s ${drift > 0 ? 'ahead of' : 'behind'} the chain's; set it before signing`);
    await checkChain(hosts);
  }
  if (!opts['--skip-published-check']) {
    let published;
    try {
      const text = await deps.fetchText(deps.listUrl);
      published = text === undefined ? undefined : verified(text);
    } catch (error) { refuse(`cannot read the published list at ${deps.listUrl} (${error.message}); --skip-published-check signs without it`); }
    const issuedAt = JSON.parse(payload).issuedAt;
    if (published && issuedAt <= published.issuedAt) {
      refuse(`this list (issued ${issuedAt}) is not newer than the published one (issued ${published.issuedAt}); clients that have seen that one would refuse it. Check this machine's clock.`);
    }
  }
  if (opts['--prepare']) {
    deps.writeText(`${out}.payload`, payload);
    deps.log(`Payload written to ${out}.payload. Sign that text exactly (personal_sign) with ${deps.signer}, then:`);
    deps.log(`  node scripts/sign-region-hosts.mjs sign --payload ${out}.payload --signature 0x… --out ${out}`);
    return 0;
  }
  let signature = opts['--signature'];
  if (signature === undefined) {
    let wallet;
    try {
      const keystore = opts['--keystore'];
      if (keystore) wallet = await deps.wallet.fromKeystore(deps.readText(keystore), await deps.ask(`Password for ${keystore}: `, show));
      else if (deps.env.REGION_SIGNER_KEY) wallet = deps.wallet.fromKey(deps.env.REGION_SIGNER_KEY);
    } catch (error) {
      const hint = /password/i.test(error.message) && !show.show ? ' Add --show-password to see what you type.' : '';
      refuse(`the key could not be read: ${String(error.message).split(' (')[0]}.${hint}`);
    }
    if (!wallet) refuse('no key: pass --keystore <file>, set REGION_SIGNER_KEY in the environment, or use --prepare and --signature');
    signature = await wallet.signMessage(payload);
  }
  const text = JSON.stringify({ payload, signature });
  let list;
  try { list = verified(text); } catch (error) { refuse(`the signed file does not pass the SDK's own check — ${error.message}`); }
  deps.writeText(out, `${text}\n`);
  deps.log(`${out} written: ${list.hosts.length} host(s), valid for ${Math.round((list.expiresAt - list.issuedAt) / DAY)} days, until ${new Date(list.expiresAt * 1000).toISOString()}.`);
  deps.log(`Upload it to ${deps.listUrl}, then: node scripts/sign-region-hosts.mjs verify ${deps.listUrl}`);
  return 0;
}

/**
 * Lines typed at the terminal, not echoed. One reader for the whole run, with its own queue: a reader per question
 * loses any line that arrived before the next question was asked, and a closed input must answer (empty), not hang.
 */
function hiddenPrompt() {
  let rl;
  let echo;
  let closed = false;
  const lines = [];
  const waiting = [];
  const start = () => {
    rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    echo = rl._writeToOutput.bind(rl);
    rl.on('line', (line) => (waiting.length ? waiting.shift()(line) : lines.push(line)));
    rl.on('close', () => { closed = true; while (waiting.length) waiting.shift()(''); });
  };
  const ask = async (question, { show = false } = {}) => {
    if (!rl) start();
    rl._writeToOutput = show ? echo : () => {};
    process.stdout.write(question);
    const answer = await new Promise((resolve) => (lines.length ? resolve(lines.shift()) : closed ? resolve('') : waiting.push(resolve)));
    // Hidden typing gives no feedback at all, so say how much arrived: a paste that did not take shows here.
    process.stdout.write(show ? '\n' : `(${[...answer].length} characters)\n`);
    return answer;
  };
  return { ask, close: () => rl?.close() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const argv = process.argv.slice(2);
  const stop = (message) => { console.error(`Refused: ${message}`); process.exit(1); };
  const envFileText = readFileSync(join(root, '../../.env.test'), 'utf8');
  const config = { ...parseEnvFile(envFileText), ...process.env };   // RPC and registry: not secrets
  const need = (name) => config[name] || stop(`${name} is not set in .env.test`);
  let sdk = {};
  let signer;
  if (argv[0] !== 'new-key') {
    if (argv.includes('--region') && argv[argv.indexOf('--region') + 1] !== 'uk') stop("only region 'uk' has a signed host list");
    if (!existsSync(join(root, 'dist/index.js'))) stop('build sdk-core first (the tool checks its output with the built SDK)');
    sdk = createRequire(import.meta.url)(join(root, 'dist/index.js'));
    // The same rule as the build: the environment and .env.test must not disagree, and the value must be checksummed.
    try {
      const [define] = regionSignerDefines(process.env, envFileText);
      signer = JSON.parse(define.slice(define.indexOf('=') + 1));
    } catch (error) { stop(error.message); }
  }
  const abi = JSON.parse(readFileSync(join(root, 'src/contracts/abis/NodeRegistryWithModels-CLIENT-ABI.json'), 'utf8'));
  let provider;
  const chain = () => (provider ??= new ethers.JsonRpcProvider(need('RPC_URL_BASE_SEPOLIA'), ethers.Network.from(84532), { staticNetwork: true, batchMaxCount: 1 }));
  const registry = () => new ethers.Contract(need('CONTRACT_NODE_REGISTRY'), abi.abi ?? abi, chain());
  const prompt = hiddenPrompt();
  const code = await run(argv, {
    verify: sdk.parseSignedRegionHosts, signer, builtSigner: sdk.STORAGE_REGIONS?.uk?.hostList?.signer,
    listUrl: sdk.STORAGE_REGIONS?.uk?.hostList?.url,
    registry: { isActiveNode: (a) => registry().isActiveNode(a), getNodeApiUrl: (a) => registry().getNodeApiUrl(a) },
    chainTime: async () => (await chain().getBlock('latest')).timestamp,
    readText: (path) => readFileSync(path, 'utf8'),
    // Only the keystore is private. The signed list is public, and whoever uploads it must be able to read it.
    writeText: (path, text, opts) => writeFileSync(path, text, { mode: opts?.secret ? 0o600 : 0o644 }),
    exists: existsSync,
    fetchText: async (url) => {
      const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000) });
      if (response.status === 404) return undefined;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.text();
    },
    wallet: { fromKey: (key) => new ethers.Wallet(key), fromKeystore: (json, password) => ethers.Wallet.fromEncryptedJson(json, password), create: () => ethers.Wallet.createRandom() },
    env: process.env,   // the signing key is read from the process environment only, never from .env.test
    now: () => Math.floor(Date.now() / 1000), ask: prompt.ask, log: (line) => console.log(line),
  });
  prompt.close();
  provider?.destroy();
  process.exit(code);
}
