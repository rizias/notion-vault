import type { DatabaseSync } from 'node:sqlite';
import { resolvePublicAssetPath } from '../assets/paths.js';
import type { ProfilePaths } from '../config/paths.js';
import { decodeMarkdownDestination } from '../markdown/index.js';
import { readStr } from '../storage/rowParsers.js';
import { getAssetRecord, listPageAssets } from '../storage/vaultMeta.js';
import type { AssetRecord } from '../storage/vaultTypes.js';
import type { ConfirmedLiteralSecret } from './detector.js';
import { isAssetEffectivelySecretDb } from './policy.js';
import type { PersonReplacementTerm } from './personRedaction.js';
import { redactPlainValue } from './redactor.js';

export interface AgentAssetView {
  id: string;
  pageId: string;
  originalName: string;
  mime: string | null;
  ext: string | null;
  sha256: string | null;
  sizeBytes: number | null;
  isSecret: boolean;
  status: string;
  publicPath: string | null;
  origin: string;
}

const decodeSafe = (rawId: string): string => {
  try {
    return decodeURIComponent(rawId);
  } catch {
    return rawId;
  }
};

const lookupAssetCaseInsensitive = (db: DatabaseSync, rawId: string): AssetRecord | undefined => {
  const direct = getAssetRecord(db, rawId);
  if (direct) return direct;
  const hit = db.prepare('SELECT id FROM assets WHERE lower(id) = lower(?) LIMIT 1').get(rawId);
  return hit ? getAssetRecord(db, readStr(hit, 'id')) : undefined;
};

export function collectSecretAssetIdsForText(
  db: DatabaseSync,
  pageId: string,
  pageLocked: boolean,
  text: string,
): Set<string> {
  const secretAssetIds = new Set<string>();
  const checked = new Set<string>();
  for (const a of listPageAssets(db, pageId)) {
    checked.add(a.id.toLowerCase());
    if (isAssetEffectivelySecretDb(db, a, pageLocked)) secretAssetIds.add(a.id);
  }
  const decodedText = decodeMarkdownDestination(text);
  const urlRe = /nvault-asset:\/\/([^)\s?#"'<>]+)/gi;
  let match = urlRe.exec(decodedText);
  while (match !== null) {
    const rawId = decodeSafe(match[1] ?? '');
    const key = rawId.toLowerCase();
    const shouldCheck = rawId !== '' && !checked.has(key);
    checked.add(key);
    const ref = shouldCheck ? lookupAssetCaseInsensitive(db, rawId) : undefined;
    if (ref && isAssetEffectivelySecretDb(db, ref)) {
      secretAssetIds.add(ref.id);
      secretAssetIds.add(rawId);
    }
    match = urlRe.exec(decodedText);
  }
  return secretAssetIds;
}

export interface AgentAssetViewOptions {
  asset: AssetRecord;
  isSecret: boolean;
  origin: string;
  paths: Pick<ProfilePaths, 'publicAssetsDir'>;
  confirmedValues?: readonly ConfirmedLiteralSecret[];
  allowedFingerprints?: ReadonlySet<string>;
  phrases?: readonly string[];
  hiddenUserTerms?: readonly string[];
  hiddenPersonTerms?: readonly PersonReplacementTerm[];
}

const formatSafeAssetName = (opts: AgentAssetViewOptions, isSecret: boolean): string => {
  if (isSecret) return '[REDACTED FILE]';
  if (!opts.confirmedValues || !opts.allowedFingerprints) return opts.asset.originalName;
  return redactPlainValue(
    opts.asset.originalName,
    opts.confirmedValues,
    opts.allowedFingerprints,
    opts.phrases,
    opts.hiddenUserTerms,
    opts.hiddenPersonTerms,
  );
};

export function toAgentAssetView(opts: AgentAssetViewOptions): AgentAssetView {
  const { isSecret } = opts;
  return {
    id: opts.asset.id,
    pageId: opts.asset.pageId,
    originalName: formatSafeAssetName(opts, isSecret),
    mime: isSecret ? null : opts.asset.mime,
    ext: isSecret ? null : opts.asset.ext,
    sha256: isSecret ? null : opts.asset.sha256,
    sizeBytes: isSecret ? null : opts.asset.sizeBytes,
    isSecret,
    status: opts.asset.status,
    publicPath: isSecret || opts.asset.status !== 'saved' ? null : resolvePublicAssetPath(opts.asset, opts.paths),
    origin: opts.origin,
  };
}
