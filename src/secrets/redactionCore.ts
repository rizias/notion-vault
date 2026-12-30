import type { DatabaseSync } from 'node:sqlite';
import { decodeMarkdownDestination } from '../markdown/index.js';
import { buildDualLinks, normalizeNotionId } from '../storage/links.js';
import {
  findTitleColumnKey,
  parseDatabaseSchemaStrict,
  parseSecretColumnsStrict,
  readOptStr,
  readStr,
  readStrictStr,
} from '../storage/rowParsers.js';
import { listHiddenBlockIdSet, listPageBlockRecords, listRemotePageBlockRecords } from '../storage/vaultBlocks.js';
import { getPageRecord } from '../storage/vaultPages.js';
import {
  listPageFindingRecords,
  listSecretPhrasesForPageRecords,
  listSecretRuleRecords,
} from '../storage/vaultSecrets.js';
import { listFindingBoundaryRecords } from '../storage/vaultPrivacy.js';
import { listSecretUserRecords, listUserRecords } from '../storage/vaultUsers.js';
import type { FindingBoundaryMode, PageRecord, SecretRuleRecord, UserRecord } from '../storage/vaultTypes.js';
import { extractConfirmedLiterals } from './assetScanner.js';
import { resolveBoundarySpan } from './boundaries.js';
import { type ConfirmedLiteralSecret, DETECTED_SECRET_KINDS, detectSecrets } from './detector.js';
import { buildPersonReplacementTerms, loadPersonTermsForPage, type PersonReplacementTerm } from './personRedaction.js';
import { isPageEffectivelyLocked, listRowDatabaseIds } from './policy.js';
import { type AgentAssetView, collectSecretAssetIdsForText, toAgentAssetView } from './redactionAssets.js';
import { type RedactionItem, redactMarkdown, redactPlainValue } from './redactor.js';

export { findTitleColumnKey, listRowDatabaseIds, toAgentAssetView };
export type { AgentAssetView };

export interface RedactionUiOpts {
  uiHost: string;
  uiPort: number;
}

export interface AgentPageView {
  docId?: number;
  id: string;
  parentId: string | null;
  title: string;
  isDatabaseRow: boolean;
  databaseId: string | null;
  isSecretLocked: boolean;
  agentHint: string;
  redactedMarkdown: string;
  redactions: RedactionItem[];
  remoteEditedAt: string | null;
  syncedAt: string | null;
  syncStatus: string;
  origin: string;
  position: number;
}

export interface RedactionContext {
  rules: SecretRuleRecord[];
  confirmedValues: ConfirmedLiteralSecret[];
  allowedFingerprints: Set<string>;
  hiddenUserTerms: string[];
  hiddenPersonTerms: PersonReplacementTerm[];
  allUsers: UserRecord[];
  findingBoundaries: Map<string, FindingBoundaryMode>;
  lockedPageIds?: ReadonlySet<string>;
  lockedRelationTitles?: readonly string[];
}

export const buildHiddenUserTerms = (users: readonly UserRecord[]): string[] => {
  const terms = new Set<string>();
  for (const user of users) {
    if (!user.isSecret) continue;
    const name = user.name.trim();
    if (name !== '') {
      terms.add(`@${name}`);
      terms.add(name);
    }
    const email = user.email?.trim() ?? '';
    if (email !== '') terms.add(email);
    for (const alias of user.aliases ?? []) {
      const clean = alias.trim();
      if (clean !== '') terms.add(clean);
    }
    const id = user.id.trim();
    if (id !== '') {
      terms.add(id);
      const compact = id.replaceAll('-', '');
      if (compact.length === 32 && /^[0-9a-f]{32}$/i.test(compact)) terms.add(compact.toLowerCase());
    }
  }
  return [...terms].sort((a, b) => b.length - a.length);
};

