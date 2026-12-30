import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { PageMediaKind } from '../assets/pageMedia.js';
import { writeFileAtomic } from '../config/lock.js';
import type { Language } from '../i18n/index.js';
import {
  type CleanHtmlAssetReplacement,
  extractDatabaseMarkerIds,
  type RenderAssetInfo,
  renderPageMarkdown,
  type ResolvedCleanPageLink,
  stripDuplicateLeadingTitle,
  transformCleanExportHtmlFragment,
} from '../markdown/index.js';
import type { AgentReadView } from '../secrets/agentReadView.js';
import { isAssetEffectivelySecretDb } from '../secrets/policy.js';
import { buildDualLinks, normalizeNotionId } from '../storage/links.js';
import { readStr } from '../storage/rowParsers.js';
import { listPageAssets } from '../storage/vaultMeta.js';
import { getPageRecord } from '../storage/vaultPages.js';
import type { AssetRecord, PageRecord } from '../storage/vaultTypes.js';
import { getPageLayoutRecord } from '../storage/vaultViews.js';
import {
  isTargetRestrictedInCleanMode,
  isTargetTitleRestrictedInCleanMode,
  prepareDatabaseForHtml,
  prepareRowPropertiesForHtml,
} from './htmlCleanDb.js';
import {
  type CleanExportContext,
  cleanPageBodyMarkdownForHtml,
  cleanPageTitleForHtml,
  cleanTextForPageContext,
  type HtmlExportMode,
  isPageBlockedInCleanMode,
  loadCleanExportContext,
  MASK_BULLETS,
  sequencePageBlocksForExport,
  unwrapOriginalMarkdown,
} from './htmlCleanRedactor.js';
import {
  buildAsciiExportFileName,
  buildExportFileName,
  renderDatabaseStaticHtml,
  renderFullHtmlDocument,
  renderPropertiesTableHtml,
  renderSidebarTocHtml,
} from './htmlExportDocument.js';
import {
  allocateSubpageRelPaths,
  buildTocTree,
  createFolderAssetCopier,
  resolveFolderExportGraph,
  toRelativeOfflineHref,
  writeVaultOverviewIndex,
} from './htmlExportFolder.js';
import { hasExistingOwnedHtmlExport, reconcileHtmlExportManifest } from './htmlExportManifest.js';
import { buildExportStylesheet } from './htmlExportStyles.js';
import {
  HtmlExportLockedError,
  HtmlExportNotFoundError,
  type HtmlExportPaths,
  inferAssetMime,
  isImageIconValue,
  resolveCachedPageMediaFile,
  resolveLocalAssetFile,
} from './htmlExportShared.js';

export type { HtmlExportMode, HtmlExportPaths };
export { HtmlExportLockedError, HtmlExportNotFoundError };

const MAX_INLINE_ASSET_BYTES = 10 * 1024 * 1024;

export interface SinglePageHtmlOptions {
  pageId: string;
  mode: HtmlExportMode;
  language: Language;
}

export interface SinglePageHtmlResult {
  pageId: string;
  title: string;
  fileName: string;
  asciiFileName: string;
  html: string;
  assets: number;
}

export interface DiskHtmlExportOptions {
  outPath: string;
  mode: HtmlExportMode;
  language: Language;
  pageId?: string;
  includeSubpages?: boolean;
}

export interface DiskHtmlExportReport {
  format: 'html';
  mode: HtmlExportMode;
  includeSubpages: boolean;
  outPath: string;
  pages: number;
  assets: number;
}

const readInlineDataUri = (filePath: string, mime?: string | null): string | null => {
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size > MAX_INLINE_ASSET_BYTES) return null;
  const resolvedMime = inferAssetMime(mime, filePath);
  return `data:${resolvedMime};base64,${fs.readFileSync(filePath).toString('base64')}`;
};

const isWidePage = (db: DatabaseSync, page: PageRecord): boolean => {
  const layout = getPageLayoutRecord(db, page.id);
  if (layout?.isFullWidth || layout?.pageType === 'collection_view_page') return true;
  return /^:::database\s+\S+\s*$/.test(page.localMarkdown.trim());
};

const renderInlineCellMarkdown = (mdText: string, language: Language): string => {
  const html = renderPageMarkdown(mdText, { language }).html.trim();
  const singlePara = /^<p>([\s\S]*)<\/p>$/.exec(html);
  return singlePara?.[1] ?? html;
};

