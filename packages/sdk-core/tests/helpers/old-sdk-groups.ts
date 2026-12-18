// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * A session group saved exactly as sdk-core 1.39.24-1.39.55 saved it: the whole group, chats and messages included,
 * sealed `{ kind: 'cbor', value: group }` under `group/v1/{opaque}` at `home/session-groups/v2/{owner}/{opaque}`,
 * octet-stream (1.39.55 `SessionGroupStorage.saveUnlocked`). Kept apart from the store's code on purpose: it stands for
 * an OLD SDK in another tab, on another device, or after going back (plan §4.1, §11), and must not change with it.
 */

import type { StorageSealer } from '../../src/storage/sealed/StorageSealer';
import type { SessionGroup } from '../../src/types/session-groups.types';

export const oldPathOf = (sealer: StorageSealer, groupId: string) =>
  `home/session-groups/v2/${sealer.deriveId('owner', 'storage')}/${sealer.deriveId('group', groupId)}`;

export async function oldSdkSave(fs: { put(path: string, data: unknown, o?: { mediaType?: string }): Promise<void> }, sealer: StorageSealer, group: SessionGroup): Promise<void> {
  const opaque = sealer.deriveId('group', group.id);
  await fs.put(oldPathOf(sealer, group.id), sealer.seal({ kind: 'cbor', value: group }, `group/v1/${opaque}`), { mediaType: 'application/octet-stream' });
}
