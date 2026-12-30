import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ResolvedConfig } from '../config/loader.js';
import type { ProfilePaths } from '../config/paths.js';
import type { DiffMode } from '../diff/merge3.js';
import { openVaultReadOnly, withReadTransaction } from '../storage/db.js';
import { readStr } from '../storage/rowParsers.js';
import { getAssetRecord, listDatabaseRecords, listPageAssets } from '../storage/vaultMeta.js';
import { listPageSummaryRecords } from '../storage/vaultPages.js';
import { hasStorageTable } from '../storage/vaultPrivacy.js';
import { hasUsersTable } from '../storage/vaultUsers.js';
import type { AssetRecord, DatabaseRecord, DatabaseRowRecord } from '../storage/vaultTypes.js';
import { type AgentDiffResult, buildAgentDiff, runBatchedSearch } from './agentReadHelpers.js';
import { computeEffectivelyLockedState, isAssetEffectivelySecretDb, isPageEffectivelyLocked } from './policy.js';
import {
  type AgentAssetView,
  type AgentPageView,
  buildPageView,
  hasCorruptDatabaseSecrecyMetadata,
  loadRedactionContext,
  redactPageForAgentDb,
  type RedactionUiOpts,
  toAgentAssetView,
} from './redactionCore.js';
import { redactDatabaseForAgentDb, sanitizeDatabaseSchema } from './redactionDb.js';
import { buildBulkPhraseIndex, loadAssetNameRedactor, loadBulkRedaction } from './redactionMetadata.js';
import { redactPlainValue } from './redactor.js';
import { sanitizeFtsQuery } from './searchIndex.js';

export type { AgentAssetView, AgentDiffResult, AgentPageView };

const readPageOrigin = (db: DatabaseSync, pageId: string): string => {
  const row = db.prepare('SELECT origin FROM pages WHERE id = ?').get(pageId);
  return row ? readStr(row, 'origin', 'https://www.notion.so') : 'https://www.notion.so';
};

const buildAssetMeta = (db: DatabaseSync, pageId: string, paths: Pick<ProfilePaths, 'publicAssetsDir'>) => ({
  paths,
  pageLocked: isPageEffectivelyLocked(db, pageId),
  origin: readPageOrigin(db, pageId),
  redactName: loadAssetNameRedactor(db, pageId),
});

const toView = (
  db: DatabaseSync,
  asset: AssetRecord,
  meta: Omit<Parameters<typeof toAgentAssetView>[0], 'asset' | 'isSecret'> & { pageLocked: boolean },
): AgentAssetView =>
  toAgentAssetView({
    asset,
    isSecret: isAssetEffectivelySecretDb(db, asset, meta.pageLocked),
    origin: meta.origin,
    paths: meta.paths,
    redactName: meta.redactName,
  });

export interface AgentExportSnapshot {
  policyGeneration: string;
  pages: AgentPageView[];
  databases: Map<string, { database: DatabaseRecord; rows: DatabaseRowRecord[] }>;
  assetsByPage: Map<string, AgentAssetView[]>;
}

