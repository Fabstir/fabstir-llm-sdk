// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Shared types for browser-compatible SDK
 * All types must be browser-safe (no Node.js specific types)
 */

import { ethers } from 'ethers';

// ============= Core Types =============

export interface SDKConfig {
  rpcUrl?: string;
  contractAddresses?: {
    jobMarketplace: string;
    nodeRegistry: string;
    fabToken: string;
    usdcToken: string;
    hostEarnings?: string;
    paymentEscrow?: string;
    proofSystem?: string;
    baseAccountFactory?: string;
  };
  mode?: 'production' | 'development' | 'test';
  network?: NetworkConfig;
}

export interface NetworkConfig {
  chainId: number;
  name: string;
  rpcUrl: string;
  explorer?: string;
}

export class SDKError extends Error {
  code: string;
  details?: any;

  constructor(message: string, code: string = 'SDK_ERROR', details?: any) {
    super(message);
    this.name = 'SDKError';
    this.code = code;
    this.details = details;
  }
}

// ============= Delegate Authorization Types (delegate-pays) =============

/** Params for PaymentManager.createDelegateAuthorization (Sub-phase 1.1). */
export interface CreateDelegateAuthParams {
  /** Delegate (hot EOA) address to authorize. */
  delegate: string;
  /** On-chain USDC allowance cap, in token base units (the hard ceiling). */
  allowanceCap: bigint;
  /** ERC-20 token; defaults to the chain's USDC. Native/zero is rejected. */
  token?: string;
  chainId?: number;
}

/** Result of createDelegateAuthorization — tx hash for each on-chain action. */
export interface DelegateAuthorizationResult {
  approveTxHash: string;
  authorizeTxHash: string;
}

/** Params for PaymentManager.getDelegateAuthorization. */
export interface GetDelegateAuthParams {
  payer: string;
  delegate: string;
  token?: string;
  chainId?: number;
}

/** Authorization status + live remaining allowance (token base units). */
export interface DelegateAuthorizationStatus {
  authorized: boolean;
  remaining: bigint;
}

/** Params for PaymentManager.revokeDelegate (bundles deauthorize + approve(0)). */
export interface RevokeDelegateParams {
  delegate: string;
  token?: string;
  chainId?: number;
}

/** Result of revokeDelegate — tx hash for each bundled on-chain action. */
export interface RevokeDelegateResult {
  revokeTxHash: string;
  approveTxHash: string;
}

// ============= Authentication Types =============

export interface AuthResult {
  signer: ethers.Signer;
  userAddress: string;
  eoaAddress?: string;
  s5Seed: string;
  network?: { chainId: number; name: string };
  isSmartWallet?: boolean;
}

export interface AuthOptions {
  privateKey?: string;
  rpcUrl?: string;
  useSmartWallet?: boolean;
  sponsorDeployment?: boolean;
  paymasterUrl?: string;
}

export type WalletProvider = 'metamask' | 'coinbase' | 'private-key';

// ============= Payment Types =============

export type PaymentMethod = 'ETH' | 'USDC' | 'FAB';

export interface PaymentOptions {
  method: PaymentMethod;
  amount: bigint;
  tokenAddress?: string;
}

export interface JobCreationRequest {
  model: string;
  prompt: string;
  provider?: string;
  maxTokens?: bigint;
  seed?: bigint;
  payment: PaymentOptions;
}

export interface JobResult {
  jobId: bigint;
  txHash: string;
  status: 'pending' | 'completed' | 'failed';
  result?: string;
  error?: string;
}

// ============= Storage Types =============

export interface StorageOptions {
  /**
   * Encrypt the payload at rest (XChaCha20-Poly1305, performed by FS5).
   * DEFAULTS TO TRUE — omitting this must fail safe, not fail open.
   * Pass `false` to deliberately publish plaintext.
   */
  encrypt?: boolean;
  /** NOT IMPLEMENTED — passing `true` throws rather than silently recording a lie. */
  compress?: boolean;
  metadata?: Record<string, any>;
  /**
   * Full S5 path to write to, e.g. `home/platformless/clips/job-42.mp4`.
   * Omit to default into the legacy `home/conversations/<userAddress>/` namespace.
   * Non-conversation data should always set this.
   */
  path?: string;
}

