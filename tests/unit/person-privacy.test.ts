import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { AgentReadView } from '../../src/secrets/agentReadView.js';
import { computeFindingBoundaries, resolveBoundarySpan } from '../../src/secrets/boundaries.js';
import { buildPersonReplacementTerms, detectPageNamesakeWarnings } from '../../src/secrets/personRedaction.js';
import { redactDatabaseForAgentDb } from '../../src/secrets/redactionDb.js';
import { reconcileAllScannableAssets } from '../../src/secrets/reconcile.js';
import { runSecretDetectionForPageDb, syncSearchIndexForAll } from '../../src/secrets/searchIndex.js';
import { VaultStore } from '../../src/storage/vaultStore.js';

const makeTempVault = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-person-privacy-'));
  const vault = new VaultStore(path.join(dir, 'vault.sqlite'));
  const pubDir = path.join(dir, 'assets-public');
  fs.mkdirSync(pubDir, { recursive: true });
  onTestFinished(() => {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { vault, dir, pubDir, dbFile: path.join(dir, 'vault.sqlite') };
};

const makePage = (id: string, title: string, md: string) => ({
  id,
  scopeId: null,
  parentId: null,
  title,
  markdown: md,
  baseMarkdown: md,
  localMarkdown: md,
  remoteMarkdown: md,
  isDatabaseRow: false,
  databaseId: null,
  isFavorite: false,
  secretLock: 'none' as const,
  remoteVersion: 1,
  remoteEditedAt: '2026-12-26T00:00:00.000Z',
  syncedAt: '2026-12-26T00:00:00.000Z',
  syncStatus: 'synced' as const,
  lastError: null,
  icon: null,
  cover: null,
  origin: 'https://www.notion.so',
  position: 0,
  viewedAt: null,
});

describe('person privacy, pseudonyms, namesakes, and secret boundaries', () => {
  it('assigns permanent sequential PERSON_NN pseudonyms retained across unhide and re-hide', () => {
    const { vault } = makeTempVault();
    const now = '2026-12-26T00:00:00.000Z';
    vault.upsertUsers([
      { id: 'u1', name: 'Bob Jones', email: 'bob@example.test', avatarUrl: null, updatedAt: now },
      { id: 'u2', name: 'Sara Lee', email: 'sara@example.test', avatarUrl: null, updatedAt: now },
    ]);
    const h1 = vault.setUserSecret('u1', true);
    const h2 = vault.setUserSecret('u2', true);
    expect(h1?.pseudonym).toBe('PERSON_01');
    expect(h2?.pseudonym).toBe('PERSON_02');
    const shown = vault.setUserSecret('u1', false);
    expect(shown?.pseudonym).toBe('PERSON_01');
    const rehidden = vault.setUserSecret('u1', true);
    expect(rehidden?.pseudonym).toBe('PERSON_01');
  });

  it('retains previous name and email as aliases after sync rename and applies manual aliases', () => {
    const { vault, pubDir, dbFile } = makeTempVault();
    const now = '2026-12-26T00:00:00.000Z';
    vault.upsertUsers([{ id: 'u1', name: 'Bob Jones', email: 'bob@example.test', avatarUrl: null, updatedAt: now }]);
    vault.setUserSecret('u1', true);
    vault.upsertUsers([
      { id: 'u1', name: 'Robert Jones', email: 'robert@example.test', avatarUrl: null, updatedAt: now },
    ]);
    const updated = vault.getUser('u1');
    expect(updated?.aliases).toEqual(['Bob Jones', 'bob@example.test']);
    vault.setUserAliases('u1', [...(updated?.aliases ?? []), 'Bobby']);
    vault.upsertPage(makePage('p1', 'Notes', 'Old Bob Jones, mail bob@example.test, nick Bobby, now Robert Jones.'));
    const view = new AgentReadView(dbFile, { publicAssetsDir: pubDir }, { uiHost: '127.0.0.1', uiPort: 4321 });
    onTestFinished(() => view.close());
    expect(view.getPage('p1')?.redactedMarkdown).toBe('Old PERSON_01, mail PERSON_01, nick PERSON_01, now PERSON_01.');
  });

  it('warns on undecided bare-text namesakes without guessing and honors explicit decisions', () => {
    const { vault } = makeTempVault();
    const now = '2026-12-26T00:00:00.000Z';
    vault.upsertUsers([
      { id: 'u1', name: 'Alex Smith', email: 'a1@example.test', avatarUrl: null, updatedAt: now },
      { id: 'u2', name: 'Alex Smith', email: 'a2@example.test', avatarUrl: null, updatedAt: now },
    ]);
    vault.setUserSecret('u1', true);
    const users = vault.listUsers();
    const before = detectPageNamesakeWarnings(vault.db, 'p1', 'Ask Alex Smith tomorrow', users);
    expect(before).toHaveLength(1);
    expect(before[0]?.pseudonym).toBe('PERSON_01');
    expect(buildPersonReplacementTerms(users).map((t) => t.term)).not.toContain('Alex Smith');
    vault.setNamesakeDecision('p1', 'Alex Smith', 'u1', 'hide');
    expect(detectPageNamesakeWarnings(vault.db, 'p1', 'Ask Alex Smith tomorrow', users)).toEqual([]);
    const after = buildPersonReplacementTerms(users, { namesakeDecisions: vault.listNamesakeDecisions('p1') });
    expect(after.find((t) => t.term === 'Alex Smith')?.placeholder).toBe('PERSON_01');
  });

  it('applies local page user overrides ahead of global secrecy flag', () => {
    const { vault, pubDir, dbFile } = makeTempVault();
    const now = '2026-12-26T00:00:00.000Z';
    vault.upsertUsers([{ id: 'u1', name: 'Bob Jones', email: null, avatarUrl: null, updatedAt: now }]);
    vault.setUserSecret('u1', true);
    vault.upsertPage(makePage('p-global', 'Global', 'Owner Bob Jones'));
    vault.upsertPage(makePage('p-open', 'Public', 'Owner Bob Jones'));
    vault.setPageUserOverride('p-open', 'u1', 'show');
    const view = new AgentReadView(dbFile, { publicAssetsDir: pubDir }, { uiHost: '127.0.0.1', uiPort: 4321 });
    onTestFinished(() => view.close());
    expect(view.getPage('p-global')?.redactedMarkdown).toBe('Owner PERSON_01');
    expect(view.getPage('p-open')?.redactedMarkdown).toBe('Owner Bob Jones');
  });

  it('redacts homonym database cells by ordered ID and indexes PERSON_01 in FTS5 across DB rows', () => {
    const { vault, pubDir, dbFile } = makeTempVault();
    const now = '2026-12-26T00:00:00.000Z';
    vault.upsertUsers([
      { id: 'u1', name: 'Alex Smith', email: 'a1@example.test', avatarUrl: null, updatedAt: now },
      { id: 'u2', name: 'Alex Smith', email: 'a2@example.test', avatarUrl: null, updatedAt: now },
    ]);
    vault.setUserSecret('u1', true);
    vault.upsertPage(makePage('host', 'Tasks', ':::database db-1'));
    vault.refreshDatabaseSnapshot({
      id: 'db-1',
      pageId: 'host',
      blockId: 'b1',
      title: 'Team DB',
      schema: { name: { name: 'Name', type: 'title' }, owners: { name: 'Owners', type: 'people' } },
      syncedAt: now,
      rows: [
        {
          id: 'r1',
          databaseId: 'db-1',
          pageId: 'rp1',
          title: 'Ship API',
          properties: { owners: 'Alex Smith, Alex Smith' },
          remoteEditedAt: now,
          syncedAt: now,
        },
      ],
    });
    vault.replaceDatabaseRowPeople('db-1', [{ rowId: 'r1', personIds: { owners: ['u1', 'u2'] } }]);
    vault.replacePageDatabases('host', ['db-1']);
    syncSearchIndexForAll(vault.db, { uiHost: '127.0.0.1', uiPort: 4321 });
    const redacted = redactDatabaseForAgentDb(vault.db, 'db-1');
    expect(redacted?.rows[0]?.properties.owners).toBe('PERSON_01, Alex Smith');
    const view = new AgentReadView(dbFile, { publicAssetsDir: pubDir }, { uiHost: '127.0.0.1', uiPort: 4321 });
    onTestFinished(() => view.close());
    expect(view.search('PERSON_01').map((h) => h.page.id)).toContain('host');
  });

  it('computes DATABASE_URL boundaries keeping param name, host, and port 5432 visible by default', () => {
    const line = 'DATABASE_URL=postgres://app:s3cr3t@db.internal:5432/main';
    const start = line.indexOf('s3cr3t');
    const finding = { kind: 'uri_credentials', startOffset: start, endOffset: start + 's3cr3t'.length };
    const options = computeFindingBoundaries(line, finding);
    expect(options.map((o) => o.mode)).toEqual(['secret_only', 'credentials', 'full_url', 'full_value']);
    expect(resolveBoundarySpan(line, finding, 'secret_only').value).toBe('s3cr3t');
    expect(resolveBoundarySpan(line, finding, 'credentials').value).toBe('app:s3cr3t');
    expect(resolveBoundarySpan(line, finding, 'full_url').value).toBe('postgres://app:s3cr3t@db.internal:5432/main');
    expect(resolveBoundarySpan(line, finding, 'full_value').value).toBe(line);
  });

  it('enforces hideSecretsValueOnly and hideSecretTextAssets import defaults at runtime', () => {
    const { vault, dir, pubDir } = makeTempVault();
    const privDir = path.join(dir, 'assets-private');
    fs.mkdirSync(privDir, { recursive: true });
    const now = '2026-12-26T00:00:00.000Z';
    vault.upsertPage(makePage('p-sec', 'Cfg', 'export API_KEY="sk-proj-abcdefghijklmnopqrstuvwxyz123456"'));
    fs.writeFileSync(path.join(pubDir, 'sha1.txt'), 'export API_KEY="sk-proj-abcdefghijklmnopqrstuvwxyz123456"');
    vault.seedPendingAsset({
      id: 'a-txt',
      pageId: 'p-sec',
      blockId: null,
      sourceUrl: 'https://example.test/a.txt',
      originalName: 'a.txt',
      isSecret: false,
      secretOverride: null,
      autoSecretReason: null,
      updatedAt: now,
    });
    vault.db
      .prepare(
        "UPDATE assets SET status='saved', storage_zone='public', sha256='sha1', " +
          "ext='.txt', file_name='sha1.txt' WHERE id='a-txt'",
      )
      .run();
    vault.setImportPrivacyDefaults({
      hideSecretsValueOnly: false,
      hideNewPeople: false,
      hideSecretTextAssets: false,
      hideExtraContacts: false,
    });
    runSecretDetectionForPageDb(vault.db, 'p-sec');
    expect(vault.listFindingsForPage('p-sec')).toEqual([]);
    reconcileAllScannableAssets(
      vault,
      { publicAssetsDir: pubDir, privateAssetsDir: privDir },
      { uiHost: '127.0.0.1', uiPort: 4321 },
    );
    expect(vault.getAsset('a-txt')?.autoSecretReason).toBeNull();
  });
});