export function loadRedactionContext(db: DatabaseSync): RedactionContext {
  const rules = listSecretRuleRecords(db);
  const allUsers = listUserRecords(db);
  const secretUsers = allUsers.length > 0 ? allUsers.filter((u) => u.isSecret) : listSecretUserRecords(db);
  const boundaries = new Map<string, FindingBoundaryMode>();
  for (const b of listFindingBoundaryRecords(db)) boundaries.set(b.fingerprint, b.boundary);
  return {
    rules,
    confirmedValues: extractConfirmedLiterals(rules),
    allowedFingerprints: new Set(rules.filter((r) => r.status === 'allowed').map((r) => r.fingerprint)),
    hiddenUserTerms: buildHiddenUserTerms(secretUsers),
    hiddenPersonTerms: buildPersonReplacementTerms(allUsers),
    allUsers,
    findingBoundaries: boundaries,
  };
}

export function hasCorruptDatabaseSecrecyMetadata(db: DatabaseSync, databaseId: string): boolean {
  const row = db.prepare('SELECT schema_json, secret_columns_json FROM databases WHERE id = ?').get(databaseId);
  if (!row) return false;
  const colsRaw = readStrictStr(row, 'secret_columns_json');
  const schemaRaw = readStrictStr(row, 'schema_json');
  if (colsRaw === null || schemaRaw === null) return true;
  const colsOk = parseSecretColumnsStrict(colsRaw) !== null;
  const schemaOk = parseDatabaseSchemaStrict(schemaRaw) !== null;
  return !colsOk || !schemaOk;
}

export function isDatabaseTitleColumnSecret(db: DatabaseSync, databaseId: string | null): boolean {
  if (!databaseId) return false;
  const row = db.prepare('SELECT schema_json, secret_columns_json FROM databases WHERE id = ?').get(databaseId);
  if (!row) return false;
  const colsRaw = readStrictStr(row, 'secret_columns_json');
  const schemaRaw = readStrictStr(row, 'schema_json');
  if (colsRaw === null || schemaRaw === null) return true;
  const secretCols = parseSecretColumnsStrict(colsRaw);
  const schema = parseDatabaseSchemaStrict(schemaRaw);
  if (!secretCols || !schema) return true;
  if (secretCols.length === 0) return false;
  return secretCols.includes(findTitleColumnKey(schema));
}

const pushHiddenFromList = (
  list: readonly { blockId: string; markdown: string }[],
  hiddenIds: ReadonlySet<string>,
  seen: Set<string>,
  snippets: { blockId: string; markdown: string }[],
): void => {
  for (const block of list) {
    const key = `${block.blockId}:${block.markdown}`;
    if (!hiddenIds.has(block.blockId) || block.markdown.trim() === '' || seen.has(key)) continue;
    seen.add(key);
    snippets.push({ blockId: block.blockId, markdown: block.markdown });
  }
};

const collectHiddenBlockSnippets = (db: DatabaseSync, pageId: string): { blockId: string; markdown: string }[] => {
  const hiddenIds = listHiddenBlockIdSet(db, pageId);
  if (hiddenIds.size === 0) return [];
  const snippets: { blockId: string; markdown: string }[] = [];
  const seen = new Set<string>();
  pushHiddenFromList(listPageBlockRecords(db, pageId), hiddenIds, seen, snippets);
  pushHiddenFromList(listRemotePageBlockRecords(db, pageId), hiddenIds, seen, snippets);
  return snippets;
};

const resolveLockedLinkReplacement = (db: DatabaseSync, normId: string): string | null => {
  const row = db.prepare('SELECT id, database_id FROM pages WHERE id = ?').get(normId);
  const targetId = row ? readStr(row, 'id', normId) : normId;
  if (isPageEffectivelyLocked(db, targetId)) return '[SECRET PAGE]';
  const dbIds = listRowDatabaseIds(db, targetId, row ? readOptStr(row, 'database_id') : null);
  return dbIds.some((dbId) => isDatabaseTitleColumnSecret(db, dbId)) ? '[REDACTED:column]' : null;
};

