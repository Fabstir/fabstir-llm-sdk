// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Session Manager Interface
 * Browser-compatible session management
 */

import { SessionConfig, SessionJob, CheckpointProof, RecoveredConversation, CheckpointQueryOptions, PromptOptions, TokenUsageInfo, ContextInfo, SessionInitInfo, SessionSettledEvent, RefusedSessionRefund } from '../types';
import type { SearchApiResponse } from '../types/web-search.types';
import type { BlockchainRecoveredConversation } from '../utils/checkpoint-blockchain';
import type { ImageGenerationOptions, ImageGenerationResult } from '../types/image-generation.types';
import type { ToolCallingRequest, ToolCallingHandlers, ToolCallingOptions, ToolCallingTurn, ToolCallingSupport } from '../types/tool-calling.types';
import type { SessionAuthorisation, DelegatedSessionConfig, ExternalSessionConfig } from '../managers/SessionManager';

export interface ISessionManager {
  /**
   * Start a new session
   */
  startSession(
    config: any
  ): Promise<{
    sessionId: bigint;
    jobId: bigint;
  }>;
  
  /**
   * Send prompt in session
   */
  sendPrompt(
    sessionId: bigint,
    prompt: string,
    options?: PromptOptions
  ): Promise<string>;

  /**
   * Send prompt with streaming support
   */
  sendPromptStreaming(
    sessionId: bigint,
    prompt: string,
    onToken?: (token: string) => void,
    options?: PromptOptions
  ): Promise<string>;

  /**
   * One tool-calling turn done by the host (wire contract v1, node 8.71.0; 1.39.48): OpenAI-shaped messages and tools in,
   * the reply parsed. Only on an encrypted session whose host says capabilities.toolCalling true.
   */
  sendMessagesStreaming(
    sessionId: bigint,
    request: ToolCallingRequest,
    handlers?: ToolCallingHandlers,
    options?: ToolCallingOptions
  ): Promise<ToolCallingTurn>;

  /** Called once per session, the first time the SDK learns it is settled (1.39.51). Returns an unsubscribe function. */
  onSessionSettled(listener: (event: SessionSettledEvent) => void): () => void;

  /** The refund of a session its host refused by its access rule (1.39.52 H2); undefined if never refused that way. */
  getRefusedSessionRefund(sessionId: bigint | string): Promise<RefusedSessionRefund> | undefined;

  /** Whether the session's host writes a summary on request (node 8.79.0; 1.39.53 CS1). */
  getConversationSummarySupport(sessionId: bigint): Promise<'supported' | 'unsupported' | 'unknown'>;

  /** Rejoin a session without a prompt: its usual encrypted init, the acknowledgement's fields (node 8.81.0; 1.39.54). */
  joinSession(sessionId: bigint | string): Promise<SessionInitInfo>;

  /** Whether the session's host does tool calling (read once per session; 'unknown' means no). */
  getToolCallingSupport(sessionId: bigint): Promise<ToolCallingSupport>;
  
  /**
   * Submit checkpoint proof
   */
  submitCheckpoint(
    sessionId: bigint,
    proof: CheckpointProof
  ): Promise<string>;
  
  /**
   * Complete a session
   */
  completeSession(
    sessionId: bigint,
    totalTokens: number,
    finalProof: string
  ): Promise<string>;
  
  /**
   * Get session details
   */
  getSessionDetails(sessionId: bigint): Promise<SessionJob>;
  
  /**
   * Get active sessions for user
   */
  getActiveSessions(userAddress: string): Promise<SessionJob[]>;
  
  /**
   * Refused since 1.39.34 (SESSION_PAUSE_UNSUPPORTED): the host protocol has no pause.
   */
  resumeSession(sessionId: bigint): Promise<void>;
  
  /**
   * Refused since 1.39.34 (SESSION_PAUSE_UNSUPPORTED): closing the connection would make the host settle the session.
   */
  pauseSession(sessionId: bigint): Promise<void>;
  
