// Copyright (c) 2025 Fabstir. SPDX-License-Identifier: BUSL-1.1
// LtxManager — LTX 2.3 video sidecar (M0). Mirrors TranscodeManager over the same encrypted rail.
import { formatUnits } from 'ethers';
import { ltxTokens, ltxModelIdFor, ltxModelFamily, canonicalBundleHash, ltxInputCommitmentFor, ltxImageHash, ltxVideoHash, ltxMerkleRoot, ltxProofHash, recoverLtxSigner } from '../utils/ltx-utils';
import { tokensToUsdc } from '../utils/transcode-utils';
import { normalizeNodeHttpUrl } from '../utils/validation';
import { MIN_PROOF_TIMEOUT, MAX_PROOF_TIMEOUT } from '../contracts/JobMarketplace';
import { LtxError } from '../errors/ltx-errors';
import type { LtxJob, LtxPriceEstimate, LtxBundle, LtxBundleMetadata, LtxSubmitOptions, LtxResult, LtxVerification } from '../types/ltx.types';
import { HOST_GATE_CODES } from '../utils/region-policy';

type LtxEntry = LtxBundle['templates'][number];

/** Dependencies for LtxManager. Managers are typed loosely to avoid import cycles. */
export interface LtxManagerDeps {
  sessionManager?: any;
  storageManager?: any;
  paymentManager?: any;
  jobMarketplace?: any;
  /** HostManager — reads the host's on-chain NodeRegistry metadata for bundle discovery. */
  hostManager?: any;
  /** USDC token address (payment token) for this chain. */
  usdcAddress: string;
  chainId?: number;
}

export class LtxManager {
  private readonly sessionManager: any;
  private readonly storageManager: any;
  private readonly paymentManager: any;
  private readonly jobMarketplace: any;
  private readonly hostManager: any;
  private readonly usdcAddress: string;
  private readonly chainId?: number;
  private bundleCache?: LtxBundle;
  private readonly imageHashCache = new Map<string, string>(); // capability CID → keccak(plaintext), filled by uploadImages
  private readonly videoHashCache = new Map<string, string>(); // capability CID → keccak(plaintext), filled by uploadVideos

  constructor(deps: LtxManagerDeps) {
    this.sessionManager = deps.sessionManager;
    this.storageManager = deps.storageManager;
    this.paymentManager = deps.paymentManager;
    this.jobMarketplace = deps.jobMarketplace;
    this.hostManager = deps.hostManager;
    this.usdcAddress = deps.usdcAddress;
    this.chainId = deps.chainId;
  }

  /**
   * Estimate the exact USDC cost of an LTX job: megapixel-frame tokens × on-chain price / precision.
   * Priced on the template's model (not the templateHash) — its family is in the authenticated bundle entry, so the
   * bundle is read: `hostMetadata` when given, else the host's current metadata. Deterministic — frames are known.
   */
  async estimateCost(job: LtxJob, hostAddress: string, paymentToken?: string, hostMetadata?: LtxBundleMetadata): Promise<LtxPriceEstimate> {
    if (!this.sessionManager || !this.storageManager) {
      throw new LtxError('SessionManager/StorageManager not available for estimateCost', 'LTX_PREVALIDATION_FAILED');
    }
    const bundle = await this.resolveBundle(hostMetadata ?? await this.getLtxBundleMetadata(hostAddress));
    return this.priceOn(this.modelOf(this.entryIn(bundle, job)), job, hostAddress, paymentToken);
  }

  /** The estimate on a known model: one on-chain price read. */
  private async priceOn(modelId: string, job: LtxJob, hostAddress: string, paymentToken?: string): Promise<LtxPriceEstimate> {
    const token = paymentToken ?? this.usdcAddress;
    const tokens = ltxTokens(job);
    const pricePerToken: bigint = await this.sessionManager.resolveModelPricePerToken(hostAddress, modelId, token);
    if (!pricePerToken || pricePerToken <= 0n) {
      throw new LtxError(
        `No on-chain LTX price for model ${modelId} (token ${token})`,
        'LTX_PREVALIDATION_FAILED',
      );
    }
    const base = tokensToUsdc(tokens, pricePerToken);
    return {
      totalCost: formatUnits(base, 6),
      totalCostBaseUnits: base.toString(),
      tokens,
      pricePerToken,
      paymentToken: token,
    };
  }