const computePolicyGeneration = (db: DatabaseSync): string => {
  const hash = createHash('sha256');
  const tables = [
    'SELECT id, parent_id, title, is_database_row, database_id, secret_lock, agent_hint, ' +
      'remote_version, remote_edited_at, synced_at, sync_status, origin FROM pages ORDER BY id',
    'SELECT page_id, remote_markdown, remote_block_map FROM page_bodies ORDER BY page_id',
    'SELECT page_id, base_markdown, local_markdown, local_blocks_json, updated_at ' +
      'FROM page_local_edits ORDER BY page_id',
    'SELECT page_id, database_id, block_id, owner_block_id, view_ids_json ' +
      'FROM page_databases ORDER BY page_id, database_id, block_id',
    'SELECT id, page_id, block_id, view_ids_json, title, schema_json, secret_columns_json, revision ' +
      'FROM databases ORDER BY id',
    'SELECT id, database_id, page_id, title, properties_json, remote_edited_at FROM database_rows ORDER BY id',
    'SELECT fingerprint, kind, preview, secret_value, status FROM secret_rules ORDER BY fingerprint',
    'SELECT id, page_id, phrase FROM secret_phrases ORDER BY id',
    'SELECT id, page_id, kind, fingerprint, preview, secret_value, start_offset, end_offset, status ' +
      'FROM secret_findings ORDER BY id',
    'SELECT page_id, block_id FROM hidden_blocks ORDER BY page_id, block_id',
    'SELECT id, page_id, block_id, owner_block_id, original_name, mime, ext, sha256, size_bytes, ' +
      'is_secret, secret_override, auto_secret_reason, status, storage_zone, file_name, revision ' +
      'FROM assets ORDER BY id',
  ];
  if (hasUsersTable(db)) tables.push('SELECT id, name, email, is_secret FROM users ORDER BY id');
  if (hasStorageTable(db, 'user_privacy')) {
    tables.push('SELECT user_id, pseudonym, aliases_json FROM user_privacy ORDER BY user_id');
  }
  if (hasStorageTable(db, 'page_user_overrides')) {
    tables.push('SELECT page_id, user_id, mode FROM page_user_overrides ORDER BY page_id, user_id');
  }
  if (hasStorageTable(db, 'namesake_decisions')) {
    tables.push(
      'SELECT page_id, mention_text, user_id, decision FROM namesake_decisions ORDER BY page_id, mention_text, user_id',
    );
  }
  if (hasStorageTable(db, 'finding_boundaries')) {
    tables.push('SELECT fingerprint, boundary, custom_value FROM finding_boundaries ORDER BY fingerprint');
  }
  if (hasStorageTable(db, 'database_row_people')) {
    tables.push(
      'SELECT database_id, row_id, column_key, user_ids_json FROM database_row_people ' +
        'ORDER BY database_id, row_id, column_key',
    );
  }
  if (hasStorageTable(db, 'page_authors')) {
    tables.push('SELECT page_id, created_by_id, last_edited_by_id FROM page_authors ORDER BY page_id');
  }
  if (hasStorageTable(db, 'database_views')) {
    tables.push(
      'SELECT database_id, view_id, position, name, type, config_json FROM database_views ' +
        'ORDER BY database_id, view_id',
    );
  }
  if (hasStorageTable(db, 'page_discussions')) {
    tables.push('SELECT id, page_id, block_id, context, resolved, position FROM page_discussions ORDER BY id');
  }
  if (hasStorageTable(db, 'page_comments')) {
    tables.push(
      'SELECT id, discussion_id, page_id, author_id, author_name, markdown, created_at, edited_at, position ' +
        'FROM page_comments ORDER BY id',
    );
  }
  for (const sql of tables) {
    hash.update(sql);
    for (const row of db.prepare(sql).iterate()) hash.update(JSON.stringify(row));
  }
  return hash.digest('hex');
};

export class AgentReadView {
  private readonly db: DatabaseSync | null;
  private readonly paths: Pick<ProfilePaths, 'publicAssetsDir'>;
  private readonly uiOpts: RedactionUiOpts;

  constructor(filePath: string, paths: Pick<ProfilePaths, 'publicAssetsDir'>, uiOpts: RedactionUiOpts) {
    this.db = openVaultReadOnly(filePath);
    this.paths = { publicAssetsDir: paths.publicAssetsDir };
    this.uiOpts = uiOpts;
  }

  static open(config: ResolvedConfig): AgentReadView {
    return new AgentReadView(config.paths.vaultDbFile, config.paths, {
      uiHost: config.ui.host.value,
      uiPort: config.ui.port.value,
    });
  }

  isAvailable = (): boolean => this.db !== null;
  close = (): void => {
    this.db?.close();
  };

  listPages(includeRows = false): AgentPageView[] {
    const db = this.db;
    if (!db) return [];
    return withReadTransaction(db, () => {
      const { lockedPages } = computeEffectivelyLockedState(db);
      const redaction = loadBulkRedaction(db, lockedPages);
      return listPageSummaryRecords(db, includeRows).map((summary) => {
        const locked = lockedPages.has(summary.id);
        const title = redaction.title(summary.id, summary.title);
        const safeHint = redaction.pageValue(summary.id, summary.agentHint ?? '');
        return buildPageView(summary, { title, locked, safeHint, redactedMarkdown: '', redactions: [] });
      });
    });
  }

  getPage = (id: string): AgentPageView | undefined => {
    const db = this.db;
    return db ? withReadTransaction(db, () => redactPageForAgentDb(db, id, this.uiOpts)) : undefined;
  };

