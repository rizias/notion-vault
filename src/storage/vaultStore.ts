import type { DatabaseSync } from 'node:sqlite';
import { openVaultWritable, withTransaction } from './db.js';
import { parseDbDepth, readNum, readStr } from './rowParsers.js';
import * as blocks from './vaultBlocks.js';
import * as commands from './vaultCommands.js';
import * as comments from './vaultComments.js';
import * as meta from './vaultMeta.js';
import * as pages from './vaultPages.js';
import * as privacy from './vaultPrivacy.js';
import * as revisions from './vaultRevisions.js';
import * as secrets from './vaultSecrets.js';
import * as sync from './vaultSync.js';
import * as users from './vaultUsers.js';
import * as views from './vaultViews.js';
import type {
  AssetRecord,
  AssetStorageZone,
  DatabaseRecord,
  DatabaseRowRecord,
  DatabaseViewConfig,
  DbDepth,
  FindingBoundaryMode,
  FindingBoundaryRecord,
  ImportPrivacyDefaults,
  LinkTargetStatus,
  NamesakeDecisionKind,
  NamesakeDecisionRecord,
  PageDiscussionRecord,
  PageLayoutMeta,
  PageRecord,
  PageRevisionRecord,
  PageSummaryRecord,
  PageUserOverrideMode,
  PageUserOverrideRecord,
  PrivacyAuditRecord,
  ScopeRecord,
  SecretFindingRecord,
  SecretLock,
  SecretPhraseRecord,
  SecretRuleRecord,
  SyncExclusionRecord,
  SyncRunRecord,
  SyncStatus,
  UserRecord,
  WorkspaceNavMeta,
} from './vaultTypes.js';

export type {
  DatabaseViewConfig,
  DbDepth,
  FindingBoundaryMode,
  FindingBoundaryRecord,
  ImportPrivacyDefaults,
  LinkTargetStatus,
  NamesakeDecisionKind,
  NamesakeDecisionRecord,
  PageDiscussionRecord,
  PageLayoutMeta,
  PageRecord,
  PageRevisionRecord,
  PageSummaryRecord,
  PageUserOverrideMode,
  PageUserOverrideRecord,
  PrivacyAuditRecord,
  ScopeRecord,
  SecretFindingRecord,
  SecretLock,
  SecretPhraseRecord,
  SecretRuleRecord,
  SyncExclusionRecord,
  SyncRunRecord,
  UserRecord,
  WorkspaceNavMeta,
};

const UPSERT_SCOPE_SQL = `
  INSERT INTO scopes (id, server_name, root_page_id, label, db_depth, db_days, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    server_name = excluded.server_name, root_page_id = excluded.root_page_id,
    label = excluded.label, db_depth = excluded.db_depth, db_days = excluded.db_days
`;

const INSERT_SYNC_RUN_SQL = `
  INSERT INTO sync_runs (
    id, started_at, finished_at, mode, synced_count, skipped_count, diverged_count, error_count
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`;

