import { z } from 'zod';
import { normalizeNotionId } from '../../storage/links.js';
import type { DatabaseSchemaColumn, DatabaseSchemaOption } from '../../storage/vaultTypes.js';
import type { RemoteUserRecord } from '../types.js';
import { extractLinkedPageId } from '../session/richText.js';

export const isJsonRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const extractOfficialParentId = (parent?: {
  type?: string;
  page_id?: string;
  database_id?: string;
  block_id?: string;
}): string | null => {
  if (parent?.type === 'page_id' && parent.page_id) return normalizeNotionId(parent.page_id);
  if (parent?.type === 'database_id' && parent.database_id) return normalizeNotionId(parent.database_id);
  return null;
};

export const INDEPENDENT_CHILD_TYPES = new Set(['child_page', 'child_database']);

const extractMediaUrl = (raw: unknown): string | null => {
  if (!isJsonRecord(raw) || typeof raw.type !== 'string') return null;
  if (raw.type === 'external' && isJsonRecord(raw.external) && typeof raw.external.url === 'string') {
    return raw.external.url;
  }
  if (raw.type === 'file' && isJsonRecord(raw.file) && typeof raw.file.url === 'string') {
    return raw.file.url;
  }
  return null;
};

export const parseOfficialIcon = (raw: unknown): string | null => {
  if (!isJsonRecord(raw) || typeof raw.type !== 'string') return null;
  if (raw.type === 'emoji' && typeof raw.emoji === 'string') return raw.emoji;
  return extractMediaUrl(raw);
};

export const parseOfficialCover = (raw: unknown): string | null => extractMediaUrl(raw);

const RichTextAnnotationsSchema = z
  .object({
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    strikethrough: z.boolean().optional(),
    underline: z.boolean().optional(),
    code: z.boolean().optional(),
    color: z.string().optional(),
  })
  .passthrough();