  /**
   * Get session history
   */
  getSessionHistory(
    sessionId: bigint
  ): Promise<{
    prompts: string[];
    responses: string[];
    checkpoints: CheckpointProof[];
  }>;
  
  /**
   * Stream response (for real-time streaming)
   */
  streamResponse(
    sessionId: bigint,
    prompt: string,
    onChunk: (chunk: string) => void,
    options?: PromptOptions
  ): Promise<void>;
  
  /**
   * Calculate session cost
   */
  calculateCost(
    tokensUsed: number,
    pricePerToken: number
  ): bigint;

  /**
   * Get the token usage info from the last completed prompt for a session.
   */
  getLastTokenUsage(sessionId: bigint): TokenUsageInfo | undefined;

  /**
   * What the host said at the session's last acked init (1.39.39): the messages it holds for the session
   * (historyMessagesHeld; undefined = unknown) and when. Undefined before any init is acked.
   */
  getSessionInitInfo(sessionId: bigint | string): SessionInitInfo | undefined;

  /**
   * Get context window utilization info for a session.
   * Returns null if no prompt has been sent yet.
   */
  getContextInfo(sessionId: bigint): ContextInfo | null;

  /**
   * End a session cleanly (user-initiated)
   */
  endSession(sessionId: bigint): Promise<void>;

  /**
   * End a session the host has not been told about (1.39.29): the encrypted session start a job makes, then a clean
   * close with no job frame, so the host completes it with nothing billed. `'already-settled'` when it already was.
   */
  closeUnsubmittedSession(sessionId: bigint | string): Promise<'closed' | 'already-settled' | 'deferred'>;

  /**
   * The shared connection's generation (changes on every reconnect); `undefined` with no shared connection.
   */
  getConnectionGeneration(): number | undefined;

  /**
   * Generate an image within a session (diffusion). sessionId is the string key.
   */
  generateImage(
    sessionId: string,
    prompt: string,
    options?: ImageGenerationOptions
  ): Promise<ImageGenerationResult>;

  // =============================================================================
  // Web Search Methods (Phase 4.2, 4.4)
  // =============================================================================

  /**
   * Perform a web search via WebSocket (Path C).
   *
   * @param sessionId - Active session ID
   * @param query - Search query (1-500 characters)
   * @param numResults - Number of results to return (1-20, default 10)
   * @returns Search results from the host's configured provider
   */
  webSearch(
    sessionId: bigint,
    query: string,
    numResults?: number
  ): Promise<SearchApiResponse>;

  /**
   * Perform a web search via direct HTTP API (Path A).
   *
   * @param hostUrl - Host API base URL
   * @param query - Search query (1-500 characters)
   * @param options - Optional numResults and chainId
   * @returns Search results from the host's configured provider
   */
  searchDirect(
    hostUrl: string,
    query: string,
    options?: { numResults?: number; chainId?: number }
  ): Promise<SearchApiResponse>;

  // =============================================================================
  // Checkpoint Recovery Methods (Delta-Based Checkpointing)
  // =============================================================================

  /**
   * Recover conversation state from node-published checkpoints.
   *
   * When a session times out or disconnects mid-stream, this method fetches
   * checkpoint data published by the host node and reconstructs the conversation
   * up to the last proven checkpoint.
   *
   * The recovery process:
   * 1. Fetches checkpoint index from host's S5 storage
   * 2. Verifies host signature on the index
   * 3. Verifies each checkpoint's proofHash against on-chain proofs
   * 4. Fetches and verifies each delta
   * 5. Merges deltas into a complete conversation
   * 6. Saves recovered conversation to SDK's S5 storage
   *
   * @param sessionId - The session ID to recover
   * @returns Recovered conversation with messages, token count, and checkpoint metadata
   * @throws SDKError with code 'SESSION_NOT_FOUND' if session doesn't exist
   * @throws SDKError with code 'INVALID_INDEX_SIGNATURE' if host signature invalid
   * @throws SDKError with code 'PROOF_HASH_MISMATCH' if checkpoint doesn't match on-chain
   * @throws SDKError with code 'INVALID_DELTA_SIGNATURE' if delta signature invalid
   *
   * @example
   * ```typescript
   * // After a session timeout
   * const recovered = await sessionManager.recoverFromCheckpoints(sessionId);
   * console.log(`Recovered ${recovered.tokenCount} tokens`);
   * console.log(`${recovered.messages.length} messages recovered`);
   * ```
   */
  recoverFromCheckpoints(sessionId: bigint): Promise<RecoveredConversation>;

