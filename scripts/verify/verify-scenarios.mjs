import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';
import { VERIFY_IDS } from './mock-notion.mjs';
import { scenarioUiLayoutAndGeometry } from './verify-layout-audit.mjs';
import { scenarioBoardsCommentsOndemand, scenarioScale5000 } from './verify-scale-and-features.mjs';

const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

const writeJsonFile = (filePath, data) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
};

const runCli = (state, args) => {
  const res = spawnSync(process.execPath, [state.cliEntry, ...args], {
    env: { ...process.env, NOTION_VAULT_HOME: state.vaultHome },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { command: `nvault ${args.join(' ')}`, exitCode: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
};

const openDbReadOnly = (vaultDbFile) => {
  const db = new DatabaseSync(vaultDbFile, { readOnly: true });
  db.exec('PRAGMA query_only = ON;');
  return db;
};

const attachPageGuards = (page) => {
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('response', (res) => {
    if (res.status() >= 400) failedRequests.push(`${res.status()} ${res.url()}`);
  });
  return () => {
    assert(pageErrors.length === 0, `pageerror events: ${pageErrors.join(' | ')}`);
    assert(consoleErrors.length === 0, `console.error events: ${consoleErrors.join(' | ')}`);
    assert(failedRequests.length === 0, `HTTP >= 400 responses: ${failedRequests.join(' | ')}`);
  };
};

const measureEndpoint = async (url, samples = 5) => {
  const times = [];
  let bytes = 0;
  for (let i = 0; i < samples; i += 1) {
    const start = performance.now();
    const res = await fetch(url);
    assert(res.status === 200, `Expected 200 from ${url}, got ${res.status}`);
    const body = await res.text();
    times.push(Number((performance.now() - start).toFixed(2)));
    bytes = Buffer.byteLength(body, 'utf8');
  }
  const sorted = [...times].sort((a, b) => a - b);
  return {
    samplesMs: times,
    p50Ms: sorted[Math.floor(sorted.length / 2)],
    maxMs: sorted[sorted.length - 1],
    bytes,
  };
};

const scenarioEmbeddedDbRefresh = async (page, state) => {
  const dir = path.join(state.evidenceDir, 'embedded-db-page-refresh');
  fs.mkdirSync(dir, { recursive: true });
  await page.goto(`${state.uiUrl}/page/${VERIFY_IDS.componentsGuide}`);
  await page.locator('#page-title', { hasText: 'Components Guide' }).waitFor({ state: 'visible' });
  await page.locator('.nv-db-embed table').waitFor({ state: 'visible' });
  const beforeText = await page.locator('.nv-db-embed').innerText();
  const expectedUnsyncedHint = state.lang === 'ru' ? 'ещё не синхронизирована' : 'not synced yet';
  assert(
    beforeText.includes(expectedUnsyncedHint),
    `Expected unsynced hint (${expectedUnsyncedHint}) before refresh, got: ${beforeText}`,
  );
  await page.screenshot({ path: path.join(dir, 'before-refresh.png'), fullPage: true });
  await page.locator('#sync-page-btn').click();
  await page.locator('.nv-db-embed table tbody td', { hasText: 'Header Bar' }).waitFor({ state: 'visible' });
  const afterText = await page.locator('.nv-db-embed').innerText();
  assert(afterText.includes('Privacy Hub'), 'Expected refreshed DB rows to appear without reloading the browser');
  await page.screenshot({ path: path.join(dir, 'after-refresh.png'), fullPage: true });
  const db = openDbReadOnly(state.vaultDbFile);
  const meta = db.prepare('SELECT synced_at FROM databases WHERE id = ?').get(VERIFY_IDS.componentsDbId);
  const rowCount = db
    .prepare('SELECT COUNT(*) AS c FROM database_rows WHERE database_id = ?')
    .get(VERIFY_IDS.componentsDbId);
  db.close();
  assert(Boolean(meta?.synced_at), 'Expected databases.synced_at to be populated after single-page refresh');
  assert(Number(rowCount?.c) === 5, `Expected 5 rows in Components List, got ${String(rowCount?.c ?? 0)}`);
  const proof = { beforeText, afterSyncedAt: meta.synced_at, rowCount: Number(rowCount.c) };
  writeJsonFile(path.join(dir, 'proof.json'), proof);
  return { scenario: 'embedded-db-page-refresh', ok: true, rowCount: proof.rowCount };
};

const waitForSyncComplete = async (uiUrl, prevRuns) => {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${uiUrl}/api/sync/status`);
    const body = await res.json();
    if (!body.progress.running && body.recentRuns.length > prevRuns) return body.recentRuns[0];
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for multi-scope sync to finish');
};

const scenarioMultiScopeLargeDbSync = async (page, state) => {
  const dir = path.join(state.evidenceDir, 'multi-scope-large-db-sync');
  fs.mkdirSync(dir, { recursive: true });
  const beforeStatus = await (await fetch(`${state.uiUrl}/api/sync/status`)).json();
  await page.goto(`${state.uiUrl}/`);
  await page.locator('#sync-all-btn').click();
  const latestRun = await waitForSyncComplete(state.uiUrl, beforeStatus.recentRuns.length);
  assert(latestRun.errorCount === 0, `Expected 0 sync errors, got ${latestRun.errorCount}`);
  const trace = await (await fetch(`${state.mockUrl}/__mock/trace`)).json();
  const fetchOrder = Array.isArray(trace.fetchOrder) ? trace.fetchOrder : trace.pageChunkOrder;
  const betaIdx = fetchOrder.indexOf(VERIFY_IDS.scopeBeta);
  const largeRowRe = /^00000000-0000-4000-8000-00000001[0-7]/;
  const allLargeRowFetches = fetchOrder.filter((id) => largeRowRe.test(id));
  const largeRowIds = [...new Set(allLargeRowFetches)];
  const firstLargeRowIdx = largeRowIds.length > 0 ? fetchOrder.indexOf(largeRowIds[0]) : -1;
  assert(betaIdx >= 0, 'Expected Scope Beta to be fetched during multi-scope sync');
  assert(
    largeRowIds.length > 0 && largeRowIds.length <= 50,
    `Expected smart huge-DB fresh card cap (1..50), got ${largeRowIds.length}`,
  );
  assert(
    allLargeRowFetches.length <= largeRowIds.length * 4,
    `Unexpected repeated large-row fetches: total=${allLargeRowFetches.length}, unique=${largeRowIds.length}`,
  );
  assert(
    betaIdx < firstLargeRowIdx,
    `Two-phase fairness violated: scopeBeta idx=${betaIdx}, firstLargeRow idx=${firstLargeRowIdx}`,
  );
  const db = openDbReadOnly(state.vaultDbFile);
  const largeCount = db
    .prepare('SELECT COUNT(*) AS c FROM database_rows WHERE database_id = ?')
    .get(VERIFY_IDS.largeDbId);
  const hostFts = db
    .prepare(
      'SELECT COUNT(*) AS c FROM agent_search_fts JOIN pages p ON p.doc_id = agent_search_fts.rowid ' +
        'WHERE agent_search_fts MATCH \'"unique-large-needle-token"\' AND p.id = ?',
    )
    .get(VERIFY_IDS.scopeAlpha);
  db.close();
  assert(
    Number(largeCount?.c) === state.largeDbRows,
    `Expected ${state.largeDbRows} rows, got ${String(largeCount?.c ?? 0)}`,
  );
  assert(Number(hostFts?.c) === 0, 'Expected oversized DB needle token to be excluded from host page FTS body');
  const cliTree = runCli(state, ['tree', '--json']);
  const cliDb = runCli(state, ['db', 'list', '--json']);
  assert(cliTree.exitCode === 0, `CLI tree failed: ${cliTree.stderr}`);
  assert(cliDb.exitCode === 0, `CLI db list failed: ${cliDb.stderr}`);
  await page.locator('#open-sync-map').click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(dir, 'multi-scope-sync.png'), fullPage: true });
  const proof = {
    latestRun,
    betaFetchIndex: betaIdx,
    firstLargeRowFetchIndex: firstLargeRowIdx,
    largeDbRowCount: Number(largeCount.c),
    hostFtsContainsNeedle: Number(hostFts.c) > 0,
    cliTreeExitCode: cliTree.exitCode,
    cliDbExitCode: cliDb.exitCode,
  };
  writeJsonFile(path.join(dir, 'sync-proof.json'), proof);
  return { scenario: 'multi-scope-large-db-sync', ok: true, ...proof };
};

const scenarioUiLaunchAndLatency = async (page, state) => {
  const dir = path.join(state.evidenceDir, 'ui-launch-and-latency');
  fs.mkdirSync(dir, { recursive: true });
  await page.goto(`${state.uiUrl}/`);
  await page.locator('#page-tree').waitFor({ state: 'visible' });
  await page.locator('#open-library').click();
  await page.locator('#library-view').waitFor({ state: 'visible' });
  await page.screenshot({ path: path.join(dir, 'ui-launch.png'), fullPage: true });
  const latency = {
    health: await measureEndpoint(`${state.uiUrl}/api/health`),
    state: await measureEndpoint(`${state.uiUrl}/api/state`),
    tree: await measureEndpoint(`${state.uiUrl}/api/tree`),
    largeDb: await measureEndpoint(`${state.uiUrl}/api/databases/${VERIFY_IDS.largeDbId}`),
  };
  assert(latency.health.p50Ms < 50, `/api/health p50 ${latency.health.p50Ms}ms exceeded 50ms`);
  assert(latency.state.p50Ms < 250, `/api/state p50 ${latency.state.p50Ms}ms exceeded 250ms`);
  assert(latency.tree.p50Ms < 250, `/api/tree p50 ${latency.tree.p50Ms}ms exceeded 250ms`);
  writeJsonFile(path.join(dir, 'latency.json'), latency);
  return {
    scenario: 'ui-launch-and-latency',
    ok: true,
    healthP50Ms: latency.health.p50Ms,
    stateP50Ms: latency.state.p50Ms,
    treeP50Ms: latency.tree.p50Ms,
    largeDbP50Ms: latency.largeDb.p50Ms,
  };
};

const scenarioPrivacyAndAiIsolation = async (page, state) => {
  const dir = path.join(state.evidenceDir, 'privacy-and-ai-isolation');
  fs.mkdirSync(dir, { recursive: true });
  const hideRes = await fetch(`${state.uiUrl}/api/users/${VERIFY_IDS.userAlice}/secret`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ isSecret: true }),
  });
  assert(hideRes.status === 200, `Failed to hide synthetic user: HTTP ${hideRes.status}`);
  await page.goto(`${state.uiUrl}/page/${VERIFY_IDS.componentsGuide}`);
  await page.locator('#page-title', { hasText: 'Components Guide' }).waitFor({ state: 'visible' });
  const aiBanner =
    state.lang === 'ru'
      ? 'Режим предпросмотра: точно так же эту страницу видит ИИ.'
      : 'Previewing exactly what AI sees on this page.';
  await page.locator('#ai-view-toggle').click();
  await page.locator('#ai-view-bar', { hasText: aiBanner }).waitFor({ state: 'visible' });
  await page.locator('#page-content', { hasText: 'PERSON_01' }).waitFor({ state: 'visible' });
  await page.locator('.nv-db-embed table tbody', { hasText: 'PERSON_01' }).waitFor({ state: 'visible' });
  await page.waitForFunction(
    () => !document.querySelector('.nv-db-embed table tbody')?.textContent?.includes('Alice Novak'),
  );
  const aiBody = await page.locator('#page-content').innerText();
  assert(aiBody.includes('PERSON_01'), 'Expected PERSON_01 in AI view body');
  assert(!aiBody.includes('Alice Novak'), 'Real synthetic name leaked in AI view body');
  await page.screenshot({ path: path.join(dir, 'ai-view.png'), fullPage: true });
  const cliGet = runCli(state, ['get', VERIFY_IDS.componentsGuide, '--json']);
  const cliSearch = runCli(state, ['search', 'PERSON_01', '--json']);
  assert(cliGet.exitCode === 0, `CLI get failed: ${cliGet.stderr}`);
  assert(cliSearch.exitCode === 0, `CLI search failed: ${cliSearch.stderr}`);
  assert(cliGet.stdout.includes('PERSON_01') && !cliGet.stdout.includes('Alice Novak'), 'CLI get leaked hidden user');
  assert(cliSearch.stdout.includes(VERIFY_IDS.componentsGuide), 'CLI search did not locate page by PERSON_01');
  const proof = {
    aiViewContainsPseudonym: aiBody.includes('PERSON_01'),
    aiViewLeakedName: aiBody.includes('Alice Novak'),
    cliGetExitCode: cliGet.exitCode,
    cliSearchExitCode: cliSearch.exitCode,
    cliGetLeakedName: cliGet.stdout.includes('Alice Novak'),
  };
  writeJsonFile(path.join(dir, 'privacy-proof.json'), proof);
  return { scenario: 'privacy-and-ai-isolation', ok: true, ...proof };
};

const scenarioWorkspaceViewsAndTree = async (page, state) => {
  const dir = path.join(state.evidenceDir, 'workspace-views-and-tree');
  fs.mkdirSync(dir, { recursive: true });
  await page.goto(`${state.uiUrl}/`);
  await page.locator('#open-library').click();
  await page.locator('#library-view').waitFor({ state: 'visible' });
  await page.waitForTimeout(300);
  const treeText = await page.locator('#page-tree').innerText();
  const libText = await page.locator('#library-view').innerText();
  assert(!treeText.includes('Card Checklist'), `Expected zero DB-card subpages in sidebar tree, got: ${treeText}`);
  assert(!libText.includes('Card Checklist'), `Expected zero DB-card subpages in Library Shared, got: ${libText}`);
  assert(
    !libText.includes('Unsynced Parent Orphan'),
    `Expected unsynced-parent orphan excluded from Library Shared, got: ${libText}`,
  );
  await page.screenshot({ path: path.join(dir, 'library-and-sidebar.png'), fullPage: false });
  await page.keyboard.press('Control+k');
  await page.locator('#search-modal [cmdk-input]').fill('Card Checklist');
  await page.locator('#search-modal [cmdk-item]', { hasText: 'Card Checklist' }).first().waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await page.goto(`${state.uiUrl}/page/${VERIFY_IDS.roadmapPage}?v=${VERIFY_IDS.roadmapTableViewId}`);
  await page.locator('.nv-db-embed table').waitFor({ state: 'visible' });
  await page.waitForTimeout(300);
  const articleWidth = await page.locator('article').evaluate((el) => Math.round(el.getBoundingClientRect().width));
  const tabsText = await page.locator('.nv-db-embed [role="tab"]').allInnerTexts();
  const rowCount = await page.locator('.nv-db-embed tbody tr').count();
  const headerTexts = await page.locator('.nv-db-embed thead th').allInnerTexts();
  assert(articleWidth >= 1050, `Expected full-width article (>=1050px at 1440px viewport), got ${articleWidth}px`);
  assert(
    JSON.stringify(tabsText.map((s) => s.trim())) === JSON.stringify(['Kanban Board', 'All Items']),
    `Expected exact Notion view tabs [Kanban Board, All Items], got ${JSON.stringify(tabsText)}`,
  );
  assert(rowCount === 52, `Expected all 52 roadmap rows visible without 25-row cutoff, got ${rowCount}`);
  assert(headerTexts.length === 7, `Expected 7 visible columns (notes hidden), got ${headerTexts.length}`);
  assert(!headerTexts.some((h) => h.includes('Internal Notes')), 'Expected hidden Internal Notes column omitted');
  await page.screenshot({ path: path.join(dir, 'fullpage-db-table.png'), fullPage: false });
  await page.locator('.nv-db-embed [role="tab"]', { hasText: 'Kanban Board' }).click();
  await page.waitForTimeout(200);
  assert(
    page.url().includes(`v=${VERIFY_IDS.roadmapBoardViewId}`),
    `Expected URL query updated to board view, got ${page.url()}`,
  );
  await page.screenshot({ path: path.join(dir, 'fullpage-db-board.png'), fullPage: false });
  const db = openDbReadOnly(state.vaultDbFile);
  const viewRows = db
    .prepare('SELECT view_id, name, type, position FROM database_views WHERE database_id = ? ORDER BY position')
    .all(VERIFY_IDS.roadmapDbId);
  const layoutRow = db
    .prepare('SELECT page_type, is_full_width FROM page_layouts WHERE page_id = ?')
    .get(VERIFY_IDS.roadmapPage);
  db.close();
  assert(viewRows.length === 2, `Expected 2 persisted database_views rows, got ${viewRows.length}`);
  assert(
    layoutRow?.page_type === 'collection_view_page' && Number(layoutRow?.is_full_width) === 1,
    `Expected collection_view_page full-width layout persisted, got ${JSON.stringify(layoutRow)}`,
  );
  const proof = {
    articleWidth,
    tabsText: tabsText.map((s) => s.trim()),
    rowCount,
    visibleColumnCount: headerTexts.length,
    treeDuplicates: 0,
    libDuplicates: 0,
    libHasOrphan: false,
    persistedViews: viewRows.length,
    layoutRow,
  };
  writeJsonFile(path.join(dir, 'proof.json'), proof);
  return { scenario: 'workspace-views-and-tree', ok: true, ...proof };
};

const scenarioPrivacyUxAndHighlighting = async (page, state) => {
  const dir = path.join(state.evidenceDir, 'privacy-ux-and-highlighting');
  fs.mkdirSync(dir, { recursive: true });
  await page.goto(`${state.uiUrl}/page/${VERIFY_IDS.configPage}`);
  await page.locator('#page-title', { hasText: 'Local Config Notes' }).waitFor({ state: 'visible' });
  await page.locator('.nv-code-block code.hljs').first().waitFor({ state: 'visible' });
  const codeLangs = await page.locator('.nv-code-lang').allInnerTexts();
  assert(
    codeLangs.some((l) => l.trim() === 'Plain Text'),
    `Expected Plain Text label preserved verbatim, got ${JSON.stringify(codeLangs)}`,
  );
  const propsTokens = await page
    .locator('.nv-code-block code.hljs')
    .first()
    .evaluate((el) => ({
      comments: el.querySelectorAll('.hljs-comment').length,
      attrs: el.querySelectorAll('.hljs-attr').length,
      strings: el.querySelectorAll('.hljs-string').length,
    }));
  assert(
    propsTokens.comments > 0 && propsTokens.attrs > 0 && propsTokens.strings > 0,
    `Expected properties syntax tokens on Java-tagged local.properties, got ${JSON.stringify(propsTokens)}`,
  );
  await page.locator('#findings-banner').waitFor({ state: 'visible' });
  const pendingText = await page.locator('#findings-banner').innerText();
  assert(
    pendingText.includes('demo_synthetic_token_9876543210abcdef'),
    `Expected unmasked secret value in pending banner, got: ${pendingText}`,
  );
  await page.locator('#findings-banner [data-finding-row] button').nth(1).click();
  await page.locator('#reviewed-findings').waitFor({ state: 'visible' });
  const reviewedText = await page.locator('#reviewed-findings').innerText();
  assert(
    reviewedText.includes('api_key=demo_synthetic_token_9876543210abcdef'),
    `Expected unmasked secret line in ReviewedFindingsBar, got: ${reviewedText}`,
  );
  await page.locator('#reviewed-findings [data-reviewed-row] button').first().click();
  await page
    .locator('#page-content .nv-locate-mark, #page-content .nv-locate-flash')
    .first()
    .waitFor({ state: 'visible' });
  await page.screenshot({ path: path.join(dir, 'config-highlight-and-unmasked-secret.png'), fullPage: false });
  await page.locator('#open-privacy').click();
  await page.locator('#privacy-view').waitFor({ state: 'visible' });
  const triggerBox = await page.locator('#privacy-findings-type').boundingBox();
  await page.locator('#privacy-findings-type').click();
  await page.locator('[role="listbox"]').waitFor({ state: 'visible' });
  const dropdownBox = await page.locator('[role="listbox"]').boundingBox();
  assert(
    Boolean(triggerBox && dropdownBox && dropdownBox.width >= triggerBox.width - 1),
    `Dropdown narrower than trigger: ${JSON.stringify({ triggerBox, dropdownBox })}`,
  );
  await page.screenshot({ path: path.join(dir, 'privacy-dropdown-open.png'), fullPage: false });
  await page.keyboard.press('Escape');
  await page.locator('#privacy-findings-status').click();
  await page.locator('[role="option"]').nth(1).click();
  await page.waitForTimeout(250);
  const confirmedTable = await page.locator('#privacy-findings-tab').innerText();
  assert(
    confirmedTable.includes('demo_synthetic_token_9876543210abcdef'),
    `Expected confirmed finding under Hidden filter, got: ${confirmedTable}`,
  );
  await page.locator('#privacy-view [role="tab"]').nth(4).click();
  await page.locator('#privacy-history-tab').waitFor({ state: 'visible' });
  await page.waitForTimeout(200);
  const historyText = await page.locator('#privacy-history-tab').innerText();
  assert(
    !historyText.includes('finding_confirm'),
    `Expected localized action label instead of raw finding_confirm, got: ${historyText}`,
  );
  await page.screenshot({ path: path.join(dir, 'privacy-history.png'), fullPage: false });
  await page.reload();
  await page.locator('#privacy-view').waitFor({ state: 'visible' });
  await page.locator('#privacy-history-tab').waitFor({ state: 'visible' });
  await page.locator('#privacy-history-tab tbody tr').first().locator('button').last().click();
  await page.waitForTimeout(250);
  const pendingAfterRevert = await (await fetch(`${state.uiUrl}/api/privacy/findings?status=pending`)).json();
  assert(
    pendingAfterRevert.items.some((i) => i.lineContext.includes('demo_synthetic_token_9876543210abcdef')),
    `Expected finding restored to pending after History revert, got: ${JSON.stringify(pendingAfterRevert)}`,
  );
  const proof = {
    codeLangs,
    propsTokens,
    triggerWidth: triggerBox?.width,
    dropdownWidth: dropdownBox?.width,
    revertedToPending: true,
  };
  writeJsonFile(path.join(dir, 'proof.json'), proof);
  return { scenario: 'privacy-ux-and-highlighting', ok: true, ...proof };
};

const SCENARIO_MAP = {
  'embedded-db-page-refresh': scenarioEmbeddedDbRefresh,
  'multi-scope-large-db-sync': scenarioMultiScopeLargeDbSync,
  'ui-launch-and-latency': scenarioUiLaunchAndLatency,
  'privacy-and-ai-isolation': scenarioPrivacyAndAiIsolation,
  'workspace-views-and-tree': scenarioWorkspaceViewsAndTree,
  'privacy-ux-and-highlighting': scenarioPrivacyUxAndHighlighting,
  'ui-layout-and-geometry': scenarioUiLayoutAndGeometry,
  'scale-and-pagination-5000': scenarioScale5000,
  'boards-comments-ondemand': scenarioBoardsCommentsOndemand,
};

const ALL_ORDER = [
  'embedded-db-page-refresh',
  'multi-scope-large-db-sync',
  'ui-launch-and-latency',
  'privacy-and-ai-isolation',
  'workspace-views-and-tree',
  'privacy-ux-and-highlighting',
  'ui-layout-and-geometry',
  'scale-and-pagination-5000',
  'boards-comments-ondemand',
];

export const driveScenarios = async (state, scenarioName, findBrowserExecutable) => {
  const names = scenarioName === 'all' ? ALL_ORDER : [scenarioName];
  for (const name of names) assert(Object.hasOwn(SCENARIO_MAP, name), `Unknown scenario: ${name}`);
  const executablePath = findBrowserExecutable();
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const results = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const assertClean = attachPageGuards(page);
    for (const name of names) results.push(await SCENARIO_MAP[name](page, state));
    assertClean();
    await context.close();
  } finally {
    await browser.close();
  }
  return results;
};
