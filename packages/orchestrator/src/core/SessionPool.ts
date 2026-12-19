import { FabstirSDKCore } from '@fabstir/sdk-core';
import { SessionAdapter } from './SessionAdapter';
import type { OrchestratorConfig, OrchestratorSession, SessionAdapterConfig } from '../types';

const DEFAULT_PROOF_GRACE_MS = 30_000; // 30 seconds for hosts to submit proofs

interface PoolEntry {
  adapter: SessionAdapter;
  session: OrchestratorSession;
  /** Committed (unsettled) deposit in USDC; refunded to the budget on free. */
  deposit: number;
  /** Card mode: when it was last released, for the idle close (CK1 D24). */
  lastUsedAt?: number;
  /** Card mode: the signal of the request using it now; aborted means it leaves at release, so it is not live (round 4). */
  signal?: AbortSignal;
}

/** Error with a typed SDK cap code (defense-in-depth, Sub-phase 3.3). */
function capError(message: string, code: 'CAP_EXCEEDED_ALLOWANCE' | 'CAP_EXCEEDED_SDK_BUDGET'): Error {
  const e: any = new Error(message);
  e.code = code;
  return e;
}

export class SessionPool {
  private readonly config: OrchestratorConfig;
  private available: number;
  private readonly waitQueue: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private readonly active: Set<PoolEntry> = new Set();
  private readonly cached = new Map<string, PoolEntry>();
  private txQueue: Promise<void> = Promise.resolve();
  private totalDeposit = 0;
  private readonly pendingSettlements: Promise<void>[] = [];

  private readonly preparing = new Map<string, Promise<void>>();
  /** Card mode: the open in flight for each model, so prepare joins it (review round 1). */
  private readonly opening = new Map<string, Promise<unknown>>();

  constructor(config: OrchestratorConfig) {
    if (!config.card && !config.privateKey && !config.signer) {
      throw new Error('OrchestratorConfig requires either privateKey or signer');
    }
    if (config.privateKey && config.signer) {
      throw new Error('OrchestratorConfig requires either privateKey or signer, not both');
    }
    this.config = config;
    this.available = config.maxConcurrentSessions;
    // A session the host settled is retired at once when it waits in the cache (CK1 D23)
    config.card?.onSettled((adapter) => { void this.retireCached((e) => e.adapter === adapter); });
  }

  /** Card mode: settled, or 3 h 45 min old (CK1 D23, D24). */
  private cardDone(entry: PoolEntry): boolean {
    const card = this.config.card!;
    return card.isSettled(entry.adapter) || card.now() - card.openedAt(entry.adapter) >= card.maxAgeMs;
  }

  /** Card mode: retire the cached sessions `which` picks (no slot is held by a cached session). Returns how many. */
  private async retireCached(which: (entry: PoolEntry) => boolean): Promise<number> {
    const picked = [...this.cached].filter(([, e]) => which(e));
    for (const [model] of picked) this.cached.delete(model);
    for (const [, e] of picked) this.totalDeposit = Math.max(0, this.totalDeposit - e.deposit);
    await Promise.all(picked.map(([, e]) => this.config.card!.retire(e.adapter, e.session).catch(() => undefined)));
    return picked.length;
  }

  /** Card mode (CK1 D24): retire cached sessions idle FABSTIR_IDLE_CLOSE_MIN, aged 3 h 45 min, or settled. */
  async retireIdle(): Promise<number> {
    const card = this.config.card;
    if (!card) return 0;
    return this.retireCached((e) => this.cardDone(e) || card.now() - (e.lastUsedAt ?? card.openedAt(e.adapter)) >= card.idleMs);
  }

  /**
   * Have a session of `model` ready before a streamed answer starts (CK1 D30), so a refusal to open has its own HTTP
   * status. A no-op when one is live; concurrent calls for a model share one open.
   */
  async prepare(model: string, adapterConfig: SessionAdapterConfig): Promise<void> {
    // An open already in flight for the model is joined, then the pool looked at again: a joined open that failed leaves
    // this call to open (and answer the refusal with its own status), never a 200 stream (review rounds 1 and 2)
    for (;;) {
      if (this.hasSessionFor(model)) return;
      const inFlight = this.opening.get(model);
      if (!inFlight) break;
      await inFlight.then(() => undefined, () => undefined);
    }
    let p = this.preparing.get(model);
    if (!p) {
      p = (async () => {
        if (this.config.card) {
          await this.waitForSlot();
          await this.acquireCard(model, undefined, true);   // parked in the cache in the same step it lands
          return;
        }
        const { adapter, session } = await this.acquire(model, adapterConfig);
        await this.release(adapter, session);
      })().finally(() => this.preparing.delete(model));
      this.preparing.set(model, p);
    }
    return p;
  }