export interface StorageResult {
  /**
   * NOTE: for `store()` this is a storage KEY (`<timestamp>-<random>`), not a content
   * address — it cannot be verified or deduplicated. For a real content-addressed CID,
   * use `uploadEncryptedBlob()` / `downloadDecryptedByCID()`.
   */
  cid: string;
  url: string;
  size: number;
  timestamp: number;
  /** Resolvable S5 path the data was actually written to. */
  path?: string;
  /** Whether the payload was actually encrypted at rest. Reflects the real call, never a claim. */
  encrypted?: boolean;
}

export interface ConversationData {
  id: string;
  messages: Message[];
  metadata: Record<string, any>;
  createdAt: number;
  updatedAt: number;
}

export interface Message {
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  metadata?: Record<string, any>;
}

// ============= Image Types =============

export type ImageFormat = 'png' | 'jpeg' | 'webp' | 'gif';

export interface ImageAttachment {
  data: string;
  format: ImageFormat;
}

/** Controls model reasoning mode per-request (host v8.17.0+). Omit for default behavior. */
export type ThinkingMode = 'enabled' | 'disabled' | 'low' | 'medium' | 'high';

/**
 * A session settled (1.39.51, `sessionManager.onSessionSettled`): it takes no more work; open a new one (Continue Chat).
 * `reason` is the node's (`expired`, `last_connection_closed`, `settled_on_chain`, …), `refused` (its SESSION_SETTLED
 * refusal), `settled_at_init` (an init's acknowledgement said `settled: true`, node 8.81.0; 1.39.54), or `chain` (the
 * SDK's own read).
 */
export interface SessionSettledEvent {
  sessionId: bigint;
  jobId: bigint;
  reason: string;
}

/** The refund of a session its host refused by its access rule (1.39.52 H2): see SessionManager.getRefusedSessionRefund. */
export type RefusedSessionRefund =
  | { outcome: 'completed'; txHash: string }
  | { outcome: 'timed-out'; txHash: string }
  | { outcome: 'already-ended'; status: number }
  | { outcome: 'not-depositor'; depositor: string }
  | { outcome: 'early-fee'; minTokensFee: bigint }
  | { outcome: 'failed'; error: Error };

export interface PromptOptions {
  images?: ImageAttachment[];
  /** Controls model thinking/reasoning mode per-request. Omit for default. */
  thinking?: ThinkingMode;
  /** Sampling temperature (0.0–2.0). Higher = more random. Omit for SDK default (0.7). Node validates the range. */
  temperature?: number;
  /** Maximum tokens to generate for this prompt. Omit for the SDK default (LLM_MAX_TOKENS, 32768 unless set in the
   *  environment; 4000 before 1.39.40). `null` = send no limit: the node's own default applies (4000 before node
   *  8.67.7, the remaining context from it). Encrypted sessions on sendPromptStreaming only: REST and unencrypted
   *  prompts refuse null (MAX_TOKENS_REQUIRED). */
  maxTokens?: number | null;
  /** The sampling seed: a whole number 0..4294967294 (MAX_PROMPT_SEED; else INVALID_PARAMETER before contact). Absent: the
   *  node draws a random one. Node 8.67.11+ reads it; older nodes ignore it (1.39.42). */
  seed?: number;
  /**
   * The prompt is the WHOLE conversation, held by the caller (node 8.72.0, feature `client-held-conversation-mark`;
   * 1.39.50): the host puts no stored history in front of it and stores nothing of the turn. Off by default: a chat
   * whose history the host holds (one user turn at a time) must leave it off. Encrypted sessions only; older hosts
   * ignore it (check the marker before relying on it).
   */
  clientHeldConversation?: boolean;
  /** false: never route this prompt to image generation by its text (1.39.41). Default: the text is checked, as before. */
  imageIntent?: boolean;
  /** Called once when token usage info is available (on stream_end or response completion) */
  onTokenUsage?: (usage: TokenUsageInfo) => void;
  /** Called when image generation intent is auto-detected and image is generated */
  onImageGenerated?: (result: import('./image-generation.types').ImageGenerationResult) => void;
  /** The user's own text (before any RAG context injection). Decides whether to search the web, and is the query
   *  (1.39.2). Image-generation routing does not read it. */
  rawQuery?: string;
  /** false → this exchange is not appended to the S5 conversation log (e.g. an extraction prompt). */
  conversationLog?: boolean;
  /** true / false forces web search on / off for this prompt, over the session's `webSearch` config (Milestone B D30).
   *  Images still turn it off. Omit to let the session config and the user's text decide. */
  webSearch?: boolean;
  /** AbortSignal to stop in-progress streaming inference. Resolves with partial response. */
  signal?: AbortSignal;
  /** Called when context utilization >= threshold. UI should trim history before next prompt. */
  onContextWarning?: (usage: TokenUsageInfo) => void;
  /** Fraction at which onContextWarning fires (default 0.8). Set to 1.0 to disable. */
  contextWarningThreshold?: number;
  /** Called when pre-prompt host health check detects degraded/unhealthy host */
  onHostHealthWarning?: (health: HostHealthInfo) => void;
  /** Called before each chat prompt frame is sent, with what the host said at the session's latest acked init
   *  (1.39.39): how many messages it held then, and when (`at`). The init may be this call's or an earlier one's. Not
   *  called while no init has been acked, on an unencrypted session, or when the prompt is routed to image generation;
   *  `getSessionInitInfo()` has the same value at any time. It cannot change the prompt being sent. */
  onSessionInit?: (info: SessionInitInfo) => void;
  /** Called when host reports proof/checkpoint status after inference */
  onSessionStatus?: (status: SessionStatusInfo) => void;
  /** Called when the host starts summarising the earlier messages of a long chat before it answers (node 8.68.0
   *  `history_compaction` frame; 1.39.44). At most once per prompt, before the first token; encrypted chat only. There is
   *  no "done" call: the first token is the sign. The first-token timer is re-armed (once) when it arrives, with the
   *  host's limit_secs on top from node 8.68.1 (1.39.45). A callback
   *  that throws is logged and does not stop the prompt. */
  onHistoryCompaction?: (info: HistoryCompactionInfo) => void;
}

