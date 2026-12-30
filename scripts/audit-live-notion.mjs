import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUPPORTED_VIEW_TYPES = new Set(['table', 'board', 'list', 'calendar', 'gallery']);
const BLOCKED_RE = /captcha|challenge|verify you are human|cloudflare|just a moment/i;
const LOGIN_RE = /sign in to see this page|log in to notion|continue with google/i;

const loadDist = (rel) => import(pathToFileURL(path.join(REPO_ROOT, 'dist', rel)).href);

const parseArgs = (argv) => {
  const opts = {
    uiUrl: 'http://127.0.0.1:4321',
    profile: null,
    outDir: path.join(os.tmpdir(), 'nvault-live-audit', new Date().toISOString().replaceAll(/[:.]/g, '-')),
    maxPerCategory: 2,
    skipNotionWeb: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--ui-url' && argv[i + 1]) opts.uiUrl = argv[++i];
    else if (a === '--profile' && argv[i + 1]) opts.profile = argv[++i];
    else if (a === '--out-dir' && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (a === '--max-per-category' && argv[i + 1]) opts.maxPerCategory = Math.max(1, Number(argv[++i]) || 2);
    else if (a === '--skip-notion-web') opts.skipNotionWeb = true;
  }
  return opts;
};

const loadRealVaultContext = async (requestedProfile) => {
  const loader = await loadDist('config/loader.js');
  const cfg = loader.loadConfig(requestedProfile ? { profile: requestedProfile } : {});
  const serverName = cfg.defaultServer ?? cfg.servers[0]?.name ?? 'main';
  const server = cfg.servers.find((item) => item.name === serverName) ?? cfg.servers[0];
  const creds = cfg.rawCredentials?.[serverName] ?? {};
  const db = new DatabaseSync(cfg.paths.vaultDbFile, { readOnly: true });
  db.exec('PRAGMA query_only = ON');
  return {
    profile: cfg.profileName,
    db,
    origin: server?.origin?.value || 'https://www.notion.so',
    tokenV2: creds.tokenV2 || '',
    cookie: creds.cookie || '',
  };
};

const computeVaultAggregates = (db) => {
  const dbs = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM database_views v WHERE v.database_id = d.id) THEN 1 ELSE 0 END)
                AS with_views
       FROM databases d`,
    )
    .get();
  const viewTypes = db
    .prepare('SELECT type, COUNT(*) AS cnt FROM database_views GROUP BY type ORDER BY cnt DESC')
    .all();
  const comm = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM page_discussions) AS discs,
              (SELECT COUNT(*) FROM page_discussions WHERE block_id IS NOT NULL AND block_id <> page_id) AS block_discs,
              (SELECT COUNT(*) FROM page_comments) AS comms,
              (SELECT COUNT(*) FROM page_comment_sync) AS synced_pages`,
    )
    .get();
  const total = Number(dbs?.total ?? 0);
  const withViews = Number(dbs?.with_views ?? 0);
  return {
    databasesTotal: total,
    databasesWithViews: withViews,
    databasesMissingViews: total - withViews,
    viewTypesBreakdown: Object.fromEntries(viewTypes.map((r) => [String(r.type), Number(r.cnt)])),
    discussionsTotal: Number(comm?.discs ?? 0),
    blockDiscussionsTotal: Number(comm?.block_discs ?? 0),
    commentsTotal: Number(comm?.comms ?? 0),
    pagesCommentSynced: Number(comm?.synced_pages ?? 0),
  };
};

