import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ResolvedConfig } from '../config/loader.js';
import { exportFullVault } from '../export/exporter.js';
import { exportHtmlToDisk, HtmlExportLockedError, HtmlExportNotFoundError } from '../export/htmlExporter.js';
import { getMessages } from '../i18n/index.js';
import { normalizeNotionId } from '../storage/links.js';
import { type DbDepth, VaultStore } from '../storage/vaultStore.js';
import { createDriverForServer, runSync } from '../sync/engine.js';
import { startUiServer } from '../ui/server.js';
import { getBoolFlag, getStringFlag, type ParsedArgs } from './args.js';
import { EXIT_NOT_FOUND, EXIT_OK, EXIT_REDACTED, EXIT_RUNTIME, EXIT_USAGE, writeJson, writeOut } from './io.js';
import { handleExportCleanHtml, handleExportRedacted } from './readExportHandler.js';
export { handleDiff } from './diffHandler.js';

const parseCliDbDepth = (raw: string): DbDepth | null =>
  raw === 'all' || raw === 'smart' || raw === 'table_only' || raw === 'recent_days' ? raw : null;

const handleScopeAdd = (vault: VaultStore, args: ParsedArgs, config: ResolvedConfig, asJson: boolean): number => {
  const raw = args.positionals[2];
  const pageId = raw ? normalizeNotionId(raw) : null;
  if (!pageId) {
    process.stderr.write('Usage: scope add <notion-url-or-id> [--db-depth all|smart|table_only|recent_days]\n');
    return EXIT_USAGE;
  }
  const depthRaw = getStringFlag(args, 'db-depth') ?? 'all';
  const dbDepth = parseCliDbDepth(depthRaw);
  if (!dbDepth) {
    process.stderr.write('Invalid --db-depth. Use all, smart, table_only, or recent_days.\n');
    return EXIT_USAGE;
  }
  const rawDays = getStringFlag(args, 'db-days');
  if (rawDays !== undefined && !/^[1-9]\d*$/.test(rawDays)) {
    process.stderr.write('Invalid --db-days. Use a positive integer.\n');
    return EXIT_USAGE;
  }
  const dbDays = rawDays !== undefined ? Number(rawDays) : 30;
  const scope = {
    id: randomUUID().slice(0, 8),
    serverName: getStringFlag(args, 'server') ?? config.defaultServer ?? 'main',
    rootPageId: pageId,
    label: getStringFlag(args, 'label') ?? pageId,
    dbDepth,
    dbDays,
    createdAt: new Date().toISOString(),
  };
  vault.upsertScope(scope);
  if (asJson) writeJson({ scope });
  else writeOut(`Added scope ${scope.id}: ${scope.rootPageId} (${scope.dbDepth})`);
  return EXIT_OK;
};

const handleScopeSetDepth = (vault: VaultStore, args: ParsedArgs, asJson: boolean): number => {
  const id = args.positionals[2];
  const dbDepth = args.positionals[3] ? parseCliDbDepth(args.positionals[3]) : null;
  if (!id || !dbDepth) {
    process.stderr.write('Usage: scope set-depth <id> <all|smart|table_only|recent_days>\n');
    return EXIT_USAGE;
  }
  const existing = vault.listScopes().find((s) => s.id === id);
  if (!existing) return EXIT_NOT_FOUND;
  const scope = { ...existing, dbDepth };
  vault.upsertScope(scope);
  if (asJson) writeJson({ scope });
  else writeOut(`Updated scope ${scope.id}: ${scope.dbDepth}`);
  return EXIT_OK;
};

const printScopesList = (vault: VaultStore, asJson: boolean): number => {
  const scopes = vault.listScopes();
  if (asJson) {
    writeJson({ scopes });
    return EXIT_OK;
  }
  for (const s of scopes) writeOut(`${s.id}  ${s.rootPageId}  ${s.dbDepth}  ${s.label}`);
  return EXIT_OK;
};

const printDiscoveredRoots = async (args: ParsedArgs, config: ResolvedConfig, asJson: boolean): Promise<number> => {
  const roots = await createDriverForServer(config, getStringFlag(args, 'server')).listRootScopes();
  if (asJson) {
    writeJson({ roots });
    return EXIT_OK;
  }
  for (const r of roots) writeOut(`${r.id}  ${r.title}`);
  return EXIT_OK;
};

export async function handleScope(args: ParsedArgs, config: ResolvedConfig): Promise<number> {
  const sub = args.positionals[1] ?? 'list';
  const asJson = getBoolFlag(args, 'json');
  const vault = new VaultStore(config.paths.vaultDbFile);
  try {
    if (sub === 'list') return printScopesList(vault, asJson);
    if (sub === 'add') return handleScopeAdd(vault, args, config, asJson);
    if (sub === 'set-depth') return handleScopeSetDepth(vault, args, asJson);
    if (sub === 'remove') {
      const id = args.positionals[2];
      if (!id) return EXIT_USAGE;
      if (!vault.deleteScope(id)) return EXIT_NOT_FOUND;
      if (asJson) writeJson({ removed: true, id });
      else writeOut(`Removed scope ${id}`);
      return EXIT_OK;
    }
    if (sub === 'discover') return await printDiscoveredRoots(args, config, asJson);
    return EXIT_USAGE;
  } finally {
    vault.close();
  }
}