/** The host started summarising earlier messages for this prompt (1.39.44). `at`: when the SDK got the frame (ms). */
export interface HistoryCompactionInfo {
  state: 'started';
  at: number;
}

// ============= Token Usage Types =============

export interface TokenUsageInfo {
  /** LLM tokens generated by the main model */
  llmTokens: number;
  /** VLM sidecar tokens for image OCR + description (0 if no images, and 0 on a host whose own model reads the images,
   *  node 8.69.0: see imageTokens) */
  vlmTokens: number;
  /** Image generation token equivalent (generationUnits * 1000, 0 if no image gen) */
  imageGenTokens: number;
  /** Total billed tokens: llmTokens + vlmTokens + imageGenTokens */
  totalTokens: number;
  /** Tokens in the prompt sent to the model (from node usage.prompt_tokens) */
  promptTokens?: number;
  /** Model's maximum context window size (from node usage.context_window_size) */
  contextWindowSize?: number;
  /** 0.0-1.0 ratio: (promptTokens + completionTokens) / contextWindowSize */
  contextUtilization?: number;
  /** Why generation stopped: "stop" (natural), "length" (max_tokens hit), "cancelled" */
  finishReason?: 'stop' | 'length' | 'cancelled';
  /** Messages the host had stored for the session when it built this prompt, before the new turn (node 8.67.6
   *  usage.history_messages_held; one message = one user turn or one reply). 0 = the host held nothing. `undefined` =
   *  unknown (an older node, or a prompt answered without the stored conversation): never treat it as 0. */
  historyMessagesHeld?: number;
  /** How many of those were in the model's input: always the most recent ones. Fewer than held = the model did not see
   *  the start of the conversation. Reported together with historyMessagesHeld or not at all. */
  historyMessagesUsed?: number;
  /** How many of the held messages a host-written summary in this turn's input stands for (node 8.68.0
   *  usage.history_messages_summarised; 1.39.44): always the oldest ones. 0 = no summary was used. summarised + used <=
   *  held. `undefined` = unknown (a node before 8.68.0, or no held/used pair): never treat it as 0. */
  historyMessagesSummarised?: number;
  /** The host's own count of this reply's tokens (stream_end usage.completion_tokens; 1.39.53 CS1 S3). */
  completionTokens?: number;
  /**
   * Tokens the host will still serve on the session's deposit after this reply, by its own count (node 8.80.0
   * stream_end deposit_tokens_left; 1.39.53 CL1), on a complete, deposit-cut or stopped reply. 0 = the next prompt is
   * refused DEPOSIT_EXHAUSTED. `undefined` = no figure this time: keep the last one. Passed through untouched: before the
   * session's first claim it can fall by up to 900 more than the reply used, once; after a stop it can be one token low.
   */
  depositTokensLeft?: number;
  /**
   * Node 8.78.0 (1.39.52 A1): the attachments of the messages BEFORE the window (the summarised part), each as
   * `[message, ordinal]`. `message` is the index of a stored message (0 = the first the host holds); `ordinal` counts
   * that message's `=== FILE: … ===` blocks in text order (or its images in the order they were sent), from 0.
   * `…Kept`: in full in the model's input this turn; `…Dropped`: not. An empty array is meaningful (none of that kind).
   * All four are present together or all undefined (an older node, or a turn the feature does not apply to: then a
   * document before the window is not in view). Passed through unchanged; the only check is message < held − used.
   */
  historyDocumentsKept?: Array<[number, number]>;
  historyDocumentsDropped?: Array<[number, number]>;
  historyImagesKept?: Array<[number, number]>;
  historyImagesDropped?: Array<[number, number]>;
  /** Context the images in this turn's input take (node 8.69.0 usage.image_tokens; 1.39.46): the new message's images and
   *  those the host still holds from earlier messages. NOT billed and not in totalTokens; not imageGenTokens. Absent on a
   *  turn without images, an older node, or an invalid count: never treat absent as 0. */
  imageTokens?: number;
  /** Images a regenerate took over from the message it redid (node 8.69.0 usage.images_carried). Same presence rule. */
  imagesCarried?: number;
  /**
   * The reply was cut because the session's deposit is used up (node 8.75.0; finishReason is then 'length'). Absent
   * otherwise, so a reply cut by max_tokens has no such flag. The next prompt on the session is refused
   * DEPOSIT_EXHAUSTED: open a new session (1.39.51).
   */
  depositExhausted?: boolean;
}

