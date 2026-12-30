import type { DatabasePayload, DbSchemaCol, DbViewConfig, DbViewFilterRule } from '../../api/schemas.ts';

type DbRow = DatabasePayload['rows'][number];

export interface ResolvedColumnSpec {
  key: string;
  isTitle: boolean;
  width?: number;
  wrap: boolean;
}

export const findTitleColumnKey = (schema: Record<string, DbSchemaCol>): string | undefined =>
  Object.keys(schema).find((k) => schema[k]?.type === 'title');

const readRowProp = (row: DbRow, prop: string, schema: Record<string, DbSchemaCol>): string => {
  if (prop === 'title' || schema[prop]?.type === 'title') return row.title;
  return row.properties[prop] ?? '';
};

const toComparableText = (val: unknown): string => {
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return '';
};

const toNumberOrNull = (raw: string): number | null => {
  const n = Number(raw.trim());
  return raw.trim() !== '' && Number.isFinite(n) ? n : null;
};

const isCheckedValue = (raw: string): boolean => raw === 'true' || raw === 'Yes';

const listCsvValues = (raw: string): string[] =>
  raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

type FilterOpFn = (cell: string, target: unknown, col?: DbSchemaCol) => boolean;

const FILTER_OPS: Record<string, FilterOpFn> = {
  is_empty: (cell) => cell.trim() === '',
  is_not_empty: (cell) => cell.trim() !== '',
  enum_is: (cell, target) => cell.trim() === toComparableText(target),
  status_is: (cell, target) => cell.trim() === toComparableText(target),
  string_is: (cell, target) => cell.trim().toLowerCase() === toComparableText(target).toLowerCase(),
  enum_is_not: (cell, target) => cell.trim() !== toComparableText(target),
  status_is_not: (cell, target) => cell.trim() !== toComparableText(target),
  string_is_not: (cell, target) => cell.trim().toLowerCase() !== toComparableText(target).toLowerCase(),
  enum_contains: (cell, target) => listCsvValues(cell).includes(toComparableText(target)),
  multi_select_contains: (cell, target) => listCsvValues(cell).includes(toComparableText(target)),
  person_contains: (cell, target) => listCsvValues(cell).includes(toComparableText(target)),
  enum_does_not_contain: (cell, target) => !listCsvValues(cell).includes(toComparableText(target)),
  string_contains: (cell, target) => cell.toLowerCase().includes(toComparableText(target).toLowerCase()),
  string_does_not_contain: (cell, target) => !cell.toLowerCase().includes(toComparableText(target).toLowerCase()),
  string_starts_with: (cell, target) => cell.toLowerCase().startsWith(toComparableText(target).toLowerCase()),
  string_ends_with: (cell, target) => cell.toLowerCase().endsWith(toComparableText(target).toLowerCase()),
  checkbox_is: (cell, target) => isCheckedValue(cell) === (target === true || target === 'true' || target === 'Yes'),
  number_equals: (cell, target) => {
    const a = toNumberOrNull(cell);
    const b = toNumberOrNull(toComparableText(target));
    return a !== null && b !== null && a === b;
  },
  number_greater_than: (cell, target) => {
    const a = toNumberOrNull(cell);
    const b = toNumberOrNull(toComparableText(target));
    return a !== null && b !== null && a > b;
  },
  number_less_than: (cell, target) => {
    const a = toNumberOrNull(cell);
    const b = toNumberOrNull(toComparableText(target));
    return a !== null && b !== null && a < b;
  },
  date_is: (cell, target) => {
    const a = cell.trim().slice(0, 10);
    const b = toComparableText(target).slice(0, 10);
    return a !== '' && b !== '' && a === b;
  },
  date_is_before: (cell, target) => cell.trim() !== '' && cell.trim() < toComparableText(target),
  date_is_after: (cell, target) => cell.trim() !== '' && cell.trim() > toComparableText(target),
  date_is_on_or_before: (cell, target) => cell.trim() !== '' && cell.trim() <= toComparableText(target),
  date_is_on_or_after: (cell, target) => cell.trim() !== '' && cell.trim() >= toComparableText(target),
};

const matchesFilterRule = (row: DbRow, rule: DbViewFilterRule, schema: Record<string, DbSchemaCol>): boolean => {
  if (rule.and) return rule.and.every((item) => matchesFilterRule(row, item, schema));
  if (rule.or) return rule.or.some((item) => matchesFilterRule(row, item, schema));
  if (!rule.property || !rule.operator) return true;
  const op = FILTER_OPS[rule.operator];
  if (!op) return true;
  return op(readRowProp(row, rule.property, schema), rule.value, schema[rule.property]);
};

export const applyViewFilter = (
  rows: readonly DbRow[],
  filter: DbViewFilterRule | null | undefined,
  schema: Record<string, DbSchemaCol>,
): DbRow[] => {
  if (!filter) return [...rows];
  return rows.filter((row) => matchesFilterRule(row, filter, schema));
};

