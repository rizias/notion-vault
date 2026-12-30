import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { AgentReadView } from '../../src/secrets/agentReadView.js';
import { isPageEffectivelyLocked } from '../../src/secrets/policy.js';
import { VaultStore } from '../../src/storage/vaultStore.js';
import { makeSeedPage, seedDatabaseFixture } from '../helpers/seedFixtures.js';

const openTempEnv = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbFile = path.join(dir, 'vault.sqlite');
  const paths = { publicAssetsDir: path.join(dir, 'public'), privateAssetsDir: path.join(dir, 'private') };
  const vault = new VaultStore(dbFile);
  onTestFinished(() => {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dbFile, paths, vault };
};

const seedRow = (
  vault: VaultStore,
  dbId: string,
  row: { id: string; pageId: string; title: string; properties?: Record<string, string> },
) =>
  vault.replaceDatabaseRows(dbId, [
    {
      id: row.id,
      databaseId: dbId,
      pageId: row.pageId,
      title: row.title,
      properties: row.properties ?? {},
      remoteEditedAt: null,
      syncedAt: null,
    },
  ]);

describe('multi-database membership and relation secrecy', () => {
  it('locks multi-database rows fail-closed when any member database is locked', () => {
    const { vault } = openTempEnv('nv-multi-db-');
    vault.upsertPage(makeSeedPage({ id: 'host-open', title: 'Open Host' }));
    vault.upsertPage(makeSeedPage({ id: 'host-lock', title: 'Locked Host', secretLock: 'page' }));
    vault.upsertPage(makeSeedPage({ id: 'multi-row', title: 'Multi Row' }));
    seedDatabaseFixture(vault, {
      id: 'db-open',
      pageId: 'host-open',
      title: 'Open DB',
      schema: {},
      secretColumns: [],
      syncedAt: null,
    });
    seedDatabaseFixture(vault, {
      id: 'db-lock',
      pageId: 'host-lock',
      title: 'Locked DB',
      schema: {},
      secretColumns: [],
      syncedAt: null,
    });
    seedRow(vault, 'db-open', { id: 'r1', pageId: 'multi-row', title: 'A' });
    seedRow(vault, 'db-lock', { id: 'r2', pageId: 'multi-row', title: 'B' });
    expect(isPageEffectivelyLocked(vault.db, 'multi-row')).toBe(true);
  });

  it('masks secret-title relations by UUID and mid-segment title', () => {
    const { dbFile, paths, vault } = openTempEnv('nv-rel-');
    const secretUuid = '00000000-0000-4000-8000-000000000077';
    vault.upsertPage(makeSeedPage({ id: 'host-open', title: 'Open Host' }));
    vault.upsertPage(makeSeedPage({ id: secretUuid, title: 'TopTitle', databaseId: 'db-sec' }));
    seedDatabaseFixture(vault, {
      id: 'db-sec',
      pageId: 'host-open',
      title: 'SecTitle DB',
      schema: { t: { name: 'Title', type: 'title' } },
      secretColumns: ['t'],
      syncedAt: null,
    });
    seedDatabaseFixture(vault, {
      id: 'db-rel',
      pageId: 'host-open',
      title: 'Rel DB',
      schema: { rel: { name: 'Rel', type: 'relation' } },
      secretColumns: [],
      syncedAt: null,
    });
    seedRow(vault, 'db-rel', {
      id: 'r-rel',
      pageId: 'host-open',
      title: 'Rel Holder',
      properties: { rel: `prefix TopTitle, ${secretUuid}` },
    });
    const view = new AgentReadView(dbFile, paths, { uiHost: '127.0.0.1', uiPort: 0 });
    onTestFinished(() => view.close());
    const relVal = view.getDatabase('db-rel')?.rows[0]?.properties.rel ?? '';
    expect(relVal).not.toContain('TopTitle');
    expect(relVal).not.toContain(secretUuid);
  });
});
