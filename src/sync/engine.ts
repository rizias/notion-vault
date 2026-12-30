import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ResolvedConfig } from '../config/loader.js';
import { withAsyncFileLock } from '../config/lock.js';
import type { NotionDriver } from '../drivers/types.js';
import { reconcileAllScannableAssets } from '../secrets/reconcile.js';
import { buildHiddenUserTerms } from '../secrets/redactionCore.js';
import { syncSearchIndexForAll } from '../secrets/searchIndex.js';
import { normalizeNotionId } from '../storage/links.js';
import type { VaultStore } from '../storage/vaultStore.js';
import { backfillMissingDatabaseViews } from './backfill.js';
import { createDriverForServer } from './driverFactory.js';
import {
  processQueueItem,
  processRowBatch,
  type SyncOptions,
  type SyncRunContext,
  type SyncSummary,
} from './engineItems.js';
import { buildSyncJobs, refreshWorkspaceNav, type SyncJob } from './jobs.js';
import { createVersionBatchChecker, isAbortError, type QueueEntry } from './versionCheck.js';

export { createDriverForServer };
export type { SyncOptions, SyncSummary };

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const ROW_BATCH_LIMIT = 100;

const takeContiguousRowBatch = (
  ctx: SyncRunContext,
  startHead: number,
  primeCursor: number,
): { items: QueueEntry[]; nextHead: number } => {
  const items: QueueEntry[] = [];
  let cursor = startHead;
  const limit = Math.min(ctx.queue.length, primeCursor, startHead + ROW_BATCH_LIMIT);
  while (cursor < limit) {
    const next = ctx.queue[cursor];
    if (!next) {
      cursor += 1;
      continue;
    }
    if (ctx.visited.has(next.id)) {
      cursor += 1;
      continue;
    }
    if (!next.isRow) break;
    ctx.visited.add(next.id);
    items.push(next);
    cursor += 1;
    if (items.length >= ROW_BATCH_LIMIT) break;
  }
  return { items, nextHead: cursor };
};

const compactQueueHead = (
  queue: QueueEntry[],
  head: number,
  primeCursor: number,
): { head: number; primeCursor: number } => {
  if (head >= 512 && head * 2 >= queue.length) {
    queue.splice(0, head);
    return { head: 0, primeCursor: Math.max(0, primeCursor - head) };
  }
  return { head, primeCursor };
};

const drainNextStep = async (ctx: SyncRunContext, head: number, primeCursor: number): Promise<number> => {
  const peek = ctx.queue[head];
  if (ctx.driver.fetchPages && peek?.isRow && !ctx.visited.has(peek.id)) {
    const taken = takeContiguousRowBatch(ctx, head, primeCursor);
    if (taken.items.length > 0) await processRowBatch(ctx, taken.items);
    return taken.nextHead;
  }
  const item = ctx.queue[head];
  if (item && !ctx.visited.has(item.id)) {
    ctx.visited.add(item.id);
    await processQueueItem(ctx, item);
  }
  return head + 1;
};

const drainSyncQueue = async (ctx: SyncRunContext): Promise<void> => {
  let head = 0;
  let primeCursor = 0;
  let lastYieldMs = Date.now();
  while (head < ctx.queue.length && !ctx.options.signal?.aborted) {
    if (head >= primeCursor) {
      primeCursor = await ctx.checker.primeQueue(ctx.queue, head, ctx.job.rootId);
      if (ctx.options.signal?.aborted) break;
    }
    head = await drainNextStep(ctx, head, primeCursor);
    const next = compactQueueHead(ctx.queue, head, primeCursor);
    head = next.head;
    primeCursor = next.primeCursor;
    if (Date.now() - lastYieldMs >= 10) {
      await yieldToEventLoop();
      lastYieldMs = Date.now();
    }
  }
  ctx.queue.length = 0;
};

interface DeferredJobState {
  driver: NotionDriver;
  checker: ReturnType<typeof createVersionBatchChecker>;
  job: SyncJob;
  visited: Set<string>;
  deferredRowQueue: QueueEntry[];
}

const runSyncJobPhaseOne = async (
  driver: NotionDriver,
  vault: VaultStore,
  config: ResolvedConfig,
  params: {
    job: SyncJob;
    fetchedPages: Set<string>;
    refreshedDbIds: Set<string>;
    options: SyncOptions;
    summary: SyncSummary;
  },
): Promise<DeferredJobState | null> => {
  const { job, fetchedPages, refreshedDbIds, options, summary } = params;
  if (options.signal?.aborted) return null;
  const checker = createVersionBatchChecker(driver, vault, options.force, options.signal);
  const visited = new Set<string>();
  const knownIds = new Set<string>([job.rootId]);
  const queue: QueueEntry[] = [{ id: job.rootId, isRow: false, dbId: null, parentPageId: null }];
  const deferredRowQueue: QueueEntry[] = [];
  options.progress?.addQueued(1);
  await drainSyncQueue({
    driver,
    checker,
    vault,
    config,
    job,
    visited,
    knownIds,
    fetchedPages,
    refreshedDbIds,
    queue,
    deferredRowQueue,
    options,
    summary,
  });
  return deferredRowQueue.length > 0 ? { driver, checker, job, visited, deferredRowQueue } : null;
};

