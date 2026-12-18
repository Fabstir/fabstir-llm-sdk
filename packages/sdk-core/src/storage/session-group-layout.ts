// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Session groups, layout v3 (storage size V2, plan §2.2): where each piece lives, what it holds, the context it is sealed
 * under, and how a group is put together from the pieces. Seal and open use these builders only.
 *
 *   home/session-groups/v3/{owner}/{gg}/{group}/record   the group's own fields (sealed, small)
 *   home/session-groups/v3/{owner}/{gg}/{group}/{chat}   one chat's head (a sealed sequence head, small)
 *                                                         its messages: the sequence's parts, no path
 *
 * `{owner}` and `{group}` are derived as in v2, `{gg}` is the first two characters of `{group}`, and `{chat}` is
 * `deriveId('chat', groupId + NUL + sessionId)`. There is no stored list of a group's chats: the listing of its
 * directory is the list (plan D6). A deleted chat's head is a marker: no parts, the stamp of the delete.
 */

import type { SessionGroup, ChatSession } from '../types/session-groups.types';
import { SDKError } from '../types';
import type { StorageSealer } from './sealed/StorageSealer';
import type { SequenceHead, SequenceSpec } from './sealed/sealed-sequence';

export const V3_ROOT = 'home/session-groups/v3';
export const RECORD_NAME = 'record';

/** A group's own fields, as its record holds them: no chat; `chatSessions` holds only the bare session ids (C17). */
export type GroupFields = Omit<SessionGroup, 'chatSessionsData'>;

/** The record a chat's head carries (the sequence's `record`). */
export interface ChatHeadRecord {
  groupId: string;
  sessionId: string;
  /** The group's `updatedAt` (epoch ms) when this head was written: a loaded group's stamp is the latest of these. */
  groupUpdatedAt: number;
  /** The chat's fields without its messages; absent on a deleted marker. */
  chat?: Omit<ChatSession, 'messages'>;
  /** A deleted marker: the stamp of the delete (epoch ms). */
  deleted?: number;
}

export type ChatHead = SequenceHead<ChatHeadRecord>;

export const v3RootOf = (sealer: StorageSealer) => `${V3_ROOT}/${sealer.deriveId('owner', 'storage')}`;
export const groupDirOf = (sealer: StorageSealer, opaque: string) => `${v3RootOf(sealer)}/${opaque.slice(0, 2)}/${opaque}`;
export const recordPathOf = (sealer: StorageSealer, opaque: string) => `${groupDirOf(sealer, opaque)}/${RECORD_NAME}`;
export const chatNameOf = (sealer: StorageSealer, groupId: string, sessionId: string) => sealer.deriveId('chat', `${groupId}\u0000${sessionId}`);
export const chatPathOf = (sealer: StorageSealer, opaque: string, chatName: string) => `${groupDirOf(sealer, opaque)}/${chatName}`;
export const recordContext = (opaque: string) => `group/v3/${opaque}/record`;

export function chatSpecOf(sealer: StorageSealer, opaque: string, chatName: string): SequenceSpec {
  const head = `group/v3/${opaque}/chat/${chatName}`;
  return { sealer, headContext: head, partContext: (incarnation) => `${head}/${incarnation}/part` };
}

function openFailed(what: string, reason: string): SDKError {
  return new SDKError(`Session group ${what} does not open (${reason})`, 'SEALED_OPEN_FAILED', { reason, retryable: false });
}

/** A chat's ids, kept apart from its messages: chats with and without messages compare as the same chat. */
const isChatId = (sessionId: unknown) => typeof sessionId === 'string' && sessionId.length > 0;

/** The bare session ids: those in `chatSessions` with no chat beside them (C17). */
export function bareIdsOf(group: SessionGroup): string[] {
  const chats = group.chatSessionsData ?? {};
  return (group.chatSessions ?? []).filter((id) => !Object.prototype.hasOwnProperty.call(chats, id));
}

export function sealRecord(sealer: StorageSealer, group: SessionGroup): Uint8Array {
  const { chatSessionsData: _chats, ...fields } = group;
  return sealer.seal({ kind: 'cbor', value: { v: 1, group: { ...fields, chatSessions: bareIdsOf(group) } } }, recordContext(sealer.deriveId('group', group.id)));
}

/** @throws SEALED_OPEN_FAILED — not this group's record (swapped, moved, tampered) or not one */
export function openRecord(sealer: StorageSealer, opaque: string, bytes: Uint8Array): GroupFields {
  const payload = sealer.open(bytes, recordContext(opaque));
  const rec = payload.value as { v?: unknown; group?: GroupFields };
  const g = rec?.group;
  if (payload.kind !== 'cbor' || rec.v !== 1 || !g || typeof g !== 'object' || typeof g.id !== 'string' ||
      sealer.deriveId('group', g.id) !== opaque || !Array.isArray(g.chatSessions)) {
    throw openFailed(`record ${opaque}`, 'not this group\'s record');
  }
  g.createdAt = new Date(g.createdAt);
  g.updatedAt = new Date(g.updatedAt);
  return g;
}

/** A head's record for `chat` (its messages go to the parts), or a deleted marker when `deleted` is given. */
export function chatHeadRecord(groupId: string, sessionId: string, groupUpdatedAt: number, chat?: ChatSession, deleted?: number): ChatHeadRecord {
  if (deleted !== undefined) return { groupId, sessionId, groupUpdatedAt, deleted };
  const { messages: _messages, ...fields } = chat!;
  return { groupId, sessionId, groupUpdatedAt, chat: fields };
}