/** What the host said when a session was initialised on a connection (session_init_ack; 1.39.39). */
export interface SessionInitInfo {
  /** Messages the host holds for the session at that moment (node 8.67.6). 0 = nothing: a new session, or the host
   *  restarted. `undefined` = unknown (an older node): never treat it as 0. */
  historyMessagesHeld?: number;
  /** Tokens the host will still serve on the session's deposit, by its own count (node 8.80.0 deposit_tokens_left;
   *  1.39.53 CL1): present when the host already holds a count. 0 = the next prompt is refused DEPOSIT_EXHAUSTED.
   *  `undefined` = no figure (a new session, a host restart, an older node): keep your own. */
  depositTokensLeft?: number;
  /** The host has settled the session or begun to (node 8.81.0 settled: true; 1.39.54 RG1): the session is over; offer a
   *  new one. When present, depositTokensLeft is left out. Absent = this host has not settled it. */
  settled?: true;
  /** When the ack arrived (ms since the epoch). */
  at: number;
}

export interface ContextInfo {
  promptTokens: number;
  completionTokens: number;
  contextWindowSize: number;
  utilization: number;
  finishReason: 'stop' | 'length' | 'cancelled' | null;
}

// ============= Host Health Types =============

export type HostHealthStatus = 'healthy' | 'degraded' | 'unhealthy' | 'unreachable';

export interface HostHealthInfo {
  status: HostHealthStatus;
  issues: string[];
  checkedAt: number;
}

export interface BackgroundOpStatus {
  status: 'success' | 'failed';
  error?: string;
}

export interface ProofStatus extends BackgroundOpStatus {
  proofId?: string;
  sizeBytes?: number;
}

export interface CheckpointStatus extends BackgroundOpStatus {
  checkpointIndex?: number;
}

export interface SessionStatusInfo {
  sessionId: string;
  proof?: ProofStatus;
  checkpoint?: CheckpointStatus;
  timestamp: number;
}

// ============= Session Types =============

export interface SessionConfig {
  depositAmount: string;
  pricePerToken: number;
  proofInterval: number;
  duration: number;
  minBalance?: string;
}