  /**
   * Pre-escrow validation of a job against the host's versioned allow-list bundle (Constraint 8).
   * Authenticates the fetched bundle to the advertised bundleHash, then runs the node's exact checks.
   * `loras` is ADVISORY — never hard-gate job.lora. Returns the authenticated bundle. Throws on any miss.
   */
  async validateJob(job: LtxJob, hostMetadata: LtxBundleMetadata): Promise<LtxBundle> {
    if (!this.storageManager) {
      throw new LtxError('StorageManager not available for validateJob', 'LTX_PREVALIDATION_FAILED');
    }
    // Sampler-range invariant (node's RandomNoise seed is u64): decimal digits only, ≤ 2^64-1.
    // The COMMITMENT could encode uint256, but an oversize seed fails node-side AFTER escrow — gate it here.
    if (!/^\d+$/.test(job.seed) || BigInt(job.seed) > 0xffffffffffffffffn) {
      throw new LtxError(`seed must be a decimal integer in [0, 2^64-1], got "${job.seed}"`, 'LTX_PREVALIDATION_FAILED');
    }
    // The node parses output into its two kinds; anything else is refused after the session is opened (OutputKind).
    if (!LTX_OUTPUT_KINDS.includes(job.output)) {
      throw new LtxError(`output must be one of ${LTX_OUTPUT_KINDS.join(', ')}, got ${JSON.stringify(job.output)}`, 'LTX_PREVALIDATION_FAILED');
    }
    // Slow Motion (1.39.9): the node refuses a speed outside [0.025, 1.0] at accept — after the session is opened.
    if (job.speed !== undefined && !(typeof job.speed === 'number' && job.speed >= LTX_SPEED_MIN && job.speed <= LTX_SPEED_MAX)) {
      throw new LtxError(`speed must be a number in [${LTX_SPEED_MIN}, ${LTX_SPEED_MAX}], got ${String(job.speed)}`, 'LTX_PREVALIDATION_FAILED');
    }
    const bundle = await this.resolveBundle(hostMetadata);

    const tpl = bundle.templates.find((t) => t.templateId === job.templateId);
    if (!tpl || tpl.templateHash.toLowerCase() !== job.templateHash.toLowerCase()) {
      throw new LtxError(
        `Template ${job.templateId} not allow-listed or templateHash mismatch`, 'LTX_PREVALIDATION_FAILED',
      );
    }
    // VFX Passes (v27): the entry's sidecar names its model family; the node refuses a bundle with any other value.
    ltxModelFamily(tpl.sidecar);
    if (tpl.sidecar === 'relight') { // node D5/D3: refused at 0 tokens, after the session is opened
      if (job.output !== 'exr-frames') {
        throw new LtxError(`relight template ${job.templateId} delivers exr-frames only (output must be "exr-frames")`, 'LTX_PREVALIDATION_FAILED');
      }
      if (job.prompt !== '') {
        throw new LtxError(`relight template ${job.templateId} takes no prompt — send prompt: "" (got ${typeof job.prompt === 'string' ? 'text' : String(job.prompt)})`, 'LTX_PREVALIDATION_FAILED');
      }
    }
    const requiredImages = tpl.imageInputs ?? 0;
    const suppliedImages = job.images?.length ?? 0;
    if (suppliedImages !== requiredImages) {
      throw new LtxError(`template ${job.templateId} requires ${requiredImages} image(s), got ${suppliedImages}`, 'LTX_PREVALIDATION_FAILED');
    }
    const requiredVideos = tpl.videoInputs ?? 0;
    const suppliedVideos = job.videos?.length ?? 0;
    if (suppliedVideos !== requiredVideos) {
      throw new LtxError(`template ${job.templateId} requires ${requiredVideos} video(s), got ${suppliedVideos}`, 'LTX_PREVALIDATION_FAILED');
    }
    const { frames, fps, resolutions } = bundle.bounds;
    if (job.frames < frames.min || job.frames > frames.max) {
      throw new LtxError(`frames ${job.frames} out of bounds [${frames.min},${frames.max}]`, 'LTX_PREVALIDATION_FAILED');
    }
    if (!fps.includes(job.fps)) {
      throw new LtxError(`fps ${job.fps} not in allow-list`, 'LTX_PREVALIDATION_FAILED');
    }
    // v26: an entry's own fps list narrows the bounds (the node refuses others at 0 tokens, after escrow).
    if (tpl.fps !== undefined) {
      if (!Array.isArray(tpl.fps) || !tpl.fps.every((f) => Number.isInteger(f) && f > 0)) { // an empty list admits nothing below
        throw new LtxError(`template ${job.templateId} has a malformed fps list`, 'LTX_PREVALIDATION_FAILED');
      }
      if (!tpl.fps.includes(job.fps)) {
        throw new LtxError(`fps ${job.fps} not in template ${job.templateId}'s fps list [${tpl.fps.join(', ')}]`, 'LTX_PREVALIDATION_FAILED');
      }
    }
    // The node rejects these AFTER escrow; gate here so a bad job never locks funds.
    // maxFrames bounds every template that carries it (node check_template_rules), frameGrid or not.
    if (tpl.maxFrames !== undefined) {
      if (!(Number.isInteger(tpl.maxFrames) && tpl.maxFrames > 0)) {
        throw new LtxError(`template ${job.templateId} has a malformed maxFrames`, 'LTX_PREVALIDATION_FAILED');
      }
      if (job.frames > tpl.maxFrames) {
        throw new LtxError(`frames ${job.frames} exceeds template ${job.templateId}'s maxFrames ${tpl.maxFrames}`, 'LTX_PREVALIDATION_FAILED');
      }
    }
    if (tpl.frameGrid === true) {
      // Allow-list v26 frame grid: LTX renders 8k+1 frames, and the node bills exactly those — no whole-second rule.
      if ((job.frames - 1) % 8 !== 0) {
        throw new LtxError(`frames ${job.frames} is not on the LTX frame grid (frames must be 8 × k + 1)`, 'LTX_PREVALIDATION_FAILED');
      }
    } else {
      // Node duration rule (check_length → validate_duration): 5 to 15 whole seconds — the range on the integer
      // second count first, then frames = fps × seconds + 1.
      const seconds = Math.floor((job.frames - 1) / job.fps);
      if (seconds < 5 || seconds > 15) {
        throw new LtxError(`a ${job.templateId} clip of ${job.frames} frames at ${job.fps} fps is ${seconds} s — it must be 5 to 15 s`, 'LTX_PREVALIDATION_FAILED');
      }
      if ((job.frames - 1) % job.fps !== 0) {
        throw new LtxError(
          `frames ${job.frames} is not a whole number of seconds at ${job.fps} fps (frames must be fps × seconds + 1)`, 'LTX_PREVALIDATION_FAILED',
        );
      }
    }
    if (!resolutions.some((r) => r.w === job.resolution.w && r.h === job.resolution.h)) {
      throw new LtxError(`resolution ${job.resolution.w}x${job.resolution.h} not in allow-list`, 'LTX_PREVALIDATION_FAILED');
    }
    // v26: a named size rule on the entry; an unknown name is refused outright, as the node does.
    if (tpl.resolutionRule !== undefined) {
      const rule = LTX_RESOLUTION_RULES.get(tpl.resolutionRule); // a Map: no inherited names, non-strings miss
      if (!rule) {
        throw new LtxError(`template ${job.templateId} has an unknown resolutionRule ${JSON.stringify(tpl.resolutionRule)}`, 'LTX_PREVALIDATION_FAILED');
      }
      if (!rule(job.resolution.w, job.resolution.h)) {
        throw new LtxError(`resolution ${job.resolution.w}x${job.resolution.h} breaks template ${job.templateId}'s resolutionRule ${tpl.resolutionRule}`, 'LTX_PREVALIDATION_FAILED');
      }
    }
    // loras is ADVISORY — job.lora is NOT gated (baked into the pinned template).
    return bundle;
  }

