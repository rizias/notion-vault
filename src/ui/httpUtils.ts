import type http from 'node:http';
import { z } from 'zod';
import type { RenameProfileResult, ResolvedConfig } from '../config/loader.js';
import type { UpdateStatus } from '../config/updateNotifier.js';
import type { NotionDriver } from '../drivers/types.js';
import type { Language } from '../i18n/index.js';
import { formatHostForUrl } from '../config/schema.js';
import type { PageSummaryRecord, SecretPhraseRecord, SecretRuleRecord, VaultStore } from '../storage/vaultStore.js';
import type { SyncProgressSnapshot, SyncProgressTracker } from '../sync/progress.js';
import type { ApiErrorCode } from './apiErrors.js';
import type { BrowserLoginManager } from './browserLogin.js';
import type { BackgroundSyncStatus } from './profileRuntimeRegistry.js';
import type { SyncCoordinator } from './syncCoordinator.js';

const BodyObjectSchema = z.record(z.string(), z.unknown());

export interface SecretUndoSnapshot {
  profileName: string;
  prevFindings: { id: string; pageId: string; fingerprint: string; status: 'pending' | 'confirmed' | 'allowed' }[];
  prevRules: Map<string, SecretRuleRecord | null>;
  createdPhraseIds?: string[];
  deletedPhrases?: SecretPhraseRecord[];
  affectedPages: string[];
  globalChanged: boolean;
  afterStamp?: string;
}

export interface SecretUndoStore {
  push(profileName: string, snapshot: Omit<SecretUndoSnapshot, 'profileName'>): string;
  peek(undoId: string, profileName: string): SecretUndoSnapshot | undefined;
  delete(undoId: string): void;
  take(undoId: string, profileName: string): SecretUndoSnapshot | undefined;
  clear(): void;
}

export class BadRequestError extends Error {
  readonly code: ApiErrorCode;

  constructor(code: ApiErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'BadRequestError';
    this.code = code;
  }
}

export interface RouteContext {
  vault: VaultStore;
  config: ResolvedConfig;
  reloadConfig(): void;
  switchProfile(profileName: string): Promise<void>;
  renameProfile(oldName: string, newName: string, description?: string): Promise<RenameProfileResult>;
  updateProfileDescription(profileName: string, description: string): { profile: string; description: string };
  browserLogin: BrowserLoginManager;
  progress: SyncProgressTracker;
  syncCoordinator: SyncCoordinator;
  secretUndo: SecretUndoStore;
  listBackgroundSyncs(): BackgroundSyncStatus[];
  isProfileSyncing(profileName: string): boolean;
  getLoadedVault(profileName: string): VaultStore | undefined;
  cancelProfileSync(profileName: string): Promise<SyncProgressSnapshot | null>;
  host: string;
  serverStartedMs: number;
  autoSyncMinutes: number;
  getNextAutoSyncAt(): string | null;
  getUpdateStatus(): UpdateStatus;
  getPort(): number;
  getLanguage(): Language;
  setLanguage(lang: Language): void;
  requestShutdown(): void;
  driverOverride?: NotionDriver;
}

export const isCrossOriginRequest = (req: http.IncomingMessage, host: string, port: number): boolean => {
  const secFetchSite = req.headers['sec-fetch-site'];
  if (typeof secFetchSite === 'string' && secFetchSite.toLowerCase() === 'cross-site') return true;
  const originHeader = req.headers.origin;
  if (originHeader === undefined) return false;
  if (typeof originHeader !== 'string' || originHeader.trim() === '') return true;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== 'http:') return true;
    const allowed = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `${formatHostForUrl(host)}:${port}`]);
    return !allowed.has(parsed.host.toLowerCase());
  } catch {
    return true;
  }
};

export const sendJson = (res: http.ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

export const readBody = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.byteLength;
    if (total > 10 * 1024 * 1024) throw new BadRequestError('payload_too_large', 'Request payload too large');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text === '') return {};
  let parsed: unknown;
  try {
    const decoded: unknown = JSON.parse(text);
    parsed = decoded;
  } catch {
    throw new BadRequestError('invalid_json', 'Invalid JSON body');
  }
  const parsedObj = BodyObjectSchema.safeParse(parsed);
  if (!parsedObj.success) {
    throw new BadRequestError('json_object_required', 'JSON object body required');
  }
  return parsedObj.data;
};

export const isImageIcon = (icon: string | null | undefined): boolean => {
  if (!icon) return false;
  const trimmed = icon.trim();
  return trimmed.startsWith('/') || /^https?:\/\//i.test(trimmed) || trimmed.startsWith('attachment:');
};

const formatPageIconUrl = (pageId: string, profileName?: string): string => {
  const base = `/api/pages/${encodeURIComponent(pageId)}/icon`;
  return profileName ? `${base}?profile=${encodeURIComponent(profileName)}` : base;
};

export const summarizePage = (
  page: PageSummaryRecord,
  locked: boolean,
  excluded = false,
  profileName?: string,
  isScopeRoot = false,
) => ({
  id: page.id,
  parentId: page.parentId,
  title: page.title,
  isFavorite: page.isFavorite,
  isSecretLocked: locked,
  isNotionLocked: Boolean(page.isNotionLocked),
  hasAgentHint: Boolean(page.agentHint?.trim()),
  isExcluded: excluded,
  isScopeRoot,
  secretLock: page.secretLock,
  syncStatus: page.syncStatus,
  syncedAt: page.syncedAt,
  remoteCreatedAt: page.remoteCreatedAt ?? null,
  remoteEditedAt: page.remoteEditedAt,
  createdBy: page.createdBy ?? null,
  lastEditedBy: page.lastEditedBy ?? null,
  viewedAt: page.viewedAt,
  lastError: page.lastError,
  icon: page.icon,
  iconUrl: isImageIcon(page.icon) ? formatPageIconUrl(page.id, profileName) : null,
});
