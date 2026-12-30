import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pageMediaCacheDir, pageMediaCacheKey } from '../../src/assets/pageMedia.js';
import { parseArgs } from '../../src/cli/args.js';
import { EXIT_NOT_FOUND, EXIT_OK, EXIT_REDACTED, EXIT_USAGE } from '../../src/cli/io.js';
import { handleExport } from '../../src/cli/syncHandlers.js';
import { HTML_EXPORT_MANIFEST_FILE } from '../../src/export/htmlExportManifest.js';
import { prepareRowPropertiesForHtml } from '../../src/export/htmlCleanDb.js';
import { loadCleanExportContext } from '../../src/export/htmlCleanRedactor.js';
import {
  exportCleanHtmlVault,
  exportHtmlToDisk,
  HtmlExportLockedError,
  renderSinglePageHtml,
} from '../../src/export/htmlExporter.js';
import { AgentReadView } from '../../src/secrets/agentReadView.js';
import { detectExtraContacts } from '../../src/secrets/boundaries.js';
import { detectSecrets } from '../../src/secrets/detector.js';
import {
  makeSeedPage,
  makeTempHome,
  openTestVault,
  seedAssetFixture,
  TINY_PNG_BASE64,
} from '../helpers/seedFixtures.js';

const ROOT_ID = '00000000-0000-4000-8000-000000009101';
const CHILD_ID = '00000000-0000-4000-8000-000000009102';
const SIBLING_ID = '00000000-0000-4000-8000-000000009103';
const LOCKED_ID = '00000000-0000-4000-8000-000000009104';
const ROW_PAGE_ID = '00000000-0000-4000-8000-000000009105';
const DB_ID = '00000000-0000-4000-8000-000000009199';
const USER_A_ID = '00000000-0000-4000-8000-000000009201';
const USER_B_ID = '00000000-0000-4000-8000-000000009202';