const optionRankMap = (col?: DbSchemaCol): Map<string, number> =>
  new Map((col?.options ?? []).map((opt, idx) => [opt.name, idx]));

const compareNumberValues = (a: string, b: string): number => {
  const na = toNumberOrNull(a);
  const nb = toNumberOrNull(b);
  if (na === null && nb === null) return 0;
  if (na === null) return 1;
  return nb === null ? -1 : na - nb;
};

const compareOptionValues = (a: string, b: string, col: DbSchemaCol): number => {
  const ranks = optionRankMap(col);
  const ra = ranks.get(a) ?? Number.MAX_SAFE_INTEGER;
  const rb = ranks.get(b) ?? Number.MAX_SAFE_INTEGER;
  return ra !== rb ? ra - rb : a.localeCompare(b);
};

const compareCellValues = (a: string, b: string, col?: DbSchemaCol): number => {
  if (col?.type === 'number') return compareNumberValues(a, b);
  if (col?.type === 'checkbox') return Number(isCheckedValue(a)) - Number(isCheckedValue(b));
  if (col?.type === 'select' || col?.type === 'status') return compareOptionValues(a, b, col);
  return a.localeCompare(b);
};

export const applyViewSorts = (
  rows: readonly DbRow[],
  sorts: DbViewConfig['sorts'] | undefined,
  schema: Record<string, DbSchemaCol>,
): DbRow[] => {
  if (!sorts || sorts.length === 0) return [...rows];
  return [...rows].sort((a, b) => {
    for (const sort of sorts) {
      const cmp = compareCellValues(
        readRowProp(a, sort.property, schema),
        readRowProp(b, sort.property, schema),
        schema[sort.property],
      );
      if (cmp !== 0) return sort.direction === 'descending' ? -cmp : cmp;
    }
    return 0;
  });
};

const toResolvedColumn = (
  prop: DbViewConfig['properties'][number],
  schema: Record<string, DbSchemaCol>,
  titleKey: string | undefined,
  wrapDefault: boolean,
): ResolvedColumnSpec | null => {
  const isTitle = prop.property === titleKey || prop.property === 'title';
  const colKey = isTitle && titleKey ? titleKey : prop.property;
  if (!Object.hasOwn(schema, colKey) || (!isTitle && !prop.visible)) return null;
  return {
    key: colKey,
    isTitle,
    ...(prop.width ? { width: prop.width } : {}),
    wrap: prop.wrap ?? wrapDefault,
  };
};

export const resolveOrderedColumns = (
  schema: Record<string, DbSchemaCol>,
  view?: DbViewConfig,
): ResolvedColumnSpec[] => {
  const titleKey = findTitleColumnKey(schema);
  const wrapDefault = view?.wrapCells ?? true;
  if (!view || view.properties.length === 0) {
    const rest = Object.keys(schema)
      .filter((k) => k !== titleKey)
      .map((key) => ({ key, isTitle: false, wrap: wrapDefault }));
    return titleKey ? [{ key: titleKey, isTitle: true, wrap: wrapDefault }, ...rest] : rest;
  }
  const cols = view.properties
    .map((prop) => toResolvedColumn(prop, schema, titleKey, wrapDefault))
    .filter((item): item is ResolvedColumnSpec => item !== null);
  if (titleKey && !cols.some((c) => c.isTitle)) cols.unshift({ key: titleKey, isTitle: true, wrap: wrapDefault });
  return cols;
};

export const UNASSIGNED_BUCKET_KEY = '';

export interface BoardGroupBucket {
  key: string;
  label: string;
  color?: string;
  items: DbRow[];
}

export const resolveBoardGroupColumn = (
  schema: Record<string, DbSchemaCol>,
  view?: DbViewConfig,
): string | undefined => {
  const requested = view?.groupBy?.property;
  if (requested && Object.hasOwn(schema, requested)) return requested;
  return Object.keys(schema).find((k) => schema[k]?.type === 'select' || schema[k]?.type === 'status');
};

const readGroupSeedOrder = (col: DbSchemaCol | undefined, view: DbViewConfig | undefined): string[] => {
  const manual = view?.groupBy?.manualOrder;
  if (manual && manual.length > 0) return manual;
  if (col?.type === 'status' && view?.groupBy?.statusGroupBy === 'group' && col.groups?.length) {
    return col.groups.map((g) => g.name);
  }
  return (col?.options ?? []).map((o) => o.name);
};

const buildOptionToGroupNameMap = (col: DbSchemaCol | undefined): Map<string, string> => {
  const out = new Map<string, string>();
  const optIdToName = new Map((col?.options ?? []).map((o) => [o.id ?? o.name, o.name]));
  for (const group of col?.groups ?? []) {
    for (const oid of group.optionIds) {
      const optName = optIdToName.get(oid) ?? oid;
      out.set(optName, group.name);
    }
  }
  return out;
};

