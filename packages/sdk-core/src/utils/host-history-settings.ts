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
}

const VERSION_TIMEOUT_MS = 3000;
const setting = (value: unknown): HostSetting => (value === true ? 'on' : value === false ? 'off' : 'unknown');

/** One GET `<httpUrl>/v1/version` (3 s). */
export async function readHostHistorySettings(httpUrl: string): Promise<HostHistorySettings> {
  let capabilities: any;
  try {
    const response = await fetch(`${httpUrl.replace(/\/+$/, '')}/v1/version`, { signal: AbortSignal.timeout(VERSION_TIMEOUT_MS) });
    if (response.ok) capabilities = (await response.json())?.capabilities;
  } catch {
    capabilities = undefined;
  }
  return { sessionContextReuse: setting(capabilities?.sessionContextReuse), sessionHistoryCompaction: setting(capabilities?.sessionHistoryCompaction) };
}
