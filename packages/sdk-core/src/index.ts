// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * @fabstir/sdk-core - Browser-compatible SDK for Fabstir P2P LLM marketplace
 * 
 * This package provides browser-safe components for interacting with the
 * Fabstir marketplace, including contract interactions, wallet management,
 * and storage capabilities.
 */

// Main SDK class
export { FabstirSDKCore } from './FabstirSDKCore';
export type { FabstirSDKCoreConfig, BaseAccountApproval, BaseAccountSignIn } from './FabstirSDKCore';

// Factory pattern - commented out to avoid sdk-node imports in browser
// export { 
//   FabstirSDKFactory,
//   createFabstirSDK,
//   createAutoSDK
// } from './factory/FabstirSDKFactory';
// export type { SDKFactoryConfig, SDKEnvironment } from './factory/FabstirSDKFactory';

// Compatibility layer - commented out temporarily
// export { FabstirSDK } from './compat/FabstirSDKCompat';

// Export browser-compatible managers
export { AuthManager } from './managers/AuthManager';
export { PaymentManager } from './managers/PaymentManager';
export { PaymentManager as PaymentManagerMultiChain } from './managers/PaymentManagerMultiChain';
export { StorageManager } from './managers/StorageManager';
export type { S5ConnectionStatus, SyncStatus } from './managers/StorageManager';
export { SessionManager } from './managers/SessionManager';
export { SessionGroupManager } from './managers/SessionGroupManager';
export type { ISessionGroupManager } from './interfaces/ISessionGroupManager';
// FC1.6 session-auth: consumers import these to type the /fiat/session response
// they pass straight through to registerDelegatedSession / postSessionAuth.
export type { SessionAuthorisation, DelegatedSessionConfig, ExternalSessionConfig, ExtendedSessionConfig } from './managers/SessionManager';
export { LtxManager } from './managers/LtxManager';
export {
  HostManager,
  // PRICE_PRECISION constant (1000x multiplier for sub-$1/million pricing)
  PRICE_PRECISION,
  // Native token pricing (ETH/BNB)
  MIN_PRICE_NATIVE,
  MAX_PRICE_NATIVE,
  DEFAULT_PRICE_NATIVE,
  // Stablecoin pricing (USDC)
  MIN_PRICE_STABLE,
  MAX_PRICE_STABLE,
  DEFAULT_PRICE_STABLE,
  // Legacy constants (backward compatibility)
  MIN_PRICE_PER_TOKEN,
  MAX_PRICE_PER_TOKEN,
  DEFAULT_PRICE_PER_TOKEN,
  DEFAULT_PRICE_PER_TOKEN_NUMBER,
  // A host's own access rule (1.39.51): whether it admits an account
  hostAdmits
} from './managers/HostManager';
export { TreasuryManager } from './managers/TreasuryManager';

// Model governance managers
export { ModelManager } from './managers/ModelManager';
export { ClientManager } from './managers/ClientManager';

// Permission and collaboration managers
export { PermissionManager } from './managers/PermissionManager';
export { PermissionStorage } from './storage/PermissionStorage';

// RAG and Vector Database managers (host-side via WebSocket)
export { VectorRAGManager } from './managers/VectorRAGManager';
export { DocumentManager } from './managers/DocumentManager';
export { HostAdapter } from './embeddings/adapters/HostAdapter';
export type { IVectorRAGManager } from './managers/interfaces/IVectorRAGManager';
export type { IDocumentManager } from './documents/interfaces/IDocumentManager';
// Text extraction the UI calls directly (1.39.43): Word (.docx) and PDF are read in the page; .doc is refused by name
export { extractText, detectDocumentType } from './documents/extractors';
export type { DocumentType, ExtractionResult } from './documents/types';
export type { IEmbeddingService } from './embeddings/interfaces/IEmbeddingService';

// Services
export { UnifiedBridgeClient } from './services/UnifiedBridgeClient';
export { P2PBridgeClient } from './services/P2PBridgeClient';
export { ProofBridgeClient } from './services/ProofBridgeClient';
export { ProofVerifier } from './services/ProofVerifier';

// Export contract interfaces and helpers
export * from './contracts';
export { TransactionHelper } from './contracts/TransactionHelper';
export { ContractManager } from './contracts/ContractManager';
export { JobMarketplaceWrapper } from './contracts/JobMarketplace';
export type { SessionCreationParams, DirectSessionParams, SessionJob, DelegatedSessionParams, OnChainSessionJob } from './contracts/JobMarketplace';
export { decodeSessionJobWords } from './contracts/JobMarketplace';
export type { SessionJobParams, DepositBalances } from './managers/PaymentManagerMultiChain';

