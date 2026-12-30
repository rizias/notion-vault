import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { parseAssetRow } from '../storage/rowParsers.js';
import type { AssetRecord } from '../storage/vaultTypes.js';

export {
  collectAssetAffectedPages,
  collectDatabaseAffectedPages,
  collectExistingDatabaseAffectedPages,
  collectHiddenBlockAffectedPages,
  collectLockAffectedPages,
} from './policyAffected.js';

const PageLockRowSchema = z.object({
  id: z.string(),
  parent_id: z.string().nullable(),
  secret_lock: z.string(),
});

const PageIdRowSchema = z.object({ page_id: z.string().nullable() });
const DbIdRowSchema = z.object({ database_id: z.string().nullable() });

type PageLockRow = z.infer<typeof PageLockRowSchema>;

const hasAnyLockOrHiddenBlock = (db: DatabaseSync): boolean =>
  db.prepare("SELECT 1 FROM pages WHERE secret_lock != 'none' LIMIT 1").get() !== undefined ||
  db.prepare('SELECT 1 FROM hidden_blocks LIMIT 1').get() !== undefined;

const loadHiddenBlockSet = (db: DatabaseSync): Set<string> =>
  new Set(
    z
      .array(z.object({ page_id: z.string(), block_id: z.string() }))
      .parse(db.prepare('SELECT page_id, block_id FROM hidden_blocks').all())
      .map((r) => `${r.page_id}\0${r.block_id}`),
  );

const isAssetInHiddenBlockSet = (asset: AssetRecord, hiddenBlocks: ReadonlySet<string>): boolean =>
  Boolean(asset.blockId && hiddenBlocks.has(`${asset.pageId}\0${asset.blockId}`)) ||
  Boolean(asset.ownerBlockId && hiddenBlocks.has(`${asset.pageId}\0${asset.ownerBlockId}`));

const isRestrictedAssetMeta = (asset: AssetRecord, pageLocked: boolean, inHidden: boolean): boolean =>
  asset.isSecret || asset.secretOverride === 'hide' || Boolean(asset.autoSecretReason) || inHidden || pageLocked;

export const listRowDatabaseIds = (db: DatabaseSync, pageId: string, knownDbId?: string | null): string[] => {
  const ids = new Set<string>();
  if (knownDbId) ids.add(knownDbId);
  const p = DbIdRowSchema.safeParse(db.prepare('SELECT database_id FROM pages WHERE id = ?').get(pageId));
  if (p.success && p.data.database_id) ids.add(p.data.database_id);
  const rows = z
    .array(z.object({ database_id: z.string() }))
    .safeParse(db.prepare('SELECT DISTINCT database_id FROM database_rows WHERE page_id = ?').all(pageId));
  if (rows.success) {
    for (const r of rows.data) ids.add(r.database_id);
  }
  return [...ids];
};

const readPageLockRow = (db: DatabaseSync, pageId: string): PageLockRow | undefined => {
  const parsed = PageLockRowSchema.safeParse(
    db.prepare('SELECT id, parent_id, secret_lock FROM pages WHERE id = ?').get(pageId),
  );
  return parsed.success ? parsed.data : undefined;
};

const hasLockedDatabaseHost = (db: DatabaseSync, databaseId: string, nextDbVisited: Set<string>): boolean => {
  const row = PageIdRowSchema.safeParse(db.prepare('SELECT page_id FROM databases WHERE id = ?').get(databaseId));
  if (row.success && row.data.page_id && isPageEffectivelyLocked(db, row.data.page_id, new Set(), nextDbVisited)) {
    return true;
  }
  const hosts = z
    .array(z.object({ page_id: z.string() }))
    .parse(db.prepare('SELECT page_id FROM page_databases WHERE database_id = ?').all(databaseId));
  return hosts.some((h) => isPageEffectivelyLocked(db, h.page_id, new Set(), new Set(nextDbVisited)));
};

const DbHostBlockRowSchema = z.object({
  page_id: z.string().nullable(),
  block_id: z.string().nullable(),
  owner_block_id: z.string().nullable().optional(),
});