  /**
   * Create the session for the LTX model id with deposit = max(floor, ceil(estimateCost × 1.05)).
   * Validates pre-escrow (Constraint 8) so a bad job never locks funds. Works across direct + delegate paths.
   */
  async createLtxSession(
    job: LtxJob, hostAddress: string, hostMetadata: LtxBundleMetadata, options?: LtxSubmitOptions,
  ): Promise<{ sessionId: bigint; jobId: bigint }> {
    const { sessionId, jobId } = await this.openLtxSession(job, hostAddress, hostMetadata, options);
    return { sessionId, jobId };
  }

  /** createLtxSession's body; also returns the validated entry and the session's duration, so generate needs no bundle
   *  read after escrow. */
  private async openLtxSession(
    job: LtxJob, hostAddress: string, hostMetadata: LtxBundleMetadata, options?: LtxSubmitOptions,
  ): Promise<OpenedLtxSession> {
    if (!this.sessionManager || !this.paymentManager) {
      throw new LtxError('SessionManager/PaymentManager not available for createLtxSession', 'LTX_PREVALIDATION_FAILED');
    }
    this.assertConfidentialHost(hostAddress, undefined, options?.endpoint);   // before any estimate or deposit (1.39.19, 1.39.27)
    const proofWindow = options?.proofTimeoutWindow;
    if (proofWindow !== undefined && !(Number.isInteger(proofWindow) && proofWindow >= MIN_PROOF_TIMEOUT && proofWindow <= MAX_PROOF_TIMEOUT)) {
      throw new LtxError(
        `proofTimeoutWindow must be an integer number of seconds in ${MIN_PROOF_TIMEOUT}..${MAX_PROOF_TIMEOUT}, got ${String(proofWindow)}`,
        'LTX_PREVALIDATION_FAILED',
      );
    }
    const sessionDuration = options?.sessionDuration;
    if (sessionDuration !== undefined && !(Number.isInteger(sessionDuration) && sessionDuration > 0)) {
      throw new LtxError(
        `sessionDuration must be a positive integer number of seconds, got ${String(sessionDuration)}`,
        'LTX_PREVALIDATION_FAILED',
      );
    }
    const entry = this.entryIn(await this.validateJob(job, hostMetadata), job); // pre-escrow — no funds locked on failure
    const modelId = this.modelOf(entry);
    const est = await this.priceOn(modelId, job, hostAddress);
    // Contract enforces a per-token minimum deposit ("Low deposit"); admin-mutable → read on-chain, clamp up.
    // Overage is a refundable balance: settlement charges actual tokens×price and refunds the rest.
    const floor: bigint = await this.paymentManager.getTokenMinDeposit(est.paymentToken, options?.chainId ?? this.chainId);
    const estBase = BigInt(est.totalCostBaseUnits);
    // Deposit is also the SETTLEMENT CEILING: the proof claim must fit inside it. Billing matches the
    // estimate to the unit, so an unpadded above-floor deposit would test claim == deposit equality on
    // every clip. 5% ceil keeps the claim strictly inside and absorbs a host price move between
    // estimate and session open; the overage refunds at settlement.
    const padded = (estBase * 105n + 99n) / 100n;
    const depositBase = padded > floor ? padded : floor;
    // A passes job defaults to the longest window (1.39.5) and a session that outlives a two-hour render (1.39.6); an
    // explicit value wins, each on its own. LTX templates without them keep startSession's call unchanged.
    const relight = entry.sidecar === 'relight';
    const sessionWindow = proofWindow ?? (relight ? MAX_PROOF_TIMEOUT : undefined);
    const windowField = sessionWindow !== undefined ? { proofTimeoutWindow: sessionWindow } : {};
    const duration = sessionDuration ?? (relight ? RELIGHT_SESSION_DURATION : undefined);
    const durationField = duration !== undefined ? { duration } : {};
    const ids: { sessionId: bigint; jobId: bigint } = await this.sessionManager.startSession({
      chainId: options?.chainId ?? this.chainId,
      host: hostAddress,
      endpoint: options?.endpoint, // node URL — submitLtx reads session.endpoint for the WS connect
      modelId,
      paymentMethod: 'deposit',
      paymentToken: est.paymentToken,
      depositAmount: formatUnits(depositBase, 6), // DECIMAL USDC string — startSession parseUnits() it back
      ...windowField,
      ...durationField,
      encryption: true,
      conversationLog: false, // a render has no chat log — and no post-funding S5 write to fail
    }).catch((err: any) => {
      // A host-gate refusal raised inside the session start (the region's list changed since the check above) is an
      // LtxError too, under its own code: nothing was funded (1.39.37).
      if (!HOST_GATE_CODES.has(err?.code)) throw err;
      throw new LtxError(err.message, err.code, { ...err.details });
    });
    return { ...ids, entry, duration };
  }