const toRenderAssetMap = (assets: readonly AssetRecord[]): Record<string, RenderAssetInfo> =>
  Object.fromEntries(
    assets.map((a) => [
      a.id,
      {
        id: a.id,
        originalName: a.originalName,
        mime: a.mime,
        isSecret: false,
        status: a.status,
        sizeBytes: a.sizeBytes,
      },
    ]),
  );

interface PageRenderEnvironment {
  db: DatabaseSync;
  paths: HtmlExportPaths;
  mode: HtmlExportMode;
  language: Language;
  cleanCtx: CleanExportContext | null;
  resolvePageLink: (rawPageId: string, hash: string) => ResolvedCleanPageLink;
  resolveAssetForPage: (asset: AssetRecord, sanitizedFileName?: string) => CleanHtmlAssetReplacement | null;
  resolveMediaForPage: (page: PageRecord, kind: PageMediaKind) => string | null;
}

const lookupPageByIdOrUrl = (db: DatabaseSync, rawId: string): PageRecord | undefined => {
  const direct = getPageRecord(db, rawId);
  if (direct) return direct;
  const norm = normalizeNotionId(rawId);
  return norm ? getPageRecord(db, norm) : undefined;
};

const buildDatabaseHtmlMap = (page: PageRecord, markdown: string, env: PageRenderEnvironment): Map<string, string> => {
  const map = new Map<string, string>();
  const inlineRender = (md: string) => renderInlineCellMarkdown(md, env.language);
  for (const dbId of extractDatabaseMarkerIds(markdown)) {
    const prepared = prepareDatabaseForHtml(env.db, dbId, page.id, env.mode, env.cleanCtx);
    if (prepared) map.set(dbId, renderDatabaseStaticHtml(prepared, inlineRender, env.language));
  }
  return map;
};

const partitionPageAssetsForExport = (
  page: PageRecord,
  env: PageRenderEnvironment,
): { omittedIds: Set<string>; usableAssets: AssetRecord[]; assetMapByLower: Map<string, AssetRecord> } => {
  const cleanCtx = env.mode === 'clean' ? env.cleanCtx : null;
  const omittedIds = new Set<string>();
  const usableAssets: AssetRecord[] = [];
  for (const asset of listPageAssets(env.db, page.id)) {
    if (cleanCtx && isAssetEffectivelySecretDb(env.db, asset, false)) {
      omittedIds.add(asset.id.toLowerCase());
      continue;
    }
    const originalName = cleanCtx
      ? cleanTextForPageContext(env.db, page, asset.originalName, cleanCtx)
      : asset.originalName;
    usableAssets.push({ ...asset, originalName });
  }
  const assetMapByLower = new Map(usableAssets.map((a) => [a.id.toLowerCase(), a]));
  return { omittedIds, usableAssets, assetMapByLower };
};

const resolveForeignAssetForExport = (
  exportingPage: PageRecord,
  rawId: string,
  env: PageRenderEnvironment,
): CleanHtmlAssetReplacement | null => {
  const cleanCtx = env.mode === 'clean' ? env.cleanCtx : null;
  const foreign = env.db.prepare('SELECT id, page_id FROM assets WHERE lower(id) = lower(?) LIMIT 1').get(rawId);
  if (!foreign) return null;
  const foreignPage = getPageRecord(env.db, readStr(foreign, 'page_id'));
  if (!foreignPage) return null;
  const found = listPageAssets(env.db, foreignPage.id).find((x) => x.id.toLowerCase() === rawId.toLowerCase());
  if (!found || (cleanCtx && isAssetEffectivelySecretDb(env.db, found))) return null;
  let cleanName = found.originalName;
  if (cleanCtx) {
    const ownerCleaned = cleanTextForPageContext(env.db, foreignPage, found.originalName, cleanCtx);
    cleanName =
      foreignPage.id === exportingPage.id
        ? ownerCleaned
        : cleanTextForPageContext(env.db, exportingPage, ownerCleaned, cleanCtx);
  }
  return env.resolveAssetForPage(found, cleanName);
};

