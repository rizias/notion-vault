import { z } from 'zod';
import { NamesakeWarningItemSchema, PageUserItemSchema } from './privacySchemas.ts';

export const DbDepthSchema = z.enum(['all', 'smart', 'table_only', 'recent_days']);

export const ScopeItemSchema = z.object({
  id: z.string(),
  serverName: z.string(),
  rootPageId: z.string(),
  label: z.string().nullable(),
  dbDepth: DbDepthSchema,
  dbDays: z.number(),
  createdAt: z.string(),
});
export type ScopeItem = z.infer<typeof ScopeItemSchema>;

export const PageSummarySchema = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  title: z.string(),
  icon: z.string().nullable(),
  iconUrl: z.string().nullable().optional(),
  isFavorite: z.boolean(),
  secretLock: z.enum(['none', 'page', 'branch']),
  isSecretLocked: z.boolean(),
  isNotionLocked: z.boolean().optional(),
  hasAgentHint: z.boolean().optional(),
  isExcluded: z.boolean().optional(),
  isScopeRoot: z.boolean().optional(),
  syncStatus: z.string(),
  syncedAt: z.string().nullable(),
  remoteCreatedAt: z.string().nullable(),
  remoteEditedAt: z.string().nullable(),
  createdBy: z.string().nullable(),
  lastEditedBy: z.string().nullable(),
  lastError: z.string().nullable(),
  viewedAt: z.string().nullable(),
  profile: z.string().optional(),
  matchedByUrl: z.boolean().optional(),
  viewId: z.string().optional(),
  blockId: z.string().optional(),
});
export type PageSummary = z.infer<typeof PageSummarySchema>;

export const PageDetailSchema = PageSummarySchema.extend({
  agentHint: z.string(),
  pageType: z.enum(['page', 'collection_view_page']).optional(),
  isFullWidth: z.boolean().optional(),
  needsOnDemandSync: z.boolean().optional(),
  createdBySecret: z.boolean().optional(),
  lastEditedBySecret: z.boolean().optional(),
  localMarkdown: z.string(),
  baseMarkdown: z.string(),
  remoteMarkdown: z.string(),
  localUrl: z.string(),
  notionUrl: z.string(),
  cover: z.string().nullable(),
  coverUrl: z.string().nullable(),
});
export type PageDetail = z.infer<typeof PageDetailSchema>;

export const WorkspaceNavSchema = z.object({
  favoriteIds: z.array(z.string()),
  sharedRootIds: z.array(z.string()),
  privateRootIds: z.array(z.string()),
});
export type WorkspaceNav = z.infer<typeof WorkspaceNavSchema>;

export const SyncProgressSchema = z.object({
  running: z.boolean(),
  runId: z.string().nullable().optional(),
  mode: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable().optional(),
  totalQueued: z.number(),
  completed: z.number(),
  skipped: z.number(),
  diverged: z.number(),
  errors: z.number(),
  inaccessible: z.number().optional(),
  synced: z.number().optional(),
  phase: z.enum(['pages', 'db_rows']).optional(),
  phaseStartedAt: z.string().nullable().optional(),
  phaseCompleted: z.number().optional(),
  currentPageId: z.string().nullable(),
  currentPageTitle: z.string().nullable(),
  currentPageExists: z.boolean().nullable().optional(),
  recentErrors: z.array(z.string()),
});
export type SyncProgress = z.infer<typeof SyncProgressSchema>;

const SyncPageCountsSchema = z.object({
  total: z.number(),
  regularPages: z.number(),
  dbRowPages: z.number(),
  synced: z.number(),
  edited: z.number(),
  diverged: z.number(),
  error: z.number(),
  inaccessible: z.number(),
  deleted: z.number(),
  changed: z.number(),
  excluded: z.number(),
});

const SkippedMetricSchema = z.object({
  source: z.enum(['live', 'last-scope']),
  runId: z.string(),
  mode: z.enum(['scope', 'branch']),
  count: z.number(),
});