const pickSamples = (db, maxPerCat) => {
  const multiViewDbs = db
    .prepare(
      `SELECT d.id, d.page_id, d.block_id, COUNT(DISTINCT v.type) AS type_cnt, COUNT(v.view_id) AS view_cnt
       FROM databases d
       JOIN database_views v ON v.database_id = d.id
       JOIN pages p ON p.id = d.page_id
       WHERE p.sync_status = 'synced' AND d.block_id IS NOT NULL AND d.block_id <> ''
       GROUP BY d.id
       HAVING COUNT(v.view_id) >= 2
       ORDER BY type_cnt DESC, view_cnt DESC
       LIMIT ?`,
    )
    .all(maxPerCat);
  const boardDbs = db
    .prepare(
      `SELECT d.id, d.page_id, d.block_id
       FROM databases d
       JOIN database_views v ON v.database_id = d.id AND v.type = 'board'
       JOIN pages p ON p.id = d.page_id
       WHERE p.sync_status = 'synced' AND d.block_id IS NOT NULL AND d.block_id <> ''
       GROUP BY d.id
       ORDER BY (SELECT COUNT(*) FROM database_rows r WHERE r.database_id = d.id) DESC
       LIMIT ?`,
    )
    .all(maxPerCat);
  const unsupportedViewDbs = db
    .prepare(
      `SELECT d.id, d.page_id, d.block_id, v.type AS unsup_type
       FROM databases d
       JOIN database_views v ON v.database_id = d.id
       JOIN pages p ON p.id = d.page_id
       WHERE p.sync_status = 'synced' AND d.block_id IS NOT NULL AND d.block_id <> ''
         AND v.type NOT IN ('table', 'board', 'list', 'calendar', 'gallery')
       GROUP BY d.id
       LIMIT ?`,
    )
    .all(maxPerCat);
  const rowCards = db
    .prepare(
      `SELECT p.id, p.database_id
       FROM pages p
       JOIN database_rows r ON r.page_id = p.id
       WHERE p.is_database_row = 1 AND p.sync_status = 'synced'
       ORDER BY (SELECT COUNT(*) FROM page_discussions d WHERE d.page_id = p.id) DESC,
                COALESCE(p.remote_edited_at, '') DESC
       LIMIT ?`,
    )
    .all(maxPerCat);
  const blockCommentPages = db
    .prepare(
      `SELECT d.page_id AS id, COUNT(*) AS block_disc_cnt
       FROM page_discussions d
       JOIN pages p ON p.id = d.page_id
       JOIN page_bodies b ON b.page_id = p.id
       WHERE p.sync_status = 'synced' AND d.block_id IS NOT NULL AND d.block_id <> d.page_id
         AND b.remote_block_map IS NOT NULL AND b.remote_block_map <> '[]'
       GROUP BY d.page_id
       ORDER BY block_disc_cnt DESC
       LIMIT ?`,
    )
    .all(maxPerCat);
  return { multiViewDbs, boardDbs, unsupportedViewDbs, rowCards, blockCommentPages };
};

const loadLivePageMap = async (mods, client, pageId, opts) => {
  const map = { block: {}, collection: {}, collection_view: {}, users: new Map() };
  let cursor = { stack: [] };
  for (let chunk = 0; chunk < 40; chunk += 1) {
    const { data } = await client.postSchema(
      'loadPageChunk',
      { pageId, limit: 100, chunkNumber: chunk, cursor, verticalColumns: false },
      mods.schemas.PageChunkResponseSchema,
      opts,
    );
    mods.records.mergeRecordMap(map, data.recordMap);
    cursor = data.cursor?.stack ? { stack: data.cursor.stack } : { stack: [] };
    if (!Array.isArray(cursor.stack) || cursor.stack.length === 0) break;
  }
  const root = map.block[pageId];
  if (root) await mods.workspaceNav.ensureAllCollectionsLoaded(root, map, client, opts);
  return map;
};

const fetchLiveDbViews = async (mods, client, hostPageId, blockId, dbId) => {
  const map = await loadLivePageMap(mods, client, hostPageId, {});
  const block = map.block[blockId] ?? map.block[hostPageId];
  if (!block) return { views: [], hasSchema: false };
  const colId = mods.records.resolveCollectionIdFromMap(block, map) ?? dbId;
  const col = map.collection[colId];
  const schema = col?.schema ? mods.blockMedia.buildCollectionSchema(col.schema) : {};
  return {
    views: mods.collectionViews.parseCollectionViewsForBlock(block, map, schema),
    hasSchema: Object.keys(schema).length > 0,
  };
};