const runDeferredRowPhases = async (
  deferredJobs: readonly DeferredJobState[],
  vault: VaultStore,
  config: ResolvedConfig,
  params: { fetchedPages: Set<string>; refreshedDbIds: Set<string>; options: SyncOptions; summary: SyncSummary },
): Promise<void> => {
  for (const state of deferredJobs) {
    if (params.options.signal?.aborted) break;
    const queue = state.deferredRowQueue.filter((item) => !state.visited.has(item.id));
    if (queue.length === 0) continue;
    params.options.progress?.addQueued(queue.length);
    const knownIds = new Set<string>([...state.visited, ...queue.map((entry) => entry.id)]);
    await drainSyncQueue({
      driver: state.driver,
      checker: state.checker,
      vault,
      config,
      job: state.job,
      visited: state.visited,
      knownIds,
      fetchedPages: params.fetchedPages,
      refreshedDbIds: params.refreshedDbIds,
      queue,
      options: params.options,
      summary: params.summary,
    });
  }
};

const buildSyncLockPath = (config: ResolvedConfig, pageId?: string): string => {
  if (!pageId) return path.join(config.paths.profileDir, 'sync.lock');
  const hash = createHash('sha256')
    .update(normalizeNotionId(pageId) ?? pageId)
    .digest('hex')
    .slice(0, 16);
  return path.join(config.paths.profileDir, `sync-page-${hash}.lock`);
};

const maybeBackfillMissingViews = async (
  driver: NotionDriver | undefined,
  vault: VaultStore,
  options: SyncOptions,
): Promise<void> => {
  if (!driver || options.pageId || options.branchRootId || options.signal?.aborted) return;
  await backfillMissingDatabaseViews(driver, vault, { signal: options.signal }).catch(() => void 0);
};

const runJobsSequential = async (
  vault: VaultStore,
  config: ResolvedConfig,
  params: { jobs: readonly SyncJob[]; options: SyncOptions; summary: SyncSummary },
  driverOverride?: NotionDriver,
): Promise<void> => {
  const fetchedPages = new Set<string>();
  const refreshedDbIds = new Set<string>();
  const seededUsers = vault.listUsers().map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    avatarUrl: u.avatarUrl,
  }));
  const deferredJobs: DeferredJobState[] = [];
  let firstDriver: NotionDriver | undefined;
  params.options.progress?.setPhase('pages');
  for (const job of params.jobs) {
    if (params.options.signal?.aborted) break;
    const driver = driverOverride ?? createDriverForServer(config, job.scope.serverName || undefined);
    driver.seedUsers?.(seededUsers);
    firstDriver ??= driver;
    const deferred = await runSyncJobPhaseOne(driver, vault, config, {
      job,
      fetchedPages,
      refreshedDbIds,
      options: params.options,
      summary: params.summary,
    });
    if (deferred) deferredJobs.push(deferred);
  }
  await maybeBackfillMissingViews(firstDriver, vault, params.options);
  if (deferredJobs.length > 0) params.options.progress?.setPhase('db_rows');
  await runDeferredRowPhases(deferredJobs, vault, config, {
    fetchedPages,
    refreshedDbIds,
    options: params.options,
    summary: params.summary,
  });
};

const executeSyncJobs = async (
  vault: VaultStore,
  config: ResolvedConfig,
  params: { mode: 'page' | 'branch' | 'scope'; options: SyncOptions; summary: SyncSummary },
  driverOverride?: NotionDriver,
): Promise<void> => {
  const { mode, options, summary } = params;
  const jobs = buildSyncJobs(vault, config, options);
  await refreshWorkspaceNav(vault, config, mode, jobs, options.signal, driverOverride);
  await runJobsSequential(vault, config, { jobs, options, summary }, driverOverride);
};

export async function runSync(
  vault: VaultStore,
  config: ResolvedConfig,
  options: SyncOptions = {},
  driverOverride?: NotionDriver,
): Promise<SyncSummary> {
  const runId = randomUUID();
  const mode = options.pageId ? 'page' : options.branchRootId ? 'branch' : 'scope';
  const startedAt = new Date().toISOString();
  const summary: SyncSummary = { synced: 0, skipped: 0, diverged: 0, errors: 0, details: [] };
  const lockOpts = { timeoutMs: config.limits.lockTimeoutMs.value, pollMs: 50, signal: options.signal };
  options.progress?.start(runId, mode, 0);
  const prevHiddenTerms = JSON.stringify(buildHiddenUserTerms(vault.listSecretUsers()));
  try {
    await withAsyncFileLock(buildSyncLockPath(config, options.pageId), lockOpts, () =>
      executeSyncJobs(vault, config, { mode, options, summary }, driverOverride),
    );
  } catch (error) {
    if (!isAbortError(error, options.signal)) throw error;
  } finally {
    options.progress?.finish();
  }
  const nextHiddenTerms = JSON.stringify(buildHiddenUserTerms(vault.listSecretUsers()));
  if (prevHiddenTerms !== nextHiddenTerms) {
    const uiOpts = { uiHost: config.ui.host.value, uiPort: config.ui.port.value };
    syncSearchIndexForAll(vault.db, uiOpts);
    reconcileAllScannableAssets(vault, config.paths, uiOpts);
  }
  vault.recordSyncRun({
    id: runId,
    startedAt,
    finishedAt: new Date().toISOString(),
    mode: options.signal?.aborted ? `${mode}:cancelled` : mode,
    syncedCount: summary.synced,
    skippedCount: summary.skipped,
    divergedCount: summary.diverged,
    errorCount: summary.errors,
  });
  if (mode !== 'page') {
    try {
      vault.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      void 0;
    }
  }
  return summary;
}