const isDatabaseBlockHidden = (db: DatabaseSync, databaseId: string): boolean => {
  const row = DbHostBlockRowSchema.safeParse(
    db.prepare('SELECT page_id, block_id FROM databases WHERE id = ?').get(databaseId),
  );
  const checkStmt = db.prepare('SELECT 1 AS hit FROM hidden_blocks WHERE page_id = ? AND block_id = ? LIMIT 1');
  if (row.success && row.data.page_id && row.data.block_id) {
    if (checkStmt.get(row.data.page_id, row.data.block_id) !== undefined) return true;
  }
  const hosts = z
    .array(DbHostBlockRowSchema)
    .parse(
      db.prepare('SELECT page_id, block_id, owner_block_id FROM page_databases WHERE database_id = ?').all(databaseId),
    );
  return hosts.some((h) => {
    if (!h.page_id) return false;
    const hitBlock = h.block_id && checkStmt.get(h.page_id, h.block_id) !== undefined;
    const hitOwner = h.owner_block_id && checkStmt.get(h.page_id, h.owner_block_id) !== undefined;
    return Boolean(hitBlock || hitOwner);
  });
};

export function isDatabaseEffectivelyLocked(
  db: DatabaseSync,
  databaseId: string,
  pageId: string | null = null,
  dbVisited: Set<string> = new Set(),
): boolean {
  if (dbVisited.size === 0 && !hasAnyLockOrHiddenBlock(db)) return false;
  if (dbVisited.has(databaseId)) return false;
  if (isDatabaseBlockHidden(db, databaseId)) return true;
  const nextDbVisited = new Set(dbVisited);
  nextDbVisited.add(databaseId);
  if (pageId && isPageEffectivelyLocked(db, pageId, new Set(), nextDbVisited)) return true;
  return hasLockedDatabaseHost(db, databaseId, nextDbVisited);
}

const isLockRowBlocked = (
  db: DatabaseSync,
  row: PageLockRow,
  targetPageId: string,
  dbVisited: Set<string>,
): boolean => {
  if (row.id === targetPageId && row.secret_lock !== 'none') return true;
  if (row.id !== targetPageId && row.secret_lock === 'branch') return true;
  return listRowDatabaseIds(db, row.id).some((dbId) => isDatabaseEffectivelyLocked(db, dbId, null, dbVisited));
};

export function isPageEffectivelyLocked(
  db: DatabaseSync,
  pageId: string,
  visited = new Set<string>(),
  dbVisited = new Set<string>(),
): boolean {
  if (visited.size === 0 && dbVisited.size === 0 && !hasAnyLockOrHiddenBlock(db)) return false;
  let current = readPageLockRow(db, pageId);
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    if (isLockRowBlocked(db, current, pageId, dbVisited)) return true;
    current = current.parent_id ? readPageLockRow(db, current.parent_id) : undefined;
  }
  return listRowDatabaseIds(db, pageId).some((dbId) => isDatabaseEffectivelyLocked(db, dbId, null, dbVisited));
}

const isAssetEffectivelySecret = (asset: AssetRecord, pageLocked: boolean): boolean => {
  if (pageLocked) return true;
  if (asset.secretOverride === 'hide') return true;
  if (asset.secretOverride === 'show') return false;
  return asset.isSecret || Boolean(asset.autoSecretReason);
};

const isRestrictedSibling = (db: DatabaseSync, sibling: AssetRecord): boolean =>
  isRestrictedAssetMeta(sibling, isPageEffectivelyLocked(db, sibling.pageId), isAssetInHiddenBlock(db, sibling));

export function hasContentSecretSibling(db: DatabaseSync, sha256: string | null, excludeAssetId?: string): boolean {
  if (!sha256) return false;
  const rows = excludeAssetId
    ? db.prepare('SELECT * FROM assets WHERE sha256 = ? AND id != ?').all(sha256, excludeAssetId)
    : db.prepare('SELECT * FROM assets WHERE sha256 = ?').all(sha256);
  return rows.map(parseAssetRow).some((sibling) => isRestrictedSibling(db, sibling));
}

