import { normalizeNotionId } from '../../storage/links.js';

export type NotionRichTextPart = [string, unknown[]?];

export interface NotionBlockRecord {
  id: string;
  type: string;
  version?: number;
  alive?: boolean;
  space_id?: string;
  parent_id?: string;
  parent_table?: string;
  collection_id?: string;
  view_ids?: string[];
  content?: string[];
  created_time?: number;
  last_edited_time?: number;
  created_by_id?: string;
  last_edited_by_id?: string;
  discussions?: string[];
  properties?: Record<string, unknown>;
  format?: Record<string, unknown>;
}

export interface NotionSchemaOption {
  id?: string;
  value?: string;
  color?: string;
}

export interface NotionSchemaStatusGroup {
  id?: string;
  name?: string;
  color?: string;
  optionIds?: string[];
}

export interface NotionCollectionRecord {
  id?: string;
  parent_id?: string;
  parent_table?: string;
  name?: NotionRichTextPart[];
  icon?: string;
  cover?: string;
  schema?: Record<
    string,
    { name?: string; type?: string; options?: NotionSchemaOption[]; groups?: NotionSchemaStatusGroup[] }
  >;
}

export interface NotionCollectionViewRecord {
  id?: string;
  name?: string;
  type?: string;
  page_sort?: string[];
  format?: Record<string, unknown> & { collection_pointer?: { id?: string; spaceId?: string } };
  query2?: Record<string, unknown>;
  collection_pointer?: { id?: string; spaceId?: string };
}

export interface NotionDiscussionRecord {
  id?: string;
  parent_id?: string;
  parent_table?: string;
  context?: unknown;
  resolved?: boolean;
  comments?: string[];
  alive?: boolean;
}

export interface NotionCommentRecord {
  id?: string;
  parent_id?: string;
  parent_table?: string;
  text?: unknown;
  created_time?: number;
  last_edited_time?: number;
  created_by_id?: string;
  alive?: boolean;
}

export interface NotionRecordMap {
  block: Record<string, NotionBlockRecord>;
  collection: Record<string, NotionCollectionRecord>;
  collection_view?: Record<string, NotionCollectionViewRecord>;
  discussion?: Record<string, NotionDiscussionRecord>;
  comment?: Record<string, NotionCommentRecord>;
  users?: ReadonlyMap<string, { id: string; name: string }>;
}

export const extractPlainText = (property: unknown): string => {
  if (!Array.isArray(property)) return '';
  return property
    .map((part) => (Array.isArray(part) && typeof part[0] === 'string' ? part[0] : ''))
    .join('')
    .trim();
};

const readMentionUserId = (mark: unknown): string | null => {
  if (!Array.isArray(mark)) return null;
  if (mark[0] === 'u' && typeof mark[1] === 'string') return mark[1];
  if (mark[0] === '‣' && Array.isArray(mark[1]) && mark[1][0] === 'u' && typeof mark[1][1] === 'string') {
    return mark[1][1];
  }
  return null;
};

export const extractPlainTextWithUsers = (
  property: unknown,
  users?: ReadonlyMap<string, { id: string; name: string }>,
): string => {
  if (!Array.isArray(property)) return '';
  const out: string[] = [];
  for (const part of property) {
    if (!Array.isArray(part) || typeof part[0] !== 'string') continue;
    const marks = Array.isArray(part[1]) ? part[1] : [];
    const uid = marks.map(readMentionUserId).find((id) => id !== null);
    if (uid) {
      const norm = normalizeNotionId(uid) ?? uid;
      const name = users?.get(norm)?.name.trim();
      out.push(name ? `@${name}` : `@${norm}`);
    } else {
      out.push(part[0]);
    }
  }
  return out.join('').trim();
};

export const extractLinkedPageId = (href: string, origin: string): string | null => {
  if (href.startsWith('/')) return normalizeNotionId(href);
  try {
    const url = new URL(href, origin);
    if (/(^|\.)notion\.(so|com|site)$/i.test(url.hostname)) return normalizeNotionId(url.pathname);
  } catch {
    return null;
  }
  return null;
};

const lookupTitle = (id: string, map?: NotionRecordMap): string => {
  const title = map ? extractPlainText(map.block[id]?.properties?.title) : '';
  return title || id;
};

const WRAP_TAGS: Record<string, string> = { b: '**', i: '*', s: '~~', c: '`', _: '++' };

const formatDateMention = (value: unknown): string => {
  if (value && typeof value === 'object' && 'start_date' in value) {
    const start = value.start_date;
    if (typeof start === 'string' && start !== '') return `@${start}`;
  }
  return '';
};

const lookupUserLabel = (rawId: string, map?: NotionRecordMap): string => {
  const target = normalizeNotionId(rawId) ?? rawId;
  const cached = map?.users?.get(target)?.name || map?.users?.get(rawId)?.name;
  return cached ? `@${cached}` : `@${target}`;
};