export async function handleSync(args: ParsedArgs, config: ResolvedConfig): Promise<number> {
  const vault = new VaultStore(config.paths.vaultDbFile);
  try {
    const scopeId = getStringFlag(args, 'scope');
    if (scopeId && !vault.listScopes().some((s) => s.id === scopeId)) {
      process.stderr.write(`Scope not found: ${scopeId}\n`);
      return EXIT_NOT_FOUND;
    }
    const summary = await runSync(vault, config, {
      pageId: getStringFlag(args, 'page'),
      branchRootId: getStringFlag(args, 'branch'),
      scopeId,
      force: getBoolFlag(args, 'force'),
    });
    const m = getMessages(config.language.value);
    if (getBoolFlag(args, 'json')) writeJson(summary);
    else writeOut(m.syncDone(summary.synced, summary.skipped, summary.diverged, summary.errors));
    return summary.errors > 0 && summary.synced === 0 && summary.skipped === 0 ? EXIT_RUNTIME : EXIT_OK;
  } finally {
    vault.close();
  }
}

const handleHtmlCliExport = (out: string, args: ParsedArgs, config: ResolvedConfig): number => {
  if (getBoolFlag(args, 'keep-markers')) {
    process.stderr.write('Flag --keep-markers is only supported with --format markdown.\n');
    return EXIT_USAGE;
  }
  const rawPage = getStringFlag(args, 'page')?.trim();
  const isClean = getBoolFlag(args, 'clean') || getBoolFlag(args, 'redacted');
  const includeSubpages = getBoolFlag(args, 'subpages');
  const baseOpts = {
    outPath: path.resolve(out),
    language: config.language.value,
    ...(rawPage ? { pageId: rawPage } : {}),
    includeSubpages,
  };
  try {
    let report;
    if (isClean) {
      report = handleExportCleanHtml(config, baseOpts);
    } else {
      const vault = new VaultStore(config.paths.vaultDbFile);
      try {
        report = exportHtmlToDisk(vault.db, config.paths, { ...baseOpts, mode: 'original' });
      } finally {
        vault.close();
      }
    }
    if (getBoolFlag(args, 'json')) writeJson(report);
    else writeOut(getMessages(config.language.value).exportDone(report.outPath, report.pages, report.assets));
    return EXIT_OK;
  } catch (error) {
    if (error instanceof HtmlExportNotFoundError) {
      process.stderr.write(`${getMessages(config.language.value).notFound('page', error.pageId)}\n`);
      return EXIT_NOT_FOUND;
    }
    if (error instanceof HtmlExportLockedError) {
      process.stderr.write(`${error.message}\n`);
      return EXIT_REDACTED;
    }
    throw error;
  }
};

export function handleExport(args: ParsedArgs, config: ResolvedConfig): number {
  const out = getStringFlag(args, 'out')?.trim();
  if (!out) {
    process.stderr.write(
      'Usage: export --out <path> [--format markdown|html] [--page <url-or-id>] ' +
        '[--clean|--redacted] [--subpages] [--keep-markers] [--json]\n',
    );
    return EXIT_USAGE;
  }
  const format = (getStringFlag(args, 'format') ?? 'markdown').trim().toLowerCase();
  if (format !== 'markdown' && format !== 'html') {
    process.stderr.write(`Invalid --format value "${format}". Expected markdown or html.\n`);
    return EXIT_USAGE;
  }
  if (format === 'html') return handleHtmlCliExport(out, args, config);
  if (getBoolFlag(args, 'clean') || getBoolFlag(args, 'subpages') || getStringFlag(args, 'page') !== undefined) {
    process.stderr.write('Flags --page, --subpages, and --clean require --format html.\n');
    return EXIT_USAGE;
  }
  const options = {
    outDir: path.resolve(out),
    redacted: getBoolFlag(args, 'redacted'),
    keepMarkers: getBoolFlag(args, 'keep-markers'),
    uiHost: config.ui.host.value,
    uiPort: config.ui.port.value,
    language: config.language.value,
  };
  let report;
  if (options.redacted) {
    report = handleExportRedacted(config, options);
  } else {
    const vault = new VaultStore(config.paths.vaultDbFile);
    try {
      report = exportFullVault(vault, config.paths, options);
    } finally {
      vault.close();
    }
  }
  if (getBoolFlag(args, 'json')) writeJson(report);
  else writeOut(getMessages(config.language.value).exportDone(report.outDir, report.pages, report.assets));
  return EXIT_OK;
}

export async function handleUi(args: ParsedArgs, config: ResolvedConfig): Promise<number> {
  const host = getStringFlag(args, 'host') ?? config.ui.host.value;
  const portRaw = getStringFlag(args, 'port');
  const port = portRaw !== undefined ? Number(portRaw) : config.ui.port.value;
  const started = await startUiServer({
    config,
    host,
    port: Number.isFinite(port) && port >= 0 ? port : 4321,
    openApp: getBoolFlag(args, 'app'),
  });
  writeOut(getMessages(config.language.value).uiStarted(started.url));
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      void started.close().finally(resolve);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    started.onShutdown(resolve);
  });
  return EXIT_OK;
}