const buildBucketColorMap = (col: DbSchemaCol | undefined, view: DbViewConfig | undefined): Map<string, string> => {
  const out = new Map<string, string>();
  if (col?.type === 'status' && view?.groupBy?.statusGroupBy === 'group' && col.groups?.length) {
    for (const g of col.groups) {
      if (g.color) out.set(g.name, g.color);
    }
    return out;
  }
  for (const opt of col?.options ?? []) {
    if (opt.color) out.set(opt.name, opt.color);
  }
  return out;
};

const resolveRowBucketKeys = (
  row: DbRow,
  groupCol: string | undefined,
  col: DbSchemaCol | undefined,
  opts: { statusGroupBy: 'option' | 'group'; optToGroup: ReadonlyMap<string, string> },
): string[] => {
  const raw = groupCol ? (row.properties[groupCol] ?? '').trim() : '';
  if (!raw) return [UNASSIGNED_BUCKET_KEY];
  if (col?.type === 'multi_select') {
    const parts = listCsvValues(raw);
    return parts.length > 0 ? parts : [UNASSIGNED_BUCKET_KEY];
  }
  if (col?.type === 'status' && opts.statusGroupBy === 'group') {
    return [opts.optToGroup.get(raw) ?? raw];
  }
  return [raw];
};

const sortItemsByPageSort = (
  items: DbRow[],
  pageSort: readonly string[] | undefined,
  view: DbViewConfig | undefined,
) => {
  if (!pageSort || pageSort.length === 0 || (view?.sorts && view.sorts.length > 0)) return items;
  const ranks = new Map(pageSort.map((id, idx) => [id, idx]));
  const rankOf = (row: DbRow) => ranks.get(row.pageId ?? row.id) ?? ranks.get(row.id) ?? Number.MAX_SAFE_INTEGER;
  return [...items].sort((a, b) => rankOf(a) - rankOf(b));
};

const bucketToEntry = (
  key: string,
  items: DbRow[],
  unassignedLabel: string,
  colorMap: ReadonlyMap<string, string>,
  view: DbViewConfig | undefined,
): BoardGroupBucket => {
  const color = key === UNASSIGNED_BUCKET_KEY ? 'gray' : colorMap.get(key);
  return {
    key,
    label: key === UNASSIGNED_BUCKET_KEY ? unassignedLabel : key,
    ...(color ? { color } : {}),
    items: sortItemsByPageSort(items, view?.pageSort, view),
  };
};

export const buildBoardGroups = (
  rows: readonly DbRow[],
  schema: Record<string, DbSchemaCol>,
  view: DbViewConfig | undefined,
  unassignedLabel: string,
): { groupCol?: string; buckets: BoardGroupBucket[]; hiddenBuckets: BoardGroupBucket[] } => {
  const groupCol = resolveBoardGroupColumn(schema, view);
  const col = groupCol ? schema[groupCol] : undefined;
  const hidden = new Set(view?.groupBy?.hiddenValues ?? []);
  const statusGroupBy = view?.groupBy?.statusGroupBy === 'group' ? 'group' : 'option';
  const optToGroup = buildOptionToGroupNameMap(col);
  const colorMap = buildBucketColorMap(col, view);
  const bucketsMap = new Map<string, DbRow[]>();
  for (const key of readGroupSeedOrder(col, view)) bucketsMap.set(key, []);
  for (const row of rows) {
    for (const key of resolveRowBucketKeys(row, groupCol, col, { statusGroupBy, optToGroup })) {
      const list = bucketsMap.get(key);
      if (list) list.push(row);
      else bucketsMap.set(key, [row]);
    }
  }
  const allEntries = [...bucketsMap.entries()].map(([key, items]) =>
    bucketToEntry(key, items, unassignedLabel, colorMap, view),
  );
  const visibleRaw = allEntries.filter((b) => !hidden.has(b.key));
  const hiddenBuckets = allEntries.filter((b) => hidden.has(b.key));
  const buckets = view?.groupBy?.hideEmptyGroups ? visibleRaw.filter((b) => b.items.length > 0) : visibleRaw;
  return { groupCol, buckets, hiddenBuckets };
};

export const SUPPORTED_DB_VIEW_TYPES = ['table', 'board', 'list', 'calendar', 'gallery'] as const;
export type SupportedDbViewType = (typeof SUPPORTED_DB_VIEW_TYPES)[number];

export const isSupportedDbViewType = (type: string): type is SupportedDbViewType =>
  SUPPORTED_DB_VIEW_TYPES.some((item) => item === type);

const VIEW_TYPE_LABEL_KEYS: Record<string, string> = {
  table: 'viewTable',
  board: 'viewBoard',
  list: 'viewList',
  calendar: 'viewCalendar',
  gallery: 'viewGallery',
  timeline: 'viewTimeline',
  chart: 'viewChart',
  form: 'viewForm',
  form_editor: 'viewForm',
  feed: 'viewFeed',
  map: 'viewMap',
};

export const viewTypeLabelKey = (type: string): string =>
  Object.hasOwn(VIEW_TYPE_LABEL_KEYS, type) ? (VIEW_TYPE_LABEL_KEYS[type] ?? '') : '';