const preparePageBodyMarkdown = (page: PageRecord, omittedIds: Set<string>, env: PageRenderEnvironment): string => {
  if (env.mode === 'clean' && env.cleanCtx) {
    const cleaned = cleanPageBodyMarkdownForHtml(env.db, page, env.cleanCtx);
    for (const secId of cleaned.secretAssetIds) omittedIds.add(secId.toLowerCase());
    return cleaned.markdown;
  }
  return unwrapOriginalMarkdown(
    stripDuplicateLeadingTitle(sequencePageBlocksForExport(env.db, page, false), page.title),
  );
};

const renderPreparedPageBody = (
  page: PageRecord,
  env: PageRenderEnvironment,
): {
  title: string;
  bodyHtml: string;
  propertiesHtml: string;
  coverSrc: string | null;
  emojiIcon: string | null;
  imageIconSrc: string | null;
} => {
  const cleanCtx = env.mode === 'clean' ? env.cleanCtx : null;
  const title = cleanCtx ? cleanPageTitleForHtml(env.db, page, cleanCtx) : page.title;
  const { omittedIds, usableAssets, assetMapByLower } = partitionPageAssetsForExport(page, env);
  const bodySource = preparePageBodyMarkdown(page, omittedIds, env);
  const resolveAsset = (rawId: string): CleanHtmlAssetReplacement | null => {
    const rec = assetMapByLower.get(rawId.toLowerCase());
    return rec ? env.resolveAssetForPage(rec, rec.originalName) : resolveForeignAssetForExport(page, rawId, env);
  };
  const rawRendered = renderPageMarkdown(bodySource, {
    pageTitle: title,
    currentPageId: page.id,
    language: env.language,
    assetsById: toRenderAssetMap(usableAssets),
  });
  const astOpts = {
    resolvePageLink: env.resolvePageLink,
    resolveAsset,
    isOmittedAsset: (rawId: string) => omittedIds.has(rawId.toLowerCase()),
    resolvePageIconSrc: (rawPageId: string) => {
      const target = lookupPageByIdOrUrl(env.db, rawPageId);
      return target ? env.resolveMediaForPage(target, 'icons') : null;
    },
    databaseHtmlById: buildDatabaseHtmlMap(page, bodySource, env),
  };
  const bodyHtml = transformCleanExportHtmlFragment(rawRendered.html, astOpts);
  const rawProps = prepareRowPropertiesForHtml(env.db, page, env.mode, env.cleanCtx);
  const rawPropsHtml = renderPropertiesTableHtml(rawProps, (md) => renderInlineCellMarkdown(md, env.language));
  const propertiesHtml = rawPropsHtml ? transformCleanExportHtmlFragment(rawPropsHtml, astOpts) : '';
  const emojiIcon = page.icon && !isImageIconValue(page.icon) ? page.icon : null;
  const imageIconSrc = emojiIcon ? null : env.resolveMediaForPage(page, 'icons');
  return {
    title,
    bodyHtml,
    propertiesHtml,
    coverSrc: env.resolveMediaForPage(page, 'covers'),
    emojiIcon,
    imageIconSrc,
  };
};