// Sealed storage (1.39.0): capability flags and the migration report shapes
export { SDK_CAPABILITIES } from './capabilities';
export { ITEM_MAX_BYTES as STORAGE_ITEM_MAX_BYTES } from './storage/sealed/sealed-sequence';
export type { RagMigrationReport, RagMigrationEntry, RagMigrationStatus, MigrationProgress, DiscardUnreadable } from './storage/sealed/rag-migration';
export type { DatabaseMetadata } from './database/types';
export type { LogMigrationReport } from './managers/StorageManager';
export type { DocumentStatus, DocumentStatusUpdates } from './storage/S5VectorStore';

// Export types
export * from './types';
export * from './types/models';
export * from './types/chain.types';
export * from './types/session-groups.types';

// Export chain configuration
export { ChainRegistry } from './config/ChainRegistry';
export { ChainId, type ChainConfig, type ChainContracts, type NativeToken } from './types/chain.types';

// x402 network mapping
export { chainIdToX402Network, x402NetworkToChainId } from './config/x402Networks';

// x402 types
export type {
  X402PaymentRequirement, X402PaymentRequired, X402Authorization,
  X402PaymentPayload, X402PaymentResponse, X402PricingConfig, X402BudgetConfig,
} from './x402/types';

// x402 client and fetch wrapper
export { X402Client } from './x402/X402Client';
export { x402Fetch } from './x402/x402Fetch';
export type { X402FetchClient, X402FetchBudgetTracker } from './x402/x402Fetch';

// x402 host client
export { X402HostClient } from './x402/X402HostClient';
export type { X402HostClientOptions, InferenceRequest, InferenceResponse } from './x402/X402HostClient';

// Export interfaces
export * from './interfaces';
export {
  type IWalletProvider,
  type WalletCapabilities,
  type TransactionRequest,
  type TransactionResponse
} from './interfaces/IWalletProvider';

// Export model constants
export * from './constants/models';

// Export chain-aware errors
export {
  UnsupportedChainError,
  ChainMismatchError,
  InsufficientDepositError,
  NodeChainMismatchError,
  DepositAccountNotAvailableError
} from './errors/ChainErrors';

// Export S5 seed derivation utilities
export {
  deriveEntropyFromSignature,
  deriveEntropyFromPrivateKey,
  deriveEntropyFromAddress,
  entropyToS5Phrase,
  getCachedSeed,
  cacheSeed,
  clearCachedSeed,
  verifyCachedSeed,
  getOrGenerateS5Seed,
  generateS5SeedWithoutCache,
  generateS5SeedFromPrivateKey,
  generateS5SeedFromAddress,
  hasCachedSeed,
  exportAllCachedSeeds,
  SEED_DOMAIN_SEPARATOR,
  // Storage regions (1.39.27)
  deriveRegionalS5Seed,
  s5PhraseToSeedBytes,
  REGION_SEED_INFO_PREFIX
} from './utils/s5-seed-derivation';
export { STORAGE_REGIONS } from './config/storage-regions';
export type { StorageRegion, StorageRegionEntry, RegionHost, RegionHostListSource } from './config/storage-regions';
// The owner-signed region host list (1.39.37): its verifier (the signing tool uses it) and the status the SDK reports.
export { parseSignedRegionHosts, RegionHostListError } from './config/region-host-list';
export type { RegionHostList, RegionHostListFault } from './config/region-host-list';
export type { RegionHostListStatus, RegionHostListUnavailable } from './utils/region-host-directory';

// Export web search errors
export { WebSearchError } from './errors/web-search-errors';

// Export context limit errors
export { ContextLimitError } from './errors/context-errors';

// Export image generation errors
export { ImageGenerationError } from './errors/image-generation-errors';
export { analyzePromptForImageIntent, type ImageIntentResult } from './utils/image-intent-analyzer';
export { IMAGE_INPUT_CODES, type ImageInputSupport } from './utils/host-image-input';
export type { HostSetting, HostHistorySettings } from './utils/host-history-settings';
export { RAG_CONTEXT_START_MARKER, RAG_CONTEXT_END_MARKER } from './utils/rag-prompt';

// Canonical LTX megapixel-frame token count — the exact maths generate() uses for the over-claim
// guard, so granular-path clients (submitLtx) can replicate it byte-for-byte instead of re-deriving —
// and a template's model id, the one every job is priced, escrowed and registered on (1.39.3).
export { ltxTokens, ltxModelIdFor } from './utils/ltx-utils';

// The two LTX types a caller constructs (LtxJob) and passes (LtxSubmitOptions — incl. the
// `existingSession` vault path), named explicitly as a contract pin. Both already reach the
// entry via `export * from './types'` → `types/ltx.types`; this states the intent so a barrel
// refactor can't silently drop them. Every other LTX type still arrives through that chain.
export type { LtxJob, LtxSubmitOptions } from './types/ltx.types';

