import { z } from 'zod';
import { normalizeNotionId } from '../../storage/links.js';
import type {
  DatabaseSchemaColumn,
  DatabaseViewConfig,
  DatabaseViewFilterRule,
  DatabaseViewGroupBy,
  DatabaseViewProperty,
  DatabaseViewSort,
} from '../../storage/vaultTypes.js';
import { extractPlainText, type NotionBlockRecord, type NotionRecordMap } from './richText.js';

const UnknownRecordSchema = z.record(z.string(), z.unknown());

const RawPropertyItemSchema = z
  .object({
    property: z.string(),
    visible: z.boolean().optional(),
    width: z.number().optional(),
    wrap: z.boolean().optional(),
  })
  .passthrough();

const RawSortItemSchema = z
  .object({
    property: z.string(),
    direction: z.enum(['ascending', 'descending']),
  })
  .passthrough();

const RawGroupBySchema = z
  .object({
    property: z.string(),
    hideEmptyGroups: z.boolean().optional(),
    disableBoardColorColumns: z.boolean().optional(),
    groupBy: z.string().optional(),
  })
  .passthrough();

const RawBoardGroupSchema = z
  .object({
    property: z.string().optional(),
    hidden: z.boolean().optional(),
    value: z
      .object({
        type: z.string().optional(),
        value: z.unknown().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const RawViewSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().optional(),
    type: z.string().optional(),
    page_sort: z.array(z.string()).optional(),
    format: UnknownRecordSchema.optional(),
    query2: UnknownRecordSchema.optional(),
  })
  .passthrough();

const PROPS_KEY_BY_TYPE: Record<string, string> = {
  board: 'board_properties',
  list: 'list_properties',
  calendar: 'calendar_properties',
  gallery: 'gallery_properties',
  table: 'table_properties',
};

const parseViewProperties = (format: Record<string, unknown> | undefined, type: string): DatabaseViewProperty[] => {
  if (!format) return [];
  const preferredKey = PROPS_KEY_BY_TYPE[type] ?? 'table_properties';
  const rawList = Array.isArray(format[preferredKey])
    ? format[preferredKey]
    : Array.isArray(format.table_properties)
      ? format.table_properties
      : [];
  const out: DatabaseViewProperty[] = [];
  for (const item of rawList) {
    const parsed = RawPropertyItemSchema.safeParse(item);
    if (!parsed.success) continue;
    const width =
      typeof parsed.data.width === 'number' && Number.isFinite(parsed.data.width) && parsed.data.width > 0
        ? Math.round(parsed.data.width)
        : undefined;
    out.push({
      property: parsed.data.property,
      visible: parsed.data.visible !== false,
      ...(width !== undefined ? { width } : {}),
      ...(parsed.data.wrap !== undefined ? { wrap: parsed.data.wrap } : {}),
    });
  }
  return out;
};

const parseViewSorts = (query2: Record<string, unknown> | undefined): DatabaseViewSort[] => {
  if (!query2 || !Array.isArray(query2.sort)) return [];
  const out: DatabaseViewSort[] = [];
  for (const item of query2.sort) {
    const parsed = RawSortItemSchema.safeParse(item);
    if (parsed.success) out.push({ property: parsed.data.property, direction: parsed.data.direction });
  }
  return out;
};

const unwrapFilterValue = (raw: unknown): unknown => {
  const parsed = UnknownRecordSchema.safeParse(raw);
  if (parsed.success && Object.hasOwn(parsed.data, 'value')) return parsed.data.value;
  return raw;
};

const parseLeafFilter = (rec: Record<string, unknown>): DatabaseViewFilterRule | null => {
  if (typeof rec.property !== 'string') return null;
  const inner = UnknownRecordSchema.safeParse(rec.filter);
  if (inner.success && typeof inner.data.operator === 'string') {
    return {
      property: rec.property,
      operator: inner.data.operator,
      ...(Object.hasOwn(inner.data, 'value') ? { value: unwrapFilterValue(inner.data.value) } : {}),
    };
  }
  if (typeof rec.operator === 'string') {
    return {
      property: rec.property,
      operator: rec.operator,
      ...(Object.hasOwn(rec, 'value') ? { value: unwrapFilterValue(rec.value) } : {}),
    };
  }
  return null;
};

const parseFilterNode = (raw: unknown): DatabaseViewFilterRule | null => {
  const parsed = UnknownRecordSchema.safeParse(raw);
  if (!parsed.success) return null;
  const rec = parsed.data;
  if ((rec.operator === 'and' || rec.operator === 'or') && Array.isArray(rec.filters)) {
    const nested = rec.filters.map(parseFilterNode).filter((item): item is DatabaseViewFilterRule => item !== null);
    if (nested.length === 0) return null;
    return rec.operator === 'and' ? { and: nested } : { or: nested };
  }
  return parseLeafFilter(rec);
};

const pickBoardGroupsArray = (format: Record<string, unknown> | undefined): unknown[] => {
  if (!format) return [];
  for (const key of ['board_columns', 'board_groups2', 'board_groups', 'collection_groups']) {
    const val = format[key];
    if (Array.isArray(val) && val.length > 0) return val;
  }
  return [];
};

const parsePropertyFilters = (format: Record<string, unknown> | undefined): DatabaseViewFilterRule[] => {
  if (!format || !Array.isArray(format.property_filters)) return [];
  const rules: DatabaseViewFilterRule[] = [];
  for (const entry of format.property_filters) {
    const parsed = UnknownRecordSchema.safeParse(entry);
    if (!parsed.success) continue;
    const node = parseFilterNode(parsed.data.filter ?? parsed.data);
    if (node) rules.push(node);
  }
  return rules;
};

const mergeViewFilters = (
  queryFilter: DatabaseViewFilterRule | null,
  propFilters: readonly DatabaseViewFilterRule[],
): DatabaseViewFilterRule | null => {
  const all = [...(queryFilter ? [queryFilter] : []), ...propFilters];
  if (all.length === 0) return null;
  return all.length === 1 ? (all[0] ?? null) : { and: all };
};

const resolveStructuredColumnKey = (
  rawVal: Record<string, unknown>,
  groupNamesById: ReadonlyMap<string, string>,
  map?: NotionRecordMap,
): string | null => {
  if (typeof rawVal.option === 'string') return rawVal.option;
  if (typeof rawVal.group === 'string') return groupNamesById.get(rawVal.group) ?? rawVal.group;
  if (typeof rawVal.id === 'string') {
    const targetId = normalizeNotionId(rawVal.id) ?? rawVal.id;
    return extractPlainText(map?.block[targetId]?.properties?.title) || targetId;
  }
  return null;
};

const extractBoardColumnKey = (
  rawVal: unknown,
  groupNamesById: ReadonlyMap<string, string>,
  map?: NotionRecordMap,
): string | null => {
  if (rawVal === undefined || rawVal === null) return '';
  if (typeof rawVal === 'string') return rawVal;
  const parsed = UnknownRecordSchema.safeParse(rawVal);
  return parsed.success ? resolveStructuredColumnKey(parsed.data, groupNamesById, map) : null;
};

const buildGroupNamesById = (schemaCol: DatabaseSchemaColumn | undefined): Map<string, string> => {
  const map = new Map<string, string>();
  for (const group of schemaCol?.groups ?? []) {
    if (group.id && group.name) map.set(group.id, group.name);
  }
  return map;
};

const parseBoardGroupsMeta = (
  format: Record<string, unknown> | undefined,
  schema: Record<string, DatabaseSchemaColumn> | undefined,
  hintedProperty: string | undefined,
  map?: NotionRecordMap,
): { property?: string; manualOrder: string[]; hiddenValues: string[] } => {
  const rawGroups = pickBoardGroupsArray(format);
  const manualOrder: string[] = [];
  const hiddenValues: string[] = [];
  const seen = new Set<string>();
  let property = hintedProperty;
  for (const item of rawGroups) {
    const parsed = RawBoardGroupSchema.safeParse(item);
    if (!parsed.success) continue;
    if (!property && parsed.data.property) property = parsed.data.property;
    const groupNamesById = buildGroupNamesById(property ? schema?.[property] : undefined);
    const key = extractBoardColumnKey(parsed.data.value?.value, groupNamesById, map);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    manualOrder.push(key);
    if (parsed.data.hidden === true) hiddenValues.push(key);
  }
  return { property, manualOrder, hiddenValues };
};

const buildBoardGroupByFlags = (
  format: Record<string, unknown> | undefined,
  parsed: z.infer<typeof RawGroupBySchema> | undefined,
  type: string,
): Partial<DatabaseViewGroupBy> => {
  const hideEmpty = format?.board_hide_empty_groups === true || parsed?.hideEmptyGroups === true;
  const statusGroupBy = parsed?.groupBy === 'group' ? 'group' : 'option';
  const disableColors = parsed?.disableBoardColorColumns === true;
  return {
    ...(hideEmpty ? { hideEmptyGroups: true } : {}),
    ...(type === 'board' ? { statusGroupBy, colorColumns: !disableColors } : {}),
  };
};

const parseViewGroupBy = (
  format: Record<string, unknown> | undefined,
  query2: Record<string, unknown> | undefined,
  type: string,
  schema?: Record<string, DatabaseSchemaColumn>,
  map?: NotionRecordMap,
): DatabaseViewGroupBy | null => {
  const rawTarget = format?.board_columns_by ?? format?.collection_group_by ?? query2?.group_by;
  const parsedTarget = RawGroupBySchema.safeParse(rawTarget);
  const parsed = parsedTarget.success ? parsedTarget.data : undefined;
  const groupsMeta = parseBoardGroupsMeta(format, schema, parsed?.property, map);
  const property = parsed?.property ?? groupsMeta.property;
  if (!property) return null;
  return {
    property,
    ...buildBoardGroupByFlags(format, parsed, type),
    ...(groupsMeta.manualOrder.length > 0 ? { manualOrder: groupsMeta.manualOrder } : {}),
    ...(groupsMeta.hiddenValues.length > 0 ? { hiddenValues: groupsMeta.hiddenValues } : {}),
  };
};

const parseCardSize = (format: Record<string, unknown> | undefined): DatabaseViewConfig['cardSize'] => {
  const raw = format?.board_cover_size;
  if (raw === 'small' || raw === 'medium' || raw === 'large') return raw;
  return undefined;
};

const parsePageSort = (rawSort: readonly string[] | undefined): string[] | undefined => {
  if (!rawSort || rawSort.length === 0) return undefined;
  const out = rawSort.map((id) => normalizeNotionId(id) ?? id).filter(Boolean);
  return out.length > 0 ? out : undefined;
};

export function parseCollectionViewsForIds(
  viewIds: readonly string[],
  map: NotionRecordMap,
  schema?: Record<string, DatabaseSchemaColumn>,
): DatabaseViewConfig[] {
  const viewsMap = map.collection_view ?? {};
  const result: DatabaseViewConfig[] = [];
  viewIds.forEach((rawViewId, position) => {
    const viewId = normalizeNotionId(rawViewId) ?? rawViewId;
    const rawRecord = viewsMap[viewId];
    if (!rawRecord) return;
    const parsed = RawViewSchema.safeParse(rawRecord);
    if (!parsed.success) return;
    const type = parsed.data.type ?? 'table';
    const format = parsed.data.format;
    const query2 = parsed.data.query2;
    const cardSize = parseCardSize(format);
    const pageSort = parsePageSort(parsed.data.page_sort);
    result.push({
      id: viewId,
      name: (parsed.data.name ?? '').trim(),
      type,
      position,
      properties: parseViewProperties(format, type),
      wrapCells: format?.table_wrap !== false,
      sorts: parseViewSorts(query2),
      filter: mergeViewFilters(parseFilterNode(query2?.filter), parsePropertyFilters(format)),
      groupBy: parseViewGroupBy(format, query2, type, schema, map),
      ...(cardSize ? { cardSize } : {}),
      ...(pageSort ? { pageSort } : {}),
    });
  });
  return result;
}

export function parseCollectionViewsForBlock(
  block: NotionBlockRecord,
  map: NotionRecordMap,
  schema?: Record<string, DatabaseSchemaColumn>,
): DatabaseViewConfig[] {
  return parseCollectionViewsForIds(block.view_ids ?? [], map, schema);
}
