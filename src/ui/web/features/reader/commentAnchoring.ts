import type { PageDiscussionItem } from '../../api/schemas.ts';

export interface PartitionedDiscussions {
  top: PageDiscussionItem[];
  inline: PageDiscussionItem[];
  total: number;
}

export function partitionPageDiscussions(
  discussions: readonly PageDiscussionItem[] | undefined,
  pageId: string,
): PartitionedDiscussions {
  const all = discussions ?? [];
  return {
    top: all.filter((d) => !d.context && (!d.blockId || d.blockId === pageId)),
    inline: all.filter((d) => Boolean(d.context) || Boolean(d.blockId && d.blockId !== pageId)),
    total: all.reduce((sum, d) => sum + d.comments.length, 0),
  };
}

export interface BlockCommentSlotRef {
  blockId: string;
  nestedBlockIds: readonly string[];
}

export interface BlockCommentAssignment {
  byBlockId: Map<string, PageDiscussionItem[]>;
  attachedIds: Set<string>;
  unattached: PageDiscussionItem[];
}

export function assignDiscussionsToBlockSlots(
  inlineDiscussions: readonly PageDiscussionItem[],
  slots: readonly BlockCommentSlotRef[],
): BlockCommentAssignment {
  const aliasToAnchor = new Map<string, string>();
  for (const slot of slots) {
    aliasToAnchor.set(slot.blockId, slot.blockId);
    for (const nestedId of slot.nestedBlockIds) {
      if (nestedId && !aliasToAnchor.has(nestedId)) aliasToAnchor.set(nestedId, slot.blockId);
    }
  }
  const byBlockId = new Map<string, PageDiscussionItem[]>();
  const attachedIds = new Set<string>();
  const unattached: PageDiscussionItem[] = [];
  for (const disc of inlineDiscussions) {
    const anchor = disc.blockId ? aliasToAnchor.get(disc.blockId) : undefined;
    if (!anchor) {
      unattached.push(disc);
      continue;
    }
    const list = byBlockId.get(anchor) ?? [];
    list.push(disc);
    byBlockId.set(anchor, list);
    attachedIds.add(disc.id);
  }
  return { byBlockId, attachedIds, unattached };
}