export const SyncOverviewSchema = z.object({
  pageCounts: SyncPageCountsSchema,
  assetCounts: z.object({ saved: z.number(), pending: z.number(), error: z.number() }),
  tabCounts: z.object({
    all: z.number(),
    errors: z.number(),
    changed: z.number(),
    excluded: z.number(),
    assets: z.number(),
  }),
  skippedMetric: SkippedMetricSchema.nullable(),
});

export const StateCountsSchema = z.object({
  total: z.number(),
  regularPages: z.number(),
  dbRowPages: z.number(),
  deleted: z.number(),
  assetErrors: z.number(),
  favorites: z.number(),
  synced: z.number().optional(),
  edited: z.number(),
  diverged: z.number(),
  errors: z.number(),
  inaccessible: z.number(),
  findings: z.number(),
});

export const AuthKindSchema = z.enum(['session', 'official-api']);

export const BackgroundSyncItemSchema = z.object({
  profile: z.string(),
  progress: SyncProgressSchema,
});
export type BackgroundSyncItem = z.infer<typeof BackgroundSyncItemSchema>;

export const UpdateStatusSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('local-build-newer') }),
  z.strictObject({
    kind: z.literal('npm-release'),
    currentVersion: z.string().min(1),
    latestVersion: z.string().min(1),
    updateCommand: z.literal('nvault update'),
  }),
]);
export type UpdateStatus = z.infer<typeof UpdateStatusSchema>;
export const UpdateStatusPayloadSchema = z.strictObject({ updateStatus: UpdateStatusSchema });

export const AppStatePayloadSchema = SyncOverviewSchema.extend({
  version: z.string().optional(),
  profile: z.string(),
  language: z.enum(['en', 'ru']),
  serverStartedMs: z.number(),
  autoSyncMinutes: z.number(),
  nextAutoSyncAt: z.string().nullable().optional(),
  assetMaxBytes: z.number().optional(),
  updateStatus: UpdateStatusSchema,
  scopes: z.array(ScopeItemSchema),
  counts: StateCountsSchema,
  progress: SyncProgressSchema,
  backgroundSyncs: z.array(BackgroundSyncItemSchema).optional(),
  authConfigured: z.boolean(),
  servers: z.array(
    z.object({
      name: z.string(),
      kind: AuthKindSchema,
      origin: z.string(),
      configured: z.boolean(),
    }),
  ),
});
export type AppStatePayload = z.infer<typeof AppStatePayloadSchema>;

export const TreePayloadSchema = z.object({
  pages: z.array(PageSummarySchema),
  workspaceNav: WorkspaceNavSchema.optional(),
});

const LocateMetaSchema = z.object({
  line: z.string(),
  match: z.string(),
  rawMatch: z.string(),
  lineOccurrence: z.number(),
  matchOccurrence: z.number(),
  matchOffsetInLine: z.number(),
});

export const FindingItemSchema = z.object({
  id: z.string(),
  pageId: z.string(),
  kind: z.string(),
  status: z.enum(['pending', 'confirmed', 'allowed']),
  preview: z.string(),
  fingerprint: z.string(),
  isGlobal: z.boolean().optional(),
  lineContext: z.string().optional(),
  lineMatchStart: z.number().optional(),
  lineMatchEnd: z.number().optional(),
  lineNumber: z.number().optional(),
  boundary: z.enum(['secret_only', 'credentials', 'full_url', 'full_value']).optional(),
  boundaryOptions: z
    .array(z.object({ mode: z.enum(['secret_only', 'credentials', 'full_url', 'full_value']), value: z.string() }))
    .optional(),
  locate: LocateMetaSchema.optional(),
});
export type FindingItem = z.infer<typeof FindingItemSchema>;

export const SecretPhraseItemSchema = z.object({
  id: z.string(),
  pageId: z.string().nullable(),
  phrase: z.string(),
  createdAt: z.string(),
});
export type SecretPhraseItem = z.infer<typeof SecretPhraseItemSchema>;

export const AssetItemSchema = z.object({
  id: z.string(),
  originalName: z.string().nullable(),
  mime: z.string().nullable(),
  isSecret: z.boolean(),
  autoSecretReason: z.string().nullable(),
  status: z.enum(['saved', 'pending', 'error']),
  lastError: z.string().nullable().optional(),
  sizeBytes: z.number().nullable(),
});
export type AssetItem = z.infer<typeof AssetItemSchema>;

