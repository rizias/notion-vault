import { z } from 'zod';
import { BackgroundSyncItemSchema, PageSummarySchema, SyncProgressSchema } from './schemas.ts';

export const UnsyncedUrlTargetSchema = z.object({
  id: z.string(),
  titleHint: z.string(),
  canFetch: z.boolean(),
  viewId: z.string().optional(),
  blockId: z.string().optional(),
});
export type UnsyncedUrlTarget = z.infer<typeof UnsyncedUrlTargetSchema>;

export const SearchPayloadSchema = z.object({
  results: z.array(PageSummarySchema),
  unsyncedUrlTarget: UnsyncedUrlTargetSchema.nullable().optional(),
});

export const SyncPageCountsSchema = z.object({
  total: z.number(),
  regularPages: z.number().optional(),
  dbRowPages: z.number().optional(),
  synced: z.number(),
  edited: z.number(),
  diverged: z.number(),
  inaccessible: z.number().optional(),
  error: z.number(),
});

export const SyncAssetErrorSchema = z.object({
  id: z.string(),
  pageId: z.string(),
  pageTitle: z.string(),
  originalName: z.string().nullable(),
  lastError: z.string().nullable(),
});

export const SyncStatusPayloadSchema = z.object({
  progress: SyncProgressSchema,
  backgroundSyncs: z.array(BackgroundSyncItemSchema).optional(),
  assetCounts: z.object({ saved: z.number(), pending: z.number(), error: z.number() }).optional(),
  assetErrors: z.array(SyncAssetErrorSchema).optional(),
  pageCounts: SyncPageCountsSchema.optional(),
});

export const SyncSummarySchema = z.object({
  errors: z.number(),
  details: z.array(z.string()),
});

export const RenderMarkdownPayloadSchema = z.object({
  html: z.string(),
});

export const UndoResponseSchema = z.object({
  undoId: z.string().nullable().optional(),
});

export const BrowserLoginStatusSchema = z.object({
  status: z.string(),
  userName: z.string().optional(),
  error: z.string().optional(),
});

export const AuthResultSchema = z.object({
  ok: z.boolean(),
  userName: z.string().optional(),
  error: z.string().optional(),
});

export const DiscoveredScopeSchema = z.object({
  id: z.string(),
  title: z.string(),
});
export type DiscoveredScope = z.infer<typeof DiscoveredScopeSchema>;

export const DiscoverScopesPayloadSchema = z.object({
  roots: z.array(DiscoveredScopeSchema),
});

export const BatchScopesPayloadSchema = z.object({
  added: z.number(),
});

export const DiffModeSchema = z.enum(['local-remote', 'base-local', 'base-remote']);
export type DiffMode = z.infer<typeof DiffModeSchema>;

export const DiffLineSchema = z.object({
  kind: z.enum(['context', 'add', 'remove']),
  text: z.string(),
});
export type DiffLine = z.infer<typeof DiffLineSchema>;

export const DiffApiResponseSchema = z.object({
  syncStatus: z.string(),
  revisionStamp: z.string().optional(),
  profile: z.string().optional(),
  baseMarkdown: z.string().optional(),
  localMarkdown: z.string().optional(),
  remoteMarkdown: z.string().optional(),
  merge: z.object({
    merged: z.string(),
    hasConflicts: z.boolean(),
  }),
});

export const HistoryTabSchema = z.enum(['remote', 'local']);
export type HistoryTab = z.infer<typeof HistoryTabSchema>;

export const LocalDiffModeSchema = z.enum(['prev', 'current']);
export type LocalDiffMode = z.infer<typeof LocalDiffModeSchema>;

export const RemoteEntrySchema = z.object({
  timestamp: z.string().nullable(),
  summary: z.string(),
  authors: z.array(z.string()),
  type: z.string(),
  diffLines: z.array(DiffLineSchema),
});
export type RemoteEntry = z.infer<typeof RemoteEntrySchema>;

export const LocalEntrySchema = z.object({
  createdAt: z.string(),
  summary: z.string().optional(),
  source: z.string(),
  remoteVersion: z.number(),
  author: z.string().nullable(),
  diffVsPrev: z.array(DiffLineSchema),
  diffVsCurrent: z.array(DiffLineSchema),
});
export type LocalEntry = z.infer<typeof LocalEntrySchema>;

export const HistoryPayloadSchema = z.object({
  remoteSupported: z.boolean(),
  remoteError: z.string().nullable().optional(),
  remote: z.array(RemoteEntrySchema),
  local: z.array(LocalEntrySchema),
});
export type HistoryPayload = z.infer<typeof HistoryPayloadSchema>;

export const ProfileSummarySchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  active: z.boolean(),
  configured: z.boolean(),
  pageCount: z.number(),
  boundDirs: z.number().optional(),
  syncing: z.boolean().optional(),
});

export const ProfileListPayloadSchema = z.object({
  active: z.string(),
  profiles: z.array(ProfileSummarySchema),
});

export const ProfileRenameResultSchema = z.object({
  ok: z.boolean(),
  oldProfile: z.string(),
  profile: z.string(),
  description: z.string(),
  active: z.boolean(),
  updatedBindings: z.array(z.string()),
});

export const SyncFilterTabSchema = z.enum(['all', 'errors', 'changed', 'excluded']);
export type SyncFilterTab = z.infer<typeof SyncFilterTabSchema>;

export const LibraryTabSchema = z.enum(['favorites', 'shared', 'all']);
export type LibraryTab = z.infer<typeof LibraryTabSchema>;

export const HtmlExportModeSchema = z.enum(['original', 'clean']);
export type HtmlExportMode = z.infer<typeof HtmlExportModeSchema>;

export const ExportHtmlFolderResultSchema = z.object({
  ok: z.boolean(),
  outPath: z.string(),
  pageCount: z.number(),
  assetCount: z.number().optional(),
  mode: HtmlExportModeSchema,
});
export type ExportHtmlFolderResult = z.infer<typeof ExportHtmlFolderResultSchema>;