export function isAssetInHiddenBlock(db: DatabaseSync, asset: AssetRecord): boolean {
  const stmt = db.prepare('SELECT 1 AS hit FROM hidden_blocks WHERE page_id = ? AND block_id = ? LIMIT 1');
  if (asset.blockId && stmt.get(asset.pageId, asset.blockId) !== undefined) return true;
  if (asset.ownerBlockId && stmt.get(asset.pageId, asset.ownerBlockId) !== undefined) return true;
  return false;
}

export function isAssetEffectivelySecretDb(db: DatabaseSync, asset: AssetRecord, pageLocked?: boolean): boolean {
  const locked = pageLocked ?? isPageEffectivelyLocked(db, asset.pageId);
  return (
    isAssetEffectivelySecret(asset, locked) ||
    isAssetInHiddenBlock(db, asset) ||
    hasContentSecretSibling(db, asset.sha256, asset.id)
  );
}

export function computeEffectivelySecretAssetIds(db: DatabaseSync): Set<string> {
  const lockedPages = computeEffectivelyLockedPageIds(db);
  const hiddenBlocks = loadHiddenBlockSet(db);
  const assets = db.prepare('SELECT * FROM assets').all().map(parseAssetRow);
  const restrictedBySha = new Map<string, string | null>();
  for (const a of assets) {
    if (!a.sha256) continue;
    const restricted = isRestrictedAssetMeta(a, lockedPages.has(a.pageId), isAssetInHiddenBlockSet(a, hiddenBlocks));
    if (!restricted) continue;
    const prev = restrictedBySha.get(a.sha256);
    if (prev === undefined) restrictedBySha.set(a.sha256, a.id);
    else if (prev !== a.id) restrictedBySha.set(a.sha256, null);
  }
  const secretIds = new Set<string>();
  for (const a of assets) {
    const locked = lockedPages.has(a.pageId);
    const inHidden = isAssetInHiddenBlockSet(a, hiddenBlocks);
    const owner = a.sha256 ? restrictedBySha.get(a.sha256) : undefined;
    const hasSibling = owner !== undefined && owner !== a.id;
    if (isAssetEffectivelySecret(a, locked) || inHidden || hasSibling) secretIds.add(a.id);
  }
  return secretIds;
}

export interface LockedStateSnapshot {
  lockedPages: Set<string>;
  lockedDbs: Set<string>;
  hiddenBlocks: Set<string>;
}

export function hasSecretAssetInShaGroupDb(
  db: DatabaseSync,
  siblings: readonly AssetRecord[],
  precomputed?: Pick<LockedStateSnapshot, 'lockedPages' | 'hiddenBlocks'>,
): boolean {
  if (siblings.length === 0) return false;
  const lockedPages = precomputed?.lockedPages ?? computeEffectivelyLockedPageIds(db);
  const hiddenBlocks = precomputed?.hiddenBlocks ?? loadHiddenBlockSet(db);
  const checkSiblings = siblings.length >= 2;
  for (const a of siblings) {
    const locked = lockedPages.has(a.pageId);
    const inHidden = isAssetInHiddenBlockSet(a, hiddenBlocks);
    if (isAssetEffectivelySecret(a, locked) || inHidden) return true;
    if (checkSiblings && isRestrictedAssetMeta(a, locked, inHidden)) return true;
  }
  return false;
}

const pushMapList = (map: Map<string, string[]>, key: string, value: string): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

const loadLockGraph = (db: DatabaseSync) => {
  const pages = z.array(PageLockRowSchema).parse(db.prepare('SELECT id, parent_id, secret_lock FROM pages').all());
  const dbs = z
    .array(z.object({ id: z.string(), page_id: z.string().nullable(), block_id: z.string().nullable() }))
    .parse(db.prepare('SELECT id, page_id, block_id FROM databases').all());
  const pageDbs = z
    .array(
      z.object({
        page_id: z.string(),
        database_id: z.string(),
        block_id: z.string().nullable(),
        owner_block_id: z.string().nullable(),
      }),
    )
    .parse(db.prepare('SELECT page_id, database_id, block_id, owner_block_id FROM page_databases').all());
  const hiddenBlocks = loadHiddenBlockSet(db);
  return { pages, dbs, pageDbs, hiddenBlocks };
};

