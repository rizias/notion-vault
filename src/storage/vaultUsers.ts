import type { DatabaseSync } from 'node:sqlite';
import { readNum, readOptStr, readStr, type SqlRow } from './rowParsers.js';
import { appendUserAliases, ensureUserPseudonym, hasStorageTable, parseStringArrayJson } from './vaultPrivacy.js';
import type { UserRecord } from './vaultTypes.js';

const mapUserRow = (row: SqlRow): UserRecord => ({
  id: readStr(row, 'id'),
  name: readStr(row, 'name'),
  email: readOptStr(row, 'email'),
  avatarUrl: readOptStr(row, 'avatar_url'),
  isSecret: readNum(row, 'is_secret') === 1,
  updatedAt: readStr(row, 'updated_at'),
  pseudonym: readOptStr(row, 'pseudonym'),
  aliases: parseStringArrayJson(readOptStr(row, 'aliases_json')),
});

export const hasUsersTable = (db: DatabaseSync): boolean => hasStorageTable(db, 'users');

const selectUsersSql = (db: DatabaseSync, whereClause = ''): string =>
  hasStorageTable(db, 'user_privacy')
    ? `SELECT u.*, p.pseudonym AS pseudonym, p.aliases_json AS aliases_json
       FROM users u LEFT JOIN user_privacy p ON p.user_id = u.id
       ${whereClause} ORDER BY u.name COLLATE NOCASE ASC, u.id ASC`
    : `SELECT * FROM users ${whereClause} ORDER BY name COLLATE NOCASE ASC, id ASC`;

const selectUserByIdSql = (db: DatabaseSync): string =>
  hasStorageTable(db, 'user_privacy')
    ? `SELECT u.*, p.pseudonym AS pseudonym, p.aliases_json AS aliases_json
       FROM users u LEFT JOIN user_privacy p ON p.user_id = u.id WHERE u.id = ?`
    : 'SELECT * FROM users WHERE id = ?';

const preserveChangedIdentityAliases = (
  db: DatabaseSync,
  existing: { name: string; email: string | null },
  userId: string,
  incoming: { name: string; email: string | null },
): void => {
  const prevAliases: string[] = [];
  const nextName = incoming.name.trim();
  const prevName = existing.name.trim();
  if (prevName && nextName && prevName.toLowerCase() !== nextName.toLowerCase()) {
    prevAliases.push(prevName);
  }
  const nextEmail = incoming.email?.trim() ?? '';
  const prevEmail = existing.email?.trim() ?? '';
  if (prevEmail && nextEmail && prevEmail.toLowerCase() !== nextEmail.toLowerCase()) {
    prevAliases.push(prevEmail);
  }
  if (prevAliases.length > 0) appendUserAliases(db, userId, prevAliases);
};

export function upsertUserRecords(
  db: DatabaseSync,
  users: readonly Omit<UserRecord, 'isSecret' | 'pseudonym' | 'aliases'>[],
  opts?: { autoHideNew?: boolean },
): void {
  if (users.length === 0) return;
  const selectExisting = db.prepare('SELECT name, email FROM users WHERE id = ?');
  const stmt = db.prepare(`
    INSERT INTO users (id, name, email, avatar_url, is_secret, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE users.name END,
      email = COALESCE(excluded.email, users.email),
      avatar_url = COALESCE(excluded.avatar_url, users.avatar_url),
      updated_at = excluded.updated_at
  `);
  const initialSecret = opts?.autoHideNew ? 1 : 0;
  for (const user of users) {
    const id = user.id.trim();
    if (!id) continue;
    const prevRow = selectExisting.get(id);
    if (prevRow) {
      preserveChangedIdentityAliases(db, { name: readStr(prevRow, 'name'), email: readOptStr(prevRow, 'email') }, id, {
        name: user.name,
        email: user.email,
      });
    }
    stmt.run(id, user.name.trim(), user.email ?? null, user.avatarUrl ?? null, initialSecret, user.updatedAt);
    if (!prevRow && opts?.autoHideNew && hasStorageTable(db, 'user_privacy')) {
      ensureUserPseudonym(db, id);
    }
  }
}

export function listUserRecords(db: DatabaseSync): UserRecord[] {
  if (!hasUsersTable(db)) return [];
  return db.prepare(selectUsersSql(db)).all().map(mapUserRow);
}

export function listSecretUserRecords(db: DatabaseSync): UserRecord[] {
  if (!hasUsersTable(db)) return [];
  const clause = hasStorageTable(db, 'user_privacy') ? 'WHERE u.is_secret = 1' : 'WHERE is_secret = 1';
  return db.prepare(selectUsersSql(db, clause)).all().map(mapUserRow);
}

export function getUserRecord(db: DatabaseSync, id: string): UserRecord | undefined {
  if (!hasUsersTable(db)) return undefined;
  const row = db.prepare(selectUserByIdSql(db)).get(id);
  return row ? mapUserRow(row) : undefined;
}

export function setUserSecretFlag(db: DatabaseSync, id: string, isSecret: boolean): UserRecord | undefined {
  if (!hasUsersTable(db)) return undefined;
  const res = db
    .prepare('UPDATE users SET is_secret = ?, updated_at = ? WHERE id = ?')
    .run(isSecret ? 1 : 0, new Date().toISOString(), id);
  if (Number(res.changes) === 0) return undefined;
  if (isSecret && hasStorageTable(db, 'user_privacy')) {
    ensureUserPseudonym(db, id);
  }
  return getUserRecord(db, id);
}