const seedRichHtmlVault = () => {
  const home = makeTempHome('nv-html-export-');
  const { config, vault } = openTestVault();
  const now = '2026-12-28T10:00:00.000Z';
  fs.mkdirSync(config.paths.publicAssetsDir, { recursive: true });
  fs.mkdirSync(config.paths.privateAssetsDir, { recursive: true });
  const pngBytes = Buffer.from(TINY_PNG_BASE64, 'base64');
  fs.writeFileSync(path.join(config.paths.publicAssetsDir, 'pub-diagram.png'), pngBytes);
  fs.writeFileSync(path.join(config.paths.privateAssetsDir, 'sec-key.txt'), 'PRIVATE_PAYLOAD');

  vault.upsertUsers([
    { id: USER_A_ID, name: 'Alice Carter', email: 'alice@example.test', avatarUrl: null, updatedAt: now },
    { id: USER_B_ID, name: 'Boris Volkov', email: 'boris@example.test', avatarUrl: null, updatedAt: now },
  ]);
  vault.setUserSecret(USER_A_ID, true);
  vault.setPageUserOverride(ROOT_ID, USER_B_ID, 'hide');
  vault.ensureUserPseudonym(USER_B_ID);
  vault.addSecretPhrase(ROOT_ID, 'Project Hyperion');

  const blocks = [
    {
      blockId: 'b-intro',
      blockType: 'paragraph',
      markdown: [
        '# Architecture Overview',
        '',
        'Lead @Alice Carter and Boris Volkov manage Project Hyperion.',
        '',
        'Conn: `DATABASE_URL=postgres://svc:Sup3rS3cr3t99@db.internal:5432/app`',
        '',
        'Tokens: {{secret:INLINE_TOK_1}} and [secret]BRACKET_TOK_2[/secret].',
      ].join('\n'),
    },
    {
      blockId: 'b-hidden',
      blockType: 'paragraph',
      markdown: 'INTERNAL_ONLY_BLOCK_TEXT that must vanish seamlessly.',
    },
    {
      blockId: 'b-widgets',
      blockType: 'paragraph',
      markdown: [
        ':::secret',
        'FENCED_SECRET_BLOCK_CONTENT',
        ':::',
        '',
        ':::callout 💡|blue_background',
        'Important offline note with $E = mc^2$.',
        ':::',
        '',
        ':::toggle Implementation Details',
        '- [x] Completed step',
        '- [ ] Pending step',
        ':::',
        '',
        '```typescript',
        'const port: number = 4321;',
        '```',
        '',
        '![System Diagram](nvault-asset://asset-pub?align=center&width=360)',
        '',
        '[Private Key](nvault-asset://asset-sec)',
        '',
        'Links: [Child Spec](notion-page:' +
          CHILD_ID +
          '#details) and [Restricted Ops](notion-page:' +
          LOCKED_ID +
          ').',
        '',
        `:::database ${DB_ID}`,
      ].join('\n'),
    },
  ];
  const rootMd = blocks.map((b) => b.markdown).join('\n\n');
  vault.upsertPage(makeSeedPage({ id: ROOT_ID, title: 'Architecture Overview', icon: '🏗️', localMarkdown: rootMd }));
  vault.replacePageBlocks(ROOT_ID, blocks);
  vault.setBlockHidden(ROOT_ID, 'b-hidden', true);
  const hits = detectSecrets(rootMd);
  vault.replaceFindingsForPage(
    ROOT_ID,
    hits.map((h, idx) => ({
      id: `f-${idx}`,
      pageId: ROOT_ID,
      kind: h.kind,
      fingerprint: h.fingerprint,
      preview: h.preview,
      secretValue: h.match,
      startOffset: h.start,
      endOffset: h.end,
      createdAt: now,
    })),
  );

  seedAssetFixture(vault, {
    id: 'asset-pub',
    pageId: ROOT_ID,
    sourceUrl: 'https://example.test/diagram.png',
    originalName: 'diagram.png',
    mime: 'image/png',
    ext: '.png',
    sha256: 'a'.repeat(64),
    sizeBytes: pngBytes.byteLength,
    isSecret: false,
    status: 'saved',
    storageZone: 'public',
    fileName: 'pub-diagram.png',
    lastError: null,
    updatedAt: now,
  });
  seedAssetFixture(vault, {
    id: 'asset-sec',
    pageId: ROOT_ID,
    sourceUrl: 'https://example.test/sec.txt',
    originalName: 'sec-key.txt',
    mime: 'text/plain',
    ext: '.txt',
    sha256: 'b'.repeat(64),
    sizeBytes: 15,
    isSecret: true,
    status: 'saved',
    storageZone: 'private',
    fileName: 'sec-key.txt',
    lastError: null,
    updatedAt: now,
  });

  vault.upsertPage(
    makeSeedPage({
      id: CHILD_ID,
      parentId: ROOT_ID,
      title: 'Child Spec',
      localMarkdown: `# Child Spec\n\nBack to [Root](notion-page:${ROOT_ID}) or [Sibling](notion-page:${SIBLING_ID}).`,
    }),
  );
  vault.upsertPage(
    makeSeedPage({
      id: SIBLING_ID,
      parentId: ROOT_ID,
      title: 'Sibling Guide',
      localMarkdown: `# Sibling Guide\n\nSee [Child Spec](notion-page:${CHILD_ID}).`,
    }),
  );
  vault.upsertPage(
    makeSeedPage({
      id: LOCKED_ID,
      parentId: ROOT_ID,
      title: 'Restricted Ops',
      secretLock: 'page',
      localMarkdown: 'TOP_SECRET_LOCKED_PAGE_BODY',
    }),
  );
  vault.replacePageChildren(ROOT_ID, [CHILD_ID, SIBLING_ID, LOCKED_ID]);

  vault.upsertPage(
    makeSeedPage({
      id: ROW_PAGE_ID,
      parentId: ROOT_ID,
      title: 'API Gateway Card',
      isDatabaseRow: true,
      databaseId: DB_ID,
      localMarkdown: `# API Gateway Card\n\nParent [Overview](notion-page:${ROOT_ID}).`,
    }),
  );
  vault.refreshDatabaseSnapshot({
    id: DB_ID,
    pageId: ROOT_ID,
    title: 'Services Matrix',
    schema: {
      title: { name: 'Service', type: 'title' },
      status: { name: 'Status', type: 'status', options: [{ name: 'Active', color: 'green' }] },
      owner: { name: 'Owner', type: 'person' },
      apiKey: { name: 'Internal Key', type: 'rich_text' },
    },
    syncedAt: now,
    rows: [
      {
        id: 'row-1',
        databaseId: DB_ID,
        pageId: ROW_PAGE_ID,
        title: 'API Gateway Card',
        properties: {
          title: 'API Gateway Card',
          status: 'Active',
          owner: 'Alice Carter',
          apiKey: 'SECRET_COL_VAL_999',
        },
        remoteEditedAt: now,
        syncedAt: now,
      },
      {
        id: 'row-locked',
        databaseId: DB_ID,
        pageId: LOCKED_ID,
        title: 'Restricted Ops',
        properties: { title: 'Restricted Ops', status: 'Active', owner: 'Alice Carter', apiKey: 'LOCKED_KEY' },
        remoteEditedAt: now,
        syncedAt: now,
      },
    ],
  });
  vault.setDatabaseSecretColumns(DB_ID, ['apiKey']);
  vault.replaceDatabaseRowPeople(DB_ID, [{ rowId: 'row-1', personIds: { owner: [USER_A_ID] } }]);
  vault.replacePageDatabases(ROOT_ID, [DB_ID]);

  return { home, config, vault };
};

