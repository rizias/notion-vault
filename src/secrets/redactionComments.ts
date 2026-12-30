import type { DatabaseSync } from 'node:sqlite';
import { listHiddenBlockIdSet } from '../storage/vaultBlocks.js';
import { listPageDiscussionsRecords } from '../storage/vaultComments.js';
import { listPageUserOverrideRecords } from '../storage/vaultPrivacy.js';
import { listPageFindingRecords, listSecretPhrasesForPageRecords } from '../storage/vaultSecrets.js';
import type { PageCommentRecord, PageDiscussionRecord } from '../storage/vaultTypes.js';
import {
  computeEffectiveHiddenUserMap,
  loadPersonTermsForPage,
  type PersonReplacementTerm,
} from './personRedaction.js';
import { isPageEffectivelyLocked } from './policy.js';
import { collectSecretAssetIdsForText } from './redactionAssets.js';
import {
  applyPageFindingOverrides,
  collectLockedLinkTitles,
  loadRedactionContext,
  type RedactionContext,
} from './redactionCore.js';
import { redactMarkdown } from './redactor.js';

interface CommentRedactCtx {
  db: DatabaseSync;
  pageId: string;
  rctx: RedactionContext;
  confirmedValues: RedactionContext['confirmedValues'];
  allowedFingerprints: ReadonlySet<string>;
  phrases: readonly string[];
  personTerms: readonly PersonReplacementTerm[];
  hiddenAuthorLabels: ReadonlyMap<string, string>;
}

const redactText = (text: string, ctx: CommentRedactCtx): string => {
  if (text === '') return '';
  const usePagePersons = ctx.rctx.allUsers.length > 0;
  return redactMarkdown({
    pageId: ctx.pageId,
    markdown: text,
    uiHost: '127.0.0.1',
    uiPort: 0,
    origin: 'https://www.notion.so',
    secretAssetIds: collectSecretAssetIdsForText(ctx.db, ctx.pageId, false, text),
    blockedFindings: [],
    confirmedValues: ctx.confirmedValues,
    allowedFingerprints: ctx.allowedFingerprints,
    manualPhrases: ctx.phrases,
    hiddenUserTerms: usePagePersons ? undefined : ctx.rctx.hiddenUserTerms,
    hiddenPersonTerms: usePagePersons ? ctx.personTerms : undefined,
    lockedLinkTitles: collectLockedLinkTitles(ctx.db, text),
  }).redactedMarkdown;
};

const buildHiddenAuthorLabels = (hiddenMap: ReturnType<typeof computeEffectiveHiddenUserMap>): Map<string, string> => {
  const map = new Map<string, string>();
  for (const [id, user] of hiddenMap.entries()) {
    map.set(id, user.pseudonym?.trim() || '[REDACTED:person]');
  }
  return map;
};

const redactSingleComment = (comment: PageCommentRecord, ctx: CommentRedactCtx): PageCommentRecord => {
  const hiddenLabel = comment.authorId ? ctx.hiddenAuthorLabels.get(comment.authorId) : undefined;
  const redactedAuthor = hiddenLabel ? hiddenLabel : comment.authorName ? redactText(comment.authorName, ctx) : null;
  return { ...comment, authorName: redactedAuthor, markdown: redactText(comment.markdown, ctx) };
};

export function redactPageDiscussionsForAgentDb(db: DatabaseSync, pageId: string): PageDiscussionRecord[] {
  if (isPageEffectivelyLocked(db, pageId)) return [];
  const discussions = listPageDiscussionsRecords(db, pageId);
  if (discussions.length === 0) return [];
  const hiddenBlockIds = listHiddenBlockIdSet(db, pageId);
  const visible =
    hiddenBlockIds.size > 0
      ? discussions.filter((disc) => !disc.blockId || !hiddenBlockIds.has(disc.blockId))
      : discussions;
  if (visible.length === 0) return [];
  const rctx = loadRedactionContext(db);
  const pageCtx = applyPageFindingOverrides(
    rctx.allowedFingerprints,
    rctx.confirmedValues,
    listPageFindingRecords(db, pageId),
  );
  const overrides = listPageUserOverrideRecords(db, pageId);
  const hiddenMap = computeEffectiveHiddenUserMap(rctx.allUsers, overrides);
  const hiddenAuthorLabels = buildHiddenAuthorLabels(hiddenMap);
  const personTerms = loadPersonTermsForPage(db, pageId, rctx.allUsers);
  const phrases = listSecretPhrasesForPageRecords(db, pageId).map((p) => p.phrase);
  const ctx: CommentRedactCtx = {
    db,
    pageId,
    rctx,
    confirmedValues: pageCtx.confirmedValues,
    allowedFingerprints: pageCtx.allowedFingerprints,
    phrases,
    personTerms,
    hiddenAuthorLabels,
  };
  return visible.map((disc) => ({
    ...disc,
    context: disc.context ? redactText(disc.context, ctx) : null,
    comments: disc.comments.map((comment) => redactSingleComment(comment, ctx)),
  }));
}
