import type { FabstirSDKCore } from '@fabstir/sdk-core';
import type { X402PricingConfig, X402BudgetConfig } from './x402/types';

// --- Budget ---
export interface BudgetConfig {
  maxDepositPerSubTask: string;
  maxTotalDeposit: string;
  maxSubTasks: number;
}

/** Minimal signer interface compatible with ethers.Signer */
export interface SignerLike {
  getAddress(): Promise<string>;
  provider?: unknown;
}

// --- Orchestrator Configuration ---
export interface OrchestratorConfig {
  sdk: FabstirSDKCore;
  chainId: number;
  privateKey?: string;
  signer?: SignerLike;
  models: {
    fast?: string;
    deep?: string;
    planning?: string;
  };
  maxConcurrentSessions: number;
  budget: BudgetConfig;
  taskStoragePrefix?: string;
  paymentToken?: string;
  /**
   * Pin every session to this host address (FABSTIR_HOST, 0.8.0). Its endpoint comes from the registry and must
   * answer before a session is funded (sdk-core 1.39.10). Unset → AUTO selection.
   */
  host?: string;
  proofGracePeriodMs?: number;
  /**
   * Delegate-pays mode: the payer (owner) whose on-chain-capped USDC allowance
   * funds sessions. When set, pool SDKs authenticate via authenticateAsDelegate
   * and `signer` (the delegate hot EOA) is REQUIRED. Self-funded when unset.
   */
  delegatePayer?: string;
  x402?: { pricing?: X402PricingConfig; budget?: X402BudgetConfig; signerProvider?: any; usdcAddress?: string };
  /**
   * Card mode (orchestrator 0.11.0, CK1): sessions are opened by the payment service from the user's card credits and
   * ended by closing their socket (or reporting them). The pool then never builds an SDK, never signs, never settles.
   */
  card?: CardBranch;
}

/** The pool's card branch (CK1 D19, D22-D24): how a card session opens, ends and ages. */
export interface CardBranch {
  open(model: string, remainingBudgetMicro: bigint): Promise<{ adapter: import('./core/SessionAdapter').SessionAdapter; session: OrchestratorSession; depositUsdc: number }>;
  /** End a session: close its socket, report it when it never served a turn. Never a chain write. */
  retire(adapter: import('./core/SessionAdapter').SessionAdapter, session: OrchestratorSession): Promise<void>;
  isSettled(adapter: import('./core/SessionAdapter').SessionAdapter): boolean;
  openedAt(adapter: import('./core/SessionAdapter').SessionAdapter): number;
  /** Called when the host settles a session (onSessionSettled), so a cached one is retired at once. */
  onSettled(handler: (adapter: import('./core/SessionAdapter').SessionAdapter) => void): void;
  now(): number;
  /** Retire a cached session idle this long (FABSTIR_IDLE_CLOSE_MIN). */
  idleMs: number;
  /** Retire a session this old, when idle (3 h 45 min). */
  maxAgeMs: number;
}

// --- Task Types ---
export type TaskType = 'tool-calling' | 'analysis' | 'synthesis' | 'external';

export type TaskState =
  | 'pending'
  | 'blocked'
  | 'claimed'
  | 'working'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface TaskHints {
  preferredModel?: 'fast' | 'deep';
  estimatedTokens?: number;
  externalAgentUrl?: string;
}

export interface OrchestratorTask {
  id: string;
  name: string;
  prompt: string;
  systemPrompt: string;
  taskType: TaskType;
  blockedBy: string[];
  hints?: TaskHints;
}

// --- Task Graph ---
export interface TaskGraph {
  id: string;
  goal: string;
  tasks: OrchestratorTask[];
  createdAt: string;
}

// --- Task Record (runtime state) ---
export interface TaskRecord {
  id: string;
  graphId: string;
  name: string;
  state: TaskState;
  assignedModel?: string;
  resultSummary?: string;
  proofCID?: string;
  createdAt: string;
  updatedAt: string;
}

// --- Model Assignment ---
export interface ModelAssignment {
  target: 'internal' | 'external-a2a';
  model: string;
  reason: string;
}

// --- Sub-Task Result ---
export interface SubTaskResult {
  taskId: string;
  model: string;
  summary: string;
  artifacts: any[];
  proofCID?: string;
  sessionId?: bigint;
  tokensUsed?: number;
}

// --- Orchestration Result ---
export interface OrchestrationResult {
  taskGraphId: string;
  synthesis: string;
  subTaskResults: Map<string, SubTaskResult>;
  proofCIDs: string[];
  totalTokensUsed: number;
  x402Spend?: string;
}

// --- Orchestration Options ---
export interface OrchestrationOptions {
  signal?: AbortSignal;
  onProgress?: (update: ProgressUpdate) => void;
  maxSubTasks?: number;
}

export interface ProgressUpdate {
  phase: 'decomposing' | 'executing' | 'synthesising';
  message: string;
  completedTasks: number;
  totalTasks: number;
  taskId?: string;
  taskName?: string;
}

// --- Session Types ---
export interface OrchestratorSession {
  sessionId: bigint;
  jobId: bigint;
  model: string;
  chainId: number;
}

export interface SessionAdapterConfig {
  chainId: number;
  depositAmount: string;
  encryption?: boolean;
  paymentToken?: string;
  /** Pinned host address (0.8.0); unset → the SDK's AUTO selection, which skips a host that does not answer. */
  host?: string;
}