describe('clean HTML page and offline subtree exporter', () => {
  it('renders original standalone HTML with base64 images, widgets, and zero AI-wrapper chrome', () => {
    const { config, vault } = seedRichHtmlVault();
    const res = renderSinglePageHtml(vault.db, config.paths, {
      pageId: ROOT_ID,
      mode: 'original',
      language: 'en',
    });

    expect(res.fileName).toBe('architecture-overview-00009101.html');
    expect(res.html).toContain('<!doctype html>');
    expect(res.html).toContain('<h1 class="nv-export-title">Architecture Overview</h1>');
    expect(res.html).toContain(`data:image/png;base64,${TINY_PNG_BASE64}`);
    expect(res.html).toContain('INLINE_TOK_1');
    expect(res.html).toContain('BRACKET_TOK_2');
    expect(res.html).toContain('FENCED_SECRET_BLOCK_CONTENT');
    expect(res.html).toContain('INTERNAL_ONLY_BLOCK_TEXT');
    expect(res.html).toContain('SECRET_COL_VAL_999');
    expect(res.html).toContain('katex');
    expect(res.html).toContain('hljs');
    expect(res.html).toContain('nv-callout');
    expect(res.html).toContain('nv-toggle');
    expect(res.html).toContain('nv-export-checkbox is-checked');
    expect(res.html).toContain('https://www.notion.so/00000000000040008000000000009102#details');
    expect(res.html).not.toContain('nv-secret-');
    expect(res.html).not.toContain('is-ai-hidden');
    expect(res.html).not.toContain('nv-slot-');
    expect(res.html).not.toContain('nv-media-toolbar');
    expect(res.html).not.toContain('No AI');
    expect(res.html).not.toContain('[REDACTED:');
    expect(res.html).not.toContain('PERSON_');
  });

  it('masks inline secrets with 8 bullets, replaces people with Member N, and omits hidden items in clean mode', () => {
    const { config, vault } = seedRichHtmlVault();
    const res = renderSinglePageHtml(vault.db, config.paths, {
      pageId: ROOT_ID,
      mode: 'clean',
      language: 'en',
    });

    expect(res.html).toContain('postgres://svc:••••••••@db.internal:5432/app');
    expect(res.html).toContain('Lead Member 1 and Member 2 manage ••••••••.');
    expect(res.html).toContain('Tokens: •••••••• and ••••••••.');
    expect(res.html).not.toContain('Sup3rS3cr3t99');
    expect(res.html).not.toContain('INLINE_TOK_1');
    expect(res.html).not.toContain('BRACKET_TOK_2');
    expect(res.html).not.toContain('Project Hyperion');
    expect(res.html).not.toContain('Alice Carter');
    expect(res.html).not.toContain('Boris Volkov');
    expect(res.html).not.toContain('INTERNAL_ONLY_BLOCK_TEXT');
    expect(res.html).not.toContain('FENCED_SECRET_BLOCK_CONTENT');
    expect(res.html).not.toContain('Internal Key');
    expect(res.html).not.toContain('SECRET_COL_VAL_999');
    expect(res.html).not.toContain('sec-key.txt');
    expect(res.html).not.toContain('asset-sec');
    expect(res.html).toContain('<span class="nv-page-link-plain">••••••••</span>');
    expect(res.html).not.toContain('Restricted Ops');
    expect(res.html).not.toContain('00000000000040008000000000009104');
    expect(res.html).not.toContain('[SECRET PAGE]');
    expect(res.html).not.toContain('[REDACTED:');
    expect(res.html).not.toContain('PERSON_');
    expect(res.html).not.toContain('nv-secret-');
  });

  it('localizes hidden people as Участник N in Russian clean mode and omits secret row properties', () => {
    const { config, vault } = seedRichHtmlVault();
    const rootRu = renderSinglePageHtml(vault.db, config.paths, {
      pageId: ROOT_ID,
      mode: 'clean',
      language: 'ru',
    });
    expect(rootRu.html).toContain('Участник 1');
    expect(rootRu.html).toContain('Участник 2');
    expect(rootRu.html).not.toContain('PERSON_01');
    expect(rootRu.html).not.toContain('Member 1');

    const cardClean = renderSinglePageHtml(vault.db, config.paths, {
      pageId: ROW_PAGE_ID,
      mode: 'clean',
      language: 'ru',
    });
    expect(cardClean.html).toContain('nv-props-table');
    expect(cardClean.html).toContain('Active');
    expect(cardClean.html).toContain('Участник 1');
    expect(cardClean.html).not.toContain('Internal Key');
    expect(cardClean.html).not.toContain('SECRET_COL_VAL_999');
  });

  it('refuses locked root pages in clean mode while allowing personal original archive export', () => {
    const { config, vault } = seedRichHtmlVault();
    expect(() =>
      renderSinglePageHtml(vault.db, config.paths, {
        pageId: LOCKED_ID,
        mode: 'clean',
        language: 'en',
      }),
    ).toThrow(HtmlExportLockedError);

    const orig = renderSinglePageHtml(vault.db, config.paths, {
      pageId: LOCKED_ID,
      mode: 'original',
      language: 'en',
    });
    expect(orig.html).toContain('TOP_SECRET_LOCKED_PAGE_BODY');
  });

  it('exports linked offline subtree folder with parse5 relative links, assets, styles.css, and sidebar TOC', () => {
    const { home, config, vault } = seedRichHtmlVault();
    const outDir = path.join(home, 'offline-site');
    const report = exportHtmlToDisk(vault.db, config.paths, {
      outPath: outDir,
      mode: 'clean',
      language: 'en',
      pageId: ROOT_ID,
      includeSubpages: true,
    });

    expect(report.pages).toBe(4);
    expect(report.assets).toBe(1);
    expect(fs.existsSync(path.join(outDir, 'styles.css'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'index.html'))).toBe(true);

    const pageFiles = fs.readdirSync(path.join(outDir, 'pages')).sort();
    expect(pageFiles).toEqual([
      'api-gateway-card-00009105.html',
      'child-spec-00009102.html',
      'sibling-guide-00009103.html',
    ]);

    const rootHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    expect(rootHtml).toContain('href="./styles.css"');
    expect(rootHtml).toContain('class="nv-export-sidebar"');
    expect(rootHtml).toContain('href="./pages/child-spec-00009102.html#details"');
    expect(rootHtml).toContain('href="./pages/api-gateway-card-00009105.html"');
    expect(rootHtml).toContain('src="./assets/' + 'a'.repeat(64) + '.png"');
    expect(rootHtml).not.toContain('restricted-ops-00009104.html');

    const childHtml = fs.readFileSync(path.join(outDir, 'pages', 'child-spec-00009102.html'), 'utf8');
    expect(childHtml).toContain('href="../styles.css"');
    expect(childHtml).toContain('href="../index.html"');
    expect(childHtml).toContain('href="./sibling-guide-00009103.html"');
  });

  it('skips base64 inlining for local files larger than 10 MB without emitting broken localhost URLs', () => {
    const { config, vault } = seedRichHtmlVault();
    const hugeId = '00000000-0000-4000-8000-000000009300';
    const bigBuf = Buffer.alloc(10 * 1024 * 1024 + 64, 0x61);
    fs.writeFileSync(path.join(config.paths.publicAssetsDir, 'huge.bin'), bigBuf);
    vault.upsertPage(
      makeSeedPage({
        id: hugeId,
        title: 'Huge Asset Page',
        localMarkdown: '# Huge Asset Page\n\n[Huge Archive](nvault-asset://asset-huge)',
      }),
    );
    seedAssetFixture(vault, {
      id: 'asset-huge',
      pageId: hugeId,
      sourceUrl: 'https://example.test/huge.bin',
      originalName: 'huge.bin',
      mime: 'application/octet-stream',
      ext: '.bin',
      sha256: 'c'.repeat(64),
      sizeBytes: bigBuf.byteLength,
      isSecret: false,
      status: 'saved',
      storageZone: 'public',
      fileName: 'huge.bin',
      lastError: null,
      updatedAt: '2026-12-28T10:00:00.000Z',
    });

    const single = renderSinglePageHtml(vault.db, config.paths, {
      pageId: hugeId,
      mode: 'original',
      language: 'en',
    });
    expect(single.assets).toBe(0);
    expect(single.html).toContain('Huge Archive');
    expect(single.html).not.toContain('data:application/octet-stream;base64,');
    expect(single.html).not.toContain('/api/assets/');
  });

  it('supports CLI --format html via AgentReadView and preserves Markdown export compatibility', () => {
    const { home, config } = seedRichHtmlVault();
    const mdDir = path.join(home, 'md-out');
    const htmlFile = path.join(home, 'single-clean.html');
    const view = AgentReadView.open(config);
    const viaView = exportCleanHtmlVault(view, {
      outPath: htmlFile,
      language: 'en',
      pageId: ROOT_ID,
      includeSubpages: false,
    });
    view.close();
    expect(viaView.outPath).toBe(htmlFile);
    expect(fs.readFileSync(htmlFile, 'utf8')).toContain('Member 1');

    expect(handleExport(parseArgs(['export', '--out', mdDir, '--redacted']), config)).toBe(EXIT_OK);
    expect(fs.existsSync(path.join(mdDir, 'pages'))).toBe(true);

    const cliSubDir = path.join(home, 'cli-html-sub');
    expect(
      handleExport(
        parseArgs(['export', '--format', 'html', '--page', ROOT_ID, '--clean', '--subpages', '--out', cliSubDir]),
        config,
      ),
    ).toBe(EXIT_OK);
    expect(fs.existsSync(path.join(cliSubDir, 'index.html'))).toBe(true);

    expect(
      handleExport(
        parseArgs(['export', '--format', 'html', '--page', LOCKED_ID, '--clean', '--out', path.join(home, 'x.html')]),
        config,
      ),
    ).toBe(EXIT_REDACTED);
    expect(
      handleExport(
        parseArgs(['export', '--format', 'html', '--page', 'missing-page-id', '--out', path.join(home, 'm.html')]),
        config,
      ),
    ).toBe(EXIT_NOT_FOUND);
    expect(handleExport(parseArgs(['export', '--format', 'pdf', '--out', mdDir]), config)).toBe(EXIT_USAGE);
    expect(handleExport(parseArgs(['export', '--clean', '--out', mdDir]), config)).toBe(EXIT_USAGE);
  });

  it('never reads cached covers or icons from assets-private in clean HTML export', () => {
    const { home, config, vault } = seedRichHtmlVault();
    const coverUrl = 'https://images.example.test/private-cover.png';
    const pngBytes = Buffer.from(TINY_PNG_BASE64, 'base64');
    const key = pageMediaCacheKey(coverUrl, 'https://www.notion.so', CHILD_ID);
    const coverDir = pageMediaCacheDir(config.paths, 'covers');
    fs.mkdirSync(coverDir, { recursive: true });
    fs.writeFileSync(path.join(coverDir, `${key}.png`), pngBytes);
    vault.upsertPage(
      makeSeedPage({
        id: CHILD_ID,
        parentId: ROOT_ID,
        title: 'Child Spec',
        cover: coverUrl,
        localMarkdown: '# Child Spec\n\nBody text.',
      }),
    );

    const orig = renderSinglePageHtml(vault.db, config.paths, { pageId: CHILD_ID, mode: 'original', language: 'en' });
    expect(orig.assets).toBe(1);
    expect(orig.html).toContain(`data:image/png;base64,${TINY_PNG_BASE64}`);

    const cleanSingle = renderSinglePageHtml(vault.db, config.paths, {
      pageId: CHILD_ID,
      mode: 'clean',
      language: 'en',
    });
    expect(cleanSingle.assets).toBe(0);
    expect(cleanSingle.html).not.toContain(TINY_PNG_BASE64);

    const cliOut = path.join(home, 'clean-child-cli');
    const view = AgentReadView.open(config);
    const report = exportCleanHtmlVault(view, {
      outPath: cliOut,
      language: 'en',
      pageId: CHILD_ID,
      includeSubpages: true,
    });
    view.close();
    expect(report.assets).toBe(0);
    expect(fs.existsSync(path.join(cliOut, 'assets'))).toBe(false);
  });

  it('prunes stale locked HTML files and private assets when re-exporting clean folder over original folder', () => {
    const { home, config, vault } = seedRichHtmlVault();
    const outDir = path.join(home, 'reused-folder');
    const origReport = exportHtmlToDisk(vault.db, config.paths, {
      outPath: outDir,
      mode: 'original',
      language: 'en',
      pageId: ROOT_ID,
      includeSubpages: true,
    });
    expect(origReport.pages).toBe(5);
    expect(fs.existsSync(path.join(outDir, 'pages', 'restricted-ops-00009104.html'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'assets', `${'b'.repeat(64)}.txt`))).toBe(true);
    fs.rmSync(path.join(outDir, HTML_EXPORT_MANIFEST_FILE), { force: true });
    fs.writeFileSync(path.join(outDir, 'user-note.html'), '<!doctype html><html><body>Custom</body></html>');

    const cleanReport = exportHtmlToDisk(vault.db, config.paths, {
      outPath: outDir,
      mode: 'clean',
      language: 'en',
      pageId: ROOT_ID,
      includeSubpages: true,
    });
    expect(cleanReport.pages).toBe(4);
    expect(fs.existsSync(path.join(outDir, 'pages', 'restricted-ops-00009104.html'))).toBe(false);
    expect(fs.existsSync(path.join(outDir, 'assets', `${'b'.repeat(64)}.txt`))).toBe(false);
    expect(fs.existsSync(path.join(outDir, 'user-note.html'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, HTML_EXPORT_MANIFEST_FILE))).toBe(true);
  });

  it('applies pending contact findings and confirmed full_url boundaries before stripping leading heading', () => {
    const { config, vault, pid } = seedPendingContactHtmlVault();
    const clean = renderSinglePageHtml(vault.db, config.paths, { pageId: pid, mode: 'clean', language: 'en' });
    expect(clean.html).not.toContain('ops@corp.test');
    expect(clean.html).not.toContain('mailto:');
    expect(clean.html).not.toContain('db.corp.test');
    expect(clean.html).not.toContain('Sup3rPass99');
  });

  it('sanitizes attachment filenames, DB cells, unresolved hidden-block rows, and original DB wrappers', () => {
    const { config, vault, hostId } = seedEdgeCaseHtmlVault();
    const clean = renderSinglePageHtml(vault.db, config.paths, { pageId: hostId, mode: 'clean', language: 'en' });
    expect(clean.html).toContain('download="•••••••• Member 2.pdf"');
    expect(clean.html).not.toContain('Project Hyperion');
    expect(clean.html).not.toContain('Boris Volkov');
    expect(clean.html).not.toContain('Restricted Ops');
    expect(clean.html).not.toContain('sec-key.txt');
    expect(clean.html).not.toContain('Broken Hidden Page');
    expect(clean.html).not.toContain('00000000000040008000000000009501');

    const orig = renderSinglePageHtml(vault.db, config.paths, { pageId: hostId, mode: 'original', language: 'en' });
    expect(orig.html).toContain('CELL_SEC_1');
    expect(orig.html).toContain('Matrix DB_HDR');
    expect(orig.html).not.toContain('nv-secret-');

    const childClean = renderSinglePageHtml(vault.db, config.paths, {
      pageId: CHILD_ID,
      mode: 'clean',
      language: 'en',
    });
    expect(childClean.html).toContain('download="••••••••.png"');
    expect(childClean.html).not.toContain('ChildExclusiveSecret');
    expect(childClean.html).not.toContain('host-secret-key.pem');

    const ctx = loadCleanExportContext(vault.db, 'en');
    const rowPage = makeSeedPage({ id: ROW_PAGE_ID, title: 'Card', isDatabaseRow: true, databaseId: DB_ID });
    const t0 = performance.now();
    const batches = Array.from({ length: 100 }, () => prepareRowPropertiesForHtml(vault.db, rowPage, 'clean', ctx));
    expect(batches).toHaveLength(100);
    expect(performance.now() - t0).toBeLessThan(800);
  });
});