const buildLockAdjacency = (graph: ReturnType<typeof loadLockGraph>) => {
  const childrenByParent = new Map<string, string[]>();
  const dbsByHostPage = new Map<string, string[]>();
  const hiddenDbs = new Set<string>();
  for (const p of graph.pages) {
    if (p.parent_id) pushMapList(childrenByParent, p.parent_id, p.id);
  }
  for (const d of graph.dbs) {
    if (d.page_id) pushMapList(dbsByHostPage, d.page_id, d.id);
    if (d.page_id && d.block_id && graph.hiddenBlocks.has(`${d.page_id}\0${d.block_id}`)) hiddenDbs.add(d.id);
  }
  for (const h of graph.pageDbs) {
    pushMapList(dbsByHostPage, h.page_id, h.database_id);
    const hitBlock = h.block_id && graph.hiddenBlocks.has(`${h.page_id}\0${h.block_id}`);
    const hitOwner = h.owner_block_id && graph.hiddenBlocks.has(`${h.page_id}\0${h.owner_block_id}`);
    if (hitBlock || hitOwner) hiddenDbs.add(h.database_id);
  }
  return { childrenByParent, dbsByHostPage, hiddenDbs };
};

const createCursorQueue = () => {
  const items: string[] = [];
  let head = 0;
  return {
    push: (id: string) => {
      items.push(id);
    },
    hasNext: () => head < items.length,
    next: () => (head < items.length ? items[head++] : undefined),
  };
};

export function computeEffectivelyLockedState(db: DatabaseSync): LockedStateSnapshot {
  if (!hasAnyLockOrHiddenBlock(db)) {
    return { lockedPages: new Set(), lockedDbs: new Set(), hiddenBlocks: new Set() };
  }
  const graph = loadLockGraph(db);
  const adj = buildLockAdjacency(graph);
  const dbRowsStmt = db.prepare(
    'SELECT id AS page_id FROM pages WHERE database_id = ? ' +
      'UNION SELECT page_id FROM database_rows WHERE database_id = ?',
  );
  const lockedPages = new Set<string>();
  const propagatingPages = new Set<string>();
  const lockedDbs = new Set<string>();
  const pageQueue = createCursorQueue();
  const propQueue = createCursorQueue();
  const dbQueue = createCursorQueue();
  const lockPage = (id: string, propagate: boolean) => {
    if (!lockedPages.has(id)) {
      lockedPages.add(id);
      pageQueue.push(id);
    }
    if (propagate && !propagatingPages.has(id)) {
      propagatingPages.add(id);
      propQueue.push(id);
    }
  };
  const lockDb = (id: string) => {
    if (lockedDbs.has(id)) return;
    lockedDbs.add(id);
    dbQueue.push(id);
  };
  for (const p of graph.pages) {
    if (p.secret_lock !== 'none') lockPage(p.id, p.secret_lock === 'branch');
  }
  for (const dbId of adj.hiddenDbs) lockDb(dbId);
  while (pageQueue.hasNext() || propQueue.hasNext() || dbQueue.hasNext()) {
    const lp = pageQueue.next();
    if (lp) (adj.dbsByHostPage.get(lp) ?? []).forEach(lockDb);
    const pp = propQueue.next();
    if (pp) (adj.childrenByParent.get(pp) ?? []).forEach((cid) => lockPage(cid, true));
    const ld = dbQueue.next();
    if (ld) {
      for (const r of z.array(z.object({ page_id: z.string() })).parse(dbRowsStmt.all(ld, ld))) {
        lockPage(r.page_id, true);
      }
    }
  }
  return { lockedPages, lockedDbs, hiddenBlocks: graph.hiddenBlocks };
}

export const computeEffectivelyLockedPageIds = (db: DatabaseSync): Set<string> =>
  computeEffectivelyLockedState(db).lockedPages;
