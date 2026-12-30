import { SessionApiError } from '../drivers/session/client.js';
import { syncSearchIndexForPage } from '../secrets/searchIndex.js';
import type { PageRecord, VaultStore } from '../storage/vaultStore.js';

export const isAccessError = (error: unknown, message: string): boolean => {
  if (error instanceof SessionApiError && (error.status === 403 || error.status === 404)) return true;
  return /HTTP (403|404)|not returned by Notion|restricted_resource|object_not_found/i.test(message);
};

export const recordFetchFailure = (params: {
  vault: VaultStore;
  itemId: string;
  isRow: boolean;
  dbId: string | null;
  existing: PageRecord | undefined;
  origin: string;
  error: unknown;
  projection: { uiHost: string; uiPort: number };
}): 'inaccessible' | 'error' => {
  const { vault, itemId, isRow, dbId, existing, origin, error, projection } = params;
  const message = error instanceof Error ? error.message : String(error);
  const inaccessible = isAccessError(error, message);
  const status = inaccessible ? 'inaccessible' : 'error';
  const now = new Date().toISOString();
  vault.runInTransaction(() => {
    const current = vault.getPageSummary(itemId);
    if (current) {
      const updatedSinceStart = existing
        ? current.syncedAt !== existing.syncedAt || current.remoteVersion !== existing.remoteVersion
        : current.syncedAt !== null;
      if (updatedSinceStart) return;
      vault.setPageSyncError(itemId, status, message, now);
      syncSearchIndexForPage(vault.db, itemId, projection);
    } else if (inaccessible) {
      vault.upsertPage({
        id: itemId,
        scopeId: null,
        parentId: null,
        title: 'Unavailable in Notion',
        isDatabaseRow: isRow,
        databaseId: dbId,
        isFavorite: false,
        secretLock: 'none',
        remoteVersion: 0,
        remoteCreatedAt: null,
        remoteEditedAt: null,
        syncedAt: now,
        syncStatus: 'inaccessible',
        lastError: message,
        baseMarkdown: '',
        localMarkdown: '',
        remoteMarkdown: '',
        icon: null,
        cover: null,
        origin,
        position: 0,
        viewedAt: null,
      });
      syncSearchIndexForPage(vault.db, itemId, projection);
    }
  });
  return status;
};

export const handleSyncItemError = (params: {
  vault: VaultStore;
  itemId: string;
  isRow: boolean;
  dbId: string | null;
  existing: PageRecord | undefined;
  origin: string;
  error: unknown;
  projection: { uiHost: string; uiPort: number };
  summary: { errors: number; details: string[] };
  onOutcome?: (kind: 'inaccessible' | 'error', detail: string) => void;
}): void => {
  params.summary.errors += 1;
  const message = params.error instanceof Error ? params.error.message : String(params.error);
  params.summary.details.push(`${params.itemId}: ${message}`);
  const kind = recordFetchFailure(params);
  params.onOutcome?.(kind, `${params.itemId}: ${message}`);
};