  /**
   * Card mode, with a slot held: the cached session, or a new one through the payment service with what is left of the
   * daemon's own budget (CK1 D15, D19). ONE open per model at a time (review round 2): an open in flight is waited for and
   * the cache looked at again; taking the cache or registering an open happens with no await in between. `park` (prepare):
   * the new session goes into the cache in the same step it lands, so a request waiting for it finds it.
   */
  private async acquireCard(model: string, signal?: AbortSignal, park = false): Promise<{ adapter: SessionAdapter; session: OrchestratorSession } | undefined> {
    for (;;) {
      // After every wake, before anything is taken or opened (review round 3): a client that left takes nothing (the
      // session stays for the next request), and a prepare finds the model live, in use or cached, and opens nothing
      if (signal?.aborted) { this.releaseSlot(); throw new DOMException('Aborted', 'AbortError'); }
      if (park && this.hasSessionFor(model)) { this.releaseSlot(); return undefined; }
      const c = this.cached.get(model);
      if (c && !this.cardDone(c)) {
        this.cached.delete(model);
        c.signal = signal;
        this.active.add(c);
        return { adapter: c.adapter, session: c.session };
      }
      const inFlight = this.opening.get(model);
      if (!inFlight) break;
      await inFlight.then(() => undefined, () => undefined);
    }
    const stale = this.cached.get(model);   // settled or aged: replaced
    if (stale) {
      this.cached.delete(model);
      this.totalDeposit = Math.max(0, this.totalDeposit - stale.deposit);
    }
    // The most this hold can be is booked BEFORE the open's await, so opens running together see each other (review
    // round 1); set to the real hold after, given back on failure.
    const reserve = parseFloat(this.config.budget.maxDepositPerSubTask);
    const max = BigInt(Math.round(parseFloat(this.config.budget.maxTotalDeposit) * 1e6));
    const held = BigInt(Math.round(this.totalDeposit * 1e6));
    // A prepared replacement the daemon's budget cannot hold while a session of the model, leaving, still holds its share:
    // open nothing; the request waits in its queue and opens after that release (review round 4)
    if (park && max - held < BigInt(Math.round(reserve * 1e6)) && [...this.active].some((e) => e.session.model === model)) {
      this.releaseSlot();
      return undefined;
    }
    this.totalDeposit += reserve;
    const opening = (async () => {
      if (stale) await this.config.card!.retire(stale.adapter, stale.session).catch(() => undefined);
      return this.config.card!.open(model, max > held ? max - held : 0n);
    })();
    this.opening.set(model, opening);
    let opened: Awaited<ReturnType<NonNullable<OrchestratorConfig['card']>['open']>>;
    try {
      opened = await opening;
    } catch (err) {
      this.totalDeposit = Math.max(0, this.totalDeposit - reserve);
      this.releaseSlot();
      throw err;
    } finally {
      if (this.opening.get(model) === opening) this.opening.delete(model);
    }
    // From here to the cache (park, abandoned) or the caller: no await before the session is where waiters look
    this.totalDeposit += opened.depositUsdc - reserve;
    const entry: PoolEntry = { adapter: opened.adapter, session: opened.session, deposit: opened.depositUsdc, signal };
    this.active.add(entry);
    if (park || signal?.aborted) {
      // Prepared, or the client left while it opened: kept for the next request (release caches it, or retires a duplicate)
      await this.release(entry.adapter, entry.session);
      if (park) return undefined;
      throw new DOMException('Aborted', 'AbortError');
    }
    return { adapter: entry.adapter, session: entry.session };
  }

  private async withTxLock<T>(fn: () => Promise<T>): Promise<T> {
    let resolve: () => void;
    const next = new Promise<void>(r => (resolve = r));
    const prev = this.txQueue;
    this.txQueue = next;
    await prev;
    try {
      return await fn();
    } finally {
      resolve!();
    }
  }

