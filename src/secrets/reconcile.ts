import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveAssetBlobPath, resolveHumanAssetPath } from '../assets/paths.js';
import { ensurePrivateDir, ensurePrivateFileMode } from '../config/lock.js';
import type { ProfilePaths } from '../config/paths.js';
import type { VaultStore } from '../storage/vaultStore.js';
import type { AssetRecord, AssetStorageZone, SecretRuleRecord } from '../storage/vaultTypes.js';
import { inspectAssetForSecrets, isScannableAssetMeta } from './assetScanner.js';
import { computeEffectiveHiddenUserMap } from './personRedaction.js';
import {
  collectAssetAffectedPages,
  computeEffectivelyLockedState,
  hasSecretAssetInShaGroupDb,
  type LockedStateSnapshot,
} from './policy.js';
import { buildHiddenUserTerms } from './redactionCore.js';
import { syncSearchIndexForPages } from './searchIndex.js';

type AssetDirs = Pick<ProfilePaths, 'publicAssetsDir' | 'privateAssetsDir'>;

const listEffectiveHiddenUsersForPage = (vault: VaultStore, pageId: string) =>
  [...computeEffectiveHiddenUserMap(vault.listUsers(), vault.listPageUserOverrides(pageId)).values()].map((u) => ({
    ...u,
    isSecret: true,
  }));

const computePolicyStamp = (vault: VaultStore, pageId: string): string => {
  const rules = vault.listSecretRules().map((r) => [r.fingerprint, r.status, r.secretValue ?? '', r.updatedAt]);
  const phrases = vault.listSecretPhrasesForPage(pageId).map((p) => [p.id, p.pageId ?? '', p.phrase, p.createdAt]);
  const secretUsers = listEffectiveHiddenUsersForPage(vault, pageId).map((u) => [
    u.id,
    u.name,
    u.email ?? '',
    u.updatedAt,
  ]);
  const hideSecretTextAssets = vault.getImportPrivacyDefaults().hideSecretTextAssets;
  return createHash('sha256')
    .update(JSON.stringify({ rules, phrases, secretUsers, hideSecretTextAssets }))
    .digest('hex');
};

const copyAtomic = (src: string, dst: string): void => {
  const tmp = `${dst}.${randomUUID()}.tmp`;
  try {
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dst);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
};

const moveFileStrict = (src: string, dst: string, enforceDeleteSrc: boolean): void => {
  if (path.resolve(src) === path.resolve(dst)) return;
  if (enforceDeleteSrc) ensurePrivateDir(path.dirname(dst));
  else fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.renameSync(src, dst);
  } catch {
    copyAtomic(src, dst);
    fs.rmSync(src, { force: true });
    if (enforceDeleteSrc && fs.existsSync(src)) {
      throw new Error(`Failed to remove public asset copy after moving to private: ${src}`);
    }
  }
  if (enforceDeleteSrc) ensurePrivateFileMode(dst);
};

const removeFileStrict = (target: string, enforceDelete: boolean): void => {
  if (!fs.existsSync(target)) return;
  try {
    fs.rmSync(target, { force: true });
  } catch (err) {
    if (enforceDelete) throw err;
  }
  if (enforceDelete && fs.existsSync(target)) {
    throw new Error(`Failed to delete public asset copy: ${target}`);
  }
};

const ensureCanonicalFile = (
  canonicalTarget: string,
  fileNames: readonly string[],
  dirs: { targetDir: string; otherDir: string; publicAssetsDir: string },
  enforceDelete: boolean,
): void => {
  if (fs.existsSync(canonicalTarget)) return;
  const canonicalName = path.basename(canonicalTarget);
  const candidates = [
    path.join(dirs.otherDir, canonicalName),
    ...fileNames.flatMap((n) => [path.join(dirs.targetDir, n), path.join(dirs.otherDir, n)]),
  ];
  const source = candidates.find((p) => p !== canonicalTarget && fs.existsSync(p));
  if (!source) return;
  const fromPublic = path.resolve(path.dirname(source)) === path.resolve(dirs.publicAssetsDir);
  moveFileStrict(source, canonicalTarget, enforceDelete && fromPublic);
};