// Training M0 (LoRA/QLoRA). The wire-key builders are named at the entry as a contract pin:
// `manifestCID`'s capitalisation is load-bearing — the node rejects a whole session init if a
// serialiser mangles it — so these must never be reached only through a barrel that a refactor
// could silently drop. `TRAINING_ERROR_CODES` is the 11-code wire set (8 named + 3 moderation
// holds); `TEMPLATE_BOUNDS`/`SCAN_FAILURE` are sidecar-internal and deliberately absent.
export {
  buildTrainAction, buildTrainCancelAction, buildLoraSessionField, TRAINING_PROGRESS_STAGES,
} from './types/training.types';
export {
  TRAINING_ERROR_CODES, TRAINING_WIRE_VISIBLE_CODES, TrainingError,
  ADOPTED_SESSION_PARAMS_REASON, EXISTING_SESSION_CONFIG_REASON, SESSION_DECODE_REASON,
} from './errors/training-errors';
export { TRAIN_JOB_TIMEOUT_SECS, A3_SETTLE_MARGIN_SECS, A3_MIN_PROOF_TIMEOUT_WINDOW_SECS, TRANSPORT_SDK_CODES, RPC_TRANSIENT_CODES } from './managers/TrainingManager';
export type { TrainingExistingSession, SubmitTrainingOptions, A3CheckFailure } from './managers/TrainingManager';
// The canonical training maths, pinned at the entry exactly as `ltxTokens` is: callers running
// their own over-claim guard must be able to recompute the bill and the schedule byte-for-byte
// rather than re-deriving them. `trainingSliceSchedule` takes sliceTokens explicitly — the job
// does not carry it (it lives in the bundle's `perTemplate`), which is what makes the
// `train_accepted` echo-equality check meaningful.
export {
  trainingTokens, trainingSliceSchedule, trainingInputCommitment, trainingSigDigest, trainingModelIdFor,
} from './utils/training-utils';
export type { TrainingJob, LoraSessionField } from './types/training.types';

// Phases 4–7 surface. Named individually rather than star-exported for the same reason as the
// block above: these are the calls a client uses to CHECK the node's arithmetic — recompute the
// shard schedule, re-hash a fetched manifest, re-count a dataset — and a barrel a refactor can
// silently drop would remove the check without removing the call site.
export {
  SHARD_PLAINTEXT_MAX_BYTES, AEAD_CHUNK_BYTES, PLAUSIBILITY_MAX_BYTES_PER_TOKEN,
  splitShardSizes, splitShards, reassembleShards, validateJsonlTextV1,
  canonicaliseManifest, manifestSha256, verifyPlausibility,
} from './utils/training-shard';
// count-v1. The tokenizer is an OPTIONAL peer dep (@huggingface/tokenizers >= 0.1.3) loaded by
// dynamic import, and the 12 MB tokenizer.json is supplied BY THE CALLER and verified against
// the template's pin — it belongs to the template, not to this SDK.
export {
  assertTokenizerPin, loadTrainingTokenizer, countSampleTokens, countDatasetTokens,
} from './utils/training-count';
export type { TrainingTokenizer, TokenizerEncoding } from './utils/training-count';
// Serve-back gating. `serveBackAvailable` is the honest answer to "can this run be served
// back?": GGUF conversion is best-effort, so a finished, owned adapter can still be unservable.
export { toServeBackError, serveBackAvailable } from './utils/training-serve-back';
export type { TrainingHandle, TrainingResult, TrainingPointerRecord } from './utils/training-ws';
export type { ITrainingManager } from './interfaces/ITrainingManager';

// Moderation publish gate (M3 — ships dark behind moderationGate: false).
// ⚠️ NOT a security control until M5 signing: reports are unsigned (D6), so
// this is a plain verdict check. See src/moderation/gate.ts and README.
// (Types come via `export * from './types'` → src/types/moderation.types.ts.)
export * from './moderation';

// Export wallet providers
export { EOAProvider } from './providers/EOAProvider';
export { SmartAccountProvider } from './providers/SmartAccountProvider';
export * from './providers';

// Export utilities
export * from './utils';
export { EnvironmentDetector } from './utils/EnvironmentDetector';
export type { EnvironmentCapabilities } from './utils/EnvironmentDetector';

// Export wallet utilities for Base Account Kit integration
export {
  ensureSubAccount,
  getExistingSubAccount,
  createSubAccountSigner,
  type SubAccountOptions,
  type SubAccountResult,
  type SubAccountSignerOptions,
} from './wallet';

// Export ERC-4337 / 'aa-signer' mode callback types (consumer DX)
export type { SendUserOpFn, SendUserOpCall, SendUserOpResult } from './wallet';

// Export ERC-4337 v0.7 gasless building blocks (AASigner-as-signer, Constraint 7)
export { AASigner, createBundlerSendUserOp, encodeExecute, encodeFactoryData, getCounterfactualAddress, userOpHashV07 } from './wallet';
export type { BundlerSendUserOpConfig, UnpackedUserOpV07 } from './wallet';

// Export WebSocket client
export { WebSocketClient } from './websocket/WebSocketClient';

// Version
export const VERSION = '1.39.56';
export const SDK_TYPE = 'browser';