export type SecretLock = 'none' | 'page' | 'branch';
export type SyncStatus = 'synced' | 'edited' | 'diverged' | 'error' | 'deleted' | 'inaccessible';
export type DbDepth = 'all' | 'smart' | 'table_only' | 'recent_days';
export type AssetStorageZone = 'public' | 'private';

export interface DatabaseSchemaOption {
  id?: string;
  name: string;
  color?: string;
}

export interface DatabaseSchemaStatusGroup {
  id: string;
  name: string;
  color?: string;
  optionIds: string[];
}

export interface DatabaseSchemaColumn {
  name: string;
  type: string;
  options?: DatabaseSchemaOption[];
  groups?: DatabaseSchemaStatusGroup[];
}

export interface DatabaseViewProperty {
  property: string;
  visible: boolean;
  width?: number;
  wrap?: boolean;
}

export interface DatabaseViewSort {
  property: string;
  direction: 'ascending' | 'descending';
}

export interface DatabaseViewFilterRule {
  property?: string;
  operator?: string;
  value?: unknown;
  and?: DatabaseViewFilterRule[];
  or?: DatabaseViewFilterRule[];
}

export interface DatabaseViewGroupBy {
  property: string;
  hideEmptyGroups?: boolean;
  manualOrder?: string[];
  hiddenValues?: string[];
  statusGroupBy?: 'option' | 'group';
  colorColumns?: boolean;
}

export interface DatabaseViewConfig {
  id: string;
  name: string;
  type: string;
  position: number;
  properties: DatabaseViewProperty[];
  wrapCells: boolean;
  sorts: DatabaseViewSort[];
  filter: DatabaseViewFilterRule | null;
  groupBy: DatabaseViewGroupBy | null;
  cardSize?: 'small' | 'medium' | 'large';
  pageSort?: string[];
}

export interface PageCommentRecord {
  id: string;
  discussionId: string;
  pageId: string;
  authorId: string | null;
  authorName: string | null;
  markdown: string;
  createdAt: string | null;
  editedAt: string | null;
  position: number;
}

export interface PageDiscussionRecord {
  id: string;
  pageId: string;
  blockId: string | null;
  context: string | null;
  resolved: boolean;
  position: number;
  comments: PageCommentRecord[];
}

export interface PageLayoutMeta {
  pageType: 'page' | 'collection_view_page';
  isFullWidth: boolean;
}

export interface SyncExclusionRecord {
  pageId: string;
  reason: string;
  createdAt: string;
}

export interface WorkspaceNavMeta {
  favoriteIds: string[];
  sharedRootIds: string[];
  privateRootIds: string[];
}

export interface SyncRunRecord {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  mode: string;
  syncedCount: number;
  skippedCount: number;
  divergedCount: number;
  errorCount: number;
}

export interface LinkTargetStatus {
  id: string;
  status: 'synced' | 'unsynced' | 'inaccessible' | 'error';
  title: string | null;
  icon: string | null;
  parentId: string | null;
  isSecretLocked: boolean;
  lastError: string | null;
}

export interface ScopeRecord {
  id: string;
  serverName: string;
  rootPageId: string;
  label: string;
  dbDepth: DbDepth;
  dbDays: number;
  createdAt: string;
}

export interface PageSummaryRecord {
  docId?: number;
  id: string;
  scopeId: string | null;
  parentId: string | null;
  title: string;
  isDatabaseRow: boolean;
  databaseId: string | null;
  isFavorite: boolean;
  secretLock: SecretLock;
  isNotionLocked?: boolean;
  agentHint?: string;
  remoteVersion: number;
  remoteCreatedAt?: string | null;
  remoteEditedAt: string | null;
  createdBy?: string | null;
  lastEditedBy?: string | null;
  syncedAt: string | null;
  syncStatus: SyncStatus;
  lastError: string | null;
  icon: string | null;
  cover: string | null;
  origin: string;
  position: number;
  viewedAt: string | null;
}

export interface PageRecord extends PageSummaryRecord {
  baseMarkdown: string;
  localMarkdown: string;
  remoteMarkdown: string;
}

export interface DatabaseRecord {
  id: string;
  pageId: string | null;
  blockId?: string | null;
  viewIds?: string[];
  views?: DatabaseViewConfig[];
  title: string;
  schema: Record<string, DatabaseSchemaColumn>;
  secretColumns: string[];
  syncedAt: string | null;
  revision?: number;
}

export interface DatabaseRowRecord {
  id: string;
  databaseId: string;
  pageId: string;
  title: string;
  properties: Record<string, string>;
  remoteEditedAt: string | null;
  syncedAt: string | null;
  hasBodyContent?: boolean | null;
  hasDiscussions?: boolean | null;
}

