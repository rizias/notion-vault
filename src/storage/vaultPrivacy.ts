import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { readNum, readOptStr, readStr, type SqlRow } from './rowParsers.js';
import type {
  FindingBoundaryMode,
  FindingBoundaryRecord,
  ImportPrivacyDefaults,
  NamesakeDecisionKind,
  NamesakeDecisionRecord,
  PageUserOverrideMode,
  PageUserOverrideRecord,
  PrivacyAuditRecord,
} from './vaultTypes.js';

const StringArraySchema = z.array(z.string());
const BoundarySchema = z.enum(['secret_only', 'credentials', 'full_url', 'full_value']);
const ImportDefaultsSchema = z.object({
  hideSecretsValueOnly: z.boolean().default(true),
  hideNewPeople: z.boolean().default(false),
  hideSecretTextAssets: z.boolean().default(true),
  hideExtraContacts: z.boolean().default(false),
});

export const DEFAULT_IMPORT_PRIVACY: ImportPrivacyDefaults = {
  hideSecretsValueOnly: true,
  hideNewPeople: false,
  hideSecretTextAssets: true,
  hideExtraContacts: false,
};

const IMPORT_DEFAULTS_META_KEY = 'privacy_import_defaults';

export const hasStorageTable = (db: DatabaseSync, tableName: string): boolean =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName));

export const listAllPageBodiesForPrivacyIndex = (db: DatabaseSync): { id: string; title: string; body: string }[] =>
  db
    .prepare(
      `SELECT p.id, p.title, COALESCE(e.local_markdown, b.remote_markdown, '') AS body
       FROM pages p
       LEFT JOIN page_bodies b ON b.page_id = p.id
       LEFT JOIN page_local_edits e ON e.page_id = p.id`,
    )
    .all()
    .map((row) => ({
      id: readStr(row, 'id'),
      title: readStr(row, 'title'),
      body: readStr(row, 'body'),
    }));

export const parseStringArrayJson = (raw: string | null | undefined): string[] => {
  if (!raw) return [];
  try {
    const parsed = StringArraySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.map((s) => s.trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
};

export const formatPseudonym = (num: number): string => `PERSON_${String(num).padStart(2, '0')}`;

export function ensureUserPseudonym(db: DatabaseSync, userId: string): string {
  const existing = db.prepare('SELECT pseudonym FROM user_privacy WHERE user_id = ?').get(userId);
  const current = existing ? readOptStr(existing, 'pseudonym') : null;
  if (current) return current;
  const maxRow = db.prepare('SELECT COALESCE(MAX(pseudonym_num), 0) AS max_num FROM user_privacy').get();
  const nextNum = (maxRow ? readNum(maxRow, 'max_num') : 0) + 1;
  const pseudonym = formatPseudonym(nextNum);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO user_privacy (user_id, pseudonym, pseudonym_num, aliases_json, updated_at)
     VALUES (?, ?, ?, '[]', ?)
     ON CONFLICT(user_id) DO UPDATE SET
       pseudonym = excluded.pseudonym,
       pseudonym_num = excluded.pseudonym_num,
       updated_at = excluded.updated_at`,
  ).run(userId, pseudonym, nextNum, now);
  return pseudonym;
}

export function getUserPrivacyRow(db: DatabaseSync, userId: string): { pseudonym: string | null; aliases: string[] } {
  if (!hasStorageTable(db, 'user_privacy')) return { pseudonym: null, aliases: [] };
  const row = db.prepare('SELECT pseudonym, aliases_json FROM user_privacy WHERE user_id = ?').get(userId);
  if (!row) return { pseudonym: null, aliases: [] };
  return {
    pseudonym: readOptStr(row, 'pseudonym'),
    aliases: parseStringArrayJson(readStr(row, 'aliases_json', '[]')),
  };
}

export function appendUserAliases(db: DatabaseSync, userId: string, incoming: readonly string[]): void {
  const clean = incoming.map((s) => s.trim()).filter(Boolean);
  if (clean.length === 0 || !hasStorageTable(db, 'user_privacy')) return;
  const prev = getUserPrivacyRow(db, userId).aliases;
  const seen = new Set(prev.map((a) => a.toLowerCase()));
  const merged = [...prev];
  for (const item of clean) {
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }
  if (merged.length === prev.length) return;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO user_privacy (user_id, pseudonym, pseudonym_num, aliases_json, updated_at)
     VALUES (?, NULL, NULL, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET aliases_json = excluded.aliases_json, updated_at = excluded.updated_at`,
  ).run(userId, JSON.stringify(merged), now);
}

export function setUserAliasesRecord(db: DatabaseSync, userId: string, aliases: readonly string[]): string[] {
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const raw of aliases) {
    const trimmed = raw.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    clean.push(trimmed);
  }
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO user_privacy (user_id, pseudonym, pseudonym_num, aliases_json, updated_at)
     VALUES (?, NULL, NULL, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET aliases_json = excluded.aliases_json, updated_at = excluded.updated_at`,
  ).run(userId, JSON.stringify(clean), now);
  return clean;
}

const mapOverrideRow = (row: SqlRow): PageUserOverrideRecord => ({
  pageId: readStr(row, 'page_id'),
  userId: readStr(row, 'user_id'),
  mode: readStr(row, 'mode') === 'show' ? 'show' : 'hide',
  updatedAt: readStr(row, 'updated_at'),
});

export function listPageUserOverrideRecords(db: DatabaseSync, pageId?: string): PageUserOverrideRecord[] {
  if (!hasStorageTable(db, 'page_user_overrides')) return [];
  const rows = pageId
    ? db.prepare('SELECT * FROM page_user_overrides WHERE page_id = ?').all(pageId)
    : db.prepare('SELECT * FROM page_user_overrides ORDER BY updated_at DESC').all();
  return rows.map(mapOverrideRow);
}

export function setPageUserOverrideRecord(
  db: DatabaseSync,
  pageId: string,
  userId: string,
  mode: PageUserOverrideMode,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO page_user_overrides (page_id, user_id, mode, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(page_id, user_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`,
  ).run(pageId, userId, mode, now);
}

