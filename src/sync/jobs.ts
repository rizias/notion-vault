import type { ResolvedConfig } from '../config/loader.js';
import type { NotionDriver } from '../drivers/types.js';
import { normalizeNotionId } from '../storage/links.js';
import type { ScopeRecord, VaultStore } from '../storage/vaultStore.js';
import { createDriverForServer, resolveServerNameForPage } from './driverFactory.js';

export interface SyncJobOptions {
  scopeId?: string;
  pageId?: string;
  branchRootId?: string;
}

export interface SyncJob {
  rootId: string;
  scope: Pick<ScopeRecord, 'id' | 'dbDepth' | 'dbDays' | 'serverName'>;
  recurse: boolean;
}

export const buildSyncJobs = (vault: VaultStore, config: ResolvedConfig, options: SyncJobOptions): SyncJob[] => {
  const defaultServer = config.defaultServer ?? '';
  if (options.pageId) {
    const id = normalizeNotionId(options.pageId) ?? options.pageId;
    const serverName = resolveServerNameForPage(vault, id) ?? defaultServer;
    return [{ rootId: id, scope: { id: 'manual', serverName, dbDepth: 'all', dbDays: 30 }, recurse: false }];
  }
  if (options.branchRootId) {
    const id = normalizeNotionId(options.branchRootId) ?? options.branchRootId;
    const serverName = resolveServerNameForPage(vault, id) ?? defaultServer;
    return [{ rootId: id, scope: { id: 'manual', serverName, dbDepth: 'all', dbDays: 30 }, recurse: true }];
  }
  return vault
    .listScopes()
    .filter((item) => !options.scopeId || item.id === options.scopeId)
    .map((scope) => ({ rootId: scope.rootPageId, scope, recurse: true }));
};

export const refreshWorkspaceNav = async (
  vault: VaultStore,
  config: ResolvedConfig,
  mode: string,
  jobs: readonly SyncJob[],
  signal?: AbortSignal,
  driverOverride?: NotionDriver,
): Promise<void> => {
  if (mode !== 'scope' || !jobs[0]) return;
  const navDriver = driverOverride ?? createDriverForServer(config, jobs[0].scope.serverName || undefined);
  if (!navDriver.fetchWorkspaceNav) return;
  await navDriver
    .fetchWorkspaceNav(signal)
    .then((nav) => vault.setWorkspaceNav(nav))
    .catch(() => void 0);
};