  private async waitForSlot(signal?: AbortSignal): Promise<void> {
    if (this.available > 0) {
      this.available--;
      return;
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = { resolve, reject };
      this.waitQueue.push(waiter);

      if (signal) {
        const onAbort = () => {
          const idx = this.waitQueue.indexOf(waiter);
          if (idx >= 0) this.waitQueue.splice(idx, 1);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  private releaseSlot(): void {
    const waiter = this.waitQueue.shift();
    if (waiter) {
      waiter.resolve();
    } else {
      this.available++;
    }
  }

  /** A live session of `model`: cached for reuse, or serving a request now (0.10.3 G1: it needs no new allowance). */
  hasSessionFor(model: string): boolean {
    const c = this.cached.get(model);
    if (c && !(this.config.card && this.cardDone(c))) return true;   // card: never a settled or aged one (review round 2)
    // In use counts too; in card mode never a settled or aged one (review round 3), nor one whose request's client left:
    // it is retired at its release (review round 4)
    for (const entry of this.active) {
      if (entry.session.model !== model) continue;
      if (this.config.card && (this.cardDone(entry) || entry.signal?.aborted)) continue;
      return true;
    }
    return false;
  }

  async acquire(
    model: string,
    adapterConfig: SessionAdapterConfig,
    signal?: AbortSignal,
  ): Promise<{ adapter: SessionAdapter; session: OrchestratorSession }> {
    await this.waitForSlot(signal);
    if (this.config.card) return (await this.acquireCard(model, signal))!;

    const cachedEntry = this.cached.get(model);
    if (cachedEntry) {
      this.cached.delete(model);
      this.active.add(cachedEntry);
      return { adapter: cachedEntry.adapter, session: cachedEntry.session };
    }

    const depositNum = parseFloat(adapterConfig.depositAmount);
    const committed = this.totalDeposit + depositNum;

    // (b) Configured SDK budget cap — pre-flight, typed.
    if (committed > parseFloat(this.config.budget.maxTotalDeposit)) {
      this.releaseSlot();
      throw capError(
        `Budget exceeded: total deposit would be ${committed}, max is ${this.config.budget.maxTotalDeposit}`,
        'CAP_EXCEEDED_SDK_BUDGET',
      );
    }

    try {
      // (a) Live on-chain remaining allowance (delegate mode). The on-chain approval
      // is the authoritative ceiling; this refuses cleanly BEFORE any session call.
      // Inside the try (0.9.2): a failed read must give the slot back, or a few RPC
      // failures would leave every later request waiting for a slot forever.
      if (this.config.delegatePayer) {
        const pm = this.config.sdk.getPaymentManager() as any;
        const delegate = await (this.config.signer as any)?.getAddress();
        const { remaining } = await pm.getDelegateAuthorization({ payer: this.config.delegatePayer, delegate });
        // The live allowance is what is LEFT: the marketplace drew every open session's deposit from it when that session
        // opened. So only the new deposit is compared (0.10.3 G1: adding the open ones counted them twice).
        const depositBase = BigInt(Math.round(depositNum * 1e6)); // USDC base units
        if (depositBase > BigInt(remaining)) {
          throw capError( // the catch below gives the slot back
            `Allowance exceeded: this session's deposit ${depositBase} would exceed the remaining allowance ${remaining}`,
            'CAP_EXCEEDED_ALLOWANCE',
          );
        }
      }

      const parent = (this.config.sdk as any).config ?? {};
      // The parent's storage region (sdk-core 1.39.27): its hosts only. In a region a signer has no identity but the
      // base seed (never the address-derived one), so the parent's is passed on; Global children are as before.
      const regional = parent.storageRegion !== undefined && parent.storageRegion !== 'global';
      const sdk = new FabstirSDKCore({
        chainId: this.config.chainId,
        rpcUrl: parent.rpcUrl ?? '',
        contractAddresses: parent.contractAddresses ?? {},
        // Per-acquire SDKs only run sessions (sendPrompt) — no S5 persistence/RAG.
        skipS5: true,
        ...(parent.storageRegion !== undefined ? { storageRegion: parent.storageRegion } : {}),
        ...(regional && parent.s5Config?.seedPhrase ? { s5Config: { seedPhrase: parent.s5Config.seedPhrase } } : {}),
      } as any);
      if (this.config.delegatePayer) {
        // Delegate-pays: the per-acquire SDK spends the payer's capped USDC
        // allowance. Requires a delegate signer (the daemon's hot EOA).
        await sdk.authenticateAsDelegate({
          signer: this.config.signer as any,
          payer: this.config.delegatePayer,
        });
      } else if (this.config.signer) {
        await sdk.authenticate('signer', { signer: this.config.signer } as any);
      } else {
        await sdk.authenticate('privatekey', { privateKey: this.config.privateKey } as any);
      }

      const adapter = new SessionAdapter(sdk);
      const session = await this.withTxLock(() =>
        adapter.createSession(model, this.config.host ? { ...adapterConfig, host: this.config.host } : adapterConfig),
      );

      this.totalDeposit += depositNum;
      const entry: PoolEntry = { adapter, session, deposit: depositNum };
      this.active.add(entry);

      return { adapter, session };
    } catch (err) {
      this.releaseSlot();
      throw err;
    }
  }

  /**
   * Return a session. It is cached for reuse unless one is already cached for the model, or `retire` is set: a session
   * whose prompt was cancelled may still receive that prompt's last frames from the node, so it must not serve the
   * next request (orchestrator 0.9.0, review round 2). A retired session is ended like a duplicate.
   */
  async release(adapter: SessionAdapter, session: OrchestratorSession, opts?: { retire?: boolean }): Promise<void> {
    // Find and remove entry from active set
    let matched: PoolEntry | undefined;
    for (const entry of this.active) {
      if (entry.adapter === adapter) { matched = entry; break; }
    }
    if (matched) this.active.delete(matched);

    // Card mode: a cached session that is settled or aged is no reason to retire this one: it goes instead (review round 3)
    const old = this.config.card ? this.cached.get(session.model) : undefined;
    if (old && old !== matched && this.cardDone(old)) void this.retireCached((e) => e === old);   // leaves the cache at once

    // Cache for reuse if no entry cached for this model — keep session alive
    if (matched && !opts?.retire && !this.cached.has(session.model) && !(this.config.card && this.cardDone(matched))) {
      if (this.config.card) { matched.lastUsedAt = this.config.card.now(); matched.signal = undefined; }   // cached: no request's
      this.cached.set(session.model, matched);
      this.releaseSlot();
      return;
    }

    // Duplicate or no match — destroy session fully and refund its committed deposit
    if (matched) this.totalDeposit = Math.max(0, this.totalDeposit - matched.deposit);
    if (this.config.card) {
      // Card mode (CK1 D22): close (or report) and stop there. Never completeSessionJob, never any chain write.
      try { await this.config.card.retire(adapter, session); } finally { this.releaseSlot(); }
      return;
    }
    try {
      await adapter.endSession(session.sessionId);
    } finally {
      this.releaseSlot();
    }

    // Settle blockchain job after grace period for host proof submission
    const graceMs = this.config.proofGracePeriodMs ?? DEFAULT_PROOF_GRACE_MS;
    const settle = async () => {
      // Delegate mode: only payer/host may complete — never the delegate.
      // End the WS session (done above) and let the host settle on disconnect.
      if (this.config.delegatePayer) return;
      if (graceMs > 0) await new Promise(r => setTimeout(r, graceMs));
      try {
        await this.withTxLock(async () => {
          const pm = adapter.getSDK().getPaymentManager() as any;
          await pm.completeSessionJob(Number(session.jobId), '', session.chainId);
        });
      } catch {
        // Settlement errors after grace period are non-fatal
      }
    };
    // Delegate mode settles nothing here (the host does): no promise to keep (0.9.2).
    if (graceMs > 0 && !this.config.delegatePayer) {
      this.pendingSettlements.push(settle());
    } else {
      await settle();
    }
  }

  async destroy(): Promise<void> {
    if (this.config.card) {
      // Card mode (CK1 D22, D26): every session through the card branch, together; no chain call
      const all = [...this.cached.values(), ...this.active];
      this.cached.clear();
      this.active.clear();
      await Promise.all(all.map((e) => this.config.card!.retire(e.adapter, e.session).catch(() => undefined)));
      this.available = this.config.maxConcurrentSessions;
      this.totalDeposit = 0;
      return;
    }
    // Wait for any deferred settlements to complete
    await Promise.all(this.pendingSettlements);
    this.pendingSettlements.length = 0;

    // Clean up cached sessions — end and (self-funded only) settle each one
    for (const [, entry] of this.cached) {
      if (!this.config.delegatePayer) {
        try {
          const pm = entry.adapter.getSDK().getPaymentManager() as any;
          await pm.completeSessionJob(Number(entry.session.jobId), '', entry.session.chainId).catch(() => {});
        } catch {}
      }
      try { await entry.adapter.endSession(entry.session.sessionId); } catch {}
    }
    this.cached.clear();

    const entries = [...this.active];
    for (const entry of entries) {
      if (!this.config.delegatePayer) {
        try {
          const pm = entry.adapter.getSDK().getPaymentManager() as any;
          await pm.completeSessionJob(Number(entry.session.jobId), '', entry.session.chainId).catch(() => {});
        } catch {
          // Ignore settlement errors during destroy
        }
      }
      try {
        await entry.adapter.endSession(entry.session.sessionId);
      } catch {
        // Ignore teardown errors during destroy
      }
      this.active.delete(entry);
    }
    this.available = this.config.maxConcurrentSessions;
    this.totalDeposit = 0; // all sessions destroyed — committed budget refunded
  }

  getTotalDeposit(): number {
    return this.totalDeposit;
  }
}
