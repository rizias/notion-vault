import type { DbDepth } from '../storage/vaultStore.js';
import type { DatabaseSchemaColumn, DatabaseViewConfig, WorkspaceNavMeta } from '../storage/vaultTypes.js';

export interface AuthVerification {
  ok: boolean;
  userName?: string;
  workspaceId?: string;
  error?: string;
}

export interface RootScopeCandidate {
  id: string;
  title: string;
  workspaceId?: string;
}

export interface PageVersionInfo {
  id: string;
  version: number;
  lastEditedTime: string | null;
  alive: boolean;
  hasDiscussions?: boolean;
}

export interface RemoteAssetRef {
  id: string;
  blockId: string;
  ownerBlockId?: string | null;
  sourceUrl: string;
  originalName: string;
  kind: 'image' | 'file' | 'pdf' | 'audio' | 'video';
}

export interface RemoteDatabaseRef {
  id: string;
  title: string;
  schema: Record<string, DatabaseSchemaColumn>;
  viewIds: string[];
  views?: DatabaseViewConfig[];
  blockId: string;
  ownerBlockId?: string | null;
  hostPageId?: string;
}

export interface RemoteDatabaseRow {
  id: string;
  pageId: string;
  title: string;
  properties: Record<string, string>;
  personIds?: Record<string, string[]>;
  remoteEditedAt: string | null;
  hasDiscussions?: boolean;
  hasBodyContent?: boolean;
}

export interface RemoteUserRecord {
  id: string;
  name: string;
  email?: string | null;
  avatarUrl?: string | null;
}

export interface RemoteDatabaseSnapshot {
  id: string;
  pageId: string | null;
  title: string;
  schema: Record<string, DatabaseSchemaColumn>;
  views?: DatabaseViewConfig[];
  rows: RemoteDatabaseRow[];
  users?: RemoteUserRecord[];
}

export interface RemoteCommentRecord {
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

export interface RemoteDiscussionRecord {
  id: string;
  pageId: string;
  blockId: string | null;
  context: string | null;
  resolved: boolean;
  position: number;
  comments: RemoteCommentRecord[];
}

export interface RemoteDatabaseViewsResult {
  schema: Record<string, DatabaseSchemaColumn>;
  views: DatabaseViewConfig[];
  viewIds: string[];
}

export interface BlockDiscussionScanResult {
  discussedBlockIds: Set<string>;
  childBlockIdsByBlock: Map<string, string[]>;
}

export interface RemotePageSnapshot {
  id: string;
  parentId: string | null;
  title: string;
  markdown: string;
  childPageIds: string[];
  linkedPageIds: string[];
  assets: RemoteAssetRef[];
  databases: RemoteDatabaseRef[];
  discussions?: RemoteDiscussionRecord[];
  commentsIncomplete?: boolean;
  blocks?: { blockId: string; blockType: string; markdown: string; nestedBlockIds?: string[] }[];
  version: number;
  remoteCreatedAt?: string | null;
  remoteEditedAt: string | null;
  createdBy?: string | null;
  createdById?: string | null;
  lastEditedBy?: string | null;
  lastEditedById?: string | null;
  users?: RemoteUserRecord[];
  isNotionLocked?: boolean;
  pageType?: 'page' | 'collection_view_page';
  isFullWidth?: boolean;
  deleted: boolean;
  icon: string | null;
  cover: string | null;
  origin: string;
}

export interface SignedAssetDownload {
  url: string;
  headers: Record<string, string>;
}

export interface FetchDatabaseOptions {
  dbDepth: DbDepth;
  dbDays: number;
  signal?: AbortSignal;
  onProgress?: (detail: string) => void;
}

export interface PageHistoryDiffLine {
  kind: 'context' | 'add' | 'remove';
  text: string;
}

export interface PageHistoryEntry {
  id: string;
  timestamp: string;
  authors: string[];
  type: string;
  summary: string;
  diffLines: PageHistoryDiffLine[];
}

export type PageFetchResult =
  | { ok: true; snapshot: RemotePageSnapshot }
  | { ok: false; kind: 'fallback' }
  | { ok: false; kind: 'error'; error: unknown };

export interface NotionDriver {
  readonly kind: 'session' | 'official-api';
  readonly origin: string;
  seedUsers?(users: readonly RemoteUserRecord[]): void;
  verifyAuth(signal?: AbortSignal): Promise<AuthVerification>;
  listRootScopes(signal?: AbortSignal): Promise<RootScopeCandidate[]>;
  fetchWorkspaceNav?(signal?: AbortSignal): Promise<WorkspaceNavMeta>;
  fetchPageHistory?(pageId: string, limit?: number, signal?: AbortSignal): Promise<PageHistoryEntry[]>;
  checkVersions(pageIds: readonly string[], signal?: AbortSignal): Promise<Map<string, PageVersionInfo>>;
  fetchPage(pageId: string, signal?: AbortSignal): Promise<RemotePageSnapshot>;
  fetchPages?(pageIds: readonly string[], signal?: AbortSignal): Promise<ReadonlyMap<string, PageFetchResult>>;
  fetchDatabase(ref: RemoteDatabaseRef, options: FetchDatabaseOptions): Promise<RemoteDatabaseSnapshot>;
  fetchDatabaseViewsOnly?(
    ref: RemoteDatabaseRef,
    signal?: AbortSignal,
  ): Promise<{ schema: Record<string, DatabaseSchemaColumn>; views: DatabaseViewConfig[] } | null>;
  fetchDatabaseViewsBatch?(
    refs: readonly RemoteDatabaseRef[],
    signal?: AbortSignal,
  ): Promise<Map<string, RemoteDatabaseViewsResult>>;
  scanBlocksForDiscussions?(blockIds: readonly string[], signal?: AbortSignal): Promise<BlockDiscussionScanResult>;
  resolveAssetDownloads(
    assets: readonly RemoteAssetRef[],
    signal?: AbortSignal,
  ): Promise<Map<string, SignedAssetDownload>>;
}
