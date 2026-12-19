// CK1: the card-mode daemon (plan D1, D3, D6, D10, D26, D27, D32). Chosen by FABSTIR_CARD_SERVICE_URL. The OpenAI routes
// are served from the user's card credits through the payment service: no payer, no delegate key, no USDC, no gas, no
// chain write. Every SDK it builds signs in with the identity key as a private key and is given no seed (Q1).
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { isAddress } from 'ethers';
import { FabstirSDKCore, ChainRegistry, ChainId, hostAdmits } from '@fabstir/sdk-core';
import { SessionPool } from '../core/SessionPool';
import { ModelRouter } from '../core/ModelRouter';
import { OpenAIServer } from '../openai/OpenAIServer';
import { resolveBindHost } from '../openai/gating';
import { parseToolFormat } from '../openai/converter';
import { resolveModel } from '../openai/model-alias';
import { CardService, CardServiceError, parseCardServiceUrl } from './card-service';
import { CardOpener, checkHealth, microToUsdc } from './card-open';
import { Breaker, CardError, OpenLimiter, RefusalMemory, cardError, MIN_HOLD_MICRO } from './card-refusals';
import { CardSessions } from './card-sessions';
import { CardStateFile, EndReporter, defaultStatePath } from './state-file';
import { makeLocalOnly, allowedHostnames } from './local-only';
import { makeCardGate } from './card-gate';
import { mountCardStatus } from './status-route';
import { cardKeyHash, defaultIdentityKeyPath, loadOrCreateIdentityKey, readCardKey, shortId, windowsNotice } from './secrets';
import { cardKeyPathFrom } from './card-cli';

/** Delegate-mode settings card mode does not use: named at start as ignored, never silently (D1). */
export const IGNORED_IN_CARD_MODE = ['FABSTIR_PAYMENT_TOKEN', 'FABSTIR_DELEGATE_KEY', 'FABSTIR_GASLESS', 'FABSTIR_AUTHORIZE_URL'];
const MAX_AGE_MS = 225 * 60_000;        // retire, when idle, a session 3 h 45 min old
const GOODBYE_MS = 5_000;
const SWEEP_MS = 60_000;
const RETRY_KEPT_MS = 5 * 60_000;
const RECHECK_MS = 5_000;               // not ready: ask again soon (the service allows one status read in two seconds)
const RECHECK_DISCONNECTED_MS = 60_000;  // removed: at most a minute between reads of the key file and the status

/** SIGINT / SIGTERM (D26): close every session with 1000 (or report it), bounded at five seconds. */
export async function goodbye(pool: Pick<SessionPool, 'destroy'>, boundMs = GOODBYE_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    pool.destroy().catch(() => undefined),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, boundMs); }),
  ]);
  if (timer) clearTimeout(timer);
}