export function renderSinglePageHtml(
  db: DatabaseSync,
  paths: HtmlExportPaths,
  options: SinglePageHtmlOptions,
): SinglePageHtmlResult {
  const page = lookupPageByIdOrUrl(db, options.pageId);
  if (!page) throw new HtmlExportNotFoundError(options.pageId);
  const cleanCtx = options.mode === 'clean' ? loadCleanExportContext(db, options.language) : null;
  if (cleanCtx && isPageBlockedInCleanMode(db, page, cleanCtx)) {
    throw new HtmlExportLockedError(page.id);
  }
  let inlinedAssets = 0;
  const inlinedCache = new Map<string, CleanHtmlAssetReplacement | null>();
  const resolveAssetForPage = (asset: AssetRecord, sanitizedFileName?: string): CleanHtmlAssetReplacement | null => {
    const cached = inlinedCache.get(asset.id);
    if (cached !== undefined) {
      return cached && sanitizedFileName ? { ...cached, fileName: sanitizedFileName } : cached;
    }
    const localFile = resolveLocalAssetFile(asset, options.mode, paths);
    const dataUri = localFile ? readInlineDataUri(localFile, asset.mime) : null;
    const result = dataUri ? { src: dataUri, fileName: sanitizedFileName ?? asset.originalName } : null;
    if (result) inlinedAssets += 1;
    inlinedCache.set(asset.id, result);
    return result;
  };
  const resolvePageLink = (rawPageId: string, hash: string): ResolvedCleanPageLink => {
    const norm = normalizeNotionId(rawPageId) ?? rawPageId;
    if (cleanCtx && isTargetRestrictedInCleanMode(db, norm, cleanCtx)) {
      return { kind: 'plain', labelOverride: MASK_BULLETS };
    }
    const labelOverride = cleanCtx && isTargetTitleRestrictedInCleanMode(db, norm, cleanCtx) ? MASK_BULLETS : undefined;
    const notionUrl = buildDualLinks(norm, '127.0.0.1', 4321, page.origin).notionUrl;
    return { kind: 'href', href: `${notionUrl}${hash}`, external: true, ...(labelOverride ? { labelOverride } : {}) };
  };
  const resolveMediaForPage = (target: PageRecord, kind: PageMediaKind): string | null => {
    const cachedFile = resolveCachedPageMediaFile(target, kind, options.mode, paths);
    if (!cachedFile) return null;
    const uri = readInlineDataUri(cachedFile);
    if (uri && target.id === page.id) inlinedAssets += 1;
    return uri;
  };
  const prepared = renderPreparedPageBody(page, {
    db,
    paths,
    mode: options.mode,
    language: options.language,
    cleanCtx,
    resolvePageLink,
    resolveAssetForPage,
    resolveMediaForPage,
  });
  const html = renderFullHtmlDocument({
    language: options.language,
    title: prepared.title,
    inlineStyles: buildExportStylesheet(),
    coverSrc: prepared.coverSrc,
    emojiIcon: prepared.emojiIcon,
    imageIconSrc: prepared.imageIconSrc,
    propertiesHtml: prepared.propertiesHtml,
    bodyHtml: prepared.bodyHtml,
    isWide: isWidePage(db, page),
  });
  return {
    pageId: page.id,
    title: prepared.title,
    fileName: buildExportFileName(prepared.title, page.id),
    asciiFileName: buildAsciiExportFileName(prepared.title, page.id),
    html,
    assets: inlinedAssets,
  };
}

const buildFolderPageLinkResolver = (params: {
  db: DatabaseSync;
  cleanCtx: CleanExportContext | null;
  relById: ReadonlyMap<string, string>;
  currentRel: string;
  origin: string;
}) => {
  return (rawTargetId: string, hash: string): ResolvedCleanPageLink => {
    const norm = normalizeNotionId(rawTargetId) ?? rawTargetId;
    const labelOverride =
      params.cleanCtx && isTargetTitleRestrictedInCleanMode(params.db, norm, params.cleanCtx)
        ? MASK_BULLETS
        : undefined;
    const targetRel = params.relById.get(norm) ?? params.relById.get(rawTargetId);
    if (targetRel) {
      return {
        kind: 'href',
        href: `${toRelativeOfflineHref(params.currentRel, targetRel)}${hash}`,
        ...(labelOverride ? { labelOverride } : {}),
      };
    }
    if (params.cleanCtx && isTargetRestrictedInCleanMode(params.db, norm, params.cleanCtx)) {
      return { kind: 'plain', labelOverride: MASK_BULLETS };
    }
    const notionUrl = buildDualLinks(norm, '127.0.0.1', 4321, params.origin).notionUrl;
    return { kind: 'href', href: `${notionUrl}${hash}`, external: true, ...(labelOverride ? { labelOverride } : {}) };
  };
};

