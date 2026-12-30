import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { VaultStore } from '../../src/storage/vaultStore.js';

const openTempVault = (): VaultStore => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-cqs-'));
  const vault = new VaultStore(path.join(dir, 'vault.sqlite'));
  onTestFinished(() => {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return vault;
};

const seedInitialAsset = (vault: VaultStore, id = 'asset-1', updatedAt = '2026-12-20T00:00:00.000Z') => {
  vault.seedPendingAsset({
    id,
    pageId: 'page-1',
    blockId: 'block-1',
    sourceUrl: 'https://example.test/file-v1',
    originalName: 'doc.txt',
    isSecret: false,
    secretOverride: null,
    autoSecretReason: null,
    updatedAt,
  });
  return {
    sourceUrl: 'https://example.test/file-v1',
    originalName: 'doc.txt',
    pageId: 'page-1',
    updatedAt,
    status: 'pending',
  };
};

describe('VaultStore narrow CQS commands and optimistic concurrency', () => {
  it('commits fresh download, preserves thumb on identical sha256, and resets thumb on sha256 change', () => {
    const vault = openTempVault();
    const exp1 = seedInitialAsset(vault);
    const res1 = vault.commitAssetDownload({
      assetId: 'asset-1',
      expected: exp1,
      staged: { mime: 'image/png', ext: '.png', sha256: 'sha-a', sizeBytes: 120, fileName: 'sha-a.png' },
      classify: () => ({ autoSecretReason: null, secretOverride: null, storageZone: 'public' }),
      commitBlob: () => undefined,
      now: '2026-12-20T00:01:00.000Z',
    });
    expect(res1).toEqual({ committed: true, stale: false, pageId: 'page-1', prevSha256: null, prevFileName: null });
    expect(vault.setAssetThumbName('asset-1', 'sha-a', 'sha-a.thumb.webp')).toBe(true);
    const expSaved = { ...exp1, updatedAt: '2026-12-20T00:01:00.000Z', status: 'saved' };
    vault.commitAssetDownload({
      assetId: 'asset-1',
      expected: expSaved,
      staged: { mime: 'image/png', ext: '.png', sha256: 'sha-a', sizeBytes: 120, fileName: 'sha-a.png' },
      classify: () => ({ autoSecretReason: null, secretOverride: null, storageZone: 'public' }),
      commitBlob: () => undefined,
      now: '2026-12-20T00:02:00.000Z',
    });
    expect(vault.getAsset('asset-1')?.thumbName).toBe('sha-a.thumb.webp');
    const expSaved2 = { ...expSaved, updatedAt: '2026-12-20T00:02:00.000Z' };
    vault.commitAssetDownload({
      assetId: 'asset-1',
      expected: expSaved2,
      staged: { mime: 'image/png', ext: '.png', sha256: 'sha-b', sizeBytes: 140, fileName: 'sha-b.png' },
      classify: () => ({ autoSecretReason: null, secretOverride: null, storageZone: 'public' }),
      commitBlob: () => undefined,
      now: '2026-12-20T00:03:00.000Z',
    });
    expect(vault.getAsset('asset-1')?.thumbName).toBeNull();
  });

  it('rejects stale download success and stale download error after source update', () => {
    const vault = openTempVault();
    const staleExpected = seedInitialAsset(vault, 'asset-2', '2026-12-20T00:00:00.000Z');
    vault.seedPendingAsset({
      id: 'asset-2',
      pageId: 'page-1',
      blockId: 'block-1',
      sourceUrl: 'https://example.test/file-v2',
      originalName: 'doc.txt',
      isSecret: false,
      secretOverride: null,
      autoSecretReason: null,
      updatedAt: '2026-12-20T00:05:00.000Z',
    });
    const commitRes = vault.commitAssetDownload({
      assetId: 'asset-2',
      expected: staleExpected,
      staged: { mime: 'text/plain', ext: '.txt', sha256: 'sha-old', sizeBytes: 5, fileName: 'sha-old.txt' },
      classify: () => ({ autoSecretReason: null, secretOverride: null, storageZone: 'public' }),
      commitBlob: () => undefined,
    });
    const errRes = vault.recordAssetDownloadError({
      assetId: 'asset-2',
      expected: staleExpected,
      lastError: 'late timeout',
    });
    expect(commitRes).toEqual({
      committed: false,
      stale: true,
      pageId: 'page-1',
      prevSha256: null,
      prevFileName: null,
    });
    expect(errRes).toBe(false);
    expect(vault.getAsset('asset-2')?.status).toBe('pending');
  });

  it('preserves database owner via COALESCE and never overwrites secret_columns_json on refresh', () => {
    const vault = openTempVault();
    vault.refreshDatabaseSnapshot({
      id: 'db-1',
      pageId: 'host-1',
      title: 'Team DB',
      schema: { name: { name: 'Name', type: 'title' }, key: { name: 'Key', type: 'rich_text' } },
      syncedAt: '2026-12-20T00:00:00.000Z',
    });
    expect(vault.setDatabaseSecretColumns('db-1', ['key'])).toBe(true);
    vault.refreshDatabaseSnapshot({
      id: 'db-1',
      pageId: 'host-2',
      title: 'Team DB Updated',
      schema: { name: { name: 'Name', type: 'title' }, key: { name: 'Key', type: 'rich_text' } },
      syncedAt: '2026-12-20T00:05:00.000Z',
      rows: [
        {
          id: 'row-1',
          databaseId: 'db-1',
          pageId: 'p-row-1',
          title: 'Row 1',
          properties: { name: 'Row 1', key: 'top-secret' },
          remoteEditedAt: null,
          syncedAt: '2026-12-20T00:05:00.000Z',
        },
      ],
    });
    const loaded = vault.getDatabase('db-1');
    expect(loaded?.database.pageId).toBe('host-1');
    expect(loaded?.database.secretColumns).toEqual(['key']);
    expect(loaded?.rows).toHaveLength(1);
  });

  it('updates asset secret decisions and blob tiers without clobbering unrelated fields', () => {
    const vault = openTempVault();
    const exp = seedInitialAsset(vault, 'asset-3');
    vault.commitAssetDownload({
      assetId: 'asset-3',
      expected: exp,
      staged: { mime: 'text/plain', ext: '.txt', sha256: 'sha-3', sizeBytes: 10, fileName: 'sha-3.txt' },
      classify: () => ({ autoSecretReason: null, secretOverride: null, storageZone: 'public' }),
      commitBlob: () => undefined,
    });
    expect(
      vault.setAssetSecretDecision({
        assetId: 'asset-3',
        isSecret: true,
        secretOverride: 'hide',
        autoSecretReason: 'api_key',
      }),
    ).toBe(true);
    vault.updateAssetBlobTier('sha-3', 'private', 'sha-3.txt');
    const saved = vault.getAsset('asset-3');
    expect(saved?.storageZone).toBe('private');
    expect(saved?.isSecret).toBe(true);
    expect(saved?.autoSecretReason).toBe('api_key');
    expect(saved?.sizeBytes).toBe(10);
  });

  it('rejects stale same-timestamp updates via monotonic revision and strict status CAS', () => {
    const vault = openTempVault();
    const exp1 = seedInitialAsset(vault, 'asset-rev', '2026-12-20T00:00:00.000Z');
    const rev1 = vault.getAsset('asset-rev')?.revision;
    vault.commitAssetDownload({
      assetId: 'asset-rev',
      expected: { ...exp1, revision: rev1 },
      staged: { mime: 'text/plain', ext: '.txt', sha256: 'sha-1', sizeBytes: 5, fileName: 'sha-1.txt' },
      classify: () => ({ autoSecretReason: null, secretOverride: null, storageZone: 'public' }),
      commitBlob: () => undefined,
      now: '2026-12-20T00:00:00.000Z',
    });
    const staleErr = vault.recordAssetDownloadError({
      assetId: 'asset-rev',
      expected: { ...exp1, status: 'saved', revision: rev1 },
      lastError: 'stale failure',
      now: '2026-12-20T00:00:00.000Z',
    });
    expect(staleErr).toBe(false);
    expect(vault.getAsset('asset-rev')?.status).toBe('saved');
    expect(vault.getAsset('asset-rev')?.revision).toBeGreaterThan(rev1 ?? 0);
  });

  it('invalidates derived metadata on source URL change while preserving manual hide override', () => {
    const vault = openTempVault();
    const exp = seedInitialAsset(vault, 'asset-url');
    vault.commitAssetDownload({
      assetId: 'asset-url',
      expected: exp,
      staged: { mime: 'text/plain', ext: '.txt', sha256: 'sha-old', sizeBytes: 12, fileName: 'sha-old.txt' },
      classify: () => ({ autoSecretReason: null, secretOverride: 'hide', storageZone: 'private' }),
      commitBlob: () => undefined,
    });
    vault.seedPendingAsset({
      id: 'asset-url',
      pageId: 'page-1',
      blockId: 'block-1',
      sourceUrl: 'https://example.test/file-v2',
      originalName: 'renamed.png',
      isSecret: false,
      secretOverride: null,
      autoSecretReason: null,
      updatedAt: '2026-12-20T01:00:00.000Z',
    });
    const next = vault.getAsset('asset-url');
    expect(next?.status).toBe('pending');
    expect(next?.autoSecretReason).toBeNull();
    expect(next?.sha256).toBe('sha-old');
    expect(next?.storageZone).toBe('private');
    expect(next?.secretOverride).toBe('hide');
  });

  it('preserves owner block/view tuple across secondary hosts and rejects stale database revisions', () => {
    const vault = openTempVault();
    vault.refreshDatabaseSnapshot({
      id: 'db-tuple',
      pageId: 'host-a',
      blockId: 'blk-a',
      viewIds: ['view-a'],
      title: 'Owner DB',
      schema: {},
      syncedAt: '2026-12-20T00:00:00.000Z',
    });
    const rev1 = vault.getDatabase('db-tuple')?.database.revision;
    const secondary = vault.refreshDatabaseSnapshot({
      id: 'db-tuple',
      pageId: 'host-b',
      blockId: 'blk-b',
      viewIds: ['view-b'],
      title: 'Owner DB v2',
      schema: {},
      syncedAt: '2026-12-20T00:01:00.000Z',
    });
    expect(secondary).toEqual({ applied: true, stale: false });
    expect(vault.getDatabase('db-tuple')?.database.pageId).toBe('host-a');
    expect(vault.getDatabase('db-tuple')?.database.blockId).toBe('blk-a');
    expect(vault.getDatabase('db-tuple')?.database.viewIds).toEqual(['view-a']);
    const stale = vault.refreshDatabaseSnapshot({
      id: 'db-tuple',
      pageId: 'host-a',
      title: 'Stale',
      schema: {},
      syncedAt: '2026-12-20T00:02:00.000Z',
      expectedRevision: rev1,
    });
    expect(stale).toEqual({ applied: false, stale: true });
    expect(vault.getDatabase('db-tuple')?.database.title).toBe('Owner DB v2');
  });
});