const recordLockedLinkTitle = (db: DatabaseSync, rawId: string, out: Map<string, string>): void => {
  const normId = (normalizeNotionId(rawId) ?? rawId).toLowerCase();
  if (!normId || out.has(normId)) return;
  const replacement = resolveLockedLinkReplacement(db, normId);
  if (!replacement) return;
  out.set(normId, replacement);
  if (rawId !== normId) out.set(rawId, replacement);
};

const joinBlockTexts = (blocks: readonly { markdown: string }[]): string =>
  blocks.map((b) => b.markdown.replace(/\r\n/g, '\n')).join('\n\n');

const hasMissingHiddenCoverage = (
  hiddenIds: ReadonlySet<string>,
  blocks: readonly { blockId: string; markdown: string }[],
  normText: string,
): boolean => {
  const presentIds = new Set(blocks.map((b) => b.blockId));
  for (const id of hiddenIds) {
    if (!presentIds.has(id)) return true;
  }
  return blocks.some(
    (b) =>
      hiddenIds.has(b.blockId) &&
      b.markdown.trim() !== '' &&
      !normText.includes(b.markdown.replace(/\r\n/g, '\n').trim()),
  );
};

const hasLocalHiddenMismatch = (
  hiddenIds: ReadonlySet<string>,
  local: readonly { blockId: string; markdown: string }[],
  normText: string,
): boolean => {
  const localById = new Map(local.map((b) => [b.blockId, b.markdown]));
  for (const id of hiddenIds) {
    if (!localById.has(id)) return true;
    const localMd = (localById.get(id) ?? '').replace(/\r\n/g, '\n').trim();
    if (localMd === '') return true;
    if (!normText.includes(localMd)) return true;
  }
  return false;
};

const hasMissingOrEmptyHidden = (
  hiddenIds: ReadonlySet<string>,
  blocks: readonly { blockId: string; markdown: string }[],
): boolean => {
  const byId = new Map(blocks.map((b) => [b.blockId, b.markdown.replace(/\r\n/g, '\n').trim()]));
  for (const id of hiddenIds) {
    const md = byId.get(id);
    if (md === undefined || md === '') return true;
  }
  return false;
};

const hasUnresolvedHiddenBlocks = (db: DatabaseSync, pageId: string, normText: string): boolean => {
  const hiddenIds = listHiddenBlockIdSet(db, pageId);
  if (hiddenIds.size === 0) return false;
  const local = listPageBlockRecords(db, pageId);
  const remote = listRemotePageBlockRecords(db, pageId);
  if (local.length === 0 && remote.length === 0) return true;
  if (local.length > 0) {
    if (hasMissingOrEmptyHidden(hiddenIds, local)) return true;
    if (normText === joinBlockTexts(local)) return false;
    return hasLocalHiddenMismatch(hiddenIds, local, normText);
  }
  if (hasMissingOrEmptyHidden(hiddenIds, remote)) return true;
  if (!hasMissingHiddenCoverage(hiddenIds, remote, normText)) return false;
  return normText !== joinBlockTexts(remote);
};

const makeUnresolvedHiddenResult = (page: PageRecord, uiOpts: RedactionUiOpts) => {
  const links = buildDualLinks(page.id, uiOpts.uiHost, uiOpts.uiPort, page.origin, 'secret-1');
  const redaction: RedactionItem = {
    index: 1,
    kind: 'block',
    placeholder: '[SECRET PAGE]',
    ...links,
    detail: 'unresolved_hidden_blocks',
  };
  return { redactedMarkdown: '[SECRET PAGE]', redactions: [redaction] };
};

const safeDecodeComponent = (raw: string): string => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