  /**
   * Vault path: adopt a session created OUTSIDE the SDK (the fiat service minted it against
   * vault deposits) instead of creating one — no estimate, no deposit, no `startSession`, no
   * wallet touch. Guards run BEFORE any network activity; the job is still validated (funds
   * are already locked, so a doomed job would waste vault money and spin a settlement-refund
   * cycle); then the in-memory registry is seeded so `submitLtx`'s `sessions.get` guard passes.
   */
  private async adoptExistingSession(
    job: LtxJob, hostAddress: string, hostMetadata: LtxBundleMetadata,
    existing: { sessionId: bigint; jobId: bigint }, options: LtxSubmitOptions,
  ): Promise<OpenedLtxSession> {
    // The vault was debited BEFORE generate() was called, so unlike the pre-escrow path every
    // failure here must carry {sessionId, jobId} — that is what the UI relays to the service
    // for reclaim. `existing` is exactly that shape.
    if (!this.sessionManager) {
      throw new LtxError('SessionManager not available for the existingSession path', 'LTX_PREVALIDATION_FAILED', existing);
    }
    if (typeof this.sessionManager.registerExternalSession !== 'function') {
      throw new LtxError(
        'SessionManager does not implement registerExternalSession — the existingSession path needs a newer @fabstir/sdk-core',
        'LTX_PREVALIDATION_FAILED', existing,
      );
    }
    this.assertConfidentialHost(hostAddress, existing, options.endpoint);   // before the session is adopted (1.39.19, 1.39.27)
    // Q8: ONE nodeHttpUrl must serve both postSessionAuth and this call — the normalisation and
    // the http(s)-only rule live in normalizeNodeHttpUrl (shared with the training path).
    const endpoint = normalizeNodeHttpUrl(options.endpoint);
    if (!endpoint) {
      throw new LtxError(
        `existingSession requires a plain http(s):// node endpoint, got: ${options.endpoint}`,
        'LTX_PREVALIDATION_FAILED', existing,
      );
    }
    const chainId = options.chainId ?? this.chainId;
    if (chainId === undefined) {
      throw new LtxError(
        'existingSession requires a chainId (options.chainId or the SDK default)',
        'LTX_PREVALIDATION_FAILED', existing,
      );
    }
    let entry: LtxEntry;
    let model: string;
    try {
      entry = this.entryIn(await this.validateJob(job, hostMetadata), job);
      model = this.modelOf(entry); // inside: every failure on this path carries the ids
    } catch (err: any) {
      // Preserve the precise code (LTX_PREVALIDATION_FAILED / LTX_BUNDLE_STALE) but add the ids.
      // `cause` is kept because this also catches transport failures from the S5 bundle read —
      // those are NOT "your job is invalid", and the distinction is only recoverable from cause.
      throw new LtxError(
        err?.message ?? 'LTX pre-validation failed',
        err instanceof LtxError ? err.code : 'LTX_PREVALIDATION_FAILED',
        { ...existing, cause: err },
      );
    }
    try {
      this.sessionManager.registerExternalSession({
        sessionId: existing.sessionId, jobId: existing.jobId, endpoint,
        hostAddress, model, chainId,
      });
    } catch (err: any) {
      if (err?.code === 'SESSION_JOB_IN_FLIGHT') throw LtxManager.jobInFlight(err, existing);
      if (HOST_GATE_CODES.has(err?.code)) throw new LtxError(err.message, err.code, { ...err.details, ...existing });   // 1.39.37
      throw err;
    }
    return { sessionId: existing.sessionId, jobId: existing.jobId, entry };
  }

  /** LTX jobs put keys in the host's hands: only a confidentialHosts host (1.39.19). The refusal as an LtxError. */
  private assertConfidentialHost(hostAddress: string, ids?: { sessionId: bigint; jobId: bigint }, endpoint?: string): void {
    try {
      this.sessionManager.assertRegionHost({ address: hostAddress, endpoint, job: 'ltx' });   // the storage region's hosts (1.39.27)
      this.sessionManager.assertConfidentialHost(hostAddress, 'ltx');
    } catch (err: any) {
      if (!HOST_GATE_CODES.has(err?.code)) throw err;
      throw new LtxError(err.message, err.code, { ...err.details, ...ids });
    }
  }

  /** The SDK's one-job-per-session refusal as an LtxError: its own code, which job holds the session, and the ids (1.39.14). */
  private static jobInFlight(err: any, ids: { sessionId: bigint; jobId: bigint }): LtxError {
    return new LtxError(err.message, 'SESSION_JOB_IN_FLIGHT', { inFlight: err.details?.inFlight, retryable: false, ...ids });
  }

  /** Reclaim a reserved deposit after proof timeout (GENERATION_FAILED/TIMEOUT) — Constraint 8. */
  async triggerSessionTimeout(jobId: number): Promise<any> {
    if (!this.paymentManager) {
      throw new LtxError('PaymentManager not available for triggerSessionTimeout', 'LTX_PREVALIDATION_FAILED');
    }
    return this.paymentManager.triggerSessionTimeout(jobId, this.chainId);
  }