const writeFolderHtmlExport = (
  db: DatabaseSync,
  paths: HtmlExportPaths,
  options: { outDir: string; mode: HtmlExportMode; language: Language; rootPageId?: string },
): DiskHtmlExportReport => {
  const cleanCtx = options.mode === 'clean' ? loadCleanExportContext(db, options.language) : null;
  const { pages, childrenById, rootIds, singleRootId } = resolveFolderExportGraph(db, cleanCtx, options.rootPageId);
  const hadOwnedExport = hasExistingOwnedHtmlExport(options.outDir);
  fs.mkdirSync(options.outDir, { recursive: true });
  if (pages.some((p) => p.id !== singleRootId)) fs.mkdirSync(path.join(options.outDir, 'pages'), { recursive: true });
  writeFileAtomic(path.join(options.outDir, 'styles.css'), buildExportStylesheet());
  const titleById = new Map<string, string>(
    pages.map((p) => [p.id, cleanCtx ? cleanPageTitleForHtml(db, p, cleanCtx) : p.title]),
  );
  const pageById = new Map(pages.map((p) => [p.id, p]));
  const relById = allocateSubpageRelPaths(pages, singleRootId, titleById);
  const tocTree = buildTocTree(rootIds, pageById, titleById, childrenById);
  const assetCopier = createFolderAssetCopier(options.outDir, options.mode, paths);
  const writtenRelFiles = new Set<string>(['styles.css']);

  for (const page of pages) {
    const currentRel = relById.get(page.id) ?? 'index.html';
    writtenRelFiles.add(currentRel);
    const prepared = renderPreparedPageBody(page, {
      db,
      paths,
      mode: options.mode,
      language: options.language,
      cleanCtx,
      resolvePageLink: buildFolderPageLinkResolver({ db, cleanCtx, relById, currentRel, origin: page.origin }),
      resolveAssetForPage: (asset, sanitizedName) => assetCopier.resolveAsset(currentRel, asset, sanitizedName),
      resolveMediaForPage: (target, kind) => assetCopier.resolveMedia(currentRel, target, kind),
    });
    const sidebarHtml = renderSidebarTocHtml(
      tocTree,
      page.id,
      (id) => toRelativeOfflineHref(currentRel, relById.get(id) ?? 'index.html'),
      options.language,
    );
    const docHtml = renderFullHtmlDocument({
      language: options.language,
      title: prepared.title,
      stylesheetHref: toRelativeOfflineHref(currentRel, 'styles.css'),
      sidebarHtml,
      coverSrc: prepared.coverSrc,
      emojiIcon: prepared.emojiIcon,
      imageIconSrc: prepared.imageIconSrc,
      propertiesHtml: prepared.propertiesHtml,
      bodyHtml: prepared.bodyHtml,
      isWide: isWidePage(db, page),
    });
    writeFileAtomic(path.join(options.outDir, currentRel), docHtml);
  }

  if (!singleRootId) {
    writeVaultOverviewIndex({
      outDir: options.outDir,
      language: options.language,
      tocTree,
      rootIds,
      relById,
      titleById,
    });
    writtenRelFiles.add('index.html');
  }
  for (const assetRel of assetCopier.writtenRelPaths()) writtenRelFiles.add(assetRel);
  reconcileHtmlExportManifest(options.outDir, writtenRelFiles, hadOwnedExport);
  return {
    format: 'html',
    mode: options.mode,
    includeSubpages: true,
    outPath: options.outDir,
    pages: pages.length,
    assets: assetCopier.count(),
  };
};

export function exportHtmlToDisk(
  db: DatabaseSync,
  paths: HtmlExportPaths,
  options: DiskHtmlExportOptions,
): DiskHtmlExportReport {
  const resolvedOut = path.resolve(options.outPath);
  if (options.pageId && !options.includeSubpages) {
    const rendered = renderSinglePageHtml(db, paths, {
      pageId: options.pageId,
      mode: options.mode,
      language: options.language,
    });
    const isHtmlFile = /\.html?$/i.test(resolvedOut);
    const hadOwnedExport = !isHtmlFile && hasExistingOwnedHtmlExport(resolvedOut);
    const targetFile = isHtmlFile ? resolvedOut : path.join(resolvedOut, rendered.fileName);
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    writeFileAtomic(targetFile, rendered.html);
    if (!isHtmlFile) reconcileHtmlExportManifest(resolvedOut, new Set([rendered.fileName]), hadOwnedExport);
    return {
      format: 'html',
      mode: options.mode,
      includeSubpages: false,
      outPath: targetFile,
      pages: 1,
      assets: rendered.assets,
    };
  }
  return writeFolderHtmlExport(db, paths, {
    outDir: resolvedOut,
    mode: options.mode,
    language: options.language,
    rootPageId: options.pageId,
  });
}

export function exportCleanHtmlVault(
  view: AgentReadView,
  options: Omit<DiskHtmlExportOptions, 'mode'>,
): DiskHtmlExportReport {
  if (!view.isAvailable()) {
    throw new Error('Cannot export clean HTML: vault database is missing or unreadable.');
  }
  return view.runReadOnly((db, paths) => exportHtmlToDisk(db, paths, { ...options, mode: 'clean' }));
}
