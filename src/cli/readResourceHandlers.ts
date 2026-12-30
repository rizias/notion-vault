import fs from 'node:fs';
import { isInsideDir } from '../assets/paths.js';
import type { ResolvedConfig } from '../config/loader.js';
import { getMessages } from '../i18n/index.js';
import { AgentReadView } from '../secrets/agentReadView.js';
import { buildDualLinks, normalizeNotionId } from '../storage/links.js';
import { findTitleColumnKey } from '../storage/rowParsers.js';
import type { DatabaseRowRecord, DatabaseSchemaColumn } from '../storage/vaultTypes.js';
import { getBoolFlag, getStringFlag, type ParsedArgs } from './args.js';
import { EXIT_NOT_FOUND, EXIT_OK, EXIT_REDACTED, EXIT_USAGE, writeJson, writeOut } from './output.js';

const resolveDbColumnKey = (schema: Record<string, DatabaseSchemaColumn>, input: string): string => {
  if (Object.hasOwn(schema, input)) return input;
  for (const [key, col] of Object.entries(schema)) {
    if (col.name === input) return key;
  }
  const needle = input.toLowerCase();
  for (const [key, col] of Object.entries(schema)) {
    if (col.name.toLowerCase() === needle) return key;
  }
  return input;
};

const getRowCellValue = (
  row: DatabaseRowRecord,
  schema: Record<string, DatabaseSchemaColumn>,
  colKey: string,
): string => row.properties[colKey] ?? (colKey === findTitleColumnKey(schema) ? row.title : '');

const printDbShow = (view: AgentReadView, args: ParsedArgs, asJson: boolean): number => {
  const raw = args.positionals[2];
  if (!raw) return EXIT_USAGE;
  const found = view.getDatabase(normalizeNotionId(raw) ?? raw);
  if (!found) return EXIT_NOT_FOUND;
  let rows = found.rows;
  const filter = getStringFlag(args, 'filter');
  if (filter !== undefined) {
    const eqIdx = filter.indexOf('=');
    const colName = eqIdx === -1 ? '' : filter.slice(0, eqIdx).trim();
    if (eqIdx === -1 || colName === '') {
      process.stderr.write('Invalid --filter format. Use Column=Value.\n');
      return EXIT_USAGE;
    }
    const colKey = resolveDbColumnKey(found.database.schema, colName);
    const needle = filter.slice(eqIdx + 1).toLowerCase();
    rows = rows.filter((row) => getRowCellValue(row, found.database.schema, colKey).toLowerCase().includes(needle));
  }
  const sort = getStringFlag(args, 'sort');
  if (sort) {
    const sortKey = resolveDbColumnKey(found.database.schema, sort.trim());
    rows = [...rows].sort((a, b) =>
      getRowCellValue(a, found.database.schema, sortKey).localeCompare(
        getRowCellValue(b, found.database.schema, sortKey),
      ),
    );
  }
  if (asJson) writeJson({ database: found.database, rows });
  else {
    writeOut(`${found.database.title || found.database.id} (${rows.length} rows)`);
    for (const row of rows) {
      const preview = Object.entries(row.properties)
        .map(([k, v]) => `${found.database.schema[k]?.name ?? k}=${v}`)
        .join(' | ');
      writeOut(`- ${row.title}: ${preview}`);
    }
  }
  return EXIT_OK;
};

const printDatabaseList = (view: AgentReadView, asJson: boolean): number => {
  const databases = view.listDatabases();
  if (asJson) {
    writeJson({ databases });
    return EXIT_OK;
  }
  for (const db of databases) writeOut(`${db.id}  ${db.title}`);
  return EXIT_OK;
};

export function handleDb(args: ParsedArgs, config: ResolvedConfig): number {
  const sub = args.positionals[1] ?? 'list';
  const view = AgentReadView.open(config);
  const asJson = getBoolFlag(args, 'json');
  try {
    if (sub === 'list') return printDatabaseList(view, asJson);
    return sub === 'show' ? printDbShow(view, args, asJson) : EXIT_USAGE;
  } finally {
    view.close();
  }
}

const emitSecretAssetResponse = (
  view: AgentReadView,
  asset: NonNullable<ReturnType<AgentReadView['getAsset']>>,
  config: ResolvedConfig,
  asJson: boolean,
): number => {
  const m = getMessages(config.language.value);
  const links = buildDualLinks(asset.pageId, config.ui.host.value, config.ui.port.value, asset.origin);
  const page = view.getPage(asset.pageId);
  const syncedAt = page?.syncedAt ?? null;
  const remoteEditedAt = page?.remoteEditedAt ?? null;
  const notice = m.secretAssetNotice(asset.id, links.localUrl, links.notionUrl);
  if (asJson) {
    writeJson({
      id: asset.id,
      isSecret: true,
      notice,
      localUrl: links.localUrl,
      notionUrl: links.notionUrl,
      syncedAt,
      remoteEditedAt,
      path: null,
    });
  } else {
    const syncPart = syncedAt || 'never';
    const editPart = remoteEditedAt || 'unknown';
    process.stderr.write(`${notice} | Synced: ${syncPart} | Notion edited: ${editPart}\n`);
  }
  return EXIT_REDACTED;
};

export function handleAsset(args: ParsedArgs, config: ResolvedConfig): number {
  const assetId = args.positionals[1];
  if (!assetId) {
    process.stderr.write('Usage: asset <id> [--json]\n');
    return EXIT_USAGE;
  }
  const view = AgentReadView.open(config);
  const m = getMessages(config.language.value);
  try {
    const asset = view.getAsset(assetId);
    if (!asset) {
      process.stderr.write(`${m.notFound('asset', assetId)}\n`);
      return EXIT_NOT_FOUND;
    }
    if (asset.isSecret) return emitSecretAssetResponse(view, asset, config, getBoolFlag(args, 'json'));
    const links = buildDualLinks(asset.pageId, config.ui.host.value, config.ui.port.value, asset.origin);
    const resolvedPath =
      asset.publicPath && isInsideDir(config.paths.publicAssetsDir, asset.publicPath) && fs.existsSync(asset.publicPath)
        ? asset.publicPath
        : null;
    if (!resolvedPath) {
      process.stderr.write(`${m.notFound('asset file', assetId)}\n`);
      return EXIT_NOT_FOUND;
    }
    if (getBoolFlag(args, 'json')) {
      writeJson({
        id: asset.id,
        isSecret: false,
        path: resolvedPath,
        localUrl: links.localUrl,
        notionUrl: links.notionUrl,
      });
    } else writeOut(resolvedPath);
    return EXIT_OK;
  } finally {
    view.close();
  }
}
