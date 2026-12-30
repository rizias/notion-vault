import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './db.js';
import { readEnum, readNum, readOptStr, readStr, type SqlRow } from './rowParsers.js';
import type { SecretFindingRecord, SecretPhraseRecord, SecretRuleRecord } from './vaultTypes.js';

const FINDING_STATUSES = ['pending', 'confirmed', 'allowed'] as const;
const RULE_STATUSES = ['confirmed', 'allowed'] as const;

const mapFinding = (row: SqlRow): SecretFindingRecord => ({
  id: readStr(row, 'id'),
  pageId: readStr(row, 'page_id'),
  kind: readStr(row, 'kind'),
  fingerprint: readStr(row, 'fingerprint'),
  preview: readStr(row, 'preview'),
  secretValue: readOptStr(row, 'secret_value'),
  startOffset: readNum(row, 'start_offset'),
  endOffset: readNum(row, 'end_offset'),
  status: readEnum(row, 'status', FINDING_STATUSES, 'pending'),
  createdAt: readStr(row, 'created_at'),
});

const mapRule = (row: SqlRow): SecretRuleRecord => ({
  fingerprint: readStr(row, 'fingerprint'),
  kind: readStr(row, 'kind'),
  preview: readStr(row, 'preview'),
  secretValue: readOptStr(row, 'secret_value'),
  status: readEnum(row, 'status', RULE_STATUSES, 'confirmed'),
  createdAt: readStr(row, 'created_at'),
  updatedAt: readStr(row, 'updated_at'),
});

const mapPhrase = (row: SqlRow): SecretPhraseRecord => ({
  id: readStr(row, 'id'),
  pageId: readOptStr(row, 'page_id'),
  phrase: readStr(row, 'phrase'),
  createdAt: readStr(row, 'created_at'),
});

export function listSecretRuleRecords(db: DatabaseSync): SecretRuleRecord[] {
  return db.prepare('SELECT * FROM secret_rules ORDER BY updated_at DESC').all().map(mapRule);
}

export function getSecretRuleRecord(db: DatabaseSync, fingerprint: string): SecretRuleRecord | undefined {
  const row = db.prepare('SELECT * FROM secret_rules WHERE fingerprint = ?').get(fingerprint);
  return row ? mapRule(row) : undefined;
}

export function upsertSecretRuleRecord(db: DatabaseSync, rule: SecretRuleRecord): void {
  const storedValue = rule.status === 'allowed' ? null : rule.secretValue;
  db.prepare(
    `INSERT INTO secret_rules (fingerprint, kind, preview, secret_value, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(fingerprint) DO UPDATE SET
       kind = excluded.kind,
       preview = excluded.preview,
       secret_value = CASE
         WHEN excluded.status = 'allowed' THEN NULL
         ELSE COALESCE(excluded.secret_value, secret_rules.secret_value)
       END,
       status = excluded.status,
       updated_at = excluded.updated_at`,
  ).run(rule.fingerprint, rule.kind, rule.preview, storedValue, rule.status, rule.createdAt, rule.updatedAt);
}

export function deleteSecretRuleRecord(db: DatabaseSync, fingerprint: string): boolean {
  return Number(db.prepare('DELETE FROM secret_rules WHERE fingerprint = ?').run(fingerprint).changes) > 0;
}

export function listSecretPhraseRecords(db: DatabaseSync): SecretPhraseRecord[] {
  return db.prepare('SELECT * FROM secret_phrases ORDER BY LENGTH(phrase) DESC, created_at DESC').all().map(mapPhrase);
}

export function listSecretPhrasesForPageRecords(db: DatabaseSync, pageId: string): SecretPhraseRecord[] {
  return db
    .prepare(
      `SELECT * FROM secret_phrases
       WHERE page_id IS NULL OR page_id = ?
       ORDER BY LENGTH(phrase) DESC, created_at DESC`,
    )
    .all(pageId)
    .map(mapPhrase);
}

export function getSecretPhraseByIdRecord(db: DatabaseSync, id: string): SecretPhraseRecord | undefined {
  const row = db.prepare('SELECT * FROM secret_phrases WHERE id = ?').get(id);
  return row ? mapPhrase(row) : undefined;
}

export function addSecretPhraseWithStatus(
  db: DatabaseSync,
  pageId: string | null,
  phrase: string,
  id: string = randomUUID(),
): { record: SecretPhraseRecord; created: boolean } {
  const normalized = phrase.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const now = new Date().toISOString();
  const existing = db
    .prepare("SELECT * FROM secret_phrases WHERE COALESCE(page_id, '') = ? AND phrase = ?")
    .get(pageId ?? '', normalized);
  if (existing) return { record: mapPhrase(existing), created: false };
  db.prepare('INSERT INTO secret_phrases (id, page_id, phrase, created_at) VALUES (?, ?, ?, ?)').run(
    id,
    pageId,
    normalized,
    now,
  );
  return { record: { id, pageId, phrase: normalized, createdAt: now }, created: true };
}