export interface AssetRecord {
  id: string;
  pageId: string;
  blockId?: string | null;
  ownerBlockId?: string | null;
  sourceUrl: string;
  originalName: string;
  mime: string | null;
  ext: string | null;
  sha256: string | null;
  sizeBytes: number | null;
  isSecret: boolean;
  secretOverride?: 'hide' | 'show' | null;
  autoSecretReason?: string | null;
  status: 'pending' | 'saved' | 'error';
  storageZone?: AssetStorageZone | null;
  fileName?: string | null;
  thumbName?: string | null;
  lastError: string | null;
  updatedAt: string;
  revision?: number;
}

export interface SecretFindingRecord {
  id: string;
  pageId: string;
  kind: string;
  fingerprint: string;
  preview: string;
  secretValue?: string | null;
  startOffset: number;
  endOffset: number;
  status: 'pending' | 'confirmed' | 'allowed';
  createdAt: string;
}

export interface SecretRuleRecord {
  fingerprint: string;
  kind: string;
  preview: string;
  secretValue: string | null;
  status: 'confirmed' | 'allowed';
  createdAt: string;
  updatedAt: string;
}

export interface SecretPhraseRecord {
  id: string;
  pageId: string | null;
  phrase: string;
  createdAt: string;
}

export interface PageBlockRecord {
  pageId: string;
  blockId: string;
  blockType: string;
  markdown: string;
  position: number;
  nestedBlockIds?: string[];
}

export interface PageRevisionRecord {
  id: string;
  pageId: string;
  source: 'sync' | 'local-edit';
  remoteVersion: number;
  author: string | null;
  markdown: string;
  createdAt: string;
}

export interface UserRecord {
  id: string;
  name: string;
  email: string | null;
  avatarUrl: string | null;
  isSecret: boolean;
  updatedAt: string;
  pseudonym?: string | null;
  aliases?: string[];
}

export type PageUserOverrideMode = 'show' | 'hide';

export interface PageUserOverrideRecord {
  pageId: string;
  userId: string;
  mode: PageUserOverrideMode;
  updatedAt: string;
}

export type NamesakeDecisionKind = 'hide' | 'allow';

export interface NamesakeDecisionRecord {
  pageId: string;
  mentionText: string;
  userId: string;
  decision: NamesakeDecisionKind;
  updatedAt: string;
}

export type FindingBoundaryMode = 'secret_only' | 'credentials' | 'full_url' | 'full_value';

export interface FindingBoundaryRecord {
  fingerprint: string;
  boundary: FindingBoundaryMode;
  customValue: string | null;
  updatedAt: string;
}

export interface ImportPrivacyDefaults {
  hideSecretsValueOnly: boolean;
  hideNewPeople: boolean;
  hideSecretTextAssets: boolean;
  hideExtraContacts: boolean;
}

export interface PrivacyAuditRecord {
  id: string;
  action: string;
  targetLabel: string;
  detail: string;
  revertJson: string | null;
  createdAt: string;
}

export interface RawPageSummaryRow {
  doc_id?: number;
  id: string;
  scope_id: string | null;
  parent_id: string | null;
  title: string;
  is_database_row: number;
  database_id: string | null;
  is_favorite: number;
  secret_lock: SecretLock;
  is_notion_locked?: number;
  agent_hint?: string;
  remote_version: number;
  remote_created_at: string | null;
  remote_edited_at: string | null;
  created_by?: string | null;
  last_edited_by?: string | null;
  synced_at: string | null;
  sync_status: SyncStatus;
  last_error: string | null;
  icon: string | null;
  cover: string | null;
  origin: string;
  position: number;
  viewed_at: string | null;
}

export interface RawPageRow extends RawPageSummaryRow {
  base_markdown: string;
  local_markdown: string;
  remote_markdown: string;
}

export const mapPageSummaryRow = (row: RawPageSummaryRow): PageSummaryRecord => ({
  docId: row.doc_id,
  id: row.id,
  scopeId: row.scope_id,
  parentId: row.parent_id,
  title: row.title,
  isDatabaseRow: row.is_database_row === 1,
  databaseId: row.database_id,
  isFavorite: row.is_favorite === 1,
  secretLock: row.secret_lock,
  isNotionLocked: row.is_notion_locked === 1,
  agentHint: row.agent_hint ?? '',
  remoteVersion: row.remote_version,
  remoteCreatedAt: row.remote_created_at ?? null,
  remoteEditedAt: row.remote_edited_at,
  createdBy: row.created_by ?? null,
  lastEditedBy: row.last_edited_by ?? null,
  syncedAt: row.synced_at,
  syncStatus: row.sync_status,
  lastError: row.last_error,
  icon: row.icon,
  cover: row.cover,
  origin: row.origin,
  position: row.position,
  viewedAt: row.viewed_at,
});

export const mapPageRow = (row: RawPageRow): PageRecord => ({
  ...mapPageSummaryRow(row),
  baseMarkdown: row.base_markdown,
  localMarkdown: row.local_markdown,
  remoteMarkdown: row.remote_markdown,
});