const isInRelativeOrder = (subset, fullOrder) => {
  const rank = new Map(fullOrder.map((id, i) => [id, i]));
  let prev = -1;
  for (const id of subset) {
    const cur = rank.get(id);
    if (cur === undefined || cur < prev) return false;
    prev = cur;
  }
  return true;
};

const auditSidebar = async (page, uiUrl, mods, client) => {
  const nav = await mods.workspaceNav.fetchSessionWorkspaceNav(client);
  const treeRes = await fetch(`${uiUrl}/api/tree`);
  if (!treeRes.ok) return { name: 'sidebar', ok: false, detail: `tree HTTP ${treeRes.status}` };
  const tree = await treeRes.json();
  const treeIds = new Set(tree.pages.map((p) => p.id));
  await page.goto(uiUrl, { waitUntil: 'networkidle' });
  await page.locator('#page-tree').waitFor({ state: 'visible' });
  const scopesCount = await page.locator('#page-tree [data-tree-group="scopes"]').count();
  const syncedFav = nav.favoriteIds.filter((id) => treeIds.has(id));
  const localFav = (tree.workspaceNav?.favoriteIds ?? []).filter((id) => treeIds.has(id));
  const syncedShared = nav.sharedRootIds.filter((id) => treeIds.has(id));
  const localShared = (tree.workspaceNav?.sharedRootIds ?? []).filter((id) => treeIds.has(id));
  const favOk = isInRelativeOrder(
    syncedFav.filter((id) => localFav.includes(id)),
    localFav,
  );
  const sharedOk = isInRelativeOrder(
    syncedShared.filter((id) => localShared.includes(id)),
    localShared,
  );
  const ok = scopesCount === 0 && favOk && sharedOk;
  return { name: 'sidebar', ok, detail: { scopesCount, favCount: syncedFav.length, sharedCount: syncedShared.length } };
};

const inspectActiveViewDom = async (page, view, hasSchema) => {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
  if (overflow) return `view ${view.id} (${view.type}) caused horizontal page overflow`;
  if (!SUPPORTED_VIEW_TYPES.has(view.type)) {
    const notice = page.locator(`[data-unsupported-view-type="${view.type}"]`);
    const visible = await notice.isVisible();
    const unexpandedTables = await notice.locator('table').count();
    return visible && unexpandedTables === 0
      ? null
      : `unsupported view ${view.type} notice=${visible} tables=${unexpandedTables}`;
  }
  if (view.type === 'board') {
    const cols = await page.locator('.nv-db-embed [data-board-column]').count();
    const empty = await page
      .locator('.nv-db-embed')
      .getByText(/нет|No rows|not synced/i)
      .count();
    if (cols === 0 && empty === 0) return `board view ${view.id} rendered 0 columns and no empty notice`;
    return null;
  }
  if (view.type === 'table' && hasSchema) {
    const ths = await page.locator('.nv-db-embed thead th').count();
    return ths > 0 ? null : `table view ${view.id} rendered 0 header columns`;
  }
  return null;
};

const checkRowCommentsParity = async (page, embed, mods, client, view) => {
  const attr =
    view.type === 'board' ? 'data-board-card-page-id' : view.type === 'table' ? 'data-table-row-page-id' : null;
  if (!attr) return { issues: [], checked: 0, liveCommented: 0 };
  const rowIds = await embed
    .locator(`[${attr}]`)
    .evaluateAll(
      (els, attrName) => [...new Set(els.map((e) => e.getAttribute(attrName) ?? '').filter(Boolean))].slice(0, 100),
      attr,
    );
  if (rowIds.length === 0) return { issues: [], checked: 0, liveCommented: 0 };
  const { data } = await client.postSchema(
    'syncRecordValuesMain',
    { requests: rowIds.map((id) => ({ table: 'block', id, version: -1 })) },
    mods.schemas.RecordMapResponseSchema,
    {},
  );
  const blocks = data.recordMap?.block ?? {};
  const issues = [];
  let liveCommented = 0;
  for (const id of rowIds) {
    const raw = mods.records.unwrapRecord(blocks[id]);
    const discList = raw && typeof raw === 'object' && Array.isArray(raw.discussions) ? raw.discussions : [];
    if (discList.length === 0) continue;
    liveCommented += 1;
    const badges = await embed.locator(`[${attr}="${id}"] [data-row-comment-count]`).count();
    if (badges === 0) issues.push(`row ${id} in ${view.type} view has live discussions but no comment badge`);
  }
  return { issues, checked: rowIds.length, liveCommented };
};

