import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDir, ensurePrivateFileMode } from '../config/lock.js';
import {
  COMMENTS_TABLES_DDL,
  DATABASE_ROW_FLAGS_DDL,
  PERFORMANCE_INDEXES_DDL,
  PRIVACY_TABLES_DDL,
  USERS_TABLE_DDL,
  VAULT_SCHEMA,
  VAULT_SCHEMA_VERSION,
  VIEWS_AND_LAYOUT_DDL,
} from './dbSchema.js';

export { VAULT_SCHEMA, VAULT_SCHEMA_VERSION };

const txDepth = new WeakMap<DatabaseSync, number>();
const readTxDepth = new WeakMap<DatabaseSync, number>();
const unicodeLowerReady = new WeakSet<DatabaseSync>();

export function ensureUnicodeLower(db: DatabaseSync): void {
  if (unicodeLowerReady.has(db)) return;
  db.function('nv_lower', { deterministic: true }, (value) => (typeof value === 'string' ? value.toLowerCase() : ''));
  unicodeLowerReady.add(db);
}

const rollbackQuietly = (db: DatabaseSync, savepoint?: string): void => {
  try {
    if (!savepoint) db.exec('ROLLBACK;');
    else db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};`);
  } catch {
    void 0;
  }
};

export function withReadTransaction<T>(db: DatabaseSync, work: () => T): T {
  const depth = readTxDepth.get(db) ?? 0;
  if (depth === 0) db.exec('BEGIN DEFERRED;');
  readTxDepth.set(db, depth + 1);
  try {
    const result = work();
    if (depth === 0) db.exec('COMMIT;');
    return result;
  } catch (error) {
    if (depth === 0) rollbackQuietly(db);
    throw error;
  } finally {
    if (depth === 0) readTxDepth.delete(db);
    else readTxDepth.set(db, depth);
  }
}

export function withTransaction<T>(db: DatabaseSync, work: () => T): T {
  const depth = txDepth.get(db) ?? 0;
  const savepoint = `nv_sp_${depth}`;
  if (depth === 0) db.exec('BEGIN IMMEDIATE;');
  else db.exec(`SAVEPOINT ${savepoint};`);
  txDepth.set(db, depth + 1);
  try {
    const result = work();
    if (depth === 0) db.exec('COMMIT;');
    else db.exec(`RELEASE SAVEPOINT ${savepoint};`);
    return result;
  } catch (error) {
    rollbackQuietly(db, depth === 0 ? undefined : savepoint);
    throw error;
  } finally {
    if (depth === 0) txDepth.delete(db);
    else txDepth.set(db, depth);
  }
}

const REQUIRED_TABLES = [
  'pages',
  'page_bodies',
  'page_local_edits',
  'page_databases',
  'page_children',
  'databases',
  'database_rows',
  'assets',
  'hidden_blocks',
  'secret_rules',
  'secret_phrases',
  'secret_findings',
  'agent_search_fts',
];

const readTableColumns = (db: DatabaseSync, table: string): Map<string, number> => {
  const cols = new Map<string, number>();
  for (const row of db.prepare(`PRAGMA table_info(${table})`).all()) {
    const name = 'name' in row && typeof row.name === 'string' ? row.name : '';
    const pk = 'pk' in row ? Number(row.pk) : 0;
    if (name) cols.set(name, pk);
  }
  return cols;
};

const REQUIRED_COLUMNS: readonly [string, readonly string[]][] = [
  ['pages', ['id', 'parent_id', 'title', 'secret_lock', 'database_id', 'sync_status', 'remote_version']],
  ['page_bodies', ['page_id', 'remote_markdown', 'remote_block_map']],
  ['page_local_edits', ['page_id', 'base_markdown', 'local_markdown', 'local_blocks_json', 'updated_at']],
  ['page_databases', ['page_id', 'database_id', 'block_id', 'owner_block_id', 'view_ids_json']],
  ['page_children', ['parent_id', 'child_id', 'position']],
  ['databases', ['id', 'page_id', 'block_id', 'view_ids_json', 'schema_json', 'secret_columns_json', 'revision']],
  ['database_rows', ['id', 'database_id', 'page_id', 'title', 'properties_json']],
  ['assets', ['id', 'page_id', 'block_id', 'owner_block_id', 'auto_secret_reason', 'status', 'storage_zone', 'sha256']],
  ['hidden_blocks', ['page_id', 'block_id']],
  ['secret_rules', ['fingerprint', 'status', 'secret_value']],
  ['secret_phrases', ['id', 'page_id', 'phrase']],
  ['secret_findings', ['id', 'page_id', 'fingerprint', 'status']],
];

const hasValidStructuralSchema = (db: DatabaseSync): boolean => {
  for (const [table, required] of REQUIRED_COLUMNS) {
    const cols = readTableColumns(db, table);
    if (required.some((col) => !cols.has(col))) return false;
  }
  const pageDbCols = readTableColumns(db, 'page_databases');
  if (pageDbCols.get('page_id') !== 1 || pageDbCols.get('database_id') !== 2 || pageDbCols.get('block_id') !== 3) {
    return false;
  }
  const ftsRow = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_search_fts'").get();
  const ftsSql = ftsRow && 'sql' in ftsRow && typeof ftsRow.sql === 'string' ? ftsRow.sql.toLowerCase() : '';
  const ftsNorm = ftsSql.replace(/\s+/g, '');
  return (
    ftsNorm.includes("tokenize='unicode61'") &&
    ftsNorm.includes('contentless_delete=1') &&
    ftsNorm.includes("content=''") &&
    !ftsNorm.includes('detail=none') &&
    !ftsNorm.includes('detail=column')
  );
};

const validateVaultSchema = (db: DatabaseSync, filePath: string): void => {
  const uvRow = db.prepare('PRAGMA user_version').get();
  const userVersion = uvRow && 'user_version' in uvRow ? Number(uvRow.user_version) : 0;
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => ('name' in row && typeof row.name === 'string' ? row.name : '')),
  );
  const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
  if (userVersion !== VAULT_SCHEMA_VERSION || missing.length > 0 || !hasValidStructuralSchema(db)) {
    throw new Error(
      `Incompatible vault database schema at ${filePath} (user_version=${userVersion}, ` +
        `expected=${VAULT_SCHEMA_VERSION}). Delete vault.sqlite and run sync again.`,
    );
  }
};

const tightenSqliteFilePermissions = (filePath: string): void => {
  for (const suffix of ['', '-wal', '-shm']) {
    const candidate = `${filePath}${suffix}`;
    if (fs.existsSync(candidate)) ensurePrivateFileMode(candidate);
  }
};

export function openVaultWritable(filePath: string): DatabaseSync {
  ensurePrivateDir(path.dirname(filePath));
  const db = new DatabaseSync(filePath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA journal_size_limit = 67108864;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    tightenSqliteFilePermissions(filePath);
    const existingTables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all();
    if (existingTables.length === 0) {
      db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
      withTransaction(db, () => {
        db.exec(VAULT_SCHEMA);
        db.exec(`PRAGMA user_version = ${VAULT_SCHEMA_VERSION};`);
      });
    } else {
      validateVaultSchema(db, filePath);
      db.exec(USERS_TABLE_DDL);
      db.exec(PRIVACY_TABLES_DDL);
      db.exec(VIEWS_AND_LAYOUT_DDL);
      db.exec(COMMENTS_TABLES_DDL);
      db.exec(DATABASE_ROW_FLAGS_DDL);
      db.exec(PERFORMANCE_INDEXES_DDL);
    }
    tightenSqliteFilePermissions(filePath);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      void 0;
    }
    throw error;
  }
}

export function openVaultReadOnly(filePath: string): DatabaseSync | null {
  if (!fs.existsSync(filePath)) return null;
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA query_only = ON;');
    validateVaultSchema(db, filePath);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      void 0;
    }
    throw error;
  }
}