const reconcileAllFilenames = (
  fileNames: readonly string[],
  canonicalName: string,
  targetZone: AssetStorageZone,
  paths: AssetDirs,
): AssetStorageZone | null => {
  const targetDir = targetZone === 'public' ? paths.publicAssetsDir : paths.privateAssetsDir;
  const otherDir = targetZone === 'public' ? paths.privateAssetsDir : paths.publicAssetsDir;
  const canonicalTarget = path.join(targetDir, canonicalName);
  const enforceDelete = targetZone === 'private';
  ensureCanonicalFile(
    canonicalTarget,
    fileNames,
    { targetDir, otherDir, publicAssetsDir: paths.publicAssetsDir },
    enforceDelete,
  );
  for (const name of fileNames) {
    const inTarget = path.join(targetDir, name);
    if (path.resolve(inTarget) !== path.resolve(canonicalTarget)) removeFileStrict(inTarget, enforceDelete);
    removeFileStrict(path.join(otherDir, name), enforceDelete);
  }
  if (fs.existsSync(canonicalTarget)) return targetZone;
  const fallback = path.join(otherDir, canonicalName);
  return fs.existsSync(fallback) ? (targetZone === 'public' ? 'private' : 'public') : null;
};

const chooseTargetZone = (
  vault: VaultStore,
  siblings: readonly AssetRecord[],
  precomputed?: Pick<LockedStateSnapshot, 'lockedPages' | 'hiddenBlocks'>,
): AssetStorageZone => {
  if (
    siblings.some((asset) => asset.status !== 'saved') ||
    hasSecretAssetInShaGroupDb(vault.db, siblings, precomputed)
  ) {
    return 'private';
  }
  return 'public';
};

export function reconcileBlobTier(
  vault: VaultStore,
  paths: AssetDirs,
  sha256: string,
  ext: string | null,
  extraStaleNames: readonly string[] = [],
  precomputed?: Pick<LockedStateSnapshot, 'lockedPages' | 'hiddenBlocks'>,
): AssetStorageZone | null {
  return vault.runInTransaction(() => {
    const siblings = vault.listAssetsBySha256(sha256);
    if (siblings.length === 0) {
      for (const stale of extraStaleNames) {
        const base = path.basename(stale);
        removeFileStrict(path.join(paths.publicAssetsDir, base), true);
        removeFileStrict(path.join(paths.privateAssetsDir, base), false);
      }
      return null;
    }
    const names = [
      ...new Set([
        ...siblings.map((s) => (s.fileName ? path.basename(s.fileName) : '')).filter(Boolean),
        ...extraStaleNames.map((n) => path.basename(n)).filter(Boolean),
      ]),
    ];
    const activeNames = [
      ...new Set(siblings.map((s) => (s.fileName ? path.basename(s.fileName) : '')).filter(Boolean)),
    ];
    const canonicalName = activeNames[0] ?? `${sha256}${ext ?? ''}`;
    if (!names.includes(canonicalName)) names.push(canonicalName);
    const actualZone = reconcileAllFilenames(
      names,
      canonicalName,
      chooseTargetZone(vault, siblings, precomputed),
      paths,
    );
    const needsUpdate = siblings.some((s) => s.storageZone !== actualZone || s.fileName !== canonicalName);
    if (needsUpdate) vault.updateAssetBlobTier(sha256, actualZone, canonicalName);
    return actualZone;
  });
}

const isSameAssetGen = (current: AssetRecord | undefined, expected: AssetRecord): current is AssetRecord =>
  current !== undefined &&
  current.sha256 === expected.sha256 &&
  current.originalName === expected.originalName &&
  current.revision === expected.revision;

const applyRescannedAsset = (
  vault: VaultStore,
  asset: AssetRecord,
  paths: AssetDirs,
  context: {
    rules: readonly SecretRuleRecord[];
    phrases: readonly string[];
    hiddenUserTerms: readonly string[];
    hideSecretTextAssets: boolean;
    stamp: string;
  },
): boolean => {
  const blobPath = resolveAssetBlobPath(asset, paths);
  const filePath = blobPath && fs.existsSync(blobPath) ? blobPath : resolveHumanAssetPath(asset, paths);
  const reason = !context.hideSecretTextAssets
    ? null
    : filePath
      ? inspectAssetForSecrets(filePath, asset.mime, asset.originalName, context.rules, context.phrases, {
          hiddenUserTerms: context.hiddenUserTerms,
        })
      : (asset.autoSecretReason ?? 'unreadable_text_asset');
  if ((asset.autoSecretReason ?? null) === reason) return false;
  let applied = false;
  vault.runInTransaction(() => {
    const current = vault.getAsset(asset.id);
    if (!isSameAssetGen(current, asset) || computePolicyStamp(vault, current.pageId) !== context.stamp) return;
    const nextOverride = reason !== null && current.secretOverride === 'show' ? null : (current.secretOverride ?? null);
    vault.setAssetSecretDecision({ assetId: asset.id, autoSecretReason: reason, secretOverride: nextOverride });
    applied = true;
  });
  return applied;
};

