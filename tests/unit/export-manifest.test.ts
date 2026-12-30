import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  expandDatabasesOutsideFences,
  renderDatabaseTable,
  rewriteExportLinks,
} from '../../src/export/exportMarkdown.js';
import { exportFullVault, exportRedactedVault } from '../../src/export/exporter.js';
import {
  pruneOrphanVaultExports,
  pruneStaleManifestFiles,
  readPreviousManifest,
  writeManifest,
} from '../../src/export/manifest.js';
import { AgentReadView } from '../../src/secrets/agentReadView.js';
import { VaultStore } from '../../src/storage/vaultStore.js';
import { makeSeedPage } from '../helpers/seedFixtures.js';

const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-export-manifest-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const makeOwnedPage = (title: string): string =>
  [
    '---',
    'id: 11111111-1111-4111-8111-111111111111',
    `title: ${JSON.stringify(title)}`,
    'notionUrl: https://www.notion.so/11111111111141118111111111111111',
    'localUrl: http://127.0.0.1:4321/page/11111111-1111-4111-8111-111111111111',
    'nvaultExport: true',
    '---',
    'Body',
  ].join('\n');

describe('export manifest validation, ownership scan, and link rewriting', () => {
  it('validates whole manifest strictly and rejects traversal, nested paths, or extra fields', () => {
    const dir = makeTempDir();
    writeManifest(dir, { pages: ['alpha.md'], assets: ['a'.repeat(64) + '.png'] });
    expect(readPreviousManifest(dir).valid).toBe(true);
    const badPayloads = [
      { pages: ['../escape.md'], assets: [] },
      { pages: ['sub/nested.md'], assets: [] },
      { pages: ['ok.md'], assets: [], extra: true },
      { pages: 'not-an-array', assets: [] },
    ];
    badPayloads.forEach((payload) => {
      fs.writeFileSync(path.join(dir, '.nvault-export-manifest.json'), JSON.stringify(payload), 'utf8');
      expect(readPreviousManifest(dir).valid).toBe(false);
    });
  });

  it('reads frontmatter past 32 KB when verifying ownership before deleting stale files', () => {
    const dir = makeTempDir();
    const pagesDir = path.join(dir, 'pages');
    fs.mkdirSync(pagesDir, { recursive: true });
    const hugeOwned = path.join(pagesDir, 'huge.md');
    const userNote = path.join(pagesDir, 'user-note.md');
    fs.writeFileSync(hugeOwned, makeOwnedPage('X'.repeat(48_000)), 'utf8');
    fs.writeFileSync(userNote, '---\ntitle: Personal Note\n---\nKeep me.\n', 'utf8');
    pruneStaleManifestFiles(pagesDir, ['huge.md', 'user-note.md'], new Set(), 'page', false);
    expect(fs.existsSync(hugeOwned)).toBe(false);
    expect(fs.existsSync(userNote)).toBe(true);
  });

  it('prunes case-insensitively on win32 mode without deleting kept mixed-case exports', () => {
    const dir = makeTempDir();
    const pagesDir = path.join(dir, 'pages');
    const assetsDir = path.join(dir, 'assets');
    fs.mkdirSync(pagesDir, { recursive: true });
    fs.mkdirSync(assetsDir, { recursive: true });
    const keptPage = path.join(pagesDir, 'Alpha.md');
    const stalePage = path.join(pagesDir, 'Stale.md');
    const sha = 'b'.repeat(64);
    const staleSha = 'c'.repeat(64);
    const keptAsset = path.join(assetsDir, `${sha}.PNG`);
    const staleAsset = path.join(assetsDir, `${staleSha}.png`);
    fs.writeFileSync(keptPage, makeOwnedPage('Alpha'), 'utf8');
    fs.writeFileSync(stalePage, makeOwnedPage('Stale'), 'utf8');
    fs.writeFileSync(keptAsset, 'img');
    fs.writeFileSync(staleAsset, 'old');
    pruneOrphanVaultExports(pagesDir, new Set(['alpha.md']), { caseInsensitive: true });
    pruneStaleManifestFiles(assetsDir, [`${sha}.PNG`, `${staleSha}.png`], new Set([`${sha}.png`]), 'asset', true);
    expect(fs.existsSync(keptPage)).toBe(true);
    expect(fs.existsSync(stalePage)).toBe(false);
    expect(fs.existsSync(keptAsset)).toBe(true);
    expect(fs.existsSync(staleAsset)).toBe(false);
  });

  it('rewrites asset IDs case-insensitively and expands databases only outside code fences', () => {
    const md = [
      '![pic](nvault-asset://ASSET-ID-1)',
      ':::database db-1',
      '```md',
      ':::database db-inside',
      '```',
      '[link](notion-page:22222222-2222-4222-8222-222222222222)',
    ].join('\n');
    const expanded = expandDatabasesOutsideFences(md, (id) => `TABLE(${id})`);
    const rewritten = rewriteExportLinks(
      expanded,
      new Map([['asset-id-1', '../assets/abc.png']]),
      new Map([['22222222-2222-4222-8222-222222222222', 'Target Page.md']]),
      'https://www.notion.so',
    );
    expect(rewritten).toContain('../assets/abc.png');
    expect(rewritten).toContain('TABLE(db-1)');
    expect(rewritten).toContain(':::database db-inside');
    expect(rewritten).toContain('./Target%20Page.md');
  });

  it('accepts EOF closing frontmatter fence without trailing newline for owned exports only', () => {
    const dir = makeTempDir();
    const pagesDir = path.join(dir, 'pages');
    fs.mkdirSync(pagesDir, { recursive: true });
    const ownedEof = path.join(pagesDir, 'eof-owned.md');
    const foreignEof = path.join(pagesDir, 'eof-foreign.md');
    fs.writeFileSync(
      ownedEof,
      [
        '---',
        'id: 33333333-3333-4333-8333-333333333333',
        'notionUrl: https://www.notion.so/33333333333343338333333333333333',
        'localUrl: http://127.0.0.1:4321/page/33333333-3333-4333-8333-333333333333',
        'nvaultExport: true',
        '---',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(foreignEof, '---\ntitle: Foreign\n---', 'utf8');
    pruneStaleManifestFiles(pagesDir, ['eof-owned.md', 'eof-foreign.md'], new Set(), 'page', false);
    expect(fs.existsSync(ownedEof)).toBe(false);
    expect(fs.existsSync(foreignEof)).toBe(true);
  });

  it('handles angle-bracket destinations, ignores inline :::database, and keeps uppercase stale.MD', () => {
    const rewritten = rewriteExportLinks(
      '![a](<nvault-asset://ABC>) and [p](<notion-page:22222222-2222-4222-8222-222222222222?ref=s>)',
      new Map([['abc', '../assets/hash.png']]),
      new Map([['22222222-2222-4222-8222-222222222222', 'Page.md']]),
      'https://www.notion.so',
    );
    expect(rewritten).toBe('![a](<../assets/hash.png>) and [p](<./Page.md?ref=s>)');
    expect(expandDatabasesOutsideFences('Write :::database a in a note', () => 'TABLE')).toBe(
      'Write :::database a in a note',
    );
    const dir = makeTempDir();
    const pagesDir = path.join(dir, 'pages');
    fs.mkdirSync(pagesDir, { recursive: true });
    const staleUpper = path.join(pagesDir, 'stale.MD');
    fs.writeFileSync(staleUpper, makeOwnedPage('Old'), 'utf8');
    pruneOrphanVaultExports(pagesDir, new Set(), { caseInsensitive: true });
    expect(fs.existsSync(staleUpper)).toBe(false);
  });

  it('preserves foreign notes lacking nvaultExport marker and handles autolinks, tables, and emoji titles', () => {
    const dir = makeTempDir();
    const pagesDir = path.join(dir, 'pages');
    fs.mkdirSync(pagesDir, { recursive: true });
    const foreign = path.join(pagesDir, 'notes.md');
    fs.writeFileSync(
      foreign,
      '---\nid: 11111111-1111-4111-8111-111111111111\nnotionUrl: https://notion.so/x\nlocalUrl: http://127.0.0.1/x\n---\n',
      'utf8',
    );
    pruneOrphanVaultExports(pagesDir, new Set());
    expect(fs.existsSync(foreign)).toBe(true);
    const autolinked = rewriteExportLinks(
      '<notion-page:22222222-2222-4222-8222-222222222222>',
      new Map(),
      new Map([['22222222-2222-4222-8222-222222222222', 'Guide.md']]),
      'https://www.notion.so',
    );
    expect(autolinked).toBe('[./Guide.md](./Guide.md)');
    const table = renderDatabaseTable('DB', { c1: { name: 'A|B', type: 'text' } }, [
      { title: 'Row', properties: { c1: 'line1\nline2|x' } },
    ]);
    expect(table).toContain('| A\\|B |');
    expect(table).toContain('| line1<br>line2\\|x |');
    const dbDir = makeTempDir();
    const vault = new VaultStore(path.join(dbDir, 'vault.sqlite'));
    onTestFinished(() => vault.close());
    vault.upsertPage(makeSeedPage({ id: '44444444-4444-4444-8444-444444444444', title: `${'a'.repeat(63)}😀` }));
    const view = new AgentReadView(
      path.join(dbDir, 'vault.sqlite'),
      { publicAssetsDir: path.join(dbDir, 'pub') },
      { uiHost: '127.0.0.1', uiPort: 4321 },
    );
    onTestFinished(() => view.close());
    const report = exportRedactedVault(view, {
      outDir: path.join(dbDir, 'out'),
      redacted: true,
      uiHost: '127.0.0.1',
      uiPort: 4321,
      language: 'en',
    });
    expect(report.pages).toBe(1);
  });

  it('rewrites reference definitions and encoded destinations without touching HTML or fenced code', () => {
    const md = [
      'See [doc][ref] and ![img][pic].',
      '',
      '<div>nvault-asset://RAW-HTML notion-page:22222222-2222-4222-8222-222222222222</div>',
      '',
      '```md',
      '[code](nvault-asset://RAW-CODE)',
      '```',
      '',
      '[ref]: notion-page:22222222&#x2d;2222-4222-8222-222222222222 "Title"',
      '[pic]: nvault-asset://%61bc-id',
    ].join('\n');
    const rewritten = rewriteExportLinks(
      md,
      new Map([['abc-id', '../assets/pic.png']]),
      new Map([['22222222-2222-4222-8222-222222222222', 'Guide.md']]),
      'https://www.notion.so',
    );
    expect(rewritten).toContain('[ref]: ./Guide.md "Title"');
    expect(rewritten).toContain('[pic]: ../assets/pic.png');
    expect(rewritten).toContain('<div>nvault-asset://RAW-HTML notion-page:22222222-2222-4222-8222-222222222222</div>');
    expect(rewritten).toContain('[code](nvault-asset://RAW-CODE)');
  });

  it('falls back to Notion URL for unexported notion-page links and leaves unknown asset IDs intact', () => {
    const rewritten = rewriteExportLinks(
      '[ext](notion-page:44444444-4444-4444-8444-444444444444) ![u](nvault-asset://missing-id)',
      new Map(),
      new Map(),
      'https://www.notion.so',
    );
    expect(rewritten).toContain('https://www.notion.so/44444444444444448444444444444444');
    expect(rewritten).toContain('nvault-asset://missing-id');
  });

  it('refuses pre-manifest unmarked exports, preserves foreign 64-hex assets, and keeps single-decoded queries', () => {
    const unmarkedDir = makeTempDir();
    const unmarkedPages = path.join(unmarkedDir, 'pages');
    fs.mkdirSync(unmarkedPages, { recursive: true });
    fs.writeFileSync(
      path.join(unmarkedPages, 'old.md'),
      '---\nid: 11111111-1111-4111-8111-111111111111\nnotionUrl: https://notion.so/x\nlocalUrl: http://127.0.0.1/x\n---\n',
      'utf8',
    );
    const dbDir = makeTempDir();
    const vault = new VaultStore(path.join(dbDir, 'vault.sqlite'));
    onTestFinished(() => vault.close());
    vault.upsertPage(makeSeedPage({ id: '55555555-5555-4555-8555-555555555555', title: `${'😀'.repeat(64)}` }));
    const view = new AgentReadView(
      path.join(dbDir, 'vault.sqlite'),
      { publicAssetsDir: path.join(dbDir, 'pub') },
      { uiHost: '127.0.0.1', uiPort: 4321 },
    );
    onTestFinished(() => view.close());
    const expOpts = { outDir: unmarkedDir, redacted: true, uiHost: '127.0.0.1', uiPort: 4321, language: 'en' as const };
    expect(() => exportRedactedVault(view, expOpts)).toThrow(/pre-manifest/i);
    const freshOut = makeTempDir();
    const foreignAsset = path.join(freshOut, 'assets', `${'f'.repeat(64)}.jpg`);
    exportRedactedVault(view, { ...expOpts, outDir: freshOut });
    expect(Buffer.byteLength(fs.readdirSync(path.join(freshOut, 'pages'))[0] ?? '', 'utf8')).toBeLessThanOrEqual(255);
    fs.writeFileSync(foreignAsset, 'keep-me');
    exportRedactedVault(view, { ...expOpts, outDir: freshOut });
    expect(fs.existsSync(foreignAsset)).toBe(true);
    const queryOut = rewriteExportLinks(
      '[p](notion-page:22222222-2222-4222-8222-222222222222?a=foo&amp;amp;b=2)',
      new Map(),
      new Map([['22222222-2222-4222-8222-222222222222', 'Guide.md']]),
      'https://www.notion.so',
    );
    expect(queryOut).toBe('[p](./Guide.md?a=foo&amp;b=2)');
  });

  it('refuses full export on pre-manifest dirs and rejects unmanaged asset collisions', () => {
    const dbDir = makeTempDir();
    const pubDir = path.join(dbDir, 'pub');
    const privDir = path.join(dbDir, 'priv');
    fs.mkdirSync(pubDir, { recursive: true });
    const sha = 'd'.repeat(64);
    fs.writeFileSync(path.join(pubDir, `${sha}.png`), 'vault-bytes');
    const vault = new VaultStore(path.join(dbDir, 'vault.sqlite'));
    onTestFinished(() => vault.close());
    vault.upsertPage(makeSeedPage({ id: '66666666-6666-4666-8666-666666666666', title: 'Secret' }));
    vault.seedPendingAsset({
      id: 'a-col',
      pageId: '66666666-6666-4666-8666-666666666666',
      blockId: 'b-col',
      sourceUrl: 'https://example.test/a.png',
      originalName: 'a.png',
      isSecret: false,
      secretOverride: null,
      autoSecretReason: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    vault.db
      .prepare(
        "UPDATE assets SET sha256=?, ext='.png', file_name=?, status='saved', storage_zone='public' WHERE id='a-col'",
      )
      .run(sha, `${sha}.png`);
    const expOpts = { redacted: false, uiHost: '127.0.0.1', uiPort: 4321, language: 'en' as const };
    const unmarkedDir = makeTempDir();
    fs.mkdirSync(path.join(unmarkedDir, 'pages'), { recursive: true });
    fs.writeFileSync(
      path.join(unmarkedDir, 'pages', 'old.md'),
      '---\nid: 11111111-1111-4111-8111-111111111111\nnotionUrl: https://notion.so/x\nlocalUrl: http://127.0.0.1/x\n---\n',
      'utf8',
    );
    expect(() =>
      exportFullVault(
        vault,
        { publicAssetsDir: pubDir, privateAssetsDir: privDir },
        { ...expOpts, outDir: unmarkedDir },
      ),
    ).toThrow(/pre-manifest/i);
    const colDir = makeTempDir();
    fs.mkdirSync(path.join(colDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(colDir, 'assets', `${sha}.png`), 'mine');
    const view = new AgentReadView(path.join(dbDir, 'vault.sqlite'), { publicAssetsDir: pubDir }, expOpts);
    onTestFinished(() => view.close());
    expect(() => exportRedactedVault(view, { ...expOpts, redacted: true, outDir: colDir })).toThrow(/unverified/i);
  });

  it('rolls back published files when redacted export policy changes mid-publish', () => {
    const dbDir = makeTempDir();
    const vault = new VaultStore(path.join(dbDir, 'vault.sqlite'));
    onTestFinished(() => vault.close());
    vault.upsertPage(makeSeedPage({ id: '66666666-6666-4666-8666-666666666667', title: 'Rollback' }));
    const view = new AgentReadView(
      path.join(dbDir, 'vault.sqlite'),
      { publicAssetsDir: path.join(dbDir, 'pub') },
      { uiHost: '127.0.0.1', uiPort: 4321 },
    );
    onTestFinished(() => view.close());
    const rbDir = makeTempDir();
    let calls = 0;
    vi.spyOn(view, 'readPolicyGeneration').mockImplementation(() => `gen-${++calls}`);
    expect(() =>
      exportRedactedVault(view, { outDir: rbDir, redacted: true, uiHost: '127.0.0.1', uiPort: 4321, language: 'en' }),
    ).toThrow(/policy changed/i);
    expect(fs.readdirSync(path.join(rbDir, 'pages'))).toEqual([]);
  });

  it('stages full export completely so unmanaged collision leaves zero private assets behind', () => {
    const dbDir = makeTempDir();
    const privDir = path.join(dbDir, 'priv');
    fs.mkdirSync(privDir, { recursive: true });
    const [sha1, sha2] = ['1'.repeat(64), '2'.repeat(64)];
    fs.writeFileSync(path.join(privDir, `${sha1}.txt`), 'secret-bytes');
    fs.writeFileSync(path.join(privDir, `${sha2}.txt`), 'collide-bytes');
    const vault = new VaultStore(path.join(dbDir, 'vault.sqlite'));
    onTestFinished(() => vault.close());
    const pid = '77777777-7777-4777-8777-777777777777';
    vault.upsertPage(makeSeedPage({ id: pid, title: 'PrivPage' }));
    const base = { pageId: pid, secretOverride: null, autoSecretReason: null, updatedAt: '2026-01-01T00:00:00.000Z' };
    const mk = (id: string, b: string, isSecret: boolean) => ({
      ...base,
      id,
      blockId: b,
      sourceUrl: `https://example.test/${id}.txt`,
      originalName: `${id}.txt`,
      isSecret,
    });
    vault.seedPendingAsset(mk('a-1', 'b-1', true));
    vault.seedPendingAsset(mk('a-2', 'b-2', false));
    const upd = vault.db.prepare(
      "UPDATE assets SET sha256=?, ext='.txt', file_name=?, status='saved', storage_zone='private' WHERE id=?",
    );
    upd.run(sha1, `${sha1}.txt`, 'a-1');
    upd.run(sha2, `${sha2}.txt`, 'a-2');
    const outDir = makeTempDir();
    writeManifest(outDir, { pages: [], assets: [] });
    fs.mkdirSync(path.join(outDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(outDir, 'assets', `${sha2}.txt`), 'foreign');
    const expOpts = { outDir, redacted: false, uiHost: '127.0.0.1', uiPort: 4321, language: 'en' as const };
    const dirs = { publicAssetsDir: path.join(dbDir, 'pub'), privateAssetsDir: privDir };
    expect(() => exportFullVault(vault, dirs, expOpts)).toThrow(/Refusing export/i);
    expect(fs.readdirSync(path.join(outDir, 'assets'))).toEqual([`${sha2}.txt`]);
  });

  it('keeps backup temp dirs out of outDir when backup fails and caps oversized frontmatter titles', () => {
    const dbDir = makeTempDir();
    const outDir = makeTempDir();
    const vault = new VaultStore(path.join(dbDir, 'vault.sqlite'));
    onTestFinished(() => vault.close());
    const pid = '88888888-8888-4888-8888-888888888888';
    vault.upsertPage(makeSeedPage({ id: pid, title: 'T'.repeat(20_000), localMarkdown: 'Body' }));
    const view = new AgentReadView(
      path.join(dbDir, 'vault.sqlite'),
      { publicAssetsDir: path.join(dbDir, 'pub') },
      { uiHost: '127.0.0.1', uiPort: 4321 },
    );
    onTestFinished(() => view.close());
    const expOpts = { outDir, redacted: true, uiHost: '127.0.0.1', uiPort: 4321, language: 'en' as const };
    exportRedactedVault(view, expOpts);
    const mdName = fs.readdirSync(path.join(outDir, 'pages'))[0] ?? '';
    expect(fs.statSync(path.join(outDir, 'pages', mdName)).size).toBeLessThan(8192);
    const fakeAssetDir = path.join(outDir, 'assets', `${'c'.repeat(64)}.png`);
    fs.mkdirSync(fakeAssetDir, { recursive: true });
    writeManifest(outDir, { pages: [mdName], assets: [`${'c'.repeat(64)}.png`] });
    expect(() => exportRedactedVault(view, expOpts)).toThrow(/EISDIR|EPERM|EACCES|ENOTSUP|illegal|directory/i);
    expect(fs.readdirSync(outDir).filter((n) => n.startsWith('.nvault-backup-'))).toEqual([]);
  });

  it('aborts and rolls back redacted export when a stale manifest page fails ownership check', () => {
    const dbDir = makeTempDir();
    const outDir = makeTempDir();
    const vault = new VaultStore(path.join(dbDir, 'vault.sqlite'));
    onTestFinished(() => vault.close());
    const pid = '99999999-9999-4999-8999-999999999999';
    vault.upsertPage(makeSeedPage({ id: pid, title: 'Fresh' }));
    const view = new AgentReadView(
      path.join(dbDir, 'vault.sqlite'),
      { publicAssetsDir: path.join(dbDir, 'pub') },
      { uiHost: '127.0.0.1', uiPort: 4321 },
    );
    onTestFinished(() => view.close());
    const stalePath = path.join(outDir, 'pages', 'tampered.md');
    fs.mkdirSync(path.join(outDir, 'pages'), { recursive: true });
    fs.writeFileSync(stalePath, 'not a vault export file', 'utf8');
    writeManifest(outDir, { pages: ['tampered.md'], assets: [] });
    const expOpts = { outDir, redacted: true, uiHost: '127.0.0.1', uiPort: 4321, language: 'en' as const };
    expect(() => exportRedactedVault(view, expOpts)).toThrow(/cannot verify ownership/i);
    expect(fs.readFileSync(stalePath, 'utf8')).toBe('not a vault export file');
  });

  it('strips image layout query parameters on export while preserving captions and hashes', () => {
    const md = [
      '![Diagram caption](nvault-asset://img-1?align=center&width=480)',
      '![Full](nvault-asset://img-1?fullWidth=1#section-a)',
      '![Keep](nvault-asset://img-1?align=right&custom=1&width=300#fig)',
    ].join('\n\n');
    const out = rewriteExportLinks(
      md,
      new Map([['img-1', '../assets/abc123.png']]),
      new Map(),
      'https://www.notion.so',
    );
    expect(out).toBe(
      [
        '![Diagram caption](../assets/abc123.png)',
        '![Full](../assets/abc123.png#section-a)',
        '![Keep](../assets/abc123.png?custom=1#fig)',
      ].join('\n\n'),
    );
  });
});
