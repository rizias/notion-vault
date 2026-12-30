import fs from 'node:fs';
import path from 'node:path';
import type { ProfilePaths } from '../config/paths.js';
import type { AssetStorageZone } from '../storage/vaultTypes.js';

export interface AssetPathLike {
  storageZone?: AssetStorageZone | null;
  fileName?: string | null;
  thumbName?: string | null;
}

export const isInsideDir = (dir: string, target: string): boolean => {
  try {
    const realDir = fs.realpathSync(path.resolve(dir));
    const realTarget = fs.realpathSync(path.resolve(target));
    const rel = path.relative(realDir, realTarget);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
};

export const resolveAssetBlobPath = (
  asset: AssetPathLike,
  paths: Pick<ProfilePaths, 'publicAssetsDir' | 'privateAssetsDir'>,
): string | null => {
  if (!asset.fileName) return null;
  const safeName = path.basename(asset.fileName);
  if (safeName !== asset.fileName) return null;
  if (asset.storageZone === 'public') return path.join(paths.publicAssetsDir, safeName);
  if (asset.storageZone === 'private') return path.join(paths.privateAssetsDir, safeName);
  return null;
};

export const resolvePublicAssetPath = (
  asset: AssetPathLike,
  paths: Pick<ProfilePaths, 'publicAssetsDir'>,
): string | null => {
  if (asset.storageZone !== 'public' || !asset.fileName) return null;
  const safeName = path.basename(asset.fileName);
  if (safeName !== asset.fileName) return null;
  const candidate = path.join(paths.publicAssetsDir, safeName);
  return isInsideDir(paths.publicAssetsDir, candidate) && fs.existsSync(candidate) ? candidate : null;
};

export const resolveHumanAssetPath = (
  asset: AssetPathLike,
  paths: Pick<ProfilePaths, 'publicAssetsDir' | 'privateAssetsDir'>,
): string | null => {
  if (!asset.fileName) return null;
  const safeName = path.basename(asset.fileName);
  if (safeName !== asset.fileName) return null;
  const preferred = resolveAssetBlobPath(asset, paths);
  if (preferred && fs.existsSync(preferred)) return preferred;
  const priv = path.join(paths.privateAssetsDir, safeName);
  if (fs.existsSync(priv)) return priv;
  const pub = path.join(paths.publicAssetsDir, safeName);
  return fs.existsSync(pub) ? pub : null;
};

export const resolveThumbPath = (
  asset: AssetPathLike,
  paths: Pick<ProfilePaths, 'privateAssetsDir'>,
): string | null => {
  if (!asset.thumbName) return null;
  const safeName = path.basename(asset.thumbName);
  if (safeName !== asset.thumbName) return null;
  return path.join(paths.privateAssetsDir, 'thumbs', safeName);
};

export const assetStagingDir = (paths: Pick<ProfilePaths, 'privateAssetsDir'>): string =>
  path.join(paths.privateAssetsDir, '.staging');

export const assetThumbsDir = (paths: Pick<ProfilePaths, 'privateAssetsDir'>): string =>
  path.join(paths.privateAssetsDir, 'thumbs');