  /**
   * Recover conversation from blockchain ProofSubmitted events (decentralized).
   *
   * This method does NOT require the host to be online. It queries blockchain
   * events to discover deltaCIDs, then fetches deltas from S5. This enables
   * fully decentralized checkpoint recovery.
   *
   * The recovery process:
   * 1. Query ProofSubmitted events from blockchain for the jobId
   * 2. Extract deltaCIDs from events (skip pre-upgrade proofs with empty deltaCID)
   * 3. Fetch checkpoint deltas from S5 using deltaCIDs
   * 4. Decrypt deltas if encrypted (using user's recovery private key)
   * 5. Merge deltas chronologically into conversation
   *
   * @param jobId - The job/session ID to recover
   * @param options - Query options (block range)
   * @returns Recovered conversation with messages, token count, and blockchain checkpoint entries
   * @throws SDKError with code 'DELTA_FETCH_FAILED' if S5 fetch fails
   * @throws SDKError with code 'DECRYPTION_FAILED' if decryption fails
   *
   * @example
   * ```typescript
   * // Recover without needing host to be online (Phase 9)
   * const recovered = await sessionManager.recoverFromBlockchainEvents(jobId);
   * console.log(`Recovered ${recovered.messages.length} messages from blockchain`);
   * console.log(`${recovered.checkpoints.length} checkpoints on-chain`);
   * ```
   */
  recoverFromBlockchainEvents(
    jobId: bigint,
    options?: CheckpointQueryOptions
  ): Promise<BlockchainRecoveredConversation>;

  // =============================================================================
  // FC1.6 Session-Auth Handshake
  // =============================================================================

  /**
   * Register a session created externally (e.g. via a vault/delegated flow).
   *
   * FC1.6 opt-in: pass `authorisation` (+ required `nodeHttpUrl`) to POST the
   * session-auth object to the node before any local state is written. When an
   * EncryptionManager is set, `authorisation.clientAddress` is cross-checked
   * against `getWsClientAddress()` first; a mismatch throws before the POST.
   */
  registerDelegatedSession(config: DelegatedSessionConfig): Promise<void>;

  /**
   * Deliver the FC1.6 session-auth authorisation to the node's
   * `<nodeHttpUrl>/v1/session-auth` gate. Returns `{ delivered }` — true on 200,
   * false on a tolerated 404 (pre-FC1.6 node). Throws on 401 (backend-auth key
   * mismatch), a bad URL / sessionId, an unreachable node, or any other status.
   */
  postSessionAuth(
    nodeHttpUrl: string,
    sessionId: bigint | string,
    authorisation: SessionAuthorisation
  ): Promise<{ delivered: boolean }>;

  /**
   * Seed the in-memory registry with a session created outside the SDK (vault /
   * fiat flow) so the WS submit paths can run against it. No S5 write, no
   * network call. Re-registration overwrites.
   *
   * @throws SDKError `SESSION_ENDPOINT_INVALID` (1.38.6+) when `endpoint` is not the node's plain
   *   http(s) base — a `ws(s)://` value (even a full `…/v1/ws`), a query or fragment, or a non-string.
   *   The value is normalised (trailing slashes, scheme case) before it is stored.
   */
  registerExternalSession(config: ExternalSessionConfig): void;
}