export const collectLockedLinkTitles = (db: DatabaseSync, text: string): Map<string, string> => {
  const out = new Map<string, string>();
  const decoded = decodeMarkdownDestination(text);
  const re = /notion-page:([^)\s?#"'<>]+)/gi;
  let match = re.exec(decoded);
  while (match !== null) {
    const rawId = match[1] ?? '';
    const unpct = safeDecodeComponent(rawId).toLowerCase();
    recordLockedLinkTitle(db, unpct, out);
    const mapped = out.get(unpct) ?? out.get((normalizeNotionId(unpct) ?? unpct).toLowerCase());
    if (mapped && rawId.toLowerCase() !== unpct) out.set(rawId.toLowerCase(), mapped);
    match = re.exec(decoded);
  }
  return out;
};

export const applyPageFindingOverrides = (
  baseAllowed: ReadonlySet<string>,
  baseConfirmed: RedactionContext['confirmedValues'],
  pageFindings: ReturnType<typeof listPageFindingRecords>,
) => {
  const allowedFingerprints = new Set(baseAllowed);
  const pageAllowedFps = new Set<string>();
  const confirmedValues = [...baseConfirmed];
  const seenConfirmed = new Set(confirmedValues.map((c) => c.value));
  for (const f of pageFindings) {
    if (f.status === 'allowed') {
      allowedFingerprints.add(f.fingerprint);
      pageAllowedFps.add(f.fingerprint);
      continue;
    }
    allowedFingerprints.delete(f.fingerprint);
    if (f.status === 'confirmed' && f.secretValue && !seenConfirmed.has(f.secretValue)) {
      seenConfirmed.add(f.secretValue);
      confirmedValues.push({ value: f.secretValue, kind: f.kind, fingerprint: f.fingerprint });
    }
  }
  const filteredConfirmed =
    pageAllowedFps.size > 0
      ? confirmedValues.filter((c) => !c.fingerprint || !pageAllowedFps.has(c.fingerprint))
      : confirmedValues;
  return { allowedFingerprints, confirmedValues: filteredConfirmed };
};

export const filterActivePageFindings = (
  normText: string,
  pageFindings: ReturnType<typeof listPageFindingRecords>,
  findingBoundaries: ReadonlyMap<string, FindingBoundaryMode>,
) => {
  const freshFingerprints = new Set(detectSecrets(normText).map((h) => h.fingerprint));
  return pageFindings
    .filter(
      (f) =>
        f.status !== 'allowed' &&
        (f.status === 'confirmed' || !DETECTED_SECRET_KINDS.has(f.kind) || freshFingerprints.has(f.fingerprint)),
    )
    .map((f) => {
      const mode = findingBoundaries.get(f.fingerprint);
      if (!mode || mode === 'secret_only') return f;
      const span = resolveBoundarySpan(normText, f, mode);
      return { ...f, startOffset: span.start, endOffset: span.end };
    });
};

export interface RedactTextForPageInput {
  page: PageRecord;
  text: string;
  uiOpts: RedactionUiOpts;
  ctx?: RedactionContext;
}

export function redactTextForPageDb(db: DatabaseSync, input: RedactTextForPageInput) {
  const { page, text, uiOpts } = input;
  const normInput = text.replace(/\r\n/g, '\n');
  if (hasUnresolvedHiddenBlocks(db, page.id, normInput)) return makeUnresolvedHiddenResult(page, uiOpts);
  const rctx = input.ctx ?? loadRedactionContext(db);
  const pageLocked = rctx.lockedPageIds ? rctx.lockedPageIds.has(page.id) : isPageEffectivelyLocked(db, page.id);
  const secretAssetIds = collectSecretAssetIdsForText(db, page.id, pageLocked, text);
  const phrases = listSecretPhrasesForPageRecords(db, page.id).map((p) => p.phrase);
  const pageFindings = listPageFindingRecords(db, page.id);
  const { allowedFingerprints, confirmedValues } = applyPageFindingOverrides(
    rctx.allowedFingerprints,
    rctx.confirmedValues,
    pageFindings,
  );
  const sameAsLocal = normInput === page.localMarkdown.replace(/\r\n/g, '\n');
  const blockedFindings = sameAsLocal ? filterActivePageFindings(normInput, pageFindings, rctx.findingBoundaries) : [];
  const pagePersonTerms = loadPersonTermsForPage(db, page.id, rctx.allUsers);
  const usePagePersons = rctx.allUsers.length > 0;
  return redactMarkdown({
    pageId: page.id,
    markdown: text,
    uiHost: uiOpts.uiHost,
    uiPort: uiOpts.uiPort,
    origin: page.origin,
    secretAssetIds,
    blockedFindings,
    confirmedValues,
    allowedFingerprints,
    hiddenBlockSnippets: collectHiddenBlockSnippets(db, page.id),
    manualPhrases: phrases,
    hiddenUserTerms: usePagePersons ? undefined : rctx.hiddenUserTerms,
    hiddenPersonTerms: usePagePersons ? pagePersonTerms : undefined,
    lockedLinkTitles: collectLockedLinkTitles(db, text),
  });
}

export const buildPageView = (
  page: Omit<PageRecord, 'baseMarkdown' | 'localMarkdown' | 'remoteMarkdown'>,
  fields: { title: string; locked: boolean; safeHint: string; redactedMarkdown: string; redactions: RedactionItem[] },
): AgentPageView => ({
  docId: page.docId,
  id: page.id,
  parentId: page.parentId,
  title: fields.title,
  isDatabaseRow: page.isDatabaseRow,
  databaseId: page.databaseId,
  isSecretLocked: fields.locked,
  agentHint: fields.safeHint.trim(),
  redactedMarkdown: fields.redactedMarkdown,
  redactions: fields.redactions,
  remoteEditedAt: page.remoteEditedAt,
  syncedAt: page.syncedAt,
  syncStatus: page.syncStatus,
  origin: page.origin,
  position: page.position,
});

export function redactPageForAgentDb(
  db: DatabaseSync,
  pageId: string,
  uiOpts: RedactionUiOpts,
  ctx?: RedactionContext,
): AgentPageView | undefined {
  const page = getPageRecord(db, pageId);
  if (!page) return undefined;
  const rctx = ctx ?? loadRedactionContext(db);
  const pageFindings = listPageFindingRecords(db, page.id);
  const { allowedFingerprints, confirmedValues } = applyPageFindingOverrides(
    rctx.allowedFingerprints,
    rctx.confirmedValues,
    pageFindings,
  );
  const phrases = listSecretPhrasesForPageRecords(db, page.id).map((p) => p.phrase);
  const locked = rctx.lockedPageIds ? rctx.lockedPageIds.has(page.id) : isPageEffectivelyLocked(db, page.id);
  const pagePersonTerms = loadPersonTermsForPage(db, page.id, rctx.allUsers);
  const usePagePersons = rctx.allUsers.length > 0;
  const safeHint = redactPlainValue(
    page.agentHint ?? '',
    confirmedValues,
    allowedFingerprints,
    phrases,
    usePagePersons ? undefined : rctx.hiddenUserTerms,
    usePagePersons ? pagePersonTerms : undefined,
  );
  const emptyBody = { redactedMarkdown: '', redactions: [] };
  if (locked) return buildPageView(page, { title: '[SECRET PAGE]', locked: true, safeHint, ...emptyBody });
  const titleMasked = listRowDatabaseIds(db, page.id, page.databaseId).some((dbId) =>
    isDatabaseTitleColumnSecret(db, dbId),
  );
  const title = titleMasked
    ? '[REDACTED:column]'
    : redactPlainValue(
        page.title,
        confirmedValues,
        allowedFingerprints,
        phrases,
        usePagePersons ? undefined : rctx.hiddenUserTerms,
        usePagePersons ? pagePersonTerms : undefined,
      );
  const redacted = redactTextForPageDb(db, { page, text: page.localMarkdown, uiOpts, ctx: rctx });
  return buildPageView(page, { title, locked: false, safeHint, ...redacted });
}