const RichTextItemSchema = z
  .object({
    type: z.string().optional(),
    plain_text: z.string().optional(),
    href: z.string().nullable().optional(),
    annotations: RichTextAnnotationsSchema.optional(),
    equation: z.object({ expression: z.string().optional() }).passthrough().optional(),
    mention: z
      .object({
        type: z.string().optional(),
        page: z.object({ id: z.string().optional() }).passthrough().optional(),
        date: z.object({ start: z.string().optional() }).passthrough().optional(),
        user: z
          .object({
            id: z.string().optional(),
            name: z.string().nullable().optional(),
            avatar_url: z.string().nullable().optional(),
            person: z.object({ email: z.string().optional() }).passthrough().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

type RichTextAnnotations = z.infer<typeof RichTextAnnotationsSchema>;
type RichTextItem = z.infer<typeof RichTextItemSchema>;

const applyAnnotations = (text: string, ann: RichTextAnnotations | undefined): string => {
  if (!ann) return text;
  let out = text;
  if (ann.code) out = `\`${out}\``;
  if (ann.bold) out = `**${out}**`;
  if (ann.italic) out = `*${out}*`;
  if (ann.strikethrough) out = `~~${out}~~`;
  if (ann.underline) out = `++${out}++`;
  if (ann.color && ann.color !== 'default') out = `{{color:${ann.color}|${out}}}`;
  return out;
};

export const parseOfficialUser = (raw: unknown): RemoteUserRecord | null => {
  if (!isJsonRecord(raw) || typeof raw.id !== 'string' || raw.id.trim() === '') return null;
  const id = normalizeNotionId(raw.id) ?? raw.id.trim();
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const email = isJsonRecord(raw.person) && typeof raw.person.email === 'string' ? raw.person.email.trim() : null;
  const avatarUrl = typeof raw.avatar_url === 'string' && raw.avatar_url.trim() !== '' ? raw.avatar_url.trim() : null;
  return { id, name, email: email || null, avatarUrl };
};

const shouldReplaceUserName = (prev: RemoteUserRecord | undefined, incoming: RemoteUserRecord): boolean => {
  const prevName = prev?.name.trim() ?? '';
  const nextName = incoming.name.trim();
  if (nextName === '') return false;
  if (prevName === '') return true;
  const prevIsEmail = prev?.email ? prevName.toLowerCase() === prev.email.toLowerCase() : false;
  const nextIsEmail = incoming.email ? nextName.toLowerCase() === incoming.email.toLowerCase() : false;
  return prevIsEmail || !nextIsEmail;
};

export const mergeOfficialUserFields = (
  prev: RemoteUserRecord | undefined,
  incoming: RemoteUserRecord,
): RemoteUserRecord => ({
  id: incoming.id,
  name: shouldReplaceUserName(prev, incoming) ? incoming.name.trim() : (prev?.name.trim() ?? ''),
  email: incoming.email ?? prev?.email ?? null,
  avatarUrl: incoming.avatarUrl ?? prev?.avatarUrl ?? null,
});

export const collectOfficialUsersFromRichText = (items: unknown, out: Map<string, RemoteUserRecord>): void => {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    const parsed = RichTextItemSchema.safeParse(item);
    if (!parsed.success || parsed.data.type !== 'mention' || parsed.data.mention?.type !== 'user') continue;
    const user = parseOfficialUser(parsed.data.mention.user);
    if (!user) continue;
    out.set(user.id, mergeOfficialUserFields(out.get(user.id), user));
  }
};

const formatUserMentionLabel = (part: RichTextItem): string | null => {
  const user = part.mention?.user;
  if (!user) return null;
  const label = user.name?.trim() || part.plain_text?.replace(/^@/, '').trim() || user.id;
  return label ? `@${label}` : null;
};

const formatPageMention = (part: RichTextItem, pageId: string, links?: Set<string>): string => {
  const target = normalizeNotionId(pageId) ?? pageId;
  links?.add(target);
  return `[${part.plain_text ?? target}](notion-page:${target})`;
};

const formatMentionPart = (part: RichTextItem, links?: Set<string>): string | null => {
  if (part.type === 'equation' && part.equation?.expression) return `$${part.equation.expression}$`;
  const mention = part.type === 'mention' ? part.mention : undefined;
  if (!mention) return null;
  if (mention.type === 'page' && mention.page?.id) return formatPageMention(part, mention.page.id, links);
  if (mention.type === 'user') return formatUserMentionLabel(part);
  return mention.type === 'date' && mention.date?.start ? `@${mention.date.start}` : null;
};

const formatRichTextPart = (part: RichTextItem, origin: string, links?: Set<string>): string => {
  const mention = formatMentionPart(part, links);
  if (mention !== null) return mention;
  const text = applyAnnotations(part.plain_text ?? '', part.annotations);
  if (!part.href) return text;
  const target = extractLinkedPageId(part.href, origin);
  if (target) {
    links?.add(target);
    return `[${text}](notion-page:${target})`;
  }
  return `[${text}](${part.href})`;
};

const annotationFlags = ['bold', 'italic', 'strikethrough', 'underline', 'code'];

const sameAnnotations = (a?: RichTextAnnotations, b?: RichTextAnnotations): boolean =>
  (a?.color ?? 'default') === (b?.color ?? 'default') &&
  annotationFlags.every((flag) => Boolean(a?.[flag]) === Boolean(b?.[flag]));

export const joinRichText = (items: unknown, links?: Set<string>, origin = 'https://www.notion.so'): string => {
  if (!Array.isArray(items)) return '';
  const parts: RichTextItem[] = [];
  let previous: RichTextItem | undefined;
  for (const item of items) {
    const parsed = RichTextItemSchema.safeParse(item);
    if (!parsed.success) {
      previous = undefined;
      continue;
    }
    const part = parsed.data;
    const plain = part.type !== 'mention' && part.type !== 'equation' && !part.href;
    if (plain && previous && sameAnnotations(previous.annotations, part.annotations)) {
      previous.plain_text = (previous.plain_text ?? '') + (part.plain_text ?? '');
      continue;
    }
    parts.push(part);
    previous = plain ? part : undefined;
  }
  return parts.map((part) => formatRichTextPart(part, origin, links)).join('');
};

export const pageTitleFromProps = (properties: Record<string, unknown> | undefined): string => {
  for (const prop of Object.values(properties ?? {})) {
    if (isJsonRecord(prop) && prop.type === 'title') {
      const text = joinRichText(prop.title).trim();
      if (text !== '') return text;
    }
  }
  return '';
};

export const extractSchemaOptions = (def: Record<string, unknown>): DatabaseSchemaOption[] | undefined => {
  const rawBucket = def.select ?? def.multi_select ?? def.status;
  if (!isJsonRecord(rawBucket) || !Array.isArray(rawBucket.options)) return undefined;
  const opts: DatabaseSchemaOption[] = [];
  for (const raw of rawBucket.options) {
    if (isJsonRecord(raw) && typeof raw.name === 'string') {
      opts.push({ name: raw.name, ...(typeof raw.color === 'string' ? { color: raw.color } : {}) });
    }
  }
  return opts.length > 0 ? opts : undefined;
};

const readNamedStr = (value: unknown, key: 'id' | 'name'): string => {
  if (!isJsonRecord(value)) return '';
  const field = value[key];
  return typeof field === 'string' ? field : '';
};

const joinNamed = (items: unknown, key: 'id' | 'name'): string =>
  Array.isArray(items)
    ? items
        .map((r) => readNamedStr(r, key))
        .filter(Boolean)
        .join(', ')
    : '';

const extractFormulaValue = (formula: unknown): string => {
  if (!isJsonRecord(formula)) return '';
  if (typeof formula.string === 'string') return formula.string;
  if (typeof formula.number === 'number') return String(formula.number);
  if (typeof formula.boolean === 'boolean') return String(formula.boolean);
  return isJsonRecord(formula.date) && typeof formula.date.start === 'string' ? formula.date.start : '';
};

const extractRollupValue = (roll: unknown): string => {
  if (!isJsonRecord(roll)) return '';
  if (typeof roll.number === 'number') return String(roll.number);
  return Array.isArray(roll.array)
    ? roll.array
        .map((i) => propertyToString(i))
        .filter(Boolean)
        .join(', ')
    : '';
};

const PROP_EXTRACTORS: Record<string, (typed: Record<string, unknown>) => string> = {
  title: (t) => joinRichText(t.title),
  rich_text: (t) => joinRichText(t.rich_text),
  number: (t) => (typeof t.number === 'number' ? String(t.number) : ''),
  checkbox: (t) => (t.checkbox === true ? 'true' : 'false'),
  select: (t) => readNamedStr(t.select, 'name'),
  status: (t) => readNamedStr(t.status, 'name'),
  multi_select: (t) => joinNamed(t.multi_select, 'name'),
  date: (t) => (isJsonRecord(t.date) && typeof t.date.start === 'string' ? t.date.start : ''),
  url: (t) => (typeof t.url === 'string' ? t.url : ''),
  email: (t) => (typeof t.email === 'string' ? t.email : ''),
  phone_number: (t) => (typeof t.phone_number === 'string' ? t.phone_number : ''),
  created_time: (t) => (typeof t.created_time === 'string' ? t.created_time : ''),
  last_edited_time: (t) => (typeof t.last_edited_time === 'string' ? t.last_edited_time : ''),
  relation: (t) => joinNamed(t.relation, 'id'),
  people: (t) => joinNamed(t.people, 'name'),
  files: (t) => joinNamed(t.files, 'name'),
  formula: (t) => extractFormulaValue(t.formula),
  rollup: (t) => extractRollupValue(t.rollup),
};

const resolvePersonEntry = (
  raw: unknown,
  users?: ReadonlyMap<string, { id: string; name: string }>,
  userCache?: ReadonlyMap<string, { id: string; name: string }>,
): string => {
  if (!isJsonRecord(raw)) return '';
  if (typeof raw.name === 'string' && raw.name.trim() !== '') return raw.name.trim();
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (rawId === '') return '';
  const normId = normalizeNotionId(rawId) ?? rawId;
  return users?.get(normId)?.name?.trim() || userCache?.get(normId)?.name?.trim() || normId;
};

const joinPeopleValues = (
  value: unknown,
  users?: ReadonlyMap<string, { id: string; name: string }>,
  userCache?: ReadonlyMap<string, { id: string; name: string }>,
): string => {
  if (!Array.isArray(value)) return '';
  return value
    .map((raw) => resolvePersonEntry(raw, users, userCache))
    .filter(Boolean)
    .join(', ');
};

export const propertyToString = (
  prop: unknown,
  users?: ReadonlyMap<string, { id: string; name: string }>,
  userCache?: ReadonlyMap<string, { id: string; name: string }>,
): string => {
  if (!isJsonRecord(prop) || typeof prop.type !== 'string') return '';
  if (prop.type === 'people') return joinPeopleValues(prop.people, users, userCache);
  const extractor = PROP_EXTRACTORS[prop.type];
  return extractor ? extractor(prop) : '';
};

export const buildOfficialSchemaAndMap = (properties: Record<string, Record<string, unknown>> | undefined) => {
  const schema: Record<string, DatabaseSchemaColumn> = {};
  const idByKey = new Map<string, string>();
  for (const [key, def] of Object.entries(properties ?? {})) {
    const propId = typeof def.id === 'string' && def.id !== '' ? def.id : key;
    idByKey.set(key, propId);
    const opts = extractSchemaOptions(def);
    schema[propId] = {
      name: typeof def.name === 'string' ? def.name : key,
      type: typeof def.type === 'string' ? def.type : 'text',
      ...(opts ? { options: opts } : {}),
    };
  }
  return { schema, idByKey };
};

const collectUsersFromOfficialProp = (val: unknown, out: Map<string, RemoteUserRecord>): void => {
  if (!isJsonRecord(val)) return;
  if (val.type === 'people' && Array.isArray(val.people)) {
    for (const raw of val.people) {
      const user = parseOfficialUser(raw);
      if (!user) continue;
      out.set(user.id, mergeOfficialUserFields(out.get(user.id), user));
    }
    return;
  }
  if (val.type === 'rich_text') collectOfficialUsersFromRichText(val.rich_text, out);
  if (val.type === 'title') collectOfficialUsersFromRichText(val.title, out);
};

export const collectOfficialUsersFromProps = (
  properties: Record<string, unknown> | undefined,
  out: Map<string, RemoteUserRecord>,
): void => {
  for (const val of Object.values(properties ?? {})) collectUsersFromOfficialProp(val, out);
};

const extractOfficialPersonIds = (val: unknown): string[] => {
  if (!isJsonRecord(val) || val.type !== 'people' || !Array.isArray(val.people)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of val.people) {
    if (!isJsonRecord(raw) || typeof raw.id !== 'string' || raw.id.trim() === '') continue;
    const norm = normalizeNotionId(raw.id) ?? raw.id.trim();
    if (seen.has(norm)) continue;
    seen.add(norm);
    ids.push(norm);
  }
  return ids;
};

export const mapOfficialRow = (
  row: { id: string; last_edited_time?: string; properties?: Record<string, unknown> },
  idByKey: ReadonlyMap<string, string>,
  usersOut?: Map<string, RemoteUserRecord>,
  userCache?: ReadonlyMap<string, RemoteUserRecord>,
) => {
  const id = normalizeNotionId(row.id) ?? row.id;
  const properties: Record<string, string> = {};
  const personIds: Record<string, string[]> = {};
  for (const [key, val] of Object.entries(row.properties ?? {})) {
    if (usersOut) collectUsersFromOfficialProp(val, usersOut);
    const stableId = isJsonRecord(val) && typeof val.id === 'string' && val.id !== '' ? val.id : undefined;
    const propKey = stableId ?? idByKey.get(key) ?? key;
    properties[propKey] = propertyToString(val, usersOut, userCache);
    const ids = extractOfficialPersonIds(val);
    if (ids.length > 0) personIds[propKey] = ids;
  }
  return {
    id,
    pageId: id,
    title: pageTitleFromProps(row.properties) || id,
    properties,
    ...(Object.keys(personIds).length > 0 ? { personIds } : {}),
    remoteEditedAt: row.last_edited_time ?? null,
  };
};