export function reconcileAssetsForPage(vault: VaultStore, paths: AssetDirs, pageId: string, skipRescan = false): void {
  const rules = vault.listSecretRules();
  const hiddenUserTerms = buildHiddenUserTerms(listEffectiveHiddenUsersForPage(vault, pageId));
  const hideSecretTextAssets = vault.getImportPrivacyDefaults().hideSecretTextAssets;
  const phrases = vault.listSecretPhrasesForPage(pageId).map((p) => p.phrase);
  const stamp = computePolicyStamp(vault, pageId);
  const touchedSha = new Map<string, string | null>();
  for (const asset of vault.listAssetsForPage(pageId)) {
    const scannable =
      !skipRescan &&
      asset.status === 'saved' &&
      isScannableAssetMeta(asset.mime, asset.originalName, asset.fileName ?? undefined);
    if (scannable) {
      applyRescannedAsset(vault, asset, paths, { rules, phrases, hiddenUserTerms, hideSecretTextAssets, stamp });
    }
    if (asset.sha256) touchedSha.set(asset.sha256, asset.ext);
  }
  const lockedSnap = touchedSha.size > 0 ? computeEffectivelyLockedState(vault.db) : undefined;
  for (const [sha, ext] of touchedSha) reconcileBlobTier(vault, paths, sha, ext, [], lockedSnap);
}

const groupPhrasesByPage = (vault: VaultStore) => {
  const all = vault.listSecretPhrases();
  const globalPhrases = all.filter((p) => p.pageId === null).map((p) => p.phrase);
  const byPage = new Map<string, string[]>();
  for (const p of all) {
    if (!p.pageId) continue;
    const list = byPage.get(p.pageId) ?? [];
    list.push(p.phrase);
    byPage.set(p.pageId, list);
  }
  return { globalPhrases, byPage };
};

export function reconcileAllScannableAssets(
  vault: VaultStore,
  paths: AssetDirs,
  uiOpts: { uiHost: string; uiPort: number },
): string[] {
  const rules = vault.listSecretRules();
  const hideSecretTextAssets = vault.getImportPrivacyDefaults().hideSecretTextAssets;
  const { globalPhrases, byPage } = groupPhrasesByPage(vault);
  const scannable = vault
    .listAllAssets('saved')
    .filter((a) => isScannableAssetMeta(a.mime, a.originalName, a.fileName ?? undefined));
  const changedPages = new Set<string>();
  const touchedSha = new Map<string, string | null>();
  const hiddenTermsByPage = new Map<string, readonly string[]>();
  for (const asset of scannable) {
    let hiddenUserTerms = hiddenTermsByPage.get(asset.pageId);
    if (!hiddenUserTerms) {
      hiddenUserTerms = buildHiddenUserTerms(listEffectiveHiddenUsersForPage(vault, asset.pageId));
      hiddenTermsByPage.set(asset.pageId, hiddenUserTerms);
    }
    const phrases = [...globalPhrases, ...(byPage.get(asset.pageId) ?? [])];
    const stamp = computePolicyStamp(vault, asset.pageId);
    const updated = applyRescannedAsset(vault, asset, paths, {
      rules,
      phrases,
      hiddenUserTerms,
      hideSecretTextAssets,
      stamp,
    });
    if (updated) collectAssetAffectedPages(vault.db, asset.id).forEach((pid) => changedPages.add(pid));
    if (asset.sha256) touchedSha.set(asset.sha256, asset.ext);
  }
  const lockedSnap = touchedSha.size > 0 ? computeEffectivelyLockedState(vault.db) : undefined;
  for (const [sha, ext] of touchedSha) reconcileBlobTier(vault, paths, sha, ext, [], lockedSnap);
  if (changedPages.size > 0) syncSearchIndexForPages(vault.db, [...changedPages], uiOpts);
  return [...changedPages];
}
