import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { VaultStore } from '../../src/storage/vaultStore.js';
import { makeSeedPage, seedAssetFixture } from '../helpers/seedFixtures.js';

const openTempStore = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-diag-storage-'));
  const vault = new VaultStore(path.join(dir, 'vault.sqlite'));
  onTestFinished(() => {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return vault;
};

const seedMixedPagesAndAssets = (vault: VaultStore): void => {
  const now = '2026-12-28T00:00:00.000Z';
  vault.upsertPage(makeSeedPage({ id: 'p-sync', title: 'Synced Reg', syncStatus: 'synced' }));
  vault.upsertPage(makeSeedPage({ id: 'p-div', title: 'Diverged Reg', syncStatus: 'diverged' }));
  vault.upsertPage(
    makeSeedPage({ id: 'p-card-inacc', title: 'Inaccessible Card', isDatabaseRow: true, syncStatus: 'inaccessible' }),
  );
  vault.upsertPage(makeSeedPage({ id: 'p-card-err', title: 'Errored Card', isDatabaseRow: true, syncStatus: 'error' }));
  vault.upsertPage(
    makeSeedPage({ id: 'p-card-div', title: 'Diverged Card', isDatabaseRow: true, syncStatus: 'diverged' }),
  );
  vault.upsertPage(
    makeSeedPage({ id: 'p-card-sync', title: 'Synced Card', isDatabaseRow: true, syncStatus: 'synced' }),
  );
  Array.from({ length: 51 }, (_, i) => i).forEach((i) => {
    seedAssetFixture(vault, {
      id: `err-${String(i).padStart(2, '0')}`,
      pageId: 'p-sync',
      sourceUrl: `https://example.test/e-${i}.png`,
      originalName: `broken-${String(i).padStart(2, '0')}.png`,
      mime: 'image/png',
      ext: '.png',
      sha256: null,
      sizeBytes: 0,
      fileName: null,
      status: 'error',
      storageZone: null,
      isSecret: false,
      lastError: 'HTTP 429',
      updatedAt: now,
    });
  });
  seedAssetFixture(vault, {
    id: 'pend-01',
    pageId: 'p-card-sync',
    sourceUrl: 'https://example.test/pending.pdf',
    originalName: 'waiting.pdf',
    mime: 'application/pdf',
    ext: '.pdf',
    sha256: null,
    sizeBytes: 0,
    fileName: null,
    status: 'pending',
    storageZone: null,
    isSecret: false,
    lastError: null,
    updatedAt: now,
  });
};

describe('sync diagnostics storage helpers', () => {
  it('aggregates regular pages and database row cards uniformly in getPageCounts', () => {
    const vault = openTempStore();
    seedMixedPagesAndAssets(vault);
    expect(vault.getPageCounts()).toEqual({
      total: 6,
      regularPages: 2,
      dbRowPages: 4,
      favorites: 0,
      synced: 2,
      edited: 0,
      diverged: 2,
      inaccessible: 1,
      error: 1,
    });
  });

  it('paginates and searches error and pending assets without truncation', () => {
    const vault = openTempStore();
    seedMixedPagesAndAssets(vault);
    const page1 = vault.listAssetsPageByStatus('error', { offset: 0, limit: 50 });
    const page2 = vault.listAssetsPageByStatus('error', { offset: 50, limit: 50 });
    expect(page1.total).toBe(51);
    expect(page1.items).toHaveLength(50);
    expect(page2.total).toBe(51);
    expect(page2.items).toHaveLength(1);
    const filtered = vault.listAssetsPageByStatus('error', { offset: 0, limit: 50, q: 'broken-50' });
    expect(filtered.total).toBe(1);
    expect(filtered.items[0]?.originalName).toBe('broken-50.png');
    const pending = vault.listAssetsPageByStatus('pending', { offset: 0, limit: 50 });
    expect(pending.total).toBe(1);
    expect(pending.items[0]?.pageTitle).toBe('Synced Card');
  });

  it('paginates pages by status including database row cards', () => {
    const vault = openTempStore();
    seedMixedPagesAndAssets(vault);
    const inacc = vault.listPagesByStatusPage(['inaccessible'], { offset: 0, limit: 50 });
    expect(inacc.total).toBe(1);
    expect(inacc.items[0]).toMatchObject({ id: 'p-card-inacc', isDatabaseRow: true });
    const diverged = vault.listPagesByStatusPage(['diverged'], { offset: 0, limit: 50 });
    expect(diverged.total).toBe(2);
    expect(diverged.items.map((p) => p.id).sort()).toEqual(['p-card-div', 'p-div']);
  });

  it('matches Cyrillic search queries case-insensitively in both diagnostic queries', () => {
    const vault = openTempStore();
    const now = '2026-12-28T00:00:00.000Z';
    vault.upsertPage(makeSeedPage({ id: 'p-cyr', title: 'Проект Альфа', syncStatus: 'inaccessible' }));
    seedAssetFixture(vault, {
      id: 'a-cyr',
      pageId: 'p-cyr',
      sourceUrl: 'https://example.test/doc.pdf',
      originalName: 'План Проекта.pdf',
      mime: 'application/pdf',
      ext: '.pdf',
      sha256: null,
      sizeBytes: 0,
      fileName: null,
      status: 'error',
      storageZone: null,
      isSecret: false,
      lastError: 'HTTP 429',
      updatedAt: now,
    });
    expect(vault.listPagesByStatusPage(['inaccessible'], { q: 'проект' }).total).toBe(1);
    expect(vault.listAssetsPageByStatus('error', { q: 'план проекта' }).total).toBe(1);
  });
});
