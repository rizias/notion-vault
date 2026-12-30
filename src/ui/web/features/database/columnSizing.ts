import type { DatabasePayload, DbSchemaCol } from '../../api/schemas.ts';
import type { ResolvedColumnSpec } from './viewEngine.ts';

type DbRow = DatabasePayload['rows'][number];

export const MIN_COL_WIDTH = 80;
export const MAX_COL_WIDTH = 1200;

const typeBounds = new Map<string, [number, number]>([
  ['checkbox', [88, 112]],
  ['number', [84, 140]],
  ['date', [116, 160]],
  ['select', [96, 180]],
  ['status', [96, 180]],
  ['title', [130, 240]],
  ['multi_select', [120, 220]],
  ['person', [120, 220]],
  ['people', [120, 220]],
  ['url', [120, 220]],
]);

const longestLine = (spec: ResolvedColumnSpec, rows: readonly DbRow[]): number => {
  let maxChars = 0;
  for (const row of rows.slice(0, 50)) {
    const raw = spec.isTitle ? row.title : (row.properties[spec.key] ?? '');
    const text = raw.replace(/\[([^[\]]*)\]\([^)]*\)/g, '$1');
    for (const line of text.split('\n')) maxChars = Math.max(maxChars, line.length);
  }
  return maxChars;
};

export function resolveColumnWidth(
  spec: ResolvedColumnSpec,
  schema: Record<string, DbSchemaCol>,
  rows: readonly DbRow[],
): number {
  const column = schema[spec.key];
  const type = spec.isTitle ? 'title' : (column?.type ?? 'text');
  if (typeof spec.width === 'number' && Number.isFinite(spec.width) && spec.width > 0) {
    const minW = type === 'checkbox' ? 88 : MIN_COL_WIDTH;
    return Math.max(minW, Math.min(MAX_COL_WIDTH, spec.width));
  }
  const [min, max] = typeBounds.get(type) ?? [104, 220];
  const headerText = column?.name ?? spec.key;
  const headerPx = Math.ceil(headerText.length * 7.5 + 44);
  const maxChars = longestLine(spec, rows);
  const isPill = type === 'select' || type === 'status' || type === 'multi_select';
  const cellPx = maxChars > 0 ? Math.ceil(maxChars * 7.5 + (isPill ? 44 : 28)) : 0;
  return Math.max(min, Math.min(max, Math.max(headerPx, cellPx)));
}

export const isUntitledDatabaseTitle = (title: string, dbId: string): boolean =>
  title.trim() === '' ||
  title.trim().replaceAll('-', '').toLowerCase() === dbId.trim().replaceAll('-', '').toLowerCase();