  /**
   * Full orchestration: validate (pre-escrow) → estimate → session → submit → await ltx_complete.
   * Post-escrow tripwires: allowListVersion drift (LTX_BUNDLE_STALE) and billing over-claim (GENERATION_FAILED).
   *
   * With `options.existingSession` the session is adopted rather than created (vault/card-paid
   * path — no escrow, no wallet touch); everything from the submit onwards is identical.
   */
  async generate(
    job: LtxJob, hostAddress: string, hostMetadata: LtxBundleMetadata, options?: LtxSubmitOptions,
  ): Promise<LtxResult> {
    const { sessionId, jobId, entry, duration } = options?.existingSession
      ? await this.adoptExistingSession(job, hostAddress, hostMetadata, options.existingSession, options)
      : await this.openLtxSession(job, hostAddress, hostMetadata, options);
    try { // post-escrow: re-throw ANY failure with {sessionId, jobId} so the caller can triggerSessionTimeout(jobId) to reclaim
      const handle = await this.sessionManager.submitLtx(String(sessionId), job, this.clientWait(entry, options, duration));
      const result: LtxResult = await handle.result;
      if (result.allowListVersion !== undefined && Number(result.allowListVersion) !== Number(hostMetadata.allowListVersion)) {
        throw new LtxError(`allowListVersion drift: accepted ${result.allowListVersion} != validated ${hostMetadata.allowListVersion}`, 'LTX_BUNDLE_STALE');
      }
      const expectedTokens = ltxTokens(job);
      if (result.billing && result.billing.tokens > expectedTokens) {
        throw new LtxError(`billing over-claim: ${result.billing.tokens} > estimated ${expectedTokens}`, 'GENERATION_FAILED');
      }
      result.sessionId = sessionId; // receipts / reclaim / getProofSubmission reads
      result.jobId = jobId;
      result.seed = job.seed; // conditioning seed echoed for provenance (inputBinding proves the node used it)
      // Enrich the billing block for downstream clients: the wire pricePerToken can read "0", so restate the
      // authoritative on-chain price and derive gross. Best-effort — a price read must NEVER fail a delivered clip.
      try {
        const { pricePerToken } = await this.estimateCost(job, hostAddress, undefined, hostMetadata);
        result.billing.pricePerToken = pricePerToken.toString();
        result.billing.gross = tokensToUsdc(result.billing.tokens, pricePerToken).toString();
      } catch { /* billing enrichment is advisory; tokens, proofCID and seed are already surfaced */ }
      return result;
    } catch (err: any) {
      // Keep only the plain classifiers from the error's details — the node's code, the SDK's own reason and close code
      // (WS_CLOSED, 1.39.6): the rest can be a raw, circular WS error (not relayable).
      const details = err?.details ?? {};
      const kept = Object.fromEntries(
        RELAYED_DETAILS.filter((k) => ['string', 'number'].includes(typeof details[k])).map((k) => [k, details[k]]),
      );
      // The SDK's one-job-per-session refusal keeps its own code and says which job holds the session (1.39.14).
      if (err?.code === 'SESSION_JOB_IN_FLIGHT') throw LtxManager.jobInFlight(err, { sessionId, jobId });
      if (HOST_GATE_CODES.has(err?.code)) {   // the submit choke point (1.39.19, 1.39.27)
        throw new LtxError(err.message, err.code, { ...err.details, sessionId, jobId });
      }
      // The node's SESSION_SETTLED refusal (8.63.0) arrives from ltx-ws as GENERATION_FAILED with its node code: the
      // session takes no new work, so it is SESSION_NOT_ACTIVE, not a failed render (1.39.22 N2).
      if (err?.details?.nodeCode === 'SESSION_SETTLED' || err?.code === 'SESSION_SETTLED') {
        throw new LtxError(err.message, 'SESSION_NOT_ACTIVE',
          { ...kept, nodeReason: err?.details?.nodeReason, reason: 'SETTLED_BY_NODE', nodeCode: 'SESSION_SETTLED', retryable: false, sessionId, jobId });
      }
      // The settled-session guard (1.39.21): nothing was sent. Not a failed render: keep the code, reason and retryable.
      if (!(err instanceof LtxError) && (err?.code === 'SESSION_NOT_ACTIVE' || err?.code === 'SESSION_STATUS_UNREADABLE')) {
        throw new LtxError(err.message, err.code, { ...err.details, sessionId, jobId });
      }
      throw new LtxError(err?.message ?? 'LTX generation failed', err instanceof LtxError ? err.code : 'GENERATION_FAILED',
        { ...kept, sessionId, jobId });
    }
  }

