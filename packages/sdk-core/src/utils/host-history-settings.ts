// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * The host's history settings (1.39.44, docs/development/IMPLEMENTATION-HOST-HISTORY-COMPACTION.md C4), from
 * `capabilities` in GET /v1/version: `sessionContextReuse` (node 8.67.4) and `sessionHistoryCompaction` (node 8.68.0),
 * both booleans read by the node at request time. An absent or non-boolean field, a non-2xx answer or a failed read is
 * `'unknown'`, never `'off'`. The feature tag `session-history-compaction` only says the node knows the setting.
 */

export type HostSetting = 'on' | 'off' | 'unknown';

export interface HostHistorySettings {
  /** The host keeps the chat's model context between turns, so follow-ups start sooner. Not the rule for a client's
   *  own hidden "summarise the older messages" prompts: those stay off on every host that lists the feature
   *  `session-conversation-history` in /v1/version, whatever this says (node rule, 2026-11-29). */
  sessionContextReuse: HostSetting;
  /** The host summarises the part of a long chat that leaves the model's window (TokenUsageInfo.historyMessagesSummarised). */
  sessionHistoryCompaction: HostSetting;
  /** The host keeps attached documents in the model's input when their messages are summarised (node 8.78.0
   *  capabilities.sessionHistoryKeptDocuments; 1.39.52 A2). Whether a turn kept them: TokenUsageInfo.historyDocumentsKept. */
  sessionHistoryKeptDocuments: HostSetting;
  /** As above, for the images the host holds (node 8.78.0 capabilities.sessionHistoryKeptImages). */
  sessionHistoryKeptImages: HostSetting;
  /** The host writes a summary of a conversation on request (node 8.79.0 capabilities.conversationSummary; 1.39.53 CS1):
   *  sendMessagesStreaming(..., { messages, summary: true }). */
  conversationSummary: HostSetting;
  /** The host reports how many tokens it will still serve on a session's deposit (node 8.80.0
   *  capabilities.sessionDepositLeft; 1.39.53 CL1): TokenUsageInfo / SessionInitInfo.depositTokensLeft. Read from the
   *  capability only, never from the static feature name every 8.80.0 node lists. */
  sessionDepositLeft: HostSetting;
  /** How long the host holds a card chat after its last connection closed without leaving on purpose (node 8.81.0
   *  capabilities.sessionCloseGraceSecs; 1.39.54 RG1): whole seconds, 0..3600 (0 = no grace). undefined = unknown (an older
   *  host, or a value it would not send). Never read from the feature names. */
  sessionCloseGraceSecs?: number;
}

const VERSION_TIMEOUT_MS = 3000;
const setting = (value: unknown): HostSetting => (value === true ? 'on' : value === false ? 'off' : 'unknown');

const graceSecs = (v: unknown): { sessionCloseGraceSecs?: number } =>
  (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 3600 ? { sessionCloseGraceSecs: v as number } : {});

/** One GET `<httpUrl>/v1/version` (3 s). */
export async function readHostHistorySettings(httpUrl: string): Promise<HostHistorySettings> {
  let capabilities: any;
  try {
    const response = await fetch(`${httpUrl.replace(/\/+$/, '')}/v1/version`, { signal: AbortSignal.timeout(VERSION_TIMEOUT_MS) });
    if (response.ok) capabilities = (await response.json())?.capabilities;
  } catch {
    capabilities = undefined;
  }
  return {
    sessionContextReuse: setting(capabilities?.sessionContextReuse),
    sessionHistoryCompaction: setting(capabilities?.sessionHistoryCompaction),
    sessionHistoryKeptDocuments: setting(capabilities?.sessionHistoryKeptDocuments),
    sessionHistoryKeptImages: setting(capabilities?.sessionHistoryKeptImages),
    conversationSummary: setting(capabilities?.conversationSummary),
    sessionDepositLeft: setting(capabilities?.sessionDepositLeft),
    ...graceSecs(capabilities?.sessionCloseGraceSecs),
  };
}
