import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { PageMediaKind } from '../assets/pageMedia.js';
import { writeFileAtomic } from '../config/lock.js';
import type { Language } from '../i18n/index.js';
import { type CleanHtmlAssetReplacement, extractDatabaseMarkerIds } from '../markdown/index.js';
import { normalizeNotionId } from '../storage/links.js';
import { readStr } from '../storage/rowParsers.js';
import { getPageRecord, listPageRecords } from '../storage/vaultPages.js';
import { computeExcludedPageIds, listDatabasesForHostPage, listDirectChildPageIds } from '../storage/vaultSync.js';
import type { AssetRecord, PageRecord } from '../storage/vaultTypes.js';
import { type CleanExportContext, type HtmlExportMode, isPageBlockedInCleanMode } from './htmlCleanRedactor.js';
import {
  buildExportFileName,
  escapeHtmlText,
  type ExportTocNode,
  renderFullHtmlDocument,
  renderSidebarTocHtml,
} from './htmlExportDocument.js';
import {
  HtmlExportLockedError,
  HtmlExportNotFoundError,
  type HtmlExportPaths,
  isImageIconValue,
  resolveCachedPageMediaFile,
  resolveLocalAssetFile,
} from './htmlExportShared.js';

const lookupPageByIdOrUrl = (db: DatabaseSync, rawId: string): PageRecord | undefined => {
  const direct = getPageRecord(db, rawId);
  if (direct) return direct;
  const norm = normalizeNotionId(rawId);
  return norm ? getPageRecord(db, norm) : undefined;
};

const listExistingRowPageIdsForDb = (db: DatabaseSync, databaseId: string): string[] => {
  const rows = db
    .prepare(
      `SELECT p.id FROM pages p WHERE p.database_id = ?
       UNION
       SELECT p.id FROM database_rows r JOIN pages p ON p.id = r.page_id WHERE r.database_id = ?`,
    )
    .all(databaseId, databaseId);
  return rows.map((r) => readStr(r, 'id')).filter(Boolean);
};

const listSubtreeChildCandidates = (
  db: DatabaseSync,
  page: PageRecord,
  cleanCtx: CleanExportContext | null,
): string[] => {
  const direct = listDirectChildPageIds(db, page.id);
  const hostDbIds = new Set<string>([
    ...listDatabasesForHostPage(db, page.id).map((d) => d.id),
    ...extractDatabaseMarkerIds(page.localMarkdown),
  ]);
  const dbRows: string[] = [];
  for (const dbId of hostDbIds) {
    if (cleanCtx?.lockedState.lockedDbs.has(dbId)) continue;
    dbRows.push(...listExistingRowPageIdsForDb(db, dbId));
  }
  return [...new Set([...direct, ...dbRows])];
};

const collectSubtreeGraph = (
  db: DatabaseSync,
  rootPage: PageRecord,
  cleanCtx: CleanExportContext | null,
): { pages: PageRecord[]; childrenById: Map<string, string[]> } => {
  const excludedIds = computeExcludedPageIds(db);
  const visited = new Set<string>([rootPage.id]);
  const pages: PageRecord[] = [rootPage];
  const childrenById = new Map<string, string[]>();
  let cursor = 0;
  while (cursor < pages.length) {
    const current = pages[cursor];
    cursor += 1;
    if (!current) continue;
    const childList: string[] = [];
    for (const candidateId of listSubtreeChildCandidates(db, current, cleanCtx)) {
      if (visited.has(candidateId) || excludedIds.has(candidateId)) continue;
      const childPage = getPageRecord(db, candidateId);
      if (!childPage) continue;
      if (cleanCtx && isPageBlockedInCleanMode(db, childPage, cleanCtx)) continue;
      visited.add(candidateId);
      childList.push(candidateId);
      pages.push(childPage);
    }
    childrenById.set(current.id, childList);
  }
  return { pages, childrenById };
};

const collectFullVaultGraph = (
  db: DatabaseSync,
  cleanCtx: CleanExportContext | null,
): { pages: PageRecord[]; rootIds: string[]; childrenById: Map<string, string[]> } => {
  const excludedIds = computeExcludedPageIds(db);
  const all = listPageRecords(db, true).filter(
    (p) => !excludedIds.has(p.id) && (!cleanCtx || !isPageBlockedInCleanMode(db, p, cleanCtx)),
  );
  const byId = new Map(all.map((p) => [p.id, p]));
  const childrenById = new Map<string, string[]>();
  const rootIds: string[] = [];
  for (const page of all) {
    const parentId = page.parentId && byId.has(page.parentId) ? page.parentId : null;
    if (!parentId) {
      rootIds.push(page.id);
      continue;
    }
    const list = childrenById.get(parentId) ?? [];
    list.push(page.id);
    childrenById.set(parentId, list);
  }
  return { pages: all, rootIds, childrenById };
};

export const allocateSubpageRelPaths = (
  pages: readonly PageRecord[],
  rootId: string | null,
  titleById: ReadonlyMap<string, string>,
): Map<string, string> => {
  const relById = new Map<string, string>();
  const usedNames = new Set<string>();
  for (const page of pages) {
    if (rootId && page.id === rootId) {
      relById.set(page.id, 'index.html');
      continue;
    }
    const title = titleById.get(page.id) ?? page.title;
    const base = buildExportFileName(title, page.id);
    const stem = base.replace(/\.html$/i, '');
    let candidate = base;
    let seq = 2;
    while (usedNames.has(candidate.toLowerCase())) {
      candidate = `${stem}-${seq}.html`;
      seq += 1;
    }
    usedNames.add(candidate.toLowerCase());
    relById.set(page.id, `pages/${candidate}`);
  }
  return relById;
};

