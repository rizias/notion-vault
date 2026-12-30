import { formatHostForUrl } from '../config/schema.js';

export interface DualLinks {
  localUrl: string;
  notionUrl: string;
}

export interface ParsedNotionUrlTarget {
  id: string;
  viewId?: string;
  blockId?: string;
}

const UUID_REGEX = /(?<![a-f0-9])[a-f0-9]{8}-?[a-f0-9]{4}-?[a-f0-9]{4}-?[a-f0-9]{4}-?[a-f0-9]{12}(?![a-f0-9])/gi;
const STANDALONE_ID_RE = /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;
const NOTION_LINK_RE = /^(?:https?:\/\/(?:[a-z0-9-]+\.)*notion\.(?:so|site|com)\/|notion:\/\/|notion-page:)/i;
const SLUG_OR_CUSTOM_DOMAIN_PATH_RE =
  /(?:^https?:\/\/[^/\s]+|^)\/[^?\s#]*?(?:^|[/-])(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;
const TRAILING_UUID_SLUG_RE = /-?(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;
const SAFE_TOKEN_RE = /^[a-z0-9_-]{1,64}$/i;

const extractLastUuid = (text: string): string | null => {
  const matches = text.match(UUID_REGEX);
  const last = matches?.at(-1);
  if (!last) return null;
  const hex = last.replaceAll('-', '').toLowerCase();
  if (hex.length !== 32) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const normalizeOptionalToken = (raw: string | null | undefined): string | undefined => {
  const clean = (raw ?? '').trim();
  if (!clean) return undefined;
  const uuid = extractLastUuid(clean);
  if (uuid && STANDALONE_ID_RE.test(clean)) return uuid;
  return SAFE_TOKEN_RE.test(clean) ? clean : undefined;
};

const safeDecodeSegment = (raw: string): string => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

export function extractNotionUrlTitleHint(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const withoutHash = trimmed.split('#', 1)[0] ?? trimmed;
  const queryIdx = withoutHash.indexOf('?');
  const basePart = (queryIdx === -1 ? withoutHash : withoutHash.slice(0, queryIdx)).trim();
  const queryParams = queryIdx === -1 ? null : new URLSearchParams(withoutHash.slice(queryIdx + 1));
  const peekParam = queryParams?.get('p') ?? '';
  const source = peekParam && extractLastUuid(peekParam) ? peekParam : basePart;
  const seg = source.replace(/\/+$/, '').split('/').at(-1) ?? '';
  if (!seg || STANDALONE_ID_RE.test(seg)) return null;
  const withoutId = safeDecodeSegment(seg).replace(TRAILING_UUID_SLUG_RE, '').replace(/[-_]+/g, ' ').trim();
  return withoutId !== '' ? withoutId : null;
}

const looksLikeNotionTargetInput = (trimmed: string, basePart: string): boolean =>
  NOTION_LINK_RE.test(trimmed) || STANDALONE_ID_RE.test(basePart) || SLUG_OR_CUSTOM_DOMAIN_PATH_RE.test(basePart);

export function parseNotionUrlTarget(input: string): ParsedNotionUrlTarget | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  const rawHash = hashIdx === -1 ? '' : trimmed.slice(hashIdx + 1).trim();
  const queryIdx = beforeHash.indexOf('?');
  const basePart = (queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx)).trim();
  if (!looksLikeNotionTargetInput(trimmed, basePart)) return null;
  const id = normalizeNotionId(trimmed);
  if (!id) return null;
  const rawView = queryIdx === -1 ? null : new URLSearchParams(beforeHash.slice(queryIdx + 1)).get('v');
  const strippedHash = rawHash.toLowerCase().startsWith('block-') ? rawHash.slice(6) : rawHash;
  const viewId = normalizeOptionalToken(rawView);
  const blockId = normalizeOptionalToken(strippedHash);
  return { id, ...(viewId ? { viewId } : {}), ...(blockId ? { blockId } : {}) };
}

export function normalizeNotionId(input: string): string | null {
  const withoutHash = input.split('#', 1)[0] ?? input;
  const queryIdx = withoutHash.indexOf('?');
  if (queryIdx !== -1) {
    const peek = new URLSearchParams(withoutHash.slice(queryIdx + 1)).get('p');
    const peekId = peek ? extractLastUuid(peek) : null;
    if (peekId) return peekId;
  }
  const base = queryIdx === -1 ? withoutHash : withoutHash.slice(0, queryIdx);
  return extractLastUuid(base);
}

export function compactNotionId(id: string): string {
  const normalized = normalizeNotionId(id);
  return (normalized ?? id).replaceAll('-', '');
}

export function buildDualLinks(
  pageId: string,
  uiHost = '127.0.0.1',
  uiPort = 4321,
  origin = 'https://www.notion.so',
  anchor?: string,
): DualLinks {
  const normalized = normalizeNotionId(pageId) ?? pageId;
  const hash = anchor ? `#${anchor}` : '';
  const cleanOrigin = origin.replace(/\/+$/, '');
  return {
    localUrl: `http://${formatHostForUrl(uiHost)}:${uiPort}/page/${normalized}${hash}`,
    notionUrl: `${cleanOrigin}/${compactNotionId(normalized)}`,
  };
}