  /**
   * Encrypt + upload input images to S5 (M1a). Returns capability CIDs (for job.images, order
   * preserved) and their keccak plaintext hashes (cached for verifyAttestation). Enforces the
   * bundle's imageMaxBytes fail-closed BEFORE any upload when host metadata is supplied.
   */
  async uploadImages(images: Uint8Array[], hostMetadata?: LtxBundleMetadata): Promise<{ cids: string[]; hashes: string[] }> {
    if (!this.storageManager) {
      throw new LtxError('StorageManager not available for uploadImages', 'LTX_PREVALIDATION_FAILED');
    }
    // Transport invariant (node-confirmed): the 256 KiB chunk scheme cannot represent an EXACT
    // chunk-multiple plaintext (and an empty image is meaningless) — fail closed before any upload.
    for (const [i, img] of images.entries()) {
      if (img.length === 0 || img.length % 262144 === 0) {
        throw new LtxError(`image[${i}] is ${img.length} bytes — an exact 256 KiB multiple (or empty) cannot be encrypted; re-encode the image (±1 byte)`, 'LTX_PREVALIDATION_FAILED');
      }
    }
    if (hostMetadata) {
      const maxBytes = (await this.resolveBundle(hostMetadata)).bounds.imageMaxBytes;
      if (maxBytes !== undefined) {
        for (const [i, img] of images.entries()) {
          if (img.length > maxBytes) {
            throw new LtxError(`image[${i}] is ${img.length} bytes > imageMaxBytes ${maxBytes}`, 'LTX_PREVALIDATION_FAILED');
          }
        }
      }
    }
    const cids: string[] = [];
    const hashes: string[] = [];
    for (const img of images) {
      const cid = await this.storageManager.uploadEncryptedBlob(img);
      const hash = ltxImageHash(img);
      this.imageHashCache.set(cid, hash);
      cids.push(cid);
      hashes.push(hash);
    }
    return { cids, hashes };
  }

  /**
   * Encrypt + upload input videos to S5 (BL3, IC-LoRA). Mirror of uploadImages: returns capability CIDs
   * (for job.videos, order preserved) and their keccak plaintext hashes (cached for verifyAttestation).
   * Fail-closed BEFORE any upload: the 256 KiB transport guard, the bundle's videoMaxBytes, and — when
   * the bundle constrains formats to mp4 only — an ISO-BMFF `ftyp` sniff.
   */
  async uploadVideos(videos: Uint8Array[], hostMetadata?: LtxBundleMetadata): Promise<{ cids: string[]; hashes: string[] }> {
    if (!this.storageManager) {
      throw new LtxError('StorageManager not available for uploadVideos', 'LTX_PREVALIDATION_FAILED');
    }
    for (const [i, vid] of videos.entries()) {
      if (vid.length === 0 || vid.length % 262144 === 0) {
        throw new LtxError(`video[${i}] is ${vid.length} bytes — an exact 256 KiB multiple (or empty) cannot be encrypted; re-encode the video (±1 byte)`, 'LTX_PREVALIDATION_FAILED');
      }
    }
    if (hostMetadata) {
      const bounds = (await this.resolveBundle(hostMetadata)).bounds;
      if (bounds.videoMaxBytes !== undefined) {
        for (const [i, vid] of videos.entries()) {
          if (vid.length > bounds.videoMaxBytes) {
            throw new LtxError(`video[${i}] is ${vid.length} bytes > videoMaxBytes ${bounds.videoMaxBytes}`, 'LTX_PREVALIDATION_FAILED');
          }
        }
      }
      // Format is host-authoritative on decode; when the bundle lists only mp4, fail closed on a missing ftyp box.
      const formats = bounds.videoFormats;
      if (formats && formats.length === 1 && formats[0] === 'mp4') {
        for (const [i, vid] of videos.entries()) {
          if (!(vid.length >= 8 && vid[4] === 0x66 && vid[5] === 0x74 && vid[6] === 0x79 && vid[7] === 0x70)) {
            throw new LtxError(`video[${i}] is not an mp4 (no ISO-BMFF 'ftyp' box at offset 4); bundle videoFormats=[${formats.join(',')}]`, 'LTX_PREVALIDATION_FAILED');
          }
        }
      }
    }
    const cids: string[] = [];
    const hashes: string[] = [];
    for (const vid of videos) {
      const cid = await this.storageManager.uploadEncryptedBlob(vid);
      const hash = ltxVideoHash(vid);
      this.videoHashCache.set(cid, hash);
      cids.push(cid);
      hashes.push(hash);
    }
    return { cids, hashes };
  }

  /** Fetch + decrypt the PRIVATE capability CIDs (result.frames), index-aligned to manifest.frameHashes. */
  async downloadFrames(result: LtxResult): Promise<Uint8Array[]> {
    if (!this.storageManager) {
      throw new LtxError('StorageManager not available for downloadFrames', 'LTX_PROOF_MISMATCH');
    }
    if (result.frames.length !== result.manifest.frameCount) {
      throw new LtxError(
        `frame count ${result.frames.length} != manifest.frameCount ${result.manifest.frameCount}`,
        'LTX_PROOF_MISMATCH',
      );
    }
    return Promise.all(result.frames.map((cid) => this.storageManager.downloadDecryptedByCID(cid)));
  }

  /**
   * Decrypt the single playable output container (H.264/MP4) to bytes — the helper's <jobId>.mp4.
   * Valid ONLY when the node emitted a single-file output (manifest.frameCount === 1, frames[0] is the
   * container). For an N-frame sequence (e.g. output "exr-sequence") there is NO single artefact — throws
   * with guidance to use downloadFrames() and encode client-side. outputCID is the key-less manifest, not
   * the video, so it is never decrypted here.
   */
  async downloadOutputVideo(result: LtxResult): Promise<Uint8Array> {
    if (!this.storageManager) {
      throw new LtxError('StorageManager not available for downloadOutputVideo', 'LTX_PREVALIDATION_FAILED');
    }
    if (result.manifest.frameCount !== 1 || result.frames.length !== 1) {
      throw new LtxError(
        `output is a ${result.manifest.frameCount}-frame sequence, not a single container — use downloadFrames() and encode client-side`,
        'LTX_PREVALIDATION_FAILED',
      );
    }
    return this.storageManager.downloadDecryptedByCID(result.frames[0]);
  }