/** A head's record checked against where it was found: this group, this chat's name, a chat xor a marker. */
export function checkChatHead(sealer: StorageSealer, opaque: string, chatName: string, head: ChatHead): ChatHead {
  const r = head.record;
  const ok = !!r && typeof r === 'object' && typeof r.groupId === 'string' && isChatId(r.sessionId) &&
    sealer.deriveId('group', r.groupId) === opaque && chatNameOf(sealer, r.groupId, r.sessionId) === chatName &&
    Number.isFinite(r.groupUpdatedAt) &&
    (r.deleted === undefined
      ? !!r.chat && typeof r.chat === 'object' && r.chat.sessionId === r.sessionId
      : Number.isFinite(r.deleted) && r.chat === undefined && head.parts.length === 0);
  if (!ok) throw openFailed(`chat ${chatName}`, 'not this chat\'s head');
  return head;
}

/** A chat's stamp, epoch ms: the later of the manager's `revision` and the caller's `updated` (1.39.26). */
export function chatStamp(session: ChatSession | null | undefined): number {
  const stamp = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : -Infinity);
  return Math.max(stamp(session?.revision), stamp(session?.updated));
}

/** What a v3 group directory holds, read and opened. */
export interface V3Pieces {
  record?: GroupFields;
  /** Every chat head found, with the chat put together (fields and messages) unless it is a marker. */
  chats: Array<{ head: ChatHead; chat?: ChatSession }>;
}

const time = (d: unknown) => { const n = new Date(d as any).getTime(); return Number.isFinite(n) ? n : -Infinity; };

/** A group from its v3 pieces alone: none without a record (a group exists by its record or an old file). */
export function assembleV3(pieces: V3Pieces): SessionGroup | undefined {
  const record = pieces.record;
  if (!record) return undefined;
  const live = pieces.chats.filter((c) => c.chat).map((c) => c.chat!)
    .sort((a, b) => (a.created - b.created) || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
  const chatSessionsData: Record<string, ChatSession> = {};
  for (const c of live) chatSessionsData[c.sessionId] = c;
  const ids = live.map((c) => c.sessionId);
  const bare = record.chatSessions.filter((id) => !ids.includes(id));
  const stamp = Math.max(time(record.updatedAt), ...pieces.chats.map((c) => c.head.record.groupUpdatedAt));
  return { ...record, chatSessions: [...ids, ...bare], chatSessionsData, updatedAt: new Date(stamp) };
}

/**
 * A group from its old file (`home/session-groups/v2/…`, the whole group as 1.39.24-1.39.55 saved it, read-only) with
 * its v3 pieces laid over it — plan §4.1, `install`'s rule applied to storage, every time (nothing is remembered about
 * the old file between loads, so an old SDK that writes it later is taken into account with no special case):
 *
 * - the group's own fields: the v3 record or the old file, the later `updatedAt`; the record on a tie;
 * - a chat with a v3 head: the head or the old copy, the later `chatStamp`; the head on a tie;
 * - a chat with a deleted marker: gone, unless the old copy's stamp is later than the marker's;
 * - a chat only in the old file: the old copy; a chat only in v3: its head;
 * - `chatSessions`: the old file's list without the deleted chats, then the chats only v3 has by creation, then the
 *   record's bare session ids;
 * - `updatedAt`: the latest of the old file's, the record's and the heads'.
 *
 * A group exists when it has an old file or a v3 record.
 */
export function layOver(old: SessionGroup | undefined, pieces: V3Pieces | undefined): SessionGroup | undefined {
  if (!pieces) return old;
  if (!old) return assembleV3(pieces);
  const record = pieces.record;
  const { chatSessionsData: oldChats = {}, chatSessions: oldList = [], ...oldFields } = old;
  const fields: GroupFields = record && time(record.updatedAt) >= time(old.updatedAt) ? record : { ...oldFields, chatSessions: [] };
  const heads = new Map(pieces.chats.map((c) => [c.head.record.sessionId, c]));
  const chats: Record<string, ChatSession> = {};
  const gone = new Set<string>();
  for (const [sessionId, oldChat] of Object.entries(oldChats)) {
    const v3 = heads.get(sessionId);
    if (!v3) chats[sessionId] = oldChat;
    else if (!v3.chat) {
      if (chatStamp(oldChat) > v3.head.record.deleted!) chats[sessionId] = oldChat;
      else gone.add(sessionId);
    } else chats[sessionId] = chatStamp(oldChat) > chatStamp(v3.chat) ? oldChat : v3.chat;
  }
  const v3Only = pieces.chats.filter((c) => c.chat && !Object.prototype.hasOwnProperty.call(oldChats, c.chat.sessionId)).map((c) => c.chat!)
    .sort((a, b) => (a.created - b.created) || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
  for (const c of v3Only) chats[c.sessionId] = c;
  // A bare id of the old list that has a chat of its own in v3 keeps its place, and is listed once.
  const list = oldList.filter((id) => !gone.has(id));
  for (const c of v3Only) if (!list.includes(c.sessionId)) list.push(c.sessionId);
  for (const id of record?.chatSessions ?? []) if (!list.includes(id) && !gone.has(id)) list.push(id);
  const stamp = Math.max(time(old.updatedAt), time(record?.updatedAt), ...pieces.chats.map((c) => c.head.record.groupUpdatedAt));
  return { ...fields, chatSessions: list, chatSessionsData: chats, updatedAt: new Date(stamp) };
}