export class VaultStore {
  readonly db: DatabaseSync;
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.db = openVaultWritable(filePath);
  }

  close(): void {
    this.db.close();
  }

  runInTransaction = <T>(work: () => T): T => withTransaction(this.db, work);

  upsertScope(scope: ScopeRecord): void {
    this.db
      .prepare(UPSERT_SCOPE_SQL)
      .run(scope.id, scope.serverName, scope.rootPageId, scope.label, scope.dbDepth, scope.dbDays, scope.createdAt);
  }

  listScopes(): ScopeRecord[] {
    return this.db
      .prepare('SELECT * FROM scopes ORDER BY created_at ASC')
      .all()
      .map((row) => ({
        id: readStr(row, 'id'),
        serverName: readStr(row, 'server_name'),
        rootPageId: readStr(row, 'root_page_id'),
        label: readStr(row, 'label'),
        dbDepth: parseDbDepth(row, 'db_depth'),
        dbDays: readNum(row, 'db_days'),
        createdAt: readStr(row, 'created_at'),
      }));
  }

  deleteScope(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM scopes WHERE id = ?').run(id).changes) > 0;
  }

  upsertPage = (page: PageRecord): void => pages.upsertPageRecord(this.db, page);
  touchPageViewedAt = (pageId: string, viewedAt: string): void =>
    pages.touchPageViewedAtRecord(this.db, pageId, viewedAt);
  updatePageAgentHint = (pageId: string, agentHint: string): boolean =>
    pages.updatePageAgentHintRecord(this.db, pageId, agentHint);
  updatePageSecretLock = (pageId: string, lock: 'none' | 'page' | 'branch'): boolean =>
    pages.updatePageSecretLockRecord(this.db, pageId, lock);
  updatePageFavorite = (pageId: string, isFavorite: boolean): boolean =>
    pages.updatePageFavoriteRecord(this.db, pageId, isFavorite);
  setPageSyncError = (pageId: string, status: SyncStatus, lastError: string | null, syncedAt: string): void =>
    pages.setPageSyncErrorRecord(this.db, pageId, { status, lastError, syncedAt });
  hasLocalEdit = (pageId: string): boolean => pages.hasLocalEditRecord(this.db, pageId);
  getPageSummary = (id: string): PageSummaryRecord | undefined => pages.getPageSummaryRecord(this.db, id);
  getPageVersionMetas = (ids: readonly string[]) => pages.getPageVersionMetas(this.db, ids);
  listExistingPageIds = (ids: readonly string[]) => pages.listExistingPageIds(this.db, ids);
  listPageSummaries = (includeRows = false): PageSummaryRecord[] => pages.listPageSummaryRecords(this.db, includeRows);
  getPageCounts = () => pages.getVaultPageCounts(this.db);
  listPagesByStatusPage = (statuses: readonly SyncStatus[], opts?: { offset?: number; limit?: number; q?: string }) =>
    pages.listPagesByStatusPage(this.db, statuses, opts);
  getPage = (id: string): PageRecord | undefined => pages.getPageRecord(this.db, id);
  listPages = (includeRows = false): PageRecord[] => pages.listPageRecords(this.db, includeRows);
  listBranchIds = (rootId: string): string[] => sync.listPageBranchIds(this.db, rootId);
  replacePageLinks = (fromId: string, targets: readonly string[]): void =>
    sync.replaceLinksForPage(this.db, fromId, targets);
  getBacklinks = (pageId: string): { id: string; title: string }[] => pages.getPageBacklinks(this.db, pageId);
  getBreadcrumbs = (pageId: string): { id: string; title: string; icon: string | null }[] =>
    pages.getPageBreadcrumbs(this.db, pageId);
  searchHuman = (query: string, limit = 30, caseSensitive = false): PageRecord[] =>
    pages.searchHumanPages(this.db, query, limit, caseSensitive);
  refreshDatabaseSnapshot = (input: commands.RefreshDatabaseSnapshotInput) =>
    commands.refreshDatabaseSnapshotRecord(this.db, input);
  setDatabaseSecretColumns = (databaseId: string, secretColumns: readonly string[]): boolean =>
    commands.setDatabaseSecretColumnsRecord(this.db, databaseId, secretColumns);
  listDatabases = (): DatabaseRecord[] => meta.listDatabaseRecords(this.db);
  replaceDatabaseRows = (dbId: string, rows: DatabaseRowRecord[]): void =>
    meta.replaceRowsForDatabase(this.db, dbId, rows);
  getDatabaseMeta = (id: string): DatabaseRecord | undefined => meta.getDatabaseMetaRecord(this.db, id);
  getDatabase = (id: string, opts?: { limit?: number; offset?: number }) => meta.getDatabaseWithRows(this.db, id, opts);
  countDatabaseRows = (databaseId: string): number => meta.countDatabaseRowsRecord(this.db, databaseId);
  listDatabaseRowTargets = (databaseId: string) => meta.listDatabaseRowTargetsRecord(this.db, databaseId);
  listSyncedRowPageIdsForDatabase = (databaseId: string): Set<string> =>
    meta.listSyncedRowPageIdsForDatabaseRecord(this.db, databaseId);
  listPageDiscussions = (pageId: string): PageDiscussionRecord[] =>
    comments.listPageDiscussionsRecords(this.db, pageId);
  replacePageDiscussions = (pageId: string, discussions: readonly PageDiscussionRecord[]): void =>
    comments.replacePageDiscussionsRecords(this.db, pageId, discussions);
  hasSyncedComments = (pageId: string): boolean => comments.hasSyncedCommentsRecord(this.db, pageId);
  hasIncompleteCommentSync = (pageId: string): boolean => comments.hasIncompleteCommentSyncRecord(this.db, pageId);
  markPageCommentsIncomplete = (pageId: string): void => comments.markPageCommentsIncompleteRecord(this.db, pageId);
  markPageCommentsSynced = (pageId: string): void => comments.markPageCommentsSyncedRecord(this.db, pageId);
  countCommentsForPages = (pageIds: readonly string[]): Record<string, { open: number; total: number }> =>
    comments.countCommentsForPagesRecord(this.db, pageIds);
  listPagesMissingCommentSync = (opts?: {
    limit?: number;
    onlyRegularPages?: boolean;
    onlyDbRows?: boolean;
    onlyBoardRows?: boolean;
  }) => comments.listPagesMissingCommentSyncRecords(this.db, opts);
  listDatabaseViews = (databaseId: string): DatabaseViewConfig[] => views.listDatabaseViewsRecords(this.db, databaseId);
  replaceDatabaseViews = (databaseId: string, list: readonly DatabaseViewConfig[]): void =>
    views.replaceDatabaseViewsRecords(this.db, databaseId, list);
  listDatabasesMissingViews = (): DatabaseRecord[] => views.listDatabasesMissingViewsRecords(this.db);
  updateDatabaseSchemaAndViews = (
    databaseId: string,
    schema: DatabaseRecord['schema'],
    list: readonly DatabaseViewConfig[],
    viewIds?: readonly string[],
  ): void => views.updateDatabaseSchemaAndViewsRecord(this.db, databaseId, schema, list, viewIds);
  upsertPageLayout = (pageId: string, layout: PageLayoutMeta): void =>
    views.upsertPageLayoutRecord(this.db, pageId, layout);
  getPageLayout = (pageId: string): PageLayoutMeta | undefined => views.getPageLayoutRecord(this.db, pageId);
  listDbRowDescendantIds = (): Set<string> => views.listDbRowDescendantIds(this.db);
  listScopeRootIds = (): Set<string> => views.listScopeRootIds(this.db);
  replacePageDatabases = (pageId: string, databaseIds: readonly (string | meta.PageDatabaseBindingInput)[]): void =>
    meta.replacePageDatabasesRecords(this.db, pageId, databaseIds);
  syncPageDatabaseMarkers = (pageId: string, markerDbIds: readonly string[]): void =>
    meta.syncPageDatabaseMarkersRecords(this.db, pageId, markerDbIds);
  mergePageDatabases = (pageId: string, databaseIds: readonly string[]): void =>
    meta.syncPageDatabaseMarkersRecords(this.db, pageId, databaseIds);
  replacePageChildren = (parentId: string, childIds: readonly string[]): void =>
    sync.replacePageChildrenRecords(this.db, parentId, childIds);
  pruneStalePageChildEdges = (childId: string, nextParentId: string | null): void =>
    sync.pruneStalePageChildEdgesRecords(this.db, childId, nextParentId);
  listPageDatabaseBindings = (pageId: string): { databaseId: string; blockId: string; ownerBlockId: string }[] =>
    meta.listPageDatabaseBindingsRecords(this.db, pageId);
  seedPendingAsset = (input: commands.SeedPendingAssetInput): void => commands.seedPendingAssetRecord(this.db, input);
  setAssetBlockId = (assetId: string, blockId: string): void =>
    commands.setAssetBlockIdRecord(this.db, assetId, blockId);
  commitAssetDownload = (input: commands.CommitAssetDownloadInput) =>
    commands.commitAssetDownloadRecord(this.db, input, (work) => this.runInTransaction(work));
  recordAssetDownloadError = (input: commands.RecordAssetErrorInput): boolean =>
    this.runInTransaction(() => commands.recordAssetDownloadErrorRecord(this.db, input));
  setAssetSecretDecision = (input: commands.AssetSecretDecisionInput): boolean =>
    commands.setAssetSecretDecisionRecord(this.db, input);
  setAssetThumbName = (assetId: string, sha256: string, thumbName: string): boolean =>
    commands.setAssetThumbNameRecord(this.db, assetId, sha256, thumbName);
  updateAssetBlobTier = (sha256: string, storageZone: AssetStorageZone | null, fileName: string): void =>
    commands.updateAssetBlobTierRecord(this.db, sha256, storageZone, fileName);
  getAsset = (id: string): AssetRecord | undefined => meta.getAssetRecord(this.db, id);
  listAssetsForPage = (pageId: string): AssetRecord[] => meta.listPageAssets(this.db, pageId);
  listAssetsBySha256 = (sha256: string): AssetRecord[] => meta.listAssetsBySha256Records(this.db, sha256);
  listAllAssets = (status?: 'pending' | 'saved' | 'error'): AssetRecord[] => meta.listAllAssetRecords(this.db, status);
  listAssetsPageByStatus = (status: 'error' | 'pending', opts?: { offset?: number; limit?: number; q?: string }) =>
    meta.listAssetsPageByStatus(this.db, status, opts);
  getPageStatusCounts = () => meta.getPageStatusCounts(this.db);
  listAssetWindow = (query: Parameters<typeof meta.listAssetWindow>[1]) => meta.listAssetWindow(this.db, query);
  getLastCompletedScopeRun = () => sync.getLastCompletedScopeRun(this.db);
  getAssetCounts = () => meta.getAssetStatusCounts(this.db);
  listFindingsForPage = (pageId: string): SecretFindingRecord[] => secrets.listPageFindingRecords(this.db, pageId);
  getFinding = (id: string): SecretFindingRecord | undefined => secrets.getFindingRecordById(this.db, id);
  listFindingsByFingerprint = (fingerprint: string): SecretFindingRecord[] =>
    secrets.listFindingRecordsByFingerprint(this.db, fingerprint);
  listPendingFindings = (): SecretFindingRecord[] => secrets.listAllPendingFindingRecords(this.db);
  listFindings = (status?: 'pending' | 'confirmed' | 'allowed'): SecretFindingRecord[] =>
    secrets.listAllFindingRecords(this.db, status);
  replaceFindingsForPage = (pageId: string, next: Omit<SecretFindingRecord, 'status'>[]): void =>
    secrets.replacePageFindingRecords(this.db, pageId, next);
  updateFindingStatus = (id: string, status: 'pending' | 'confirmed' | 'allowed'): string | undefined =>
    secrets.setFindingStatusById(this.db, id, status);
  updateFindingStatusOnPage = (pageId: string, fingerprint: string, status: 'pending' | 'confirmed' | 'allowed') =>
    secrets.setFindingStatusByPageAndFingerprint(this.db, pageId, fingerprint, status);
  updateFindingsStatusGlobal = (fingerprint: string, status: 'pending' | 'confirmed' | 'allowed'): string[] =>
    secrets.setFindingsStatusByFingerprint(this.db, fingerprint, status);
  listSecretRules = (): SecretRuleRecord[] => secrets.listSecretRuleRecords(this.db);
  getSecretRule = (fingerprint: string): SecretRuleRecord | undefined =>
    secrets.getSecretRuleRecord(this.db, fingerprint);
  upsertSecretRule = (rule: SecretRuleRecord): void => secrets.upsertSecretRuleRecord(this.db, rule);
  deleteSecretRule = (fingerprint: string): boolean => secrets.deleteSecretRuleRecord(this.db, fingerprint);
  listSecretPhrases = (): SecretPhraseRecord[] => secrets.listSecretPhraseRecords(this.db);
  listSecretPhrasesForPage = (pageId: string): SecretPhraseRecord[] =>
    secrets.listSecretPhrasesForPageRecords(this.db, pageId);
  getSecretPhrase = (id: string): SecretPhraseRecord | undefined => secrets.getSecretPhraseByIdRecord(this.db, id);
  addSecretPhrase = (pageId: string | null, phrase: string, id?: string): SecretPhraseRecord =>
    secrets.addSecretPhraseRecord(this.db, pageId, phrase, id);
  addSecretPhraseWithStatus = (
    pageId: string | null,
    phrase: string,
    id?: string,
  ): { record: SecretPhraseRecord; created: boolean } => secrets.addSecretPhraseWithStatus(this.db, pageId, phrase, id);
  deleteSecretPhrase = (id: string): boolean => secrets.deleteSecretPhraseRecord(this.db, id);
  recordRevision = (entry: revisions.RecordRevisionInput): PageRevisionRecord | null =>
    revisions.recordPageRevision(this.db, entry);
  listRevisions = (pageId: string, limit = 50): PageRevisionRecord[] =>
    revisions.listPageRevisionRecords(this.db, pageId, limit);
  replacePageBlocks = (
    pageId: string,
    items: readonly { blockId: string; blockType: string; markdown: string; nestedBlockIds?: string[] }[],
  ): void => blocks.replacePageBlockRecords(this.db, pageId, items);
  listPageBlocks = (pageId: string) => blocks.listPageBlockRecords(this.db, pageId);
  replaceRemotePageBlocks = (
    pageId: string,
    items: readonly { blockId: string; blockType: string; markdown: string; nestedBlockIds?: string[] }[],
    remoteMarkdown?: string,
  ): void => blocks.replaceRemotePageBlockRecords(this.db, pageId, items, remoteMarkdown);
  listRemotePageBlocks = (pageId: string) => blocks.listRemotePageBlockRecords(this.db, pageId);
  clearRemotePageBlocks = (pageId: string): void => blocks.clearRemotePageBlockMap(this.db, pageId);
  clearLocalPageBlocks = (pageId: string): void => blocks.clearLocalPageBlockMap(this.db, pageId);
  listHiddenBlockIds = (pageId: string): Set<string> => blocks.listHiddenBlockIdSet(this.db, pageId);
  setBlockHidden = (pageId: string, blockId: string, hidden: boolean): void =>
    blocks.setBlockHiddenRecord(this.db, pageId, blockId, hidden);
  addExclusion = (pageId: string, reason = 'user'): void => sync.addExclusionRecord(this.db, pageId, reason);
  removeExclusion = (pageId: string): boolean => sync.removeExclusionRecord(this.db, pageId);
  listExclusions = (): SyncExclusionRecord[] => sync.listExclusionRecords(this.db);
  isExcluded = (pageId: string, ignoredRootId?: string | null): boolean =>
    sync.isPageEffectivelyExcluded(this.db, pageId, ignoredRootId);
  computeExcludedPageIds = (): Set<string> => sync.computeExcludedPageIds(this.db);
  listSyncRuns = (limit = 20): SyncRunRecord[] => sync.listSyncRunRecords(this.db, limit);
  resolveLinkStatuses = (
    ids: readonly string[],
    isLocked?: (id: string) => boolean,
  ): Record<string, LinkTargetStatus> => sync.resolveLinkTargetStatuses(this.db, ids, isLocked);
  listDirectChildIds = (parentId: string): string[] => sync.listDirectChildPageIds(this.db, parentId);
  listDatabasesForHost = (hostPageId: string) => sync.listDatabasesForHostPage(this.db, hostPageId);
  listDatabaseRowIdsForHost = (hostPageId: string) => sync.listDatabaseRowIdsForHostPage(this.db, hostPageId);
  getWorkspaceNav = (): WorkspaceNavMeta => sync.getWorkspaceNavMeta(this.db);
  setWorkspaceNav = (nav: WorkspaceNavMeta): void => sync.setWorkspaceNavMeta(this.db, nav);
  upsertUsers = (
    items: readonly Omit<UserRecord, 'isSecret' | 'pseudonym' | 'aliases'>[],
    opts?: { autoHideNew?: boolean },
  ): void => users.upsertUserRecords(this.db, items, opts);
  listUsers = (): UserRecord[] => users.listUserRecords(this.db);
  listSecretUsers = (): UserRecord[] => users.listSecretUserRecords(this.db);
  getUser = (id: string): UserRecord | undefined => users.getUserRecord(this.db, id);
  setUserSecret = (id: string, isSecret: boolean): UserRecord | undefined =>
    users.setUserSecretFlag(this.db, id, isSecret);
  setUserAliases = (id: string, aliases: readonly string[]): string[] =>
    privacy.setUserAliasesRecord(this.db, id, aliases);
  ensureUserPseudonym = (id: string): string => privacy.ensureUserPseudonym(this.db, id);
  listPageUserOverrides = (pageId?: string): PageUserOverrideRecord[] =>
    privacy.listPageUserOverrideRecords(this.db, pageId);
  setPageUserOverride = (pageId: string, userId: string, mode: PageUserOverrideMode): void =>
    privacy.setPageUserOverrideRecord(this.db, pageId, userId, mode);
  deletePageUserOverride = (pageId: string, userId: string): boolean =>
    privacy.deletePageUserOverrideRecord(this.db, pageId, userId);
  listNamesakeDecisions = (pageId?: string): NamesakeDecisionRecord[] =>
    privacy.listNamesakeDecisionRecords(this.db, pageId);
  setNamesakeDecision = (pageId: string, mentionText: string, userId: string, decision: NamesakeDecisionKind): void =>
    privacy.setNamesakeDecisionRecord(this.db, pageId, mentionText, userId, decision);
  deleteNamesakeDecision = (pageId: string, mentionText: string, userId: string): boolean =>
    privacy.deleteNamesakeDecisionRecord(this.db, pageId, mentionText, userId);
  replaceDatabaseRowPeople = (
    databaseId: string,
    entries: readonly { rowId: string; personIds: Record<string, string[]> }[],
  ): void => privacy.replaceDatabaseRowPeopleRecords(this.db, databaseId, entries);
  listDatabaseRowPeople = (databaseId: string): Record<string, Record<string, string[]>> =>
    privacy.listDatabaseRowPeopleRecords(this.db, databaseId);
  listAllDatabaseHostPeople = (): { pageId: string; title: string; userIds: string[] }[] =>
    privacy.listAllDatabaseHostPeopleRecords(this.db);
  setPageAuthors = (pageId: string, createdById: string | null, lastEditedById: string | null): void =>
    privacy.setPageAuthorsRecord(this.db, pageId, createdById, lastEditedById);
  getPageAuthors = (pageId: string): { createdById: string | null; lastEditedById: string | null } =>
    privacy.getPageAuthorsRecord(this.db, pageId);
  listAllPageAuthors = (): { pageId: string; createdById: string | null; lastEditedById: string | null }[] =>
    privacy.listAllPageAuthorsRecords(this.db);
  listAllPageBodies = (): { id: string; title: string; body: string }[] =>
    privacy.listAllPageBodiesForPrivacyIndex(this.db);
  listFindingBoundaries = (): FindingBoundaryRecord[] => privacy.listFindingBoundaryRecords(this.db);
  getFindingBoundary = (fingerprint: string): FindingBoundaryRecord | undefined =>
    privacy.getFindingBoundaryRecord(this.db, fingerprint);
  setFindingBoundary = (fingerprint: string, boundary: FindingBoundaryMode, customValue?: string | null): void =>
    privacy.setFindingBoundaryRecord(this.db, fingerprint, boundary, customValue ?? null);
  deleteFindingBoundary = (fingerprint: string): void => privacy.deleteFindingBoundaryRecord(this.db, fingerprint);
  getImportPrivacyDefaults = (): ImportPrivacyDefaults => privacy.getImportPrivacyDefaultsRecord(this.db);
  setImportPrivacyDefaults = (next: ImportPrivacyDefaults): ImportPrivacyDefaults =>
    privacy.setImportPrivacyDefaultsRecord(this.db, next);
  appendPrivacyAudit = (entry: Omit<PrivacyAuditRecord, 'id' | 'createdAt'>): PrivacyAuditRecord =>
    privacy.appendPrivacyAuditRecord(this.db, entry);
  listPrivacyAudit = (limit = 100): PrivacyAuditRecord[] => privacy.listPrivacyAuditRecords(this.db, limit);
  getPrivacyAudit = (id: string): PrivacyAuditRecord | undefined => privacy.getPrivacyAuditRecord(this.db, id);
  deletePrivacyAudit = (id: string): boolean => privacy.deletePrivacyAuditRecord(this.db, id);

  recordSyncRun(run: Omit<SyncRunRecord, 'finishedAt'> & { finishedAt: string }): void {
    this.db
      .prepare(INSERT_SYNC_RUN_SQL)
      .run(
        run.id,
        run.startedAt,
        run.finishedAt,
        run.mode,
        run.syncedCount,
        run.skippedCount,
        run.divergedCount,
        run.errorCount,
      );
  }
}