export const TocItemSchema = z.object({
  level: z.number(),
  text: z.string(),
  anchor: z.string(),
});

export const BreadcrumbItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  icon: z.string().nullable(),
  iconUrl: z.string().nullable(),
});
export type BreadcrumbItem = z.infer<typeof BreadcrumbItemSchema>;

export const PageCommentItemSchema = z.object({
  id: z.string(),
  authorId: z.string().nullable(),
  authorName: z.string().nullable(),
  authorSecret: z.boolean().optional(),
  authorPseudonym: z.string().nullable().optional(),
  markdown: z.string(),
  html: z.string(),
  createdAt: z.string().nullable(),
  editedAt: z.string().nullable(),
});
export type PageCommentItem = z.infer<typeof PageCommentItemSchema>;

export const PageDiscussionItemSchema = z.object({
  id: z.string(),
  blockId: z.string().nullable(),
  context: z.string().nullable(),
  resolved: z.boolean(),
  position: z.number(),
  comments: z.array(PageCommentItemSchema),
});
export type PageDiscussionItem = z.infer<typeof PageDiscussionItemSchema>;

const DbSchemaStatusGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string().optional(),
  optionIds: z.array(z.string()),
});

export const DbSchemaColSchema = z.object({
  name: z.string(),
  type: z.string(),
  options: z.array(z.object({ id: z.string().optional(), name: z.string(), color: z.string().optional() })).optional(),
  groups: z.array(DbSchemaStatusGroupSchema).optional(),
});
export type DbSchemaCol = z.infer<typeof DbSchemaColSchema>;

export const VaultUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().nullable().optional(),
  isSecret: z.boolean(),
  pseudonym: z.string().nullable().optional(),
  aliases: z.array(z.string()).optional(),
  hasNamesake: z.boolean().optional(),
});
export type VaultUser = z.infer<typeof VaultUserSchema>;

export const PageRowPropertiesSchema = z.object({
  databaseId: z.string(),
  databaseTitle: z.string(),
  databasePageId: z.string().nullable(),
  schema: z.record(z.string(), DbSchemaColSchema),
  properties: z.record(z.string(), z.string()),
  personIds: z.record(z.string(), z.array(z.string())),
  secretColumns: z.array(z.string()),
  users: z.array(VaultUserSchema),
});
export type PageRowProperties = z.infer<typeof PageRowPropertiesSchema>;

export const PageDetailPayloadSchema = z.object({
  profile: z.string().optional(),
  revisionStamp: z.string().optional(),
  aiView: z.boolean().optional(),
  page: PageDetailSchema,
  html: z.string(),
  toc: z.array(TocItemSchema),
  breadcrumbs: z.array(BreadcrumbItemSchema),
  backlinks: z.array(z.object({ id: z.string(), title: z.string() })),
  findings: z.array(FindingItemSchema),
  secretPhrases: z.array(SecretPhraseItemSchema).optional(),
  pageUsers: z.array(PageUserItemSchema).optional(),
  namesakeWarnings: z.array(NamesakeWarningItemSchema).optional(),
  assets: z.array(AssetItemSchema),
  orphanAssets: z.array(AssetItemSchema),
  rowProperties: PageRowPropertiesSchema.nullable().optional(),
  discussions: z.array(PageDiscussionItemSchema).optional(),
});
export type PageDetailPayload = z.infer<typeof PageDetailPayloadSchema>;

export const SyncRunItemSchema = z.object({
  id: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  mode: z.string(),
  syncedCount: z.number(),
  skippedCount: z.number(),
  divergedCount: z.number(),
  errorCount: z.number(),
});