export function deletePageUserOverrideRecord(db: DatabaseSync, pageId: string, userId: string): boolean {
  if (!hasStorageTable(db, 'page_user_overrides')) return false;
  return (
    Number(
      db.prepare('DELETE FROM page_user_overrides WHERE page_id = ? AND user_id = ?').run(pageId, userId).changes,
    ) > 0
  );
}

const mapNamesakeRow = (row: SqlRow): NamesakeDecisionRecord => ({
  pageId: readStr(row, 'page_id'),
  mentionText: readStr(row, 'mention_text'),
  userId: readStr(row, 'user_id'),
  decision: readStr(row, 'decision') === 'hide' ? 'hide' : 'allow',
  updatedAt: readStr(row, 'updated_at'),
});

export function listNamesakeDecisionRecords(db: DatabaseSync, pageId?: string): NamesakeDecisionRecord[] {
  if (!hasStorageTable(db, 'namesake_decisions')) return [];
  const rows = pageId
    ? db.prepare('SELECT * FROM namesake_decisions WHERE page_id = ?').all(pageId)
    : db.prepare('SELECT * FROM namesake_decisions').all();
  return rows.map(mapNamesakeRow);
}

export function setNamesakeDecisionRecord(
  db: DatabaseSync,
  pageId: string,
  mentionText: string,
  userId: string,
  decision: NamesakeDecisionKind,
): void {
  const key = mentionText.trim().toLowerCase();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO namesake_decisions (page_id, mention_text, user_id, decision, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(page_id, mention_text, user_id) DO UPDATE SET
       decision = excluded.decision,
       updated_at = excluded.updated_at`,
  ).run(pageId, key, userId, decision, now);
}

export function deleteNamesakeDecisionRecord(
  db: DatabaseSync,
  pageId: string,
  mentionText: string,
  userId: string,
): boolean {
  if (!hasStorageTable(db, 'namesake_decisions')) return false;
  const key = mentionText.trim().toLowerCase();
  return (
    Number(
      db
        .prepare('DELETE FROM namesake_decisions WHERE page_id = ? AND mention_text = ? AND user_id = ?')
        .run(pageId, key, userId).changes,
    ) > 0
  );
}

export function replaceDatabaseRowPeopleRecords(
  db: DatabaseSync,
  databaseId: string,
  entries: readonly { rowId: string; personIds: Record<string, string[]> }[],
): void {
  if (!hasStorageTable(db, 'database_row_people')) return;
  const existing = new Map<string, { rowId: string; colKey: string; json: string }>();
  for (const r of db
    .prepare('SELECT row_id, column_key, user_ids_json FROM database_row_people WHERE database_id = ?')
    .all(databaseId)) {
    const rowId = readStr(r, 'row_id');
    const colKey = readStr(r, 'column_key');
    existing.set(`${rowId}\0${colKey}`, { rowId, colKey, json: readStr(r, 'user_ids_json', '[]') });
  }
  const upsert = db.prepare(
    `INSERT INTO database_row_people (database_id, row_id, column_key, user_ids_json)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(database_id, row_id, column_key) DO UPDATE SET user_ids_json = excluded.user_ids_json`,
  );
  for (const entry of entries) {
    for (const [colKey, userIds] of Object.entries(entry.personIds)) {
      if (userIds.length === 0) continue;
      const key = `${entry.rowId}\0${colKey}`;
      const nextJson = JSON.stringify(userIds);
      const prev = existing.get(key);
      if (prev) existing.delete(key);
      if (prev && prev.json === nextJson) continue;
      upsert.run(databaseId, entry.rowId, colKey, nextJson);
    }
  }
  if (existing.size > 0) {
    const del = db.prepare('DELETE FROM database_row_people WHERE database_id = ? AND row_id = ? AND column_key = ?');
    for (const stale of existing.values()) del.run(databaseId, stale.rowId, stale.colKey);
  }
}

export function listDatabaseRowPeopleRecords(
  db: DatabaseSync,
  databaseId: string,
): Record<string, Record<string, string[]>> {
  if (!hasStorageTable(db, 'database_row_people')) return {};
  const out: Record<string, Record<string, string[]>> = {};
  const rows = db
    .prepare('SELECT row_id, column_key, user_ids_json FROM database_row_people WHERE database_id = ?')
    .all(databaseId);
  for (const row of rows) {
    const rowId = readStr(row, 'row_id');
    const colKey = readStr(row, 'column_key');
    const ids = parseStringArrayJson(readStr(row, 'user_ids_json', '[]'));
    if (!rowId || !colKey || ids.length === 0) continue;
    const bucket = out[rowId] ?? {};
    bucket[colKey] = ids;
    out[rowId] = bucket;
  }
  return out;
}

export function listAllDatabaseHostPeopleRecords(
  db: DatabaseSync,
): { pageId: string; title: string; userIds: string[] }[] {
  if (!hasStorageTable(db, 'database_row_people')) return [];
  const rows = db
    .prepare(
      `SELECT d.page_id, d.title, p.user_ids_json
       FROM database_row_people p
       JOIN databases d ON d.id = p.database_id
       WHERE d.page_id IS NOT NULL`,
    )
    .all();
  const out: { pageId: string; title: string; userIds: string[] }[] = [];
  for (const row of rows) {
    const pageId = readStr(row, 'page_id');
    const userIds = parseStringArrayJson(readStr(row, 'user_ids_json', '[]'));
    if (pageId && userIds.length > 0) out.push({ pageId, title: readStr(row, 'title'), userIds });
  }
  return out;
}

export function setPageAuthorsRecord(
  db: DatabaseSync,
  pageId: string,
  createdById: string | null,
  lastEditedById: string | null,
): void {
  if (!hasStorageTable(db, 'page_authors')) return;
  if (!createdById && !lastEditedById) return;
  db.prepare(
    `INSERT INTO page_authors (page_id, created_by_id, last_edited_by_id)
     VALUES (?, ?, ?)
     ON CONFLICT(page_id) DO UPDATE SET
       created_by_id = COALESCE(excluded.created_by_id, page_authors.created_by_id),
       last_edited_by_id = COALESCE(excluded.last_edited_by_id, page_authors.last_edited_by_id)`,
  ).run(pageId, createdById, lastEditedById);
}

export function listAllPageAuthorsRecords(
  db: DatabaseSync,
): { pageId: string; createdById: string | null; lastEditedById: string | null }[] {
  if (!hasStorageTable(db, 'page_authors')) return [];
  return db
    .prepare('SELECT page_id, created_by_id, last_edited_by_id FROM page_authors')
    .all()
    .map((row) => ({
      pageId: readStr(row, 'page_id'),
      createdById: readOptStr(row, 'created_by_id'),
      lastEditedById: readOptStr(row, 'last_edited_by_id'),
    }));
}

export function getPageAuthorsRecord(
  db: DatabaseSync,
  pageId: string,
): { createdById: string | null; lastEditedById: string | null } {
  if (!hasStorageTable(db, 'page_authors')) return { createdById: null, lastEditedById: null };
  const row = db.prepare('SELECT created_by_id, last_edited_by_id FROM page_authors WHERE page_id = ?').get(pageId);
  if (!row) return { createdById: null, lastEditedById: null };
  return {
    createdById: readOptStr(row, 'created_by_id'),
    lastEditedById: readOptStr(row, 'last_edited_by_id'),
  };
}

const mapBoundaryRow = (row: SqlRow): FindingBoundaryRecord => {
  const parsed = BoundarySchema.safeParse(readStr(row, 'boundary'));
  return {
    fingerprint: readStr(row, 'fingerprint'),
    boundary: parsed.success ? parsed.data : 'secret_only',
    customValue: readOptStr(row, 'custom_value'),
    updatedAt: readStr(row, 'updated_at'),
  };
};

export function listFindingBoundaryRecords(db: DatabaseSync): FindingBoundaryRecord[] {
  if (!hasStorageTable(db, 'finding_boundaries')) return [];
  return db.prepare('SELECT * FROM finding_boundaries').all().map(mapBoundaryRow);
}

export function getFindingBoundaryRecord(db: DatabaseSync, fingerprint: string): FindingBoundaryRecord | undefined {
  if (!hasStorageTable(db, 'finding_boundaries')) return undefined;
  const row = db.prepare('SELECT * FROM finding_boundaries WHERE fingerprint = ?').get(fingerprint);
  return row ? mapBoundaryRow(row) : undefined;
}

export function setFindingBoundaryRecord(
  db: DatabaseSync,
  fingerprint: string,
  boundary: FindingBoundaryMode,
  customValue: string | null = null,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO finding_boundaries (fingerprint, boundary, custom_value, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(fingerprint) DO UPDATE SET
       boundary = excluded.boundary,
       custom_value = excluded.custom_value,
       updated_at = excluded.updated_at`,
  ).run(fingerprint, boundary, customValue, now);
}