const seedPendingContactHtmlVault = () => {
  const { config, vault } = seedRichHtmlVault();
  const pid = '00000000-0000-4000-8000-000000009401';
  const ts = '2026-12-28T10:00:00.000Z';
  const md =
    '# Ops Contacts\n\nEmail [ops@corp.test](mailto:ops@corp.test) or postgres://svc:Sup3rPass99@db.corp.test:5432/app.';
  vault.upsertPage(makeSeedPage({ id: pid, title: 'Ops Contacts', localMarkdown: md }));
  const uriHit = detectSecrets(md)[0];
  const emailHits = detectExtraContacts(md);
  const uriFp = uriHit?.fingerprint ?? 'fp-uri';
  vault.upsertSecretRule({
    fingerprint: uriFp,
    kind: 'uri_credentials',
    preview: 'Sup...99',
    secretValue: 'Sup3rPass99',
    status: 'confirmed',
    createdAt: ts,
    updatedAt: ts,
  });
  vault.setFindingBoundary(uriFp, 'full_url');
  vault.replaceFindingsForPage(pid, [
    {
      id: 'f-uri',
      pageId: pid,
      kind: 'uri_credentials',
      fingerprint: uriFp,
      preview: 'Sup...99',
      secretValue: 'Sup3rPass99',
      startOffset: uriHit?.start ?? 0,
      endOffset: uriHit?.end ?? 0,
      createdAt: ts,
    },
    ...emailHits.map((h, i) => ({
      id: `f-mail-${i}`,
      pageId: pid,
      kind: 'contact_email',
      fingerprint: h.fingerprint,
      preview: h.preview,
      secretValue: h.match,
      startOffset: h.start,
      endOffset: h.end,
      createdAt: ts,
    })),
  ]);
  return { config, vault, pid };
};

