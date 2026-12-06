import type { FabstirSDKCore, ToolCallingRequest, ToolCallingHandlers, ToolCallingTurn, ToolCallingSupport } from '@fabstir/sdk-core';
import type { OrchestratorSession, SessionAdapterConfig } from '../types';

export interface PromptOptions {
  signal?: AbortSignal;
  onTokenUsage?: (usage: { totalTokens: number }) => void;
  [key: string]: any;
}

export class SessionAdapter {
  private readonly sdk: FabstirSDKCore;

  constructor(sdk: FabstirSDKCore) {
    this.sdk = sdk;
  }

  async createSession(
    model: string,
    config: SessionAdapterConfig,
  ): Promise<OrchestratorSession> {
    const sessionManager = this.sdk.getSessionManager();
    const sessionConfig = {
      modelId: model,
      host: config.host ?? '', // '' → the SDK's AUTO selection
      // AUTO prefers a host that does tool calling itself (sdk-core 1.39.48; 0.10.0 O1); never overrides an explicit host
      ...(config.host ? {} : { preferHostCapability: 'toolCalling' as const }),
      chainId: config.chainId,
      depositAmount: config.depositAmount,
      encryption: config.encryption ?? true,
      paymentToken: config.paymentToken,
      paymentMethod: 'deposit' as const,
      pricePerToken: 0,
      proofInterval: 100,
      duration: 3600,
    };

    const { sessionId, jobId } = await sessionManager.startSession(sessionConfig);
    return { sessionId, jobId, model, chainId: config.chainId };
  }

  async sendPrompt(
    sessionId: bigint,
    prompt: string,
    systemPrompt?: string,
    onToken?: (token: string) => void,
    options?: PromptOptions,
  ): Promise<{ response: string; tokensUsed: number; finishReason?: string }> {
    const sessionManager = this.sdk.getSessionManager();
    const combinedPrompt = systemPrompt
      ? `System: ${systemPrompt}\n\n${prompt}`
      : prompt;

    let tokensUsed = 0;
    // The node's stream_end reason ('stop' | 'length' | 'cancelled'); undefined when the node did not say (0.9.0 F3a).
    let finishReason: string | undefined;
    const enrichedOptions: PromptOptions = {
      // The orchestrator generates images only through generateImage: a prompt starting "Render …" or "Draw …" is a
      // prompt, never an image job, unless the caller asks (sdk-core 1.39.41; 0.9.3).
      imageIntent: false,
      // Every prompt the daemon sends is a whole conversation it holds: the host adds no stored history and stores
      // nothing (sdk-core 1.39.50, node 8.72.0; 0.10.1). Without it a one-message request met the session's earlier ones.
      clientHeldConversation: true,
      ...options,
      onTokenUsage: (usage: { totalTokens: number; finishReason?: string }) => {
        tokensUsed = usage.totalTokens;
        finishReason = usage.finishReason;
        options?.onTokenUsage?.(usage);
      },
    };

    const response = await sessionManager.sendPromptStreaming(
      sessionId,
      combinedPrompt,
      onToken,
      enrichedOptions,
    );

    if (tokensUsed === 0) {
      tokensUsed = Math.ceil(response.length / 4);
    }

    return { response, tokensUsed, finishReason };
  }

  /** Whether the session's host does tool calling (wire contract v1): read once per session by sdk-core. */
  async toolCallingSupport(sessionId: bigint): Promise<ToolCallingSupport> {
    return this.sdk.getSessionManager().getToolCallingSupport(sessionId);
  }

  /**
   * One tool-calling turn done by the host (0.10.0 O1): the conversation as contract messages, the reply parsed. Token
   * usage as for sendPrompt.
   */
  async sendMessages(
    sessionId: bigint,
    request: ToolCallingRequest,
    handlers: ToolCallingHandlers,
    options?: PromptOptions,
  ): Promise<{ turn: ToolCallingTurn; tokensUsed: number; finishReason?: string }> {
    let tokensUsed = 0;
    let finishReason: string | undefined;
    const turn = await this.sdk.getSessionManager().sendMessagesStreaming(sessionId, request, handlers, {
      ...options,
      onTokenUsage: (usage: { totalTokens: number; finishReason?: string }) => {
        tokensUsed = usage.totalTokens;
        finishReason = usage.finishReason;
        options?.onTokenUsage?.(usage);
      },
    } as any);
    if (tokensUsed === 0) tokensUsed = Math.ceil(turn.rawText.length / 4);
    return { turn, tokensUsed, finishReason: finishReason ?? turn.finishReason };
  }

  async endSession(sessionId: bigint): Promise<void> {
    const sessionManager = this.sdk.getSessionManager();
    await sessionManager.endSession(sessionId);
  }

  /** Generate an image in this session. SessionManager keys sessions by string id. */
  async generateImage(
    sessionId: bigint,
    prompt: string,
    options?: { size?: string; steps?: number },
  ): Promise<{ image: string;[k: string]: any }> {
    const sessionManager = this.sdk.getSessionManager();
    return await sessionManager.generateImage(sessionId.toString(), prompt, options as any);
  }

  getSDK(): FabstirSDKCore {
    return this.sdk;
  }
}