const SyncItemSchema = z.discriminatedUnion('kind', [
  PageSummarySchema.extend({
    kind: z.literal('page'),
    isDatabaseRow: z.boolean(),
    databaseId: z.string().nullable(),
    syncStatus: z.enum(['synced', 'edited', 'diverged', 'error', 'inaccessible', 'deleted']),
  }),
  AssetItemSchema.extend({
    kind: z.literal('asset'),
    pageId: z.string(),
    pageTitle: z.string(),
    updatedAt: z.string(),
  }),
  z.object({
    kind: z.literal('event'),
    id: z.string(),
    runId: z.string(),
    sequence: z.number(),
    source: z.enum(['page', 'database', 'asset', 'runtime']),
    assetId: z.string().optional(),
    pageId: z.string().nullable(),
    databaseId: z.string().nullable(),
    message: z.string(),
    status: z.literal('error'),
    storedOutcome: z.union([z.enum(['error', 'inaccessible']), z.boolean()]).nullable(),
  }),
]);
export type SyncItem = z.infer<typeof SyncItemSchema>;

export const SyncMapPayloadSchema = SyncOverviewSchema.extend({
  progress: SyncProgressSchema,
  recentRuns: z.array(SyncRunItemSchema),
  skippedRun: SyncRunItemSchema.nullable().optional(),
  autoSyncMinutes: z.number(),
  nextAutoSyncAt: z.string().nullable().optional(),
  result: z.object({
    items: z.array(SyncItemSchema),
    total: z.number(),
    page: z.number(),
    pageSize: z.literal([25, 50, 100]),
  }),
});
export type SyncMapPayload = z.infer<typeof SyncMapPayloadSchema>;

export interface DbViewFilterRule {
  property?: string;
  operator?: string;
  value?: unknown;
  and?: DbViewFilterRule[];
  or?: DbViewFilterRule[];
}

const DbViewPropertySchema = z.object({
  property: z.string(),
  visible: z.boolean(),
  width: z.number().optional(),
  wrap: z.boolean().optional(),
});

const DbViewSortSchema = z.object({
  property: z.string(),
  direction: z.enum(['ascending', 'descending']),
});

const DbViewFilterRuleSchema: z.ZodType<DbViewFilterRule> = z.lazy(() =>
  z.object({
    property: z.string().optional(),
    operator: z.string().optional(),
    value: z.unknown().optional(),
    and: z.array(DbViewFilterRuleSchema).optional(),
    or: z.array(DbViewFilterRuleSchema).optional(),
  }),
);

const DbViewGroupBySchema = z.object({
  property: z.string(),
  hideEmptyGroups: z.boolean().optional(),
  manualOrder: z.array(z.string()).optional(),
  hiddenValues: z.array(z.string()).optional(),
  statusGroupBy: z.enum(['option', 'group']).optional(),
  colorColumns: z.boolean().optional(),
});

const DbViewConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  position: z.number(),
  properties: z.array(DbViewPropertySchema),
  wrapCells: z.boolean(),
  sorts: z.array(DbViewSortSchema),
  filter: DbViewFilterRuleSchema.nullable(),
  groupBy: DbViewGroupBySchema.nullable(),
  cardSize: z.enum(['small', 'medium', 'large']).optional(),
  pageSort: z.array(z.string()).optional(),
});
export type DbViewConfig = z.infer<typeof DbViewConfigSchema>;

export const RowCommentCountSchema = z.object({
  open: z.number(),
  total: z.number(),
});
export type RowCommentCount = z.infer<typeof RowCommentCountSchema>;

export const DatabasePayloadSchema = z.object({
  database: z.object({
    id: z.string(),
    pageId: z.string().nullable(),
    title: z.string(),
    schema: z.record(z.string(), DbSchemaColSchema),
    secretColumns: z.array(z.string()),
    syncedAt: z.string().nullable().optional(),
    views: z.array(DbViewConfigSchema).optional(),
  }),
  rows: z.array(
    z.object({
      id: z.string(),
      pageId: z.string().nullable(),
      hasPage: z.boolean(),
      title: z.string(),
      properties: z.record(z.string(), z.string()),
    }),
  ),
  totalRows: z.number().optional(),
  users: z.array(VaultUserSchema).optional(),
  rowPersonIds: z.record(z.string(), z.record(z.string(), z.array(z.string()))).optional(),
  rowCommentCounts: z.record(z.string(), RowCommentCountSchema).optional(),
});
export type DatabasePayload = z.infer<typeof DatabasePayloadSchema>;