export const toRelativeOfflineHref = (fromRelFile: string, toRelFile: string): string => {
  const fromDir = path.posix.dirname(fromRelFile);
  const rel = path.posix.relative(fromDir, toRelFile);
  return rel.startsWith('.') ? rel : `./${rel}`;
};

export const buildTocTree = (
  ids: readonly string[],
  pageById: ReadonlyMap<string, PageRecord>,
  titleById: ReadonlyMap<string, string>,
  childrenById: ReadonlyMap<string, string[]>,
): ExportTocNode[] =>
  ids
    .map((id) => {
      const p = pageById.get(id);
      if (!p) return null;
      const emojiIcon = p.icon && !isImageIconValue(p.icon) ? p.icon : null;
      return {
        id,
        title: titleById.get(id) ?? p.title,
        emojiIcon,
        children: buildTocTree(childrenById.get(id) ?? [], pageById, titleById, childrenById),
      };
    })
    .filter((node): node is ExportTocNode => node !== null);

export const createFolderAssetCopier = (outDir: string, mode: HtmlExportMode, paths: HtmlExportPaths) => {
  const assetsDir = path.join(outDir, 'assets');
  const copiedRelBySource = new Map<string, string>();
  const usedNames = new Set<string>();
  const stageFile = (sourceFile: string, preferredStem: string, fallbackExt: string): string | null => {
    if (!fs.existsSync(sourceFile)) return null;
    const existing = copiedRelBySource.get(sourceFile);
    if (existing) return existing;
    fs.mkdirSync(assetsDir, { recursive: true });
    const ext = (fallbackExt || path.extname(sourceFile)).toLowerCase();
    const safeStem = preferredStem.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'asset';
    let name = `${safeStem}${ext}`;
    let seq = 2;
    while (usedNames.has(name.toLowerCase())) {
      name = `${safeStem}-${seq}${ext}`;
      seq += 1;
    }
    usedNames.add(name.toLowerCase());
    fs.copyFileSync(sourceFile, path.join(assetsDir, name));
    const rel = `assets/${name}`;
    copiedRelBySource.set(sourceFile, rel);
    return rel;
  };
  return {
    count: () => copiedRelBySource.size,
    writtenRelPaths: () => [...copiedRelBySource.values()],
    resolveAsset: (
      fromRelFile: string,
      asset: AssetRecord,
      sanitizedFileName?: string,
    ): CleanHtmlAssetReplacement | null => {
      const srcFile = resolveLocalAssetFile(asset, mode, paths);
      if (!srcFile) return null;
      const rel = stageFile(srcFile, asset.sha256 ?? asset.id, asset.ext ?? path.extname(srcFile));
      return rel
        ? { src: toRelativeOfflineHref(fromRelFile, rel), fileName: sanitizedFileName ?? asset.originalName }
        : null;
    },
    resolveMedia: (fromRelFile: string, page: PageRecord, kind: PageMediaKind): string | null => {
      const srcFile = resolveCachedPageMediaFile(page, kind, mode, paths);
      if (!srcFile) return null;
      const stem = `${kind}-${path.basename(srcFile, path.extname(srcFile))}`;
      const rel = stageFile(srcFile, stem, path.extname(srcFile));
      return rel ? toRelativeOfflineHref(fromRelFile, rel) : null;
    },
  };
};

export const resolveFolderExportGraph = (
  db: DatabaseSync,
  cleanCtx: CleanExportContext | null,
  rootPageId?: string,
): { pages: PageRecord[]; childrenById: Map<string, string[]>; rootIds: string[]; singleRootId: string | null } => {
  if (!rootPageId) {
    const full = collectFullVaultGraph(db, cleanCtx);
    return { ...full, singleRootId: null };
  }
  const rootPage = lookupPageByIdOrUrl(db, rootPageId);
  if (!rootPage) throw new HtmlExportNotFoundError(rootPageId);
  if (cleanCtx && isPageBlockedInCleanMode(db, rootPage, cleanCtx)) throw new HtmlExportLockedError(rootPage.id);
  const sub = collectSubtreeGraph(db, rootPage, cleanCtx);
  return { pages: sub.pages, childrenById: sub.childrenById, rootIds: [rootPage.id], singleRootId: rootPage.id };
};

export const writeVaultOverviewIndex = (params: {
  outDir: string;
  language: Language;
  tocTree: readonly ExportTocNode[];
  rootIds: readonly string[];
  relById: ReadonlyMap<string, string>;
  titleById: ReadonlyMap<string, string>;
}): void => {
  const indexTitle = params.language === 'ru' ? 'Экспорт Notion Vault' : 'Notion Vault Export';
  const sidebarHtml = renderSidebarTocHtml(
    params.tocTree,
    '',
    (id) => toRelativeOfflineHref('index.html', params.relById.get(id) ?? 'index.html'),
    params.language,
  );
  const listItems = params.rootIds
    .map((id) => {
      const href = escapeHtmlText(toRelativeOfflineHref('index.html', params.relById.get(id) ?? 'index.html'));
      return `<li><a href="${href}">${escapeHtmlText(params.titleById.get(id) ?? id)}</a></li>`;
    })
    .join('');
  const indexHtml = renderFullHtmlDocument({
    language: params.language,
    title: indexTitle,
    stylesheetHref: './styles.css',
    sidebarHtml,
    bodyHtml: listItems ? `<ul>${listItems}</ul>` : '',
  });
  writeFileAtomic(path.join(params.outDir, 'index.html'), indexHtml);
};
