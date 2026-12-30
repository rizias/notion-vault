import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { NotionDriver, PageVersionInfo } from '../../src/drivers/types.js';
import { VaultStore } from '../../src/storage/vaultStore.js';
import { createVersionBatchChecker, type VersionBatchChecker } from '../../src/sync/versionCheck.js';
import { makeSeedPage } from '../helpers/seedFixtures.js';
import { cleanupTempDir, makeTempDir } from '../helpers/temp.js';

const makeStubDriver = (checkVersions: NotionDriver['checkVersions']): NotionDriver => ({
  kind: 'session',
  origin: 'http://mock.local',
  verifyAuth: async () => ({ ok: true }),
  listRootScopes: async () => [],
  checkVersions,
  fetchPage: async () => {
    throw new Error('unexpected fetchPage');
  },
  fetchDatabase: async () => {
    throw new Error('unexpected fetchDatabase');
  },
  resolveAssetDownloads: async () => new Map(),
});

const scanAllWindows = async (
  checker: VersionBatchChecker,
  queue: readonly { id: string }[],
  rootId: string,
  steps: number,
): Promise<number[]> =>
  Array.from({ length: steps }).reduce<Promise<number[]>>(async (prevPromise) => {
    const acc = await prevPromise;
    const next = await checker.primeQueue(queue, acc.at(-1) ?? 0, rootId);
    return [...acc, next];
  }, Promise.resolve([]));

describe('bounded version batch priming', () => {
  it('scans a 20,000-item unsynced queue in bounded windows and checks only eligible existing pages', async () => {
    const dir = makeTempDir('nv-vercheck-');
    onTestFinished(() => cleanupTempDir(dir));
    const vault = new VaultStore(path.join(dir, 'vault.sqlite'));
    onTestFinished(() => vault.close());
    const existingId = '00000000-0000-4000-8000-000000000001';
    const rootId = '00000000-0000-4000-8000-000000000099';
    vault.upsertPage(
      makeSeedPage({ id: existingId, title: 'Synced Row', remoteVersion: 5, createdBy: 'Alice', isDatabaseRow: true }),
    );
    const queue = Array.from({ length: 20_000 }, (_, i) => ({
      id: `00000000-0000-4000-9000-${String(i).padStart(12, '0')}`,
    }));
    queue[2_500] = { id: existingId };
    const checkedBatches: string[][] = [];
    const checkVersions = vi.fn<NotionDriver['checkVersions']>(async (ids): Promise<Map<string, PageVersionInfo>> => {
      checkedBatches.push([...ids]);
      return new Map(ids.map((id) => [id, { id, version: 5, lastEditedTime: null, alive: true }]));
    });
    const checker = createVersionBatchChecker(makeStubDriver(checkVersions), vault, false);
    const cursors = await scanAllWindows(checker, queue, rootId, 80);
    expect(cursors[0]).toBe(250);
    expect(cursors.at(-1)).toBe(20_000);
    expect(checkedBatches).toEqual([[existingId]]);
  });
});
