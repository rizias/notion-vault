import type { DatabaseSync } from 'node:sqlite';
import { readStr } from '../storage/rowParsers.js';
import { listNamesakeDecisionRecords, listPageUserOverrideRecords } from '../storage/vaultPrivacy.js';
import {
  listAllFindingRecords,
  listSecretPhraseRecords,
  listSecretPhrasesForPageRecords,
} from '../storage/vaultSecrets.js';
import type { AssetRecord } from '../storage/vaultTypes.js';
import { buildPersonReplacementTerms } from './personRedaction.js';
import {
  applyPageFindingOverrides,
  isDatabaseTitleColumnSecret,
  loadRedactionContext,
  type RedactionContext,
} from './redactionCore.js';
import { redactPlainValue } from './redactor.js';

export const groupByPageId = <T extends { pageId: string }>(items: readonly T[]): Map<string, T[]> => {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const list = grouped.get(item.pageId);
    if (list) list.push(item);
    else grouped.set(item.pageId, [item]);
  }
  return grouped;
};

export const buildBulkPhraseIndex = (db: DatabaseSync) => {
  const globalPhrases: string[] = [];
  const byPage = new Map<string, string[]>();
  for (const p of listSecretPhraseRecords(db)) {
    if (!p.pageId) {
      globalPhrases.push(p.phrase);
      continue;
    }
    const list = byPage.get(p.pageId);
    if (list) list.push(p.phrase);
    else byPage.set(p.pageId, [p.phrase]);
  }
  return { globalPhrases, byPage };
};

const collectSecretTitlePageIds = (db: DatabaseSync): Set<string> => {
  const secretTitleDbs = db
    .prepare('SELECT id FROM databases')
    .all()
    .map((r) => readStr(r, 'id'))
    .filter((id) => isDatabaseTitleColumnSecret(db, id));
  const masked = new Set<string>();
  if (secretTitleDbs.length === 0) return masked;
  const pageStmt = db.prepare(
    'SELECT id FROM pages WHERE database_id = ? UNION SELECT page_id FROM database_rows WHERE database_id = ?',
  );
  for (const dbId of secretTitleDbs) {
    for (const row of pageStmt.all(dbId, dbId)) masked.add(readStr(row, 'id'));
  }
  return masked;
};

function redactValue(
  value: string,
  ctx: RedactionContext,
  phrases: readonly string[],
  policy: Pick<RedactionContext, 'confirmedValues' | 'allowedFingerprints'> = ctx,
  people = ctx.hiddenPersonTerms,
) {
  return redactPlainValue(
    value,
    policy.confirmedValues,
    policy.allowedFingerprints,
    phrases,
    ctx.allUsers.length ? undefined : ctx.hiddenUserTerms,
    ctx.allUsers.length ? people : undefined,
  );
}

export function loadAssetNameRedactor(db: DatabaseSync, pageId: string) {
  const ctx = loadRedactionContext(db);
  const phrases = listSecretPhrasesForPageRecords(db, pageId).map((p) => p.phrase);
  return (asset: AssetRecord) => redactValue(asset.originalName, ctx, phrases);
}

export function loadBulkRedaction(db: DatabaseSync, lockedPageIds: ReadonlySet<string>) {
  const ctx = loadRedactionContext(db);
  const { globalPhrases, byPage } = buildBulkPhraseIndex(db);
  const secretTitles = collectSecretTitlePageIds(db);
  const findings = groupByPageId(listAllFindingRecords(db));
  const overrides = groupByPageId(listPageUserOverrideRecords(db));
  const decisions = groupByPageId(listNamesakeDecisionRecords(db));

  function phrases(id: string) {
    const local = byPage.get(id);
    return local ? [...globalPhrases, ...local] : globalPhrases;
  }

  function pageValue(id: string, value: string) {
    if (!value) return value;
    const records = findings.get(id);
    const policy = records ? applyPageFindingOverrides(ctx.allowedFingerprints, ctx.confirmedValues, records) : ctx;
    const pageOverrides = overrides.get(id);
    const namesakeDecisions = decisions.get(id);
    const hiddenPersonTerms =
      pageOverrides || namesakeDecisions
        ? buildPersonReplacementTerms(ctx.allUsers, { pageOverrides, namesakeDecisions })
        : ctx.hiddenPersonTerms;
    return redactValue(value, ctx, phrases(id), policy, hiddenPersonTerms);
  }

  function title(id: string, original: string | null) {
    if (original === null || lockedPageIds.has(id)) return '[SECRET PAGE]';
    return secretTitles.has(id) ? '[REDACTED:column]' : pageValue(id, original);
  }

  const assetName = (asset: AssetRecord) => redactValue(asset.originalName, ctx, phrases(asset.pageId));
  return { title, pageValue, assetName };
}