  search(query: string, limit = 20): { page: AgentPageView; snippet: string }[] {
    const db = this.db;
    if (!db) return [];
    const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 20) : 20;
    const ftsQuery = sanitizeFtsQuery(query);
    if (ftsQuery === '') return [];
    return withReadTransaction(db, () => {
      const opts = { ftsQuery, limit: safeLimit, uiOpts: this.uiOpts };
      return runBatchedSearch(db, query, opts);
    });
  }

  listDatabases(): DatabaseRecord[] {
    const db = this.db;
    if (!db) return [];
    return withReadTransaction(db, () => {
      const rctx = loadRedactionContext(db);
      const lockedState = computeEffectivelyLockedState(db);
      const { globalPhrases, byPage } = buildBulkPhraseIndex(db);
      const hostsByDb = new Map<string, string[]>();
      for (const row of db.prepare('SELECT database_id, page_id FROM page_databases').all()) {
        const dbId = readStr(row, 'database_id');
        const pageId = readStr(row, 'page_id');
        if (!dbId || !pageId) continue;
        const list = hostsByDb.get(dbId);
        if (list) list.push(pageId);
        else hostsByDb.set(dbId, [pageId]);
      }
      return listDatabaseRecords(db)
        .filter((d) => !lockedState.lockedDbs.has(d.id) && !hasCorruptDatabaseSecrecyMetadata(db, d.id))
        .map((d) => {
          const phraseSet = new Set<string>(globalPhrases);
          const hostIds = [d.pageId, ...(hostsByDb.get(d.id) ?? [])];
          for (const hostId of hostIds) {
            if (!hostId) continue;
            for (const ph of byPage.get(hostId) ?? []) phraseSet.add(ph);
          }
          const phrases = [...phraseSet];
          return {
            ...d,
            title: redactPlainValue(
              d.title,
              rctx.confirmedValues,
              rctx.allowedFingerprints,
              phrases,
              rctx.allUsers.length > 0 ? undefined : rctx.hiddenUserTerms,
              rctx.allUsers.length > 0 ? rctx.hiddenPersonTerms : undefined,
            ),
            schema: sanitizeDatabaseSchema(d.schema, d.secretColumns, rctx, phrases),
          };
        });
    });
  }

  getDatabase = (id: string): { database: DatabaseRecord; rows: DatabaseRowRecord[] } | undefined => {
    const db = this.db;
    return db ? withReadTransaction(db, () => redactDatabaseForAgentDb(db, id)) : undefined;
  };

  getAsset(id: string): AgentAssetView | undefined {
    const db = this.db;
    if (!db) return undefined;
    return withReadTransaction(db, () => {
      const asset = getAssetRecord(db, id);
      return asset ? toView(db, asset, buildAssetMeta(db, asset.pageId, this.paths)) : undefined;
    });
  }

  listAssetsForPage(pageId: string): AgentAssetView[] {
    const db = this.db;
    if (!db) return [];
    return withReadTransaction(db, () => {
      const meta = buildAssetMeta(db, pageId, this.paths);
      return listPageAssets(db, pageId).map((a) => toView(db, a, meta));
    });
  }

  getDiff = (pageId: string, mode: DiffMode): AgentDiffResult | undefined => {
    const db = this.db;
    return db ? withReadTransaction(db, () => buildAgentDiff(db, pageId, mode, this.uiOpts)) : undefined;
  };

  readPolicyGeneration = (): string => {
    const db = this.db;
    return db ? withReadTransaction(db, () => computePolicyGeneration(db)) : '';
  };

  runReadOnly<T>(work: (db: DatabaseSync, paths: Pick<ProfilePaths, 'publicAssetsDir'>) => T): T {
    const db = this.db;
    if (!db) throw new Error('Cannot export clean HTML: vault database is missing or unreadable.');
    return withReadTransaction(db, () => work(db, this.paths));
  }

  readExportSnapshot(): AgentExportSnapshot | null {
    const db = this.db;
    if (!db) return null;
    return withReadTransaction(db, () => {
      const policyGeneration = computePolicyGeneration(db);
      const summaries = listPageSummaryRecords(db, true);
      const pages = summaries
        .map((s) => redactPageForAgentDb(db, s.id, this.uiOpts))
        .filter((p): p is AgentPageView => p !== undefined);
      const databases = new Map<string, { database: DatabaseRecord; rows: DatabaseRowRecord[] }>();
      for (const d of listDatabaseRecords(db)) {
        const redacted = redactDatabaseForAgentDb(db, d.id);
        if (redacted) databases.set(d.id, redacted);
      }
      const assetsByPage = new Map<string, AgentAssetView[]>();
      for (const page of pages) {
        if (page.isSecretLocked) continue;
        const meta = buildAssetMeta(db, page.id, this.paths);
        assetsByPage.set(
          page.id,
          listPageAssets(db, page.id).map((a) => toView(db, a, meta)),
        );
      }
      return { policyGeneration, pages, databases, assetsByPage };
    });
  }
}