export function deleteFindingBoundaryRecord(db: DatabaseSync, fingerprint: string): void {
  if (!hasStorageTable(db, 'finding_boundaries')) return;
  db.prepare('DELETE FROM finding_boundaries WHERE fingerprint = ?').run(fingerprint);
}

export function getImportPrivacyDefaultsRecord(db: DatabaseSync): ImportPrivacyDefaults {
  if (!hasStorageTable(db, 'workspace_meta')) return { ...DEFAULT_IMPORT_PRIVACY };
  const row = db.prepare('SELECT value_json FROM workspace_meta WHERE key = ?').get(IMPORT_DEFAULTS_META_KEY);
  if (!row) return { ...DEFAULT_IMPORT_PRIVACY };
  try {
    const raw: unknown = JSON.parse(readStr(row, 'value_json', '{}'));
    const parsed = ImportDefaultsSchema.safeParse(raw);
    return parsed.success ? parsed.data : { ...DEFAULT_IMPORT_PRIVACY };
  } catch {
    return { ...DEFAULT_IMPORT_PRIVACY };
  }
}

export function setImportPrivacyDefaultsRecord(db: DatabaseSync, next: ImportPrivacyDefaults): ImportPrivacyDefaults {
  const validated = ImportDefaultsSchema.parse(next);
  db.prepare(
    `INSERT INTO workspace_meta (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(IMPORT_DEFAULTS_META_KEY, JSON.stringify(validated), new Date().toISOString());
  return validated;
}

const mapAuditRow = (row: SqlRow): PrivacyAuditRecord => ({
  id: readStr(row, 'id'),
  action: readStr(row, 'action'),
  targetLabel: readStr(row, 'target_label'),
  detail: readStr(row, 'detail'),
  revertJson: readOptStr(row, 'revert_json'),
  createdAt: readStr(row, 'created_at'),
});

export function appendPrivacyAuditRecord(
  db: DatabaseSync,
  entry: Omit<PrivacyAuditRecord, 'id' | 'createdAt'>,
): PrivacyAuditRecord {
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO privacy_audit_log (id, action, target_label, detail, revert_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, entry.action, entry.targetLabel, entry.detail, entry.revertJson, createdAt);
  return { id, createdAt, ...entry };
}

export function listPrivacyAuditRecords(db: DatabaseSync, limit = 100): PrivacyAuditRecord[] {
  if (!hasStorageTable(db, 'privacy_audit_log')) return [];
  return db
    .prepare('SELECT * FROM privacy_audit_log ORDER BY created_at DESC LIMIT ?')
    .all(Math.max(1, Math.min(500, limit)))
    .map(mapAuditRow);
}

export function getPrivacyAuditRecord(db: DatabaseSync, id: string): PrivacyAuditRecord | undefined {
  if (!hasStorageTable(db, 'privacy_audit_log')) return undefined;
  const row = db.prepare('SELECT * FROM privacy_audit_log WHERE id = ?').get(id);
  return row ? mapAuditRow(row) : undefined;
}

export function deletePrivacyAuditRecord(db: DatabaseSync, id: string): boolean {
  if (!hasStorageTable(db, 'privacy_audit_log')) return false;
  return Number(db.prepare('DELETE FROM privacy_audit_log WHERE id = ?').run(id).changes) > 0;
}