const applyMentionMark = (
  text: string,
  tag: string,
  value: unknown,
  links: Set<string>,
  map?: NotionRecordMap,
): string | null => {
  if (tag === 'p' && typeof value === 'string') {
    const target = normalizeNotionId(value);
    if (!target) return text;
    links.add(target);
    return `[${lookupTitle(target, map)}](notion-page:${target})`;
  }
  if (tag === 'u' && typeof value === 'string') return lookupUserLabel(value, map);
  if (tag === '‣' && Array.isArray(value)) {
    const kind: unknown = value[0];
    const arg: unknown = value[1];
    if (kind === 'p' && typeof arg === 'string') {
      const target = normalizeNotionId(arg);
      if (!target) return text;
      links.add(target);
      return `[${lookupTitle(target, map)}](notion-page:${target})`;
    }
    if (kind === 'u' && typeof arg === 'string') return lookupUserLabel(arg, map);
    if (kind === 'd') return formatDateMention(arg) || text;
  }
  return null;
};

const wrapSingleLine = (text: string, wrapper: string): string => {
  const m = /^([\s\u00A0]*)([\s\S]*?)([\s\u00A0]*)$/.exec(text);
  const lead = m?.[1] ?? '';
  const core = m?.[2] ?? '';
  const trail = m?.[3] ?? '';
  if (core === '') return text;
  return `${lead}${wrapper}${core}${wrapper}${trail}`;
};

const wrapWithTrimmedSpace = (text: string, wrapper: string): string => {
  if (!text.includes('\n')) return wrapSingleLine(text, wrapper);
  return text
    .split('\n')
    .map((line) => wrapSingleLine(line, wrapper))
    .join('\n');
};

const applySingleMark = (
  text: string,
  mark: unknown,
  origin: string,
  links: Set<string>,
  map?: NotionRecordMap,
): string => {
  if (!Array.isArray(mark)) return text;
  const tag = typeof mark[0] === 'string' ? mark[0] : '';
  const wrapper = WRAP_TAGS[tag];
  if (wrapper !== undefined) {
    return tag === 'c' ? `${wrapper}${text}${wrapper}` : wrapWithTrimmedSpace(text, wrapper);
  }
  if (tag === 'h' && typeof mark[1] === 'string') return `{{color:${mark[1]}|${text}}}`;
  if (tag === 'e' && typeof mark[1] === 'string') return `$${mark[1]}$`;
  const mention = applyMentionMark(text, tag, mark[1], links, map);
  if (mention !== null) return mention;
  if (tag === 'a' && typeof mark[1] === 'string') {
    const target = extractLinkedPageId(mark[1], origin);
    if (target) {
      links.add(target);
      return `[${text}](notion-page:${target})`;
    }
    return `[${text}](${mark[1]})`;
  }
  return text;
};

const markPriority = (mark: unknown): number => {
  const tag = Array.isArray(mark) && typeof mark[0] === 'string' ? mark[0] : '';
  if (tag === 'c' || tag === 'e') return 0;
  if (WRAP_TAGS[tag] !== undefined) return 1;
  if (tag === 'h') return 2;
  return 3;
};

const styleKey = (marks: readonly unknown[]): string | null => {
  if (marks.length === 0) return '';
  const styles = new Set<string>();
  for (const mark of marks) {
    if (!Array.isArray(mark) || typeof mark[0] !== 'string') return null;
    const tag = mark[0];
    if (Object.hasOwn(WRAP_TAGS, tag)) styles.add(tag);
    else if (tag === 'h' && typeof mark[1] === 'string') styles.add(`h:${mark[1]}`);
    else return null;
  }
  return JSON.stringify([...styles].sort());
};

const coalesceTextParts = (property: readonly unknown[]): NotionRichTextPart[] => {
  const parts: NotionRichTextPart[] = [];
  let previousKey: string | null = null;
  for (const part of property) {
    if (!Array.isArray(part) || typeof part[0] !== 'string') {
      previousKey = null;
      continue;
    }
    const marks: unknown[] = Array.isArray(part[1]) ? part[1] : [];
    const key = styleKey(marks);
    const previous = parts.at(-1);
    if (previous && key !== null && key === previousKey) previous[0] += part[0];
    else parts.push([part[0], marks]);
    previousKey = key;
  }
  return parts;
};

export const renderRichText = (
  property: unknown,
  origin: string,
  links: Set<string>,
  map?: NotionRecordMap,
): string => {
  if (!Array.isArray(property)) return '';
  return coalesceTextParts(property)
    .map(([text, marks]) => {
      if (!marks?.length) return text;
      const ordered = [...marks].sort((a, b) => markPriority(a) - markPriority(b));
      return ordered.reduce<string>((acc, mark) => applySingleMark(acc, mark, origin, links, map), text);
    })
    .join('');
};