const checkTableResizeAndExpand = async (embed, page) => {
  const issues = [];
  const handle = embed.locator('[data-col-resize-handle]').first();
  if ((await handle.count()) === 0) {
    return ['table view missing [data-col-resize-handle]'];
  }
  const hBox = await handle.boundingBox();
  const thBefore = await embed.locator('thead th').first().boundingBox();
  if (hBox && thBefore) {
    await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(hBox.x + 90, hBox.y + hBox.height / 2, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(150);
    const thAfter = await embed.locator('thead th').first().boundingBox();
    if (!thAfter || thAfter.width - thBefore.width < 20) {
      issues.push('dragging [data-col-resize-handle] did not widen column header');
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    if (overflow) issues.push('resizing table column caused horizontal page overflow');
    const resetBtn = embed.locator('[data-table-reset-widths="1"]');
    if ((await resetBtn.count()) > 0) await resetBtn.click();
  }
  const expandBtn = embed.locator('[data-db-expand-width="1"]');
  if ((await expandBtn.count()) > 0 && (await expandBtn.isVisible())) {
    const before = await embed.boundingBox();
    await expandBtn.click();
    await page.waitForTimeout(150);
    const after = await embed.boundingBox();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    if (!before || !after || after.width <= before.width + 20) {
      issues.push('[data-db-expand-width] did not widen embedded database container');
    }
    if (overflow) issues.push('expanding embedded database caused horizontal page overflow');
    await expandBtn.click();
  }
  return issues;
};

const auditDatabaseSample = async (page, uiUrl, outDir, mods, client, sample, label) => {
  const hostId = String(sample.page_id);
  const blockId = String(sample.block_id);
  const dbId = String(sample.id);
  const { views: liveViews, hasSchema } = await fetchLiveDbViews(mods, client, hostId, blockId, dbId);
  if (liveViews.length === 0) {
    return { name: label, ok: false, detail: 'live Notion returned 0 views' };
  }
  await page.goto(`${uiUrl}/page/${encodeURIComponent(hostId)}`, { waitUntil: 'networkidle' });
  const embed = page.locator(`.nv-db-embed[data-db-id="${dbId}"]`).first();
  await embed.waitFor({ state: 'visible', timeout: 15_000 });
  const tabs = embed.locator('[role="tab"]');
  await tabs.first().waitFor({ state: 'visible', timeout: 10_000 });
  const localTabs = await tabs.evaluateAll((els) =>
    els.map((el) => ({
      id: el.getAttribute('data-view-id') ?? '',
      type: el.getAttribute('data-view-type') ?? '',
      label: (el.textContent ?? '').trim(),
    })),
  );
  const liveSig = liveViews.map((v) => `${v.id}:${v.type}`);
  const localSig = localTabs.map((t) => `${t.id}:${t.type}`);
  const issues = [];
  let rowCommentsChecked = 0;
  let liveCommentedRows = 0;
  let tableControlsChecked = false;
  if (liveSig.join('|') !== localSig.join('|')) {
    issues.push(`view mismatch live=[${liveSig.join(',')}] local=[${localSig.join(',')}]`);
  }
  for (let i = 0; i < Math.min(liveViews.length, localTabs.length); i += 1) {
    await tabs.nth(i).click();
    await page.waitForTimeout(200);
    const problem = await inspectActiveViewDom(page, liveViews[i], hasSchema);
    if (problem) issues.push(problem);
    if (liveViews[i].type === 'board' || liveViews[i].type === 'table') {
      const parity = await checkRowCommentsParity(page, embed, mods, client, liveViews[i]);
      rowCommentsChecked += parity.checked;
      liveCommentedRows += parity.liveCommented;
      issues.push(...parity.issues);
    }
    if (liveViews[i].type === 'table' && !tableControlsChecked && hasSchema) {
      tableControlsChecked = true;
      issues.push(...(await checkTableResizeAndExpand(embed, page)));
    }
  }
  await tabs.first().click();
  await page.waitForTimeout(150);
  const screenshotPath = path.join(outDir, `${label}-local.png`);
  await page.screenshot({ path: screenshotPath });
  return {
    name: label,
    ok: issues.length === 0,
    liveViewCount: liveViews.length,
    liveSchemaAvailable: hasSchema,
    rowCommentsChecked,
    liveCommentedRows,
    tableControlsChecked,
    liveTabLabels: liveViews.map((v) => v.name || v.type),
    localTabLabels: localTabs.map((t) => t.label),
    pageId: hostId,
    issues,
    screenshotPath,
  };
};

const auditRowCardSample = async (page, uiUrl, outDir, mods, client, sample, label) => {
  const rowPageId = String(sample.id);
  const map = await loadLivePageMap(mods, client, rowPageId, {});
  const block = map.block[rowPageId];
  const liveTitle = mods.richText.extractPlainText(block?.properties?.title).trim();
  await page.goto(`${uiUrl}/page/${encodeURIComponent(rowPageId)}`, { waitUntil: 'networkidle' });
  await page.locator('#page-title').waitFor({ state: 'visible', timeout: 15_000 });
  const localTitle = (await page.locator('#page-title').innerText()).trim();
  const hasProps = await page.locator('#page-properties').isVisible();
  const screenshotPath = path.join(outDir, `${label}-local.png`);
  await page.screenshot({ path: screenshotPath });
  const issues = [];
  if (liveTitle && localTitle !== liveTitle) issues.push('title mismatch against live Notion block');
  if (!hasProps) issues.push('#page-properties panel missing on DB row card');
  return { name: label, ok: issues.length === 0, issues, screenshotPath };
};

const buildAnchorMapFromDom = async (page) =>
  page.evaluate(() => {
    const map = {};
    for (const el of document.querySelectorAll('#page-content .nv-block-wrap[data-block-id]')) {
      const anchor = el.getAttribute('data-block-id');
      if (!anchor) continue;
      map[anchor] = anchor;
      const nested = (el.getAttribute('data-nested-block-ids') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const nid of nested) map[nid] = anchor;
    }
    return map;
  });

const auditBlockCommentsSample = async (page, uiUrl, outDir, mods, client, sample, label) => {
  const pageId = String(sample.id);
  const map = await loadLivePageMap(mods, client, pageId, {});
  const reachable = mods.records.collectReachableBlocks(pageId, map);
  await mods.comments.hydratePageDiscussionsAndComments(reachable, map, client, new Map(), {});
  const liveDiscs = mods.comments.extractPageDiscussions(pageId, reachable, map, client.origin);
  await page.goto(`${uiUrl}/page/${encodeURIComponent(pageId)}`, { waitUntil: 'networkidle' });
  await page.locator('#page-content').waitFor({ state: 'visible', timeout: 15_000 });
  await page.waitForTimeout(300);
  const anchorMap = await buildAnchorMapFromDom(page);
  const issues = [];
  let anchoredChecked = 0;
  for (const disc of liveDiscs) {
    const isTop = !disc.context && (!disc.blockId || disc.blockId === pageId);
    if (isTop) {
      const inTop = await page.locator(`#page-discussions [data-discussion-id="${disc.id}"]`).count();
      if (inTop === 0) issues.push(`top discussion ${disc.id} missing from #page-discussions`);
      continue;
    }
    const anchor = disc.blockId ? anchorMap[disc.blockId] : undefined;
    if (anchor) {
      anchoredChecked += 1;
      const inBlock = await page.locator(`[data-block-id="${anchor}"] [data-discussion-id="${disc.id}"]`).count();
      const inFooter = await page.locator(`#page-comments [data-discussion-id="${disc.id}"]`).count();
      if (inBlock === 0) issues.push(`block discussion ${disc.id} not anchored inside block ${anchor}`);
      if (inFooter > 0) issues.push(`block discussion ${disc.id} leaked into #page-comments footer`);
    }
  }
  const screenshotPath = path.join(outDir, `${label}-local.png`);
  await page.screenshot({ path: screenshotPath, fullPage: true });
  return {
    name: label,
    ok: issues.length === 0,
    liveDiscussions: liveDiscs.length,
    anchoredChecked,
    pageId,
    issues,
    screenshotPath,
  };
};

const runNotionWebComparison = async (browser, ctx, outDir, dbChecks) => {
  const token = ctx.tokenV2 || ctx.cookie.match(/token_v2=([^;]+)/i)?.[1] || '';
  if (!token) return { status: 'skipped_no_token', comparisons: [] };
  const webCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const baseHost = new URL(ctx.origin).hostname.replace(/^www\./, '');
  await webCtx.addCookies([
    { name: 'token_v2', value: token, domain: `.${baseHost}`, path: '/', httpOnly: true, secure: true },
  ]);
  const page = await webCtx.newPage();
  const comparisons = [];
  let stopReason = null;
  try {
    for (const check of dbChecks) {
      if (!check.pageId || stopReason) break;
      const compactId = check.pageId.replaceAll('-', '');
      await page.goto(`${ctx.origin}/${compactId}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await page.waitForTimeout(6_000);
      const url = page.url();
      const bodyText = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 800));
      if (BLOCKED_RE.test(bodyText)) {
        stopReason = 'blocked';
        comparisons.push({ name: check.name, status: 'blocked' });
        break;
      }
      if (url.includes('/login') || LOGIN_RE.test(bodyText)) {
        stopReason = 'auth_required';
        comparisons.push({ name: check.name, status: 'auth_required' });
        break;
      }
      const notionShot = path.join(outDir, `${check.name}-notion.png`);
      await page.screenshot({ path: notionShot });
      const notionTabs = await page
        .locator('[role="tablist"] [role="tab"]')
        .evaluateAll((els) => els.map((e) => (e.textContent ?? '').trim()).filter(Boolean))
        .catch(() => []);
      comparisons.push({
        name: check.name,
        status: 'captured',
        notionShot,
        notionTabCount: notionTabs.length,
        localTabCount: check.localTabLabels?.length ?? 0,
      });
    }
  } finally {
    await webCtx.close();
  }
  return { status: stopReason ?? 'ok', comparisons };
};

const attachRuntimeGuards = (page) => {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });
  page.on('response', (res) => {
    if (res.status() >= 400) errors.push(`http ${res.status()}: ${res.url()}`);
  });
  return errors;
};

const main = async () => {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });
  const health = await fetch(`${opts.uiUrl}/api/health`).catch(() => null);
  if (!health || !health.ok) {
    process.stderr.write(`Local UI unavailable at ${opts.uiUrl}/api/health\n`);
    process.exitCode = 1;
    return;
  }
  const mods = {
    client: await loadDist('drivers/session/client.js'),
    workspaceNav: await loadDist('drivers/session/workspaceNav.js'),
    collectionViews: await loadDist('drivers/session/collectionViews.js'),
    comments: await loadDist('drivers/session/comments.js'),
    records: await loadDist('drivers/session/records.js'),
    schemas: await loadDist('drivers/session/schemas.js'),
    blockMedia: await loadDist('drivers/session/blockMedia.js'),
    richText: await loadDist('drivers/session/richText.js'),
    appBrowser: await loadDist('ui/appBrowser.js'),
  };
  const vaultCtx = await loadRealVaultContext(opts.profile);
  const client = new mods.client.SessionClient({
    origin: vaultCtx.origin,
    tokenV2: vaultCtx.tokenV2 || undefined,
    cookie: vaultCtx.cookie || undefined,
    rateLimitMs: 120,
    timeoutMs: 30_000,
  });
  const aggregates = computeVaultAggregates(vaultCtx.db);
  const samples = pickSamples(vaultCtx.db, opts.maxPerCategory);
  vaultCtx.db.close();
  const browser = await chromium.launch({ headless: true, executablePath: mods.appBrowser.findBrowserExecutable() });
  const checks = [];
  let notionWeb = { status: 'skipped', comparisons: [] };
  let runtimeErrors = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    runtimeErrors = attachRuntimeGuards(page);
    checks.push(await auditSidebar(page, opts.uiUrl, mods, client));
    const dbChecks = [];
    for (let i = 0; i < samples.multiViewDbs.length; i += 1) {
      dbChecks.push(
        await auditDatabaseSample(
          page,
          opts.uiUrl,
          opts.outDir,
          mods,
          client,
          samples.multiViewDbs[i],
          `multi-db-${i + 1}`,
        ),
      );
    }
    for (let i = 0; i < samples.boardDbs.length; i += 1) {
      dbChecks.push(
        await auditDatabaseSample(
          page,
          opts.uiUrl,
          opts.outDir,
          mods,
          client,
          samples.boardDbs[i],
          `board-db-${i + 1}`,
        ),
      );
    }
    for (let i = 0; i < samples.unsupportedViewDbs.length; i += 1) {
      dbChecks.push(
        await auditDatabaseSample(
          page,
          opts.uiUrl,
          opts.outDir,
          mods,
          client,
          samples.unsupportedViewDbs[i],
          `unsupported-db-${i + 1}`,
        ),
      );
    }
    checks.push(...dbChecks);
    for (let i = 0; i < samples.rowCards.length; i += 1) {
      checks.push(
        await auditRowCardSample(page, opts.uiUrl, opts.outDir, mods, client, samples.rowCards[i], `row-card-${i + 1}`),
      );
    }
    for (let i = 0; i < samples.blockCommentPages.length; i += 1) {
      checks.push(
        await auditBlockCommentsSample(
          page,
          opts.uiUrl,
          opts.outDir,
          mods,
          client,
          samples.blockCommentPages[i],
          `block-comments-${i + 1}`,
        ),
      );
    }
    await context.close();
    if (!opts.skipNotionWeb) notionWeb = await runNotionWebComparison(browser, vaultCtx, opts.outDir, dbChecks);
  } finally {
    await browser.close();
  }
  const aggOk = aggregates.databasesMissingViews === 0;
  const webMismatch = notionWeb.comparisons.some(
    (c) => c.status === 'captured' && c.notionTabCount > 0 && c.notionTabCount !== c.localTabCount,
  );
  const allOk = aggOk && runtimeErrors.length === 0 && !webMismatch && checks.every((c) => c.ok);
  const report = {
    ok: allOk,
    profile: vaultCtx.profile,
    outDir: opts.outDir,
    aggregates,
    runtimeErrors,
    checks,
    notionWeb,
  };
  fs.writeFileSync(path.join(opts.outDir, 'audit-report.json'), JSON.stringify(report, null, 2), 'utf8');
  process.stdout.write(
    JSON.stringify(
      {
        ok: allOk,
        outDir: opts.outDir,
        aggregates,
        checksSummary: checks.map((c) => ({ name: c.name, ok: c.ok, issues: c.issues?.length ?? 0 })),
        runtimeErrors: runtimeErrors.length,
        notionWebStatus: notionWeb.status,
      },
      null,
      2,
    ) + '\n',
  );
  if (!allOk) process.exitCode = 1;
};

try {
  await main();
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