export interface SessionJob {
  sessionId: bigint;
  jobId: bigint;
  user: string;
  provider: string;
  model: string;
  deposit: bigint;
  tokensUsed: number;
  isActive: boolean;
  startTime: number;
  endTime: number;
}

export interface CheckpointProof {
  checkpoint: number;
  tokensGenerated: number;
  proofData: string;
  timestamp: number;
}

// ============= Delta-Based Checkpoint Types =============
// Used for conversation recovery from node-published checkpoints

/**
 * A single conversation checkpoint delta stored by the node.
 * Contains only the messages since the last checkpoint (not cumulative).
 */
export interface CheckpointDelta {
  /** Session identifier */
  sessionId: string;
  /** Zero-based index of this checkpoint */
  checkpointIndex: number;
  /** On-chain proof hash for verification */
  proofHash: string;
  /** Token position at start of this delta */
  startToken: number;
  /** Token position at end of this delta */
  endToken: number;
  /** Messages in this delta (only new since last checkpoint) */
  messages: Message[];
  /** EIP-191 signature by host wallet */
  hostSignature: string;
}

/**
 * Entry in the checkpoint index pointing to a delta.
 */
export interface CheckpointIndexEntry {
  /** Zero-based index of this checkpoint */
  index: number;
  /** On-chain proof hash for verification */
  proofHash: string;
  /** S5 CID pointing to the CheckpointDelta (camelCase per convention) */
  deltaCid: string;
  /** S5 CID pointing to the proof data (optional) */
  proofCid?: string;
  /** [startToken, endToken] range for this checkpoint */
  tokenRange: [number, number];
  /** Unix timestamp when checkpoint was created */
  timestamp: number;
}

/**
 * Index of all checkpoints for a session, published by the host.
 */
export interface CheckpointIndex {
  /** Session identifier */
  sessionId: string;
  /** Host's Ethereum address */
  hostAddress: string;
  /** Array of checkpoint entries */
  checkpoints: CheckpointIndexEntry[];
  /** EIP-191 signature by host wallet over messages content */
  messagesSignature: string;
  /** EIP-191 signature by host wallet over checkpoints array */
  checkpointsSignature: string;
}

/**
 * Result of recovering a conversation from checkpoints.
 */
export interface RecoveredConversation {
  /** Merged messages from all deltas */
  messages: Message[];
  /** Total token count from last checkpoint */
  tokenCount: number;
  /** Checkpoint entries used for recovery */
  checkpoints: CheckpointIndexEntry[];
}

/**
 * Encrypted checkpoint delta (Phase 8).
 * Host encrypts delta with user's recovery public key before S5 upload.
 * Only user can decrypt during recovery.
 */
export interface EncryptedCheckpointDelta {
  /** Must be true for encrypted deltas */
  encrypted: true;
  /** Encryption version (currently 1) */
  version: number;
  /** User's recovery public key (echoed back for verification) */
  userRecoveryPubKey: string;
  /** Host's ephemeral public key for ECDH (compressed, 0x-prefixed) */
  ephemeralPublicKey: string;
  /** 24-byte nonce for XChaCha20 (hex, 48 chars) */
  nonce: string;
  /** Encrypted CheckpointDelta JSON (hex) */
  ciphertext: string;
  /** EIP-191 signature over keccak256(ciphertext) */
  hostSignature: string;
}

// ============= Blockchain Checkpoint Types (Phase 9) =============

/**
 * Checkpoint entry parsed from blockchain ProofSubmitted event.
 * Used for decentralized checkpoint recovery without requiring host to be online.
 */
export interface BlockchainCheckpointEntry {
  /** Job/session ID from the event */
  jobId: bigint;
  /** Host address that submitted the proof */
  host: string;
  /** Number of tokens claimed in this proof */
  tokensClaimed: bigint;
  /** Keccak256 hash of the proof data */
  proofHash: string;
  /** S5 CID of the STARK proof data */
  proofCID: string;
  /** S5 CID of the checkpoint delta (NEW in Phase 9) */
  deltaCID: string;
  /** Block number where the event was emitted */
  blockNumber: number;
  /** Transaction hash that emitted the event */
  transactionHash: string;
}

/**
 * Options for querying ProofSubmitted events from blockchain.
 */
