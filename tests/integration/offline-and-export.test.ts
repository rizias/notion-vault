import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it, onTestFinished } from 'vitest';
import { downloadAndCachePageMedia, pageMediaCacheDir, pageMediaCacheKey } from '../../src/assets/pageMedia.js';
import { commitStagedBlob, generateLazyThumbnail, stageAssetBytes } from '../../src/assets/store.js';
import { type OfficialRenderTarget, renderOfficialBlocks } from '../../src/drivers/official/blocks.js';
import { renderNotionBlocksToMarkdown } from '../../src/drivers/session/blocks.js';
import { exportFullVault, exportRedactedVault } from '../../src/export/exporter.js';
import { renderSinglePageHtml } from '../../src/export/htmlExporter.js';
import { rewriteExportLinks } from '../../src/export/exportMarkdown.js';
import { renderPageMarkdown } from '../../src/markdown/index.js';
import { AgentReadView } from '../../src/secrets/agentReadView.js';
import { isAssetEffectivelySecretDb, isDatabaseEffectivelyLocked } from '../../src/secrets/policy.js';
import { redactPageForAgentDb } from '../../src/secrets/redactionCore.js';
import { startUiServer } from '../../src/ui/server.js';
import { makeSeedPage, makeTempHome, openTestVault, TINY_PNG_BASE64 } from '../helpers/seedFixtures.js';

const PAGE_ID = '00000000-0000-4000-8000-000000000060';
const CACHED_COVER = 'https://images.example.test/cached-cover.png';
const UNCACHED_COVER = 'https://images.example.test/missing-cover.png';
const UNCACHED_ICON = 'https://images.example.test/missing-icon.png';