export function addSecretPhraseRecord(
  db: DatabaseSync,
  pageId: string | null,
  phrase: string,
  id: string = randomUUID(),
): SecretPhraseRecord {
  return addSecretPhraseWithStatus(db, pageId, phrase, id).record;
}

export function deleteSecretPhraseRecord(db: DatabaseSync, id: string): boolean {
  return Number(db.prepare('DELETE FROM secret_phrases WHERE id = ?').run(id).changes) > 0;
}

export function listPageFindingRecords(db: DatabaseSync, pageId: string): SecretFindingRecord[] {
  return db
    .prepare('SELECT * FROM secret_findings WHERE page_id = ? ORDER BY start_offset ASC')
    .all(pageId)
    .map(mapFinding);
}

export function listAllPendingFindingRecords(db: DatabaseSync): SecretFindingRecord[] {
  return listAllFindingRecords(db, 'pending');
}

export function listAllFindingRecords(
  db: DatabaseSync,
  status?: 'pending' | 'confirmed' | 'allowed',
): SecretFindingRecord[] {
  if (status) {
    return db
      .prepare('SELECT * FROM secret_findings WHERE status = ? ORDER BY created_at DESC')
      .all(status)
      .map(mapFinding);
  }
  return db.prepare('SELECT * FROM secret_findings ORDER BY created_at DESC').all().map(mapFinding);
}

export function getFindingRecordById(db: DatabaseSync, id: string): SecretFindingRecord | undefined {
  const row = db.prepare('SELECT * FROM secret_findings WHERE id = ?').get(id);
  return row ? mapFinding(row) : undefined;
}

export function listFindingRecordsByFingerprint(db: DatabaseSync, fingerprint: string): SecretFindingRecord[] {
  return db.prepare('SELECT * FROM secret_findings WHERE fingerprint = ?').all(fingerprint).map(mapFinding);
}

export function setFindingStatusById(
  db: DatabaseSync,
  id: string,
  status: 'pending' | 'confirmed' | 'allowed',
): string | undefined {
  const row = db.prepare('SELECT page_id FROM secret_findings WHERE id = ?').get(id);
  if (!row) return undefined;
  db.prepare('UPDATE secret_findings SET status = ? WHERE id = ?').run(status, id);
  return readStr(row, 'page_id');
}

export function setFindingStatusByPageAndFingerprint(
  db: DatabaseSync,
  pageId: string,
  fingerprint: string,
  status: 'pending' | 'confirmed' | 'allowed',
): number {
  const result = db
    .prepare('UPDATE secret_findings SET status = ? WHERE page_id = ? AND fingerprint = ?')
    .run(status, pageId, fingerprint);
  return Number(result.changes);
}

export function setFindingsStatusByFingerprint(
  db: DatabaseSync,
  fingerprint: string,
  status: 'pending' | 'confirmed' | 'allowed',
): string[] {
  const rows = db.prepare('SELECT DISTINCT page_id FROM secret_findings WHERE fingerprint = ?').all(fingerprint);
  db.prepare('UPDATE secret_findings SET status = ? WHERE fingerprint = ?').run(status, fingerprint);
  return rows.map((row) => readStr(row, 'page_id'));
}

export function replacePageFindingRecords(
  db: DatabaseSync,
  pageId: string,
  next: Omit<SecretFindingRecord, 'status'>[],
): void {
  withTransaction(db, () => {
    const existing = listPageFindingRecords(db, pageId);
    const statusByFp = new Map(existing.map((item) => [item.fingerprint, item.status]));
    const ruleByFp = new Map(listSecretRuleRecords(db).map((rule) => [rule.fingerprint, rule.status]));
    db.prepare('DELETE FROM secret_findings WHERE page_id = ?').run(pageId);
    const stmt = db.prepare(
      `INSERT INTO secret_findings (
        id, page_id, kind, fingerprint, preview, secret_value, start_offset, end_offset, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const item of next) {
      const status = statusByFp.get(item.fingerprint) ?? ruleByFp.get(item.fingerprint) ?? 'pending';
      stmt.run(
        item.id,
        item.pageId,
        item.kind,
        item.fingerprint,
        item.preview,
        item.secretValue ?? null,
        item.startOffset,
        item.endOffset,
        status,
        item.createdAt,
      );
    }
  });
}