  /**
   * Discover a host's CURRENT LTX allow-list bundle from its on-chain NodeRegistry metadata — the
   * authoritative source, so a long-running client can self-heal on LTX_BUNDLE_STALE without a config
   * edit + restart. Requires the node to publish `metadata.ltx = { allowListVersion, bundleHash, bundleCID }`
   * via updateMetadata. Feed the result straight into validateJob / generate / createLtxSession.
   */
  async getLtxBundleMetadata(hostAddress: string): Promise<LtxBundleMetadata> {
    if (!this.hostManager) {
      throw new LtxError('HostManager not available for getLtxBundleMetadata', 'LTX_PREVALIDATION_FAILED');
    }
    const info = await this.hostManager.getHostInfo(hostAddress);
    const ltx = info?.metadata?.ltx;
    if (!ltx || ltx.allowListVersion === undefined || !ltx.bundleHash || !ltx.bundleCID) {
      throw new LtxError(
        `host ${hostAddress} advertises no LTX bundle (metadata.ltx absent/incomplete) — the node must publish { allowListVersion, bundleHash, bundleCID } via updateMetadata`,
        'LTX_PREVALIDATION_FAILED',
      );
    }
    return { allowListVersion: Number(ltx.allowListVersion), bundleHash: ltx.bundleHash, bundleCID: ltx.bundleCID };
  }

  /**
   * The host's CURRENT allow-list bundle, authenticated to the advertised bundleHash — the templates
   * (with each one's imageInputs/videoInputs and their pinned semantic order) and the frames/fps/
   * resolution bounds. This is what a client form is built from: getLtxBundleMetadata returns only the
   * {version, hash, CID} pointer, and validateJob needs a job the caller cannot construct until it knows
   * these values. Feed the metadata from getLtxBundleMetadata straight in.
   */
  async getLtxBundle(hostMetadata: LtxBundleMetadata): Promise<LtxBundle> {
    if (!this.storageManager) {
      throw new LtxError('StorageManager not available for getLtxBundle', 'LTX_PREVALIDATION_FAILED');
    }
    return this.resolveBundle(hostMetadata);
  }

  /**
   * Verify M0 provenance. Input-binding is the LIVE check (throws LTX_INPUT_BINDING_MISMATCH);
   * integrity is inert until on-chain proof lands (Constraint 3); signature optional (Constraint 4);
   * merkle advisory. Pass options.sessionId to exercise the (inert) on-chain integrity compare.
   */
  async verifyAttestation(job: LtxJob, result: LtxResult, options?: { sessionId?: bigint; proofIndex?: number }): Promise<LtxVerification> {
    if (!this.storageManager) {
      throw new LtxError('StorageManager not available for verifyAttestation', 'LTX_INPUT_BINDING_MISMATCH');
    }
    const att = await this.storageManager.getByCID(result.proofCID);

    // (1) input-binding — the live check. Image/video templates: re-derive the plaintext hashes from the
    // job's own capability CIDs (decrypt → keccak) so verification is self-contained. The dispatcher picks
    // v1/v2/v3 from the supplied counts (validateJob already gated them to the template's declared counts).
    const imgs = job.images ?? [];
    const imageHashes = await Promise.all(imgs.map(async (cid) =>
      this.imageHashCache.get(cid) ?? ltxImageHash(await this.storageManager.downloadDecryptedByCID(cid))));
    const vids = job.videos ?? [];
    const videoHashes = await Promise.all(vids.map(async (cid) =>
      this.videoHashCache.get(cid) ?? ltxVideoHash(await this.storageManager.downloadDecryptedByCID(cid))));
    if (ltxInputCommitmentFor(job, imgs.length, imageHashes, vids.length, videoHashes).toLowerCase() !== String(att.inputCommitment).toLowerCase()
      || String(att.templateHash).toLowerCase() !== job.templateHash.toLowerCase()) {
      throw new LtxError('inputCommitment/templateHash does not match the submitted job (params, images, or videos)', 'LTX_INPUT_BINDING_MISMATCH');
    }

    // (2) integrity — live when a proof exists on-chain; skips cleanly otherwise (Constraint 3)
    let integrity: 'ok' | 'skipped' = 'skipped';
    if (options?.sessionId != null && this.jobMarketplace) {
      // one proof per clip: index 0 for the single-clip generate() flow; callers reusing a session pass the ordinal.
      // NB the contract REVERTS ("Bad index") for an empty proof slot — treat any read failure as no-proof-yet.
      let proof: any = null;
      try {
        proof = await this.jobMarketplace.getProofSubmission(options.sessionId, options.proofIndex ?? 0);
      } catch { /* no proof at this index (or read failure) → integrity stays 'skipped' */ }
      const onChain: string | undefined = proof?.proofHash;
      if (onChain && !/^0x0*$/.test(onChain)) {
        const raw = await this.storageManager.getRawBytes(result.proofCID);
        if (ltxProofHash(raw).toLowerCase() !== onChain.toLowerCase()) {
          throw new LtxError('proofHash mismatch: sha256(stored bytes) != on-chain', 'LTX_PROOF_MISMATCH');
        }
        integrity = 'ok';
      }
    }

    // (3) signature — optional (runtime attestation is unsigned in M0)
    const signer = att.signature ? recoverLtxSigner(att) : null;
    const signatureValid = att.signature ? signer?.toLowerCase() === String(att.host).toLowerCase() : null;

    // (4) merkle — advisory conformance
    const merkleValid = ltxMerkleRoot(result.manifest.frameHashes).toLowerCase() === String(result.manifest.merkleRoot).toLowerCase();
    return { inputBinding: true, merkleValid, integrity, signer, signatureValid };
  }