const seedEdgeCaseHtmlVault = () => {
  const { config, vault } = seedRichHtmlVault();
  const blockedId = '00000000-0000-4000-8000-000000009501';
  const hostId = '00000000-0000-4000-8000-000000009502';
  const db2Id = '00000000-0000-4000-8000-000000009599';
  fs.writeFileSync(path.join(config.paths.publicAssetsDir, 'pub-doc.pdf'), 'PDF_DATA');
  vault.upsertPage(makeSeedPage({ id: blockedId, title: 'Broken Hidden Page', localMarkdown: 'Unmapped body' }));
  vault.setBlockHidden(blockedId, 'missing-block', true);
  vault.upsertPage(
    makeSeedPage({
      id: hostId,
      title: 'Audit Host',
      localMarkdown: [
        '# Audit Host',
        '',
        '[Download](nvault-asset://asset-named)',
        '',
        `See [Broken](notion-page:${blockedId}).`,
        '',
        `:::database ${db2Id}`,
      ].join('\n'),
    }),
  );
  vault.addSecretPhrase(hostId, 'Project Hyperion');
  vault.setPageUserOverride(hostId, USER_B_ID, 'hide');
  seedAssetFixture(vault, {
    id: 'asset-named',
    pageId: hostId,
    sourceUrl: 'https://example.test/report.pdf',
    originalName: 'Project Hyperion Boris Volkov.pdf',
    mime: 'application/pdf',
    ext: '.pdf',
    sha256: 'd'.repeat(64),
    sizeBytes: 8,
    isSecret: false,
    status: 'saved',
    storageZone: 'public',
    fileName: 'pub-doc.pdf',
    lastError: null,
    updatedAt: '2026-12-28T10:00:00.000Z',
  });
  vault.refreshDatabaseSnapshot({
    id: db2Id,
    pageId: hostId,
    title: 'Matrix {{secret:DB_HDR}}',
    schema: {
      title: { name: 'Name', type: 'title' },
      rel: { name: 'Related', type: 'relation' },
      files: { name: 'Files', type: 'files' },
      lead: { name: 'Lead', type: 'person' },
      notes: { name: 'Notes', type: 'rich_text' },
    },
    syncedAt: '2026-12-28T10:00:00.000Z',
    rows: [
      {
        id: 'r-open',
        databaseId: db2Id,
        pageId: CHILD_ID,
        title: 'Open Row',
        properties: {
          title: 'Open Row',
          rel: 'Restricted Ops',
          files: '[sec-key.txt](nvault-asset://asset-sec), host-secret-key.pem',
          lead: 'Boris Volkov',
          notes: 'Key {{secret:CELL_SEC_1}} and [Docs](https://example.test)',
        },
        remoteEditedAt: null,
        syncedAt: '2026-12-28T10:00:00.000Z',
      },
      {
        id: 'r-blocked',
        databaseId: db2Id,
        pageId: blockedId,
        title: 'Broken Hidden Page',
        properties: { title: 'Broken Hidden Page', rel: '', files: '', lead: '', notes: '' },
        remoteEditedAt: null,
        syncedAt: '2026-12-28T10:00:00.000Z',
      },
    ],
  });
  vault.replacePageDatabases(hostId, [db2Id]);
  seedAssetFixture(vault, {
    id: 'asset-host-sec',
    pageId: hostId,
    sourceUrl: 'https://example.test/host.pem',
    originalName: 'host-secret-key.pem',
    mime: 'text/plain',
    ext: '.pem',
    sha256: 'f'.repeat(64),
    sizeBytes: 12,
    isSecret: true,
    status: 'saved',
    storageZone: 'private',
    fileName: 'sec-key.txt',
    lastError: null,
    updatedAt: '2026-12-28T10:00:00.000Z',
  });
  seedAssetFixture(vault, {
    id: 'asset-foreign-phrase',
    pageId: ROOT_ID,
    sourceUrl: 'https://example.test/foreign.png',
    originalName: 'ChildExclusiveSecret.png',
    mime: 'image/png',
    ext: '.png',
    sha256: 'e'.repeat(64),
    sizeBytes: Buffer.from(TINY_PNG_BASE64, 'base64').byteLength,
    isSecret: false,
    status: 'saved',
    storageZone: 'public',
    fileName: 'pub-diagram.png',
    lastError: null,
    updatedAt: '2026-12-28T10:00:00.000Z',
  });
  vault.upsertPage(
    makeSeedPage({
      id: CHILD_ID,
      parentId: ROOT_ID,
      title: 'Child Spec',
      isDatabaseRow: true,
      databaseId: db2Id,
      localMarkdown: '# Child Spec\n\n[Foreign](nvault-asset://asset-foreign-phrase)',
    }),
  );
  vault.addSecretPhrase(CHILD_ID, 'ChildExclusiveSecret');
  return { config, vault, hostId };
};