function micro(name: string, raw: string): bigint {
  if (!/^\d+(\.\d{1,6})?$/.test(raw)) throw new Error(`${name} must be a USDC amount with at most 6 decimals, got ${JSON.stringify(raw)}`);
  const [whole, frac = ''] = raw.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

export interface CardSettings {
  serviceUrl: string;
  creditsUrl: string;
  deposit: string;
  depositMicro: bigint;
  maxSessions: number;
  maxTotalDeposit: string;
  idleMs: number;
  host?: string;
  models: { deep?: string; fast?: string };
  chainId: number;
  rpcUrl: string;
  storageRegion?: string;
  port: number;
  bindHost: string;
}

/** D1: every refusal of card mode, before anything is built. Throws the reason. */
export function cardSettings(goal: readonly string[], env: NodeJS.ProcessEnv): CardSettings {
  const payerSettings = ['FABSTIR_PAYER', 'FABSTIR_PRIVATE_KEY'].filter((n) => env[n]);
  if (payerSettings.length > 0) {
    throw new Error(`Card mode (FABSTIR_CARD_SERVICE_URL) cannot run with ${payerSettings.join(' and ')} set: choose one way to pay`);
  }
  if (env.FABSTIR_S5_SEED) throw new Error('Card mode refuses FABSTIR_S5_SEED: a seed would replace the identity key that signs card sessions');
  if (goal.length > 0) throw new Error(`Card mode serves the OpenAI daemon only; it runs no goal (got "${goal.join(' ')}")`);
  const serviceUrl = parseCardServiceUrl(env.FABSTIR_CARD_SERVICE_URL ?? '');
  const creditsUrl = env.FABSTIR_CREDITS_URL ?? '';
  let credits: URL | undefined;
  try { credits = new URL(creditsUrl); } catch { credits = undefined; }
  if (!credits || (credits.protocol !== 'https:' && credits.protocol !== 'http:')) {
    throw new Error('Card mode needs FABSTIR_CREDITS_URL: the page where the user buys credits (it is named in the no-credits answer)');
  }
  const deposit = env.FABSTIR_SESSION_DEPOSIT || '2';
  const depositMicro = micro('FABSTIR_SESSION_DEPOSIT', deposit);
  if (depositMicro < MIN_HOLD_MICRO) throw new Error(`FABSTIR_SESSION_DEPOSIT must be at least 0.5 (the contract's minimum), got ${deposit}`);
  const maxSessions = Number(env.FABSTIR_MAX_SESSIONS ?? '3');
  if (!Number.isInteger(maxSessions) || maxSessions < 1) throw new Error(`FABSTIR_MAX_SESSIONS must be a whole number of at least 1, got ${env.FABSTIR_MAX_SESSIONS}`);
  const models = { deep: env.FABSTIR_DEEP_MODEL || undefined, fast: env.FABSTIR_FAST_MODEL || undefined };
  if (!models.deep && !models.fast) throw new Error('Card mode needs FABSTIR_DEEP_MODEL and/or FABSTIR_FAST_MODEL');
  const distinct = new Set([models.deep, models.fast].filter(Boolean)).size;
  // The default admits one session per model at the deposit, and as many as the pool holds (review round 1)
  const maxTotalDeposit = env.FABSTIR_MAX_TOTAL_DEPOSIT || microToUsdc(depositMicro * BigInt(Math.max(maxSessions, distinct)));
  if (micro('FABSTIR_MAX_TOTAL_DEPOSIT', maxTotalDeposit) < depositMicro * BigInt(distinct)) {
    throw new Error(`FABSTIR_MAX_TOTAL_DEPOSIT (${maxTotalDeposit}) must admit one session per model at the deposit (${microToUsdc(depositMicro * BigInt(distinct))})`);
  }
  const idle = env.FABSTIR_IDLE_CLOSE_MIN ?? '30';
  if (!/^\d+$/.test(idle) || Number(idle) < 1 || Number(idle) > 240) throw new Error(`FABSTIR_IDLE_CLOSE_MIN must be a whole number of minutes, 1..240, got ${idle}`);
  const host = env.FABSTIR_HOST || undefined;
  if (host !== undefined && !isAddress(host)) throw new Error(`FABSTIR_HOST must be a host's 0x address, got "${host}"`);
  parseToolFormat(env.FABSTIR_TOOL_FORMAT);   // refused here if invalid
  const chainId = parseInt(env.FABSTIR_CHAIN_ID ?? '84532', 10);
  const rpcUrl = env.FABSTIR_RPC_URL ?? ChainRegistry.getChain(chainId as ChainId).rpcUrl;
  return {
    serviceUrl, creditsUrl, deposit, depositMicro, maxSessions, maxTotalDeposit, idleMs: Number(idle) * 60_000, host, models,
    chainId, rpcUrl, storageRegion: env.FABSTIR_STORAGE_REGION || undefined,
    port: parseInt(env.FABSTIR_OPENAI_PORT ?? '3457', 10), bindHost: resolveBindHost(env),
  };
}

type StatusRead = { kind: 'approved'; account: string; keyId: string } | { kind: 'not-connected'; why: string } | { kind: 'unreachable'; why: string };

/** connect/status. A 429 (right after connect, the service allows one read in two seconds) is a slow-down: read once more. */
export async function readStatus(service: Pick<CardService, 'connectStatus'>, key: string, sleep: (ms: number) => Promise<void>): Promise<StatusRead> {
  for (let attempt = 0; ; attempt++) {
    try {
      const st = await service.connectStatus(key);
      if (st.state !== 'approved') return { kind: 'not-connected', why: `the payment service says ${st.state}` };
      if (st.keyId !== shortId(cardKeyHash(key))) return { kind: 'not-connected', why: `the service approved key ${st.keyId}, not this computer's` };
      return { kind: 'approved', account: st.account!, keyId: st.keyId! };
    } catch (e: any) {
      if (e instanceof CardServiceError && e.kind === 'answer' && e.status === 401) return { kind: 'not-connected', why: 'the key was removed' };
      if (e instanceof CardServiceError && e.kind === 'answer' && e.status === 429) {
        if (attempt === 0) { await sleep(Math.min(10_000, Math.max(2_000, e.retryAfterMs ?? 0))); continue; }   // capped: start-up waits on it
        return { kind: 'unreachable', why: 'the payment service asked to slow down' };
      }
      return { kind: 'unreachable', why: e?.message ?? String(e) };
    }
  }
}

/** The registry reads of the opener; in a storage region the host choice asks for the region's hosts (review round 1). */
export function cardRegistry(hostMgr: any, storageRegion: string | undefined) {
  const regional = storageRegion !== undefined && storageRegion !== 'global';
  return {
    hostInfo: (a: string) => hostMgr.getHostInfo(a),
    hostsForModel: (id: string) => hostMgr.findHostsForModel(id, regional ? { inRegion: true } : {}),
    toolCalling: (apiUrl: string, a: string) => hostMgr.getToolCallingSupport(apiUrl, a),
  };
}

/** This package's version (the status route's `version`). */
export function packageVersion(): string {
  try { return JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')).version ?? 'unknown'; } catch { return 'unknown'; }
}

export interface CardDaemonHandle {
  readiness(): CardError | undefined;
  status(): { ready: boolean; reason?: string; version: string; account?: string; keyId: string };
  recheck(): Promise<void>;
  makeSdk(): Promise<any>;
  settings: { depositMicro: bigint; maxTotalDeposit: string; idleMs: number };
  stop(): Promise<void>;
}

/** Start the card daemon. A number is the exit code of a refusal; otherwise the daemon runs. */
export async function runCardDaemon(goal: readonly string[], env: NodeJS.ProcessEnv, opts: { signals?: boolean; platform?: NodeJS.Platform } = {}): Promise<number | CardDaemonHandle> {
  const platform = opts.platform ?? process.platform;
  let s: CardSettings;
  try { s = cardSettings(goal, env); } catch (e: any) { console.error(e?.message ?? String(e)); return 1; }
  const ignored = IGNORED_IN_CARD_MODE.filter((n) => env[n]);
  if (ignored.length > 0) console.error(`Card mode: ${ignored.join(', ')} ignored (delegate-mode settings)`);
  const notice = windowsNotice(platform);
  if (notice) console.error(notice);

  const keyPath = cardKeyPathFrom(env);
  let key: string | undefined;
  let identity: string;
  const home = env.HOME || undefined;
  try {
    key = readCardKey(keyPath, platform);
    if (key === undefined) { console.error(`This computer is not connected (no ${keyPath}): run connect first.`); return 1; }
    identity = loadOrCreateIdentityKey(env.FABSTIR_IDENTITY_KEY_FILE || defaultIdentityKeyPath(home), platform);
  } catch (e: any) { console.error(e?.message ?? String(e)); return 1; }

  const service = new CardService({ baseUrl: s.serviceUrl });
  const log = (line: string) => console.error(line);
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const ready = { approved: false, disconnected: false, account: undefined as string | undefined, why: 'waiting for the payment service' };
  const first = await readStatus(service, key, sleep);
  if (first.kind === 'not-connected') { console.error(`This computer is not connected to an account (${first.why}): run connect.`); return 1; }
  if (first.kind === 'approved') { ready.approved = true; ready.account = first.account; }
  else { ready.why = `the payment service has not confirmed this computer yet (${first.why})`; console.error(`Card mode: ${ready.why}; serving once it does.`); }

  const state = new CardStateFile(env.FABSTIR_CARD_STATE_FILE || defaultStatePath(home), log);
  try { state.load(); } catch (e: any) { console.error(e?.message ?? String(e)); return 1; }   // unwritable: refused before any money moves
  const cardKey = () => key!;
  const reporter = new EndReporter({ service, cardKey, state, now: Date.now, sleep, log });
  const orphans = reporter.snapshot();   // what an earlier run left, taken before any request can open a session

  const chain = ChainRegistry.getChain(s.chainId as ChainId);
  const sdkConfig = { chainId: s.chainId, rpcUrl: s.rpcUrl, contractAddresses: chain.contracts, skipS5: true, ...(s.storageRegion ? { storageRegion: s.storageRegion } : {}) };
  const makeSdk = async () => {
    const sdk = new FabstirSDKCore(sdkConfig as any);
    await sdk.authenticate('privatekey', { privateKey: identity });   // the identity key; no seed: Q1
    return sdk;
  };
  const sdk = await makeSdk();
  const modelMgr: any = sdk.getModelManager();
  const hostMgr: any = sdk.getClientManager().getHostManager();
  modelMgr.setHostManager(hostMgr);
  const router = new ModelRouter(sdk, s.models, { host: s.host, card: true });
  await router.initialize();

  const now = Date.now;
  const refusals = new RefusalMemory(now);
  const breaker = new Breaker(now);
  const opener = new CardOpener({
    service, cardKey, depositMicro: s.depositMicro, chainId: s.chainId, namedHost: s.host, creditsUrl: s.creditsUrl,
    makeSdk: makeSdk as any,
    registry: cardRegistry(hostMgr, s.storageRegion),
    isPublic: (m) => hostAdmits(m as any, undefined),
    health: checkHealth,
    modelIdOf: async (model) => {
      const i = model.indexOf(':');
      if (i <= 0) throw new Error(`"${model}" is not a model id (repo:file)`);
      return modelMgr.getModelId(model.slice(0, i), model.slice(i + 1));
    },
    limiter: new OpenLimiter(now, sleep), refusals, breaker, state,
    reportEnd: async (jobId) => { await reporter.report(jobId); },
    followUp: (k) => { void reporter.followUp(k).catch(() => undefined); },
    onDisconnected: () => { ready.disconnected = true; },
    log, now, sleep, random: Math.random, uuid: randomUUID,
  });
  const sessions = new CardSessions({ opener, reporter, state, breaker, chainId: s.chainId, now, log });
  const pool = new SessionPool({
    sdk, chainId: s.chainId, models: s.models, maxConcurrentSessions: s.maxSessions,
    budget: { maxDepositPerSubTask: s.deposit, maxTotalDeposit: s.maxTotalDeposit, maxSubTasks: 1000 },
    card: Object.assign(sessions, { idleMs: s.idleMs, maxAgeMs: MAX_AGE_MS }),
  });

  const keyId = () => shortId(cardKeyHash(key!));
  const readiness = (): CardError | undefined => {
    if (ready.disconnected) return cardError('CARD_DISCONNECTED');
    if (!ready.approved) return cardError('CARD_NOT_READY', { why: ready.why });
    return undefined;
  };
  let lastRecheck = 0;
  const recheck = async () => {
    lastRecheck = Date.now();
    let fresh: string | undefined;
    try { fresh = readCardKey(keyPath, platform); } catch (e: any) { ready.why = e?.message ?? String(e); return; }
    if (fresh === undefined) { ready.disconnected = true; ready.why = 'the key file is gone: run connect'; return; }
    key = fresh;   // connect may have been run again in another terminal
    const r = await readStatus(service, key, sleep);
    if (r.kind === 'approved') {
      if (ready.disconnected) reporter.reconnected();   // the jobs a 401 stopped are asked again
      ready.approved = true; ready.disconnected = false; ready.account = r.account;
      refusals.clearAccount();
    } else if (r.kind === 'not-connected') {
      ready.disconnected = true; ready.why = `${r.why}: run connect`;   // 401 to clients, approved before or not
    } else {
      ready.why = `the payment service has not confirmed this computer yet (${r.why})`;
    }
  };

  const fallbackModel = s.models.deep ?? s.models.fast;
  const aliases = { deep: s.models.deep, fast: s.models.fast };
  const adapterConfig = { chainId: s.chainId, depositAmount: s.deposit };
  const openai = new OpenAIServer({
    pool, modelRouter: router,
    before: [makeLocalOnly(allowedHostnames(env.FABSTIR_ALLOWED_HOSTNAMES,
      (entry) => console.error(`Card mode: FABSTIR_ALLOWED_HOSTNAMES entry "${entry}" is not a host name (an IPv6 address needs [brackets]); ignored`)))],
    cardGate: makeCardGate({
      readiness,
      hasOpenSession: (m) => pool.hasSessionFor(m),
      resolve: (requested) => resolveModel((typeof requested === 'string' && requested) || fallbackModel, aliases),
      check: (m) => opener.gateCheck(m),
    }),
    prepare: (m) => pool.prepare(m, adapterConfig),
    config: {
      chainId: s.chainId, depositAmount: s.deposit, imageModel: fallbackModel, defaultModel: fallbackModel, aliases,
      traceDir: env.FABSTIR_OPENAI_TRACE || undefined, toolFormat: parseToolFormat(env.FABSTIR_TOOL_FORMAT), storageRegion: s.storageRegion,
    },
  });
  const version = packageVersion();
  const reason = () => readiness()?.message;
  mountCardStatus(openai.app, {
    ready: () => readiness() === undefined,
    reason,
    version: () => version,
    account: () => ready.account,
    keyId,
    headroom: () => opener.cachedHeadroom(15_000),
    refresh: () => { void opener.freshHeadroom(15_000).catch(() => undefined); },
    sessions: () => sessions.list(),
  });

  const timers = [
    setInterval(() => { void pool.retireIdle().catch(() => undefined); }, SWEEP_MS),
    setInterval(() => { void reporter.retryKept().catch(() => undefined); }, RETRY_KEPT_MS),
    setInterval(() => {
      if (readiness() === undefined) return;
      if (ready.disconnected && Date.now() - lastRecheck < RECHECK_DISCONNECTED_MS) return;
      void recheck().catch(() => undefined);
    }, RECHECK_MS),
  ];
  for (const t of timers) t.unref?.();
  const stop = async () => {
    for (const t of timers) clearInterval(t);
    await openai.stop().catch(() => undefined);
  };
  if (opts.signals !== false) {
    const onSignal = () => {
      for (const t of timers) clearInterval(t);
      void openai.stop().catch(() => undefined);   // stop accepting; open streams are not waited for
      void goodbye(pool).then(() => process.exit(0));
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  }

  await openai.start(s.port, s.bindHost);
  // The jobs and keys an earlier run left: reported in the background, so the routes answer at once (review round 1)
  void reporter.startUp(orphans).catch((e) => log(`[fabstir-card] reporting earlier sessions failed: ${e?.message ?? e}`));
  console.log(`Card daemon on http://${s.bindHost}:${s.port} (key ${keyId()}; account ${ready.account ?? 'not confirmed yet'}; host ${s.host ?? 'AUTO'}). `
    + 'Readiness: GET /v1/card/status');

  return {
    readiness,
    status: () => ({ ready: readiness() === undefined, ...(readiness() ? { reason: reason() } : {}), version, account: ready.account, keyId: keyId() }),
    recheck, makeSdk,
    settings: { depositMicro: s.depositMicro, maxTotalDeposit: s.maxTotalDeposit, idleMs: s.idleMs },
    stop,
  };
}