  /** Fetch + authenticate the advertised bundle; cache by bundleHash (refetch only on drift). */
  private async resolveBundle(meta: LtxBundleMetadata): Promise<LtxBundle> {
    if (this.bundleCache && this.bundleCache.bundleHash.toLowerCase() === meta.bundleHash.toLowerCase()) {
      return this.bundleCache;
    }
    if (!meta.bundleCID) {
      throw new LtxError('Host advertises no bundleCID (bundle transport pending)', 'LTX_BUNDLE_STALE');
    }
    const fetched = await this.storageManager.getByCID(meta.bundleCID);
    if (canonicalBundleHash(fetched).toLowerCase() !== meta.bundleHash.toLowerCase()) {
      throw new LtxError('Fetched bundle does not authenticate to advertised bundleHash', 'LTX_BUNDLE_STALE');
    }
    if (Number(fetched.allowListVersion) !== Number(meta.allowListVersion)) throw new LtxError('Advertised allowListVersion does not match the authenticated bundle', 'LTX_BUNDLE_STALE');
    if (!Array.isArray(fetched.templates) || !fetched.bounds) throw new LtxError('Authenticated bundle is structurally malformed', 'LTX_PREVALIDATION_FAILED');
    const bundle: LtxBundle = { ...(fetched as LtxBundle), bundleHash: meta.bundleHash };
    this.bundleCache = bundle;
    return bundle;
  }

  /**
   * A VFX Passes job renders for up to two hours, and the node abandons a job whose client socket goes (0 tokens: the
   * user is refunded and the render lost, the host eats the GPU time) — so wait at least as long as its session lives:
   * the duration it opened with, else (a card session) the default passes session (1.39.6; past the session nothing is
   * paid). LTX jobs keep submitLtx's own default.
   */
  private clientWait(
    entry: LtxEntry, options: LtxSubmitOptions | undefined, sessionDuration: number | undefined,
  ): LtxSubmitOptions | undefined {
    if (entry.sidecar !== 'relight') return options;
    const asked = (options?.timeoutMs ?? 0) > 0 ? options!.timeoutMs! : 0; // a NaN is no wait; Infinity is the longest
    return { ...options, timeoutMs: Math.max(asked, (sessionDuration ?? RELIGHT_SESSION_DURATION) * 1000) };
  }

  /** The job's entry in an authenticated bundle; a template not in it is refused. */
  private entryIn(bundle: LtxBundle, job: LtxJob): LtxEntry {
    const tpl = bundle.templates.find((t) => t.templateId === job.templateId);
    if (!tpl) throw new LtxError(`Template ${job.templateId} not allow-listed`, 'LTX_PREVALIDATION_FAILED');
    return tpl;
  }

  /**
   * The model a job is priced, escrowed and registered on: its entry's, ltxModelIdFor(templateId, sidecar) — the node's
   * own derivation and the model it checks a session against (a job of another model is refused after the session is
   * opened). One manager serves every template and family.
   */
  private modelOf(entry: LtxEntry): string {
    return ltxModelIdFor(entry.templateId, entry.sidecar);
  }
}

/** The node's output kinds (OutputKind): exr-sequence = the single H.264 artefact, exr-frames = per-frame 16-bit EXR. */
const LTX_OUTPUT_KINDS: readonly string[] = ['exr-sequence', 'exr-frames'];

/** Slow Motion's speed range (node 8.60.5, before accept); NaN fails both comparisons, ±Infinity one. */
const LTX_SPEED_MIN = 0.025;
const LTX_SPEED_MAX = 1.0;

/** A VFX Passes session's default lifetime, seconds: all five passes over 15 s of footage render for up to two hours. */
const RELIGHT_SESSION_DURATION = 14400;

/** The error details generate relays beside the session ids: plain values only. */
const RELAYED_DETAILS = ['nodeCode', 'reason', 'closeCode'] as const;

/** An LTX session as generate uses it; `duration` is set only where the SDK opened the session. */
type OpenedLtxSession = { sessionId: bigint; jobId: bigint; entry: LtxEntry; duration?: number };

/** Named size rules a v26 entry may carry (the node applies the same table). */
const LTX_RESOLUTION_RULES = new Map<unknown, (w: number, h: number) => boolean>([
  // Both sides divisible by 64, at most 1920 on the long side, at most 1920 × 1088 pixels.
  ['div64-fhd', (w, h) => w % 64 === 0 && h % 64 === 0 && Math.max(w, h) <= 1920 && w * h <= 1920 * 1088],
  // Refine Details: the OUTPUT is at most 1536 × 1024 (2× of 768 × 512), on the /64 grid, either orientation.
  ['refine-hd', (w, h) => w % 64 === 0 && h % 64 === 0 && Math.max(w, h) <= 1536 && w * h <= 1536 * 1024],
  // Refine Details at 4K: the OUTPUT is at most 3840 × 2176 (2× of 1920 × 1088), on the /64 grid, either orientation.
  ['div64-uhd', (w, h) => w % 64 === 0 && h % 64 === 0 && Math.max(w, h) <= 3840 && w * h <= 3840 * 2176],
  // VFX Passes: the relight model runs at a fixed size; only 1920 × 1088 is billed for it.
  ['relight-fhd', (w, h) => w === 1920 && h === 1088],
]);