describe('offline media fallback, caching validation, and export pruning', () => {
  it('serves cached covers with sandbox headers offline and falls back instantly when uncached', async () => {
    makeTempHome('nv-offline-');
    const { config, vault } = openTestVault();
    vault.upsertPage(makeSeedPage({ id: PAGE_ID, title: 'Cached Page', cover: CACHED_COVER, icon: UNCACHED_ICON }));
    const missingId = '00000000-0000-4000-8000-000000000061';
    vault.upsertPage(
      makeSeedPage({ id: missingId, title: 'Uncached Page', cover: UNCACHED_COVER, icon: UNCACHED_ICON }),
    );
    const coverKey = pageMediaCacheKey(CACHED_COVER, 'https://www.notion.so', PAGE_ID);
    const coversDir = pageMediaCacheDir(config.paths, 'covers');
    fs.mkdirSync(coversDir, { recursive: true });
    fs.writeFileSync(path.join(coversDir, `${coverKey}.png`), Buffer.from(TINY_PNG_BASE64, 'base64'));
    const server = await startUiServer({ config, host: '127.0.0.1', port: 0, autoSyncIntervalMs: 0 });
    onTestFinished(() => server.close());

    const cachedRes = await fetch(`${server.url}/api/pages/${PAGE_ID}/cover`);
    expect(cachedRes.status).toBe(200);
    expect(cachedRes.headers.get('content-type')).toBe('image/png');
    expect(cachedRes.headers.get('x-content-type-options')).toBe('nosniff');

    const fallbackCover = await fetch(`${server.url}/api/pages/${missingId}/cover`);
    const fallbackIcon = await fetch(`${server.url}/api/pages/${missingId}/icon`);
    expect(fallbackCover.status).toBe(200);
    expect(fallbackCover.headers.get('content-type')).toBe('image/svg+xml');
    expect(fallbackIcon.status).toBe(200);
    expect(fallbackIcon.headers.get('content-type')).toBe('image/svg+xml');
  });

  it('rejects HTML responses and oversized payloads in downloadAndCachePageMedia', async () => {
    const tmp = makeTempHome('nv-media-reject-');
    const paths = { privateAssetsDir: path.join(tmp, 'priv') };
    const htmlRes = await downloadAndCachePageMedia({
      url: 'https://images.example.test/login',
      headers: {},
      paths,
      kind: 'covers',
      cacheKey: 'k-html',
      maxBytes: 1024,
      timeoutMs: 2000,
      fetchImpl: async () =>
        new Response('<html>login</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    });
    expect(htmlRes.status).toBe(502);
    expect(htmlRes.path).toBeUndefined();

    const bigRes = await downloadAndCachePageMedia({
      url: 'https://images.example.test/huge.png',
      headers: {},
      paths,
      kind: 'covers',
      cacheKey: 'k-big',
      maxBytes: 16,
      timeoutMs: 2000,
      fetchImpl: async () =>
        new Response(Buffer.alloc(64, 1), {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Content-Length': '64' },
        }),
    });
    expect(bigRes.status).toBe(413);
    expect(bigRes.path).toBeUndefined();
  });

  it('rejects empty and non-image payloads even when Content-Type claims image/png', async () => {
    const tmp = makeTempHome('nv-media-sniff-');
    const paths = { privateAssetsDir: path.join(tmp, 'priv') };
    const fakePng = await downloadAndCachePageMedia({
      url: 'https://images.example.test/fake.png',
      headers: {},
      paths,
      kind: 'covers',
      cacheKey: 'k-fake',
      maxBytes: 1024,
      timeoutMs: 2000,
      fetchImpl: async () =>
        new Response('<html>not an image</html>', { status: 200, headers: { 'Content-Type': 'image/png' } }),
    });
    expect(fakePng.status).toBe(502);
    expect(fakePng.path).toBeUndefined();
    const emptyRes = await downloadAndCachePageMedia({
      url: 'https://images.example.test/empty.bin',
      headers: {},
      paths,
      kind: 'covers',
      cacheKey: 'k-empty',
      maxBytes: 1024,
      timeoutMs: 2000,
      fetchImpl: async () => new Response('', { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }),
    });
    expect(emptyRes.status).toBe(502);
    expect(emptyRes.path).toBeUndefined();
  });

  it('validates SVG payloads through sharp metadata instead of prefix checks', async () => {
    const tmp = makeTempHome('nv-media-svg-');
    const paths = { privateAssetsDir: path.join(tmp, 'priv') };
    const badSvg = await downloadAndCachePageMedia({
      url: 'https://images.example.test/bad.svg',
      headers: {},
      paths,
      kind: 'icons',
      cacheKey: 'k-bad-svg',
      maxBytes: 1024,
      timeoutMs: 2000,
      fetchImpl: async () =>
        new Response('<svg>not valid xml', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } }),
    });
    expect(badSvg.status).toBe(502);
    expect(badSvg.path).toBeUndefined();
    const goodSvg = await downloadAndCachePageMedia({
      url: 'https://images.example.test/good.svg',
      headers: {},
      paths,
      kind: 'icons',
      cacheKey: 'k-good-svg',
      maxBytes: 1024,
      timeoutMs: 2000,
      fetchImpl: async () =>
        new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>',
          {
            status: 200,
            headers: { 'Content-Type': 'image/svg+xml' },
          },
        ),
    });
    expect(goodSvg.status).toBe(200);
    expect(goodSvg.path?.endsWith('.svg')).toBe(true);
  });

  it('deduplicates images by sha256 and generates WebP thumbnails via sharp', async () => {
    const tmp = makeTempHome('nv-asset-dedup-');
    const png = await sharp({
      create: { width: 1400, height: 1400, channels: 4, background: { r: 10, g: 120, b: 220, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const paths = { privateAssetsDir: path.join(tmp, 'priv'), publicAssetsDir: path.join(tmp, 'pub') };
    const first = await stageAssetBytes(paths, png, 'image/png', 'pic.png');
    commitStagedBlob(first, 'public', paths);
    const second = await stageAssetBytes(paths, png, 'image/png', 'copy.png');
    commitStagedBlob(second, 'public', paths);
    expect(first.sha256).toBe(second.sha256);
    const pubFile = path.join(paths.publicAssetsDir, first.fileName);
    expect(fs.existsSync(pubFile)).toBe(true);
    const thumb = await generateLazyThumbnail(pubFile, paths, first.sha256);
    expect(thumb?.endsWith('.thumb.webp')).toBe(true);
  });

  it('exports redacted and full vaults cleanly while pruning stale vault files and preserving user notes', () => {
    const tmp = makeTempHome('nv-export-');
    const { config, vault } = openTestVault();
    vault.upsertPage(
      makeSeedPage({ id: PAGE_ID, title: 'Guide', localMarkdown: 'Visible {{secret:TOP_SECRET_EXPORT_VALUE}}' }),
    );
    const redactedOut = path.join(tmp, 'out-redacted');
    const fullOut = path.join(tmp, 'out-full');
    const userNote = path.join(redactedOut, 'pages', 'personal-note.md');
    fs.mkdirSync(path.dirname(userNote), { recursive: true });
    fs.writeFileSync(userNote, '---\ntitle: My Note\n---\nKeep.\n', 'utf8');
    const staleOwned = path.join(redactedOut, 'pages', 'old-page.md');
    fs.writeFileSync(
      staleOwned,
      '---\nid: 99999999-9999-4999-8999-999999999999\ntitle: "Old"\n' +
        'notionUrl: https://www.notion.so/99999999999949998999999999999999\n' +
        'localUrl: http://127.0.0.1:4321/page/99999999-9999-4999-8999-999999999999\nnvaultExport: true\n---\nOld\n',
      'utf8',
    );
    const view = AgentReadView.open(config);
    onTestFinished(() => view.close());
    exportRedactedVault(view, {
      outDir: redactedOut,
      redacted: true,
      uiHost: '127.0.0.1',
      uiPort: 4321,
      language: 'en',
    });
    exportFullVault(vault, config.paths, {
      outDir: fullOut,
      redacted: false,
      uiHost: '127.0.0.1',
      uiPort: 4321,
      language: 'en',
    });
    expect(fs.existsSync(userNote)).toBe(true);
    expect(fs.existsSync(staleOwned)).toBe(false);
    const rFiles = fs.readdirSync(path.join(redactedOut, 'pages')).filter((f) => f !== 'personal-note.md');
    const fFiles = fs.readdirSync(path.join(fullOut, 'pages'));
    expect(fs.readFileSync(path.join(redactedOut, 'pages', rFiles[0] ?? ''), 'utf8')).not.toContain(
      'TOP_SECRET_EXPORT_VALUE',
    );
    expect(fs.readFileSync(path.join(fullOut, 'pages', fFiles[0] ?? ''), 'utf8')).toContain('TOP_SECRET_EXPORT_VALUE');
  });

  it('disambiguates exported filename instead of overwriting a colliding foreign user note', () => {
    const tmp = makeTempHome('nv-export-collision-');
    const { config, vault } = openTestVault();
    vault.upsertPage(makeSeedPage({ id: 'z', title: 'Note', localMarkdown: 'Vault body' }));
    const outDir = path.join(tmp, 'out');
    const foreign = path.join(outDir, 'pages', 'Note-z.md');
    fs.mkdirSync(path.dirname(foreign), { recursive: true });
    fs.writeFileSync(foreign, 'User personal note — keep intact', 'utf8');
    const view = AgentReadView.open(config);
    onTestFinished(() => view.close());
    exportRedactedVault(view, { outDir, redacted: true, uiHost: '127.0.0.1', uiPort: 4321, language: 'en' });
    expect(fs.readFileSync(foreign, 'utf8')).toBe('User personal note — keep intact');
    expect(fs.existsSync(path.join(outDir, 'pages', 'Note-z-vault.md'))).toBe(true);
  });

  it('encodes parentheses and preserves fragments when rewriting exported notion-page links', () => {
    const out = rewriteExportLinks(
      '[a](notion-page:abc#section) <notion-page:abc>',
      new Map(),
      new Map([['abc', 'hello).md']]),
      'https://example.org',
    );
    expect(out).toBe('[a](./hello%29.md#section) [./hello%29.md](./hello%29.md)');
  });

  it('masks unused secret asset definitions and full locked reference link keys', () => {
    makeTempHome('nv-sec-ref-defs-');
    const { vault } = openTestVault();
    const lockedId = '00000000-0000-4000-8000-000000000062';
    vault.upsertPage(makeSeedPage({ id: lockedId, title: 'Orchid', secretLock: 'branch' }));
    vault.upsertPage(
      makeSeedPage({
        id: 'row-ref',
        title: 'Public',
        localMarkdown: `[open][Orchid]\n\n[Orchid]: notion-page:${lockedId}\n\n[Unused]: nvault-asset://hid "Orchid"`,
      }),
    );
    vault.seedPendingAsset({
      id: 'hid',
      pageId: 'row-ref',
      blockId: 'b1',
      sourceUrl: 'https://example.test/hid',
      originalName: 'Orchid',
      isSecret: true,
      secretOverride: 'hide',
      autoSecretReason: null,
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    const out = redactPageForAgentDb(vault.db, 'row-ref', { uiHost: '127.0.0.1', uiPort: 4321 })?.redactedMarkdown;
    expect(out).not.toContain('Orchid');
  });

  it('hides nested attachments in hidden toggles and hidden child_database blocks', () => {
    makeTempHome('nv-hidden-containers-');
    const { vault } = openTestVault();
    const target: OfficialRenderTarget = {
      lines: [],
      children: [],
      links: new Set<string>(),
      assets: [],
      databases: [],
      blocks: [],
      hostPageId: 'p-cnt',
    };
    renderOfficialBlocks(
      [
        {
          id: 'outer',
          type: 'toggle',
          toggle: {},
          children: [
            { id: 'inner', type: 'file', file: { type: 'external', external: { url: 'https://example.test/O.pdf' } } },
          ],
        },
        { id: 'tbl', type: 'child_database', child_database: { title: 'Orchid Table' } },
      ],
      target,
    );
    vault.upsertPage(makeSeedPage({ id: 'p-cnt', title: 'Host', localMarkdown: target.lines.join('\n\n') }));
    vault.refreshDatabaseSnapshot({
      id: 'tbl',
      title: 'Orchid Table',
      pageId: 'p-cnt',
      blockId: 'tbl',
      schema: {},
      syncedAt: null,
    });
    target.assets.forEach((a) =>
      vault.seedPendingAsset({
        ...a,
        pageId: 'p-cnt',
        isSecret: false,
        secretOverride: null,
        autoSecretReason: null,
        updatedAt: '2026-12-22T00:00:00.000Z',
      }),
    );
    vault.setBlockHidden('p-cnt', 'outer', true);
    vault.setBlockHidden('p-cnt', 'tbl', true);
    expect(vault.listAssetsForPage('p-cnt').map((a) => isAssetEffectivelySecretDb(vault.db, a))).toEqual([true]);
    expect(isDatabaseEffectivelyLocked(vault.db, 'tbl')).toBe(true);
  });

  it('round-trips session Mermaid preview modes and literal dash blocks through vault rendering', () => {
    makeTempHome('nv-mermaid-rt-');
    const { vault } = openTestVault();
    const doc = renderNotionBlocksToMarkdown(
      'p-mmd',
      {
        block: {
          'p-mmd': { id: 'p-mmd', type: 'page', content: ['t-1', 'c-1', 'c-2'] },
          't-1': {
            id: 't-1',
            type: 'sub_header',
            format: { toggleable: true },
            properties: { title: [['Flow']] },
            content: ['d-1'],
          },
          'd-1': { id: 'd-1', type: 'text', properties: { title: [['-']] } },
          'c-1': {
            id: 'c-1',
            type: 'code',
            properties: { language: [['Mermaid']], title: [['flowchart TD\nA-->B']] },
            format: { code_preview_format: 'preview' },
          },
          'c-2': {
            id: 'c-2',
            type: 'code',
            properties: { language: [['Mermaid']], title: [['sequenceDiagram\nA->>B: Hi']] },
            format: { code_preview_format: 'split_view' },
          },
        },
        collection: {},
      },
      'https://example.test',
    );
    vault.upsertPage(makeSeedPage({ id: 'p-mmd', title: 'Mermaid RT', localMarkdown: doc.markdown }));
    const saved = vault.getPage('p-mmd');
    const html = renderPageMarkdown(saved?.localMarkdown ?? '').html;
    expect(html).toContain('<p>-</p>');
    expect(html).not.toContain('<ul>');
    expect(html).toContain('data-mermaid-mode="preview"');
    expect(html).toContain('data-mermaid-mode="split"');
    expect(html).toContain('hljs-keyword');
  });

  it('strips Mermaid diagram slots in clean HTML export while keeping syntax-highlighted code', () => {
    makeTempHome('nv-mermaid-clean-html-');
    const { config, vault } = openTestVault();
    const md = '```Mermaid mode=preview\nsequenceDiagram\nactor u as User\nu->>s: Request\n```\n\n\\-';
    vault.upsertPage(makeSeedPage({ id: 'p-html-c', title: 'Clean Mermaid', localMarkdown: md }));
    const result = renderSinglePageHtml(vault.db, config.paths, {
      pageId: 'p-html-c',
      mode: 'clean',
      language: 'en',
    });
    expect(result.html).toContain('hljs-keyword');
    expect(result.html).not.toContain('nv-slot-mermaid-diagram');
    expect(result.html).not.toContain('data-mermaid-mode');
    expect(result.html).toContain('<p>-</p>');
    expect(result.html).not.toContain('<ul>');
  });

  it('keeps syntax-highlighted Mermaid code and literal dash in original HTML export', () => {
    makeTempHome('nv-mermaid-orig-html-');
    const { config, vault } = openTestVault();
    const md = '```Mermaid mode=code\nflowchart LR\nStart-->End\n```\n\n\\-';
    vault.upsertPage(makeSeedPage({ id: 'p-html-o', title: 'Orig Mermaid', localMarkdown: md }));
    const result = renderSinglePageHtml(vault.db, config.paths, {
      pageId: 'p-html-o',
      mode: 'original',
      language: 'en',
    });
    expect(result.html).toContain('hljs-keyword');
    expect(result.html).toContain('Start');
    expect(result.html).not.toContain('nv-slot-mermaid-diagram');
    expect(result.html).toContain('<p>-</p>');
    expect(result.html).not.toContain('<ul>');
  });

  it.each([
    ['session-paragraph', 'text'],
    ['session-callout', 'callout'],
  ])('preserves manual :::secret blocks in %s through redaction and clean HTML export', (label, blockType) => {
    makeTempHome(`nv-sec-${label}-`);
    const { config, vault } = openTestVault();
    const secretText = ':::secret\nTOP_SECRET_PAYLOAD\n:::';
    const doc = renderNotionBlocksToMarkdown(
      `p-${label}`,
      {
        block: {
          [`p-${label}`]: { id: `p-${label}`, type: 'page', content: ['b-sec'] },
          'b-sec': { id: 'b-sec', type: blockType, properties: { title: [[secretText]] } },
        },
        collection: {},
      },
      'https://example.test',
    );
    vault.upsertPage(makeSeedPage({ id: `p-${label}`, title: label, localMarkdown: doc.markdown }));
    const redacted = redactPageForAgentDb(vault.db, `p-${label}`, { uiHost: '127.0.0.1', uiPort: 4321 });
    expect(redacted?.redactedMarkdown).toContain('[REDACTED:block#1]');
    expect(redacted?.redactedMarkdown).not.toContain('TOP_SECRET_PAYLOAD');
    const cleanHtml = renderSinglePageHtml(vault.db, config.paths, {
      pageId: `p-${label}`,
      mode: 'clean',
      language: 'en',
    });
    expect(cleanHtml.html).not.toContain('TOP_SECRET_PAYLOAD');
  });

  it.each([
    ['official-paragraph', 'paragraph'],
    ['official-callout', 'callout'],
  ])('preserves manual :::secret blocks in %s through redaction and clean HTML export', (label, blockType) => {
    makeTempHome(`nv-sec-${label}-`);
    const { config, vault } = openTestVault();
    const secretText = ':::secret\nTOP_SECRET_PAYLOAD\n:::';
    const target: OfficialRenderTarget = {
      lines: [],
      children: [],
      links: new Set(),
      assets: [],
      databases: [],
      blocks: [],
    };
    renderOfficialBlocks(
      [
        {
          id: 'b-sec',
          type: blockType,
          [blockType]: { rich_text: [{ type: 'text', plain_text: secretText }] },
        },
      ],
      target,
    );
    vault.upsertPage(makeSeedPage({ id: `p-${label}`, title: label, localMarkdown: target.lines.join('\n\n') }));
    const redacted = redactPageForAgentDb(vault.db, `p-${label}`, { uiHost: '127.0.0.1', uiPort: 4321 });
    expect(redacted?.redactedMarkdown).toContain('[REDACTED:block#1]');
    expect(redacted?.redactedMarkdown).not.toContain('TOP_SECRET_PAYLOAD');
    const cleanHtml = renderSinglePageHtml(vault.db, config.paths, {
      pageId: `p-${label}`,
      mode: 'clean',
      language: 'en',
    });
    expect(cleanHtml.html).not.toContain('TOP_SECRET_PAYLOAD');
  });
});