export interface CheckpointQueryOptions {
  /** Start block for event query (default: 0) */
  fromBlock?: number;
  /** End block for event query (default: 'latest') */
  toBlock?: number | 'latest';
}

// ============= Host Types =============
// NOTE: HostInfo and other host types have been moved to types/models.ts
// to support the new model governance architecture. Import from there instead.

export interface MetricsSubmitResult {
  stored: boolean;
  location: 'local' | 'contract' | 'service';
  timestamp: number;
  transactionHash?: string;
}

// ============= Treasury Types =============

export interface TreasuryInfo {
  balance: bigint;
  totalDeposits: bigint;
  totalWithdrawals: bigint;
  feePercentage: number;
}

export interface TreasuryTransaction {
  type: 'deposit' | 'withdrawal' | 'fee';
  amount: bigint;
  token: string;
  from?: string;
  to?: string;
  txHash: string;
  timestamp: number;
}

// ============= Event Types =============

export interface EventCallback<T = any> {
  (data: T): void;
}

export interface EventEmitter {
  on(event: string, callback: EventCallback): void;
  off(event: string, callback: EventCallback): void;
  emit(event: string, data: any): void;
  once(event: string, callback: EventCallback): void;
}

// ============= Transaction Types =============

export interface TransactionOptions {
  gasLimit?: bigint;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  value?: bigint;
  nonce?: number;
}

export interface TransactionResult {
  hash: string;
  from: string;
  to: string;
  value: bigint;
  gasUsed: bigint;
  status: 'success' | 'failed';
  blockNumber: number;
  confirmations: number;
}

// ============= Utility Types =============

export type Awaitable<T> = T | Promise<T>;

export type Optional<T> = T | undefined;

export type Nullable<T> = T | null;

export type DeepPartial<T> = {
  [P in keyof T]?: T[P] extends object ? DeepPartial<T[P]> : T[P];
};

export type RequireAtLeastOne<T, Keys extends keyof T = keyof T> =
  Pick<T, Exclude<keyof T, Keys>> &
  { [K in Keys]-?: Required<Pick<T, K>> & Partial<Pick<T, Exclude<Keys, K>>> }[Keys];

// ============= Constants =============

export const SUPPORTED_CHAINS = {
  BASE_SEPOLIA: 84532,
  BASE: 8453,
  ETHEREUM: 1,
  SEPOLIA: 11155111,
} as const;

export const DEFAULT_GAS_LIMIT = 500000n;
export const DEFAULT_PROOF_INTERVAL = 1000; // Proof checkpoints every 1000 tokens (production default)
export const DEFAULT_SESSION_DURATION = 86400; // 24 hours
export const DEFAULT_STAKE_AMOUNT = '1000'; // 1000 FAB tokens

// ============= Type Guards =============

export function isSDKError(error: any): error is SDKError {
  return error instanceof SDKError;
}

export function isBigInt(value: any): value is bigint {
  return typeof value === 'bigint';
}

export function isValidAddress(address: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(address);
}

export function isValidTransactionHash(hash: string): boolean {
  return /^0x[a-fA-F0-9]{64}$/.test(hash);
}

// ============= User Settings Types =============

export * from './settings.types';

// ============= RAG WebSocket Types =============

export * from './rag-websocket';

// ============= Permission Types =============

export * from './permissions.types';

// ============= Model Types =============

export type { ModelPricing, ModelWithAvailability, PriceRange } from './models';

// ============= Web Search Types =============

export * from './web-search.types';

// ============= Proof Types (Security Audit Migration) =============

export * from './proof.types';

// ============= Image Generation Types =============

export * from './image-generation.types';

// ============= Transcoding Types =============

export * from './transcode.types';

// ============= LTX Video Sidecar Types (M0) =============

export * from './ltx.types';

// ============= Moderation Publish Gate Types (M3 — ships dark) =============
// ⚠️ NOT a security control until M5 signing — see src/moderation/gate.ts.

export * from './moderation.types';
// ============= Training M0 Types (LoRA/QLoRA fine-tune) =============
// Wire shapes frozen in docs/node-reference/DESIGN-TRAINING-M0-INTERFACE.md v0.3.12.

export * from './training.types';
export * from './tool-calling.types';
