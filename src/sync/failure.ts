import type { RunIssue } from './progress.js';
import { SessionApiError } from '../drivers/session/client.js';
import { listRowDatabaseIds } from '../secrets/policy.js';
import { syncSearchIndexForPage } from '../secrets/searchIndex.js';
import type { PageRecord, VaultStore } from '../storage/vaultStore.js';
import { sanitizeDiagnosticError } from './download.js';

export const isAccessError = (error: unknown, message: string): boolean => {
  if (error instanceof SessionApiError && (error.status === 403 || error.status === 404)) return true;
  return /HTTP (403|404)|not returned by Notion|restricted_resource|object_not_found/i.test(message);
};

interface FetchFailure {
  vault: VaultStore;
  itemId: string;
  isRow: boolean;
  dbId: string | null;
  existing: PageRecord | undefined;
  origin: string;
  error: unknown;
  projection: { uiHost: string; uiPort: number };
}

export const recordFetchFailure = (
  params: FetchFailure,
): {
  status: 'inaccessible' | 'error';
  persisted: boolean;
} => {
  const { vault, itemId, isRow, dbId, existing, origin, error, projection } = params;
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = sanitizeDiagnosticError(rawMessage);
  const inaccessible = isAccessError(error, rawMessage);
  const status = inaccessible ? 'inaccessible' : 'error';
  const now = new Date().toISOString();
  const persisted = vault.runInTransaction(() => {
    const current = vault.getPageSummary(itemId);
    if (current) {
      const updatedSinceStart = existing
        ? current.syncedAt !== existing.syncedAt || current.remoteVersion !== existing.remoteVersion
        : current.syncedAt !== null;
      if (updatedSinceStart) return false;
      vault.setPageSyncError(itemId, status, message, now);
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
    } else return false;
    syncSearchIndexForPage(vault.db, itemId, projection);
    return true;
  });
  return { status, persisted };
};

export const handleSyncItemError = (
  params: FetchFailure & {
    summary: { errors: number; details: string[] };
    onOutcome?: (
      kind: 'inaccessible' | 'error',
      detail: string,
      context: Omit<RunIssue, 'message' | 'sequence' | 'runId'>,
    ) => void;
  },
): void => {
  params.summary.errors += 1;
  const message = sanitizeDiagnosticError(params.error instanceof Error ? params.error.message : String(params.error));
  params.summary.details.push(`${params.itemId}: ${message}`);
  const dbId =
    params.dbId ?? params.existing?.databaseId ?? listRowDatabaseIds(params.vault.db, params.itemId)[0] ?? null;
  const isRow = params.isRow || Boolean(params.existing?.isDatabaseRow) || dbId !== null;
  const { status, persisted } = recordFetchFailure({ ...params, dbId, isRow });
  params.onOutcome?.(status, `${params.itemId}: ${message}`, {
    source: 'page',
    pageId: params.itemId,
    databaseId: dbId,
    storedOutcome: persisted ? status : null,
  });
};
