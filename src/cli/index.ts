#!/usr/bin/env node
import { ConfigError } from '../config/paths.js';
import { keepInstalledSkillsFresh, packageMeta, runInit, runUpdate } from '../skills/setup.js';
import { getBoolFlag, getStringFlag, parseArgs, validateCommandFlags, validateGlobalFlags } from './args.js';
import { EXIT_OK, EXIT_RUNTIME, EXIT_USAGE, resolveSafeConfig } from './io.js';

process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning.name === 'ExperimentalWarning' && warning.message.includes('SQLite')) return;
  process.stderr.write(`(${process.release.name}:${process.pid}) ${warning.name}: ${warning.message}\n`);
});
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') {
    process.exitCode = EXIT_OK;
    return;
  }
  throw err;
});

const HELP_TEXT = `Notion Vault (notion-vault / nvault)

Usage:
  nvault <command> [options]

Commands:
  init       Install the packaged agent skill into chosen harnesses
  update     Update @rizias/notion-vault globally via npm
  config     Inspect, rename, describe, bind directories, or initialize profiles
  auth       Manage Notion credentials (set, status)
  scope      Manage sync scopes (list, add, set-depth, remove, discover)
  sync       Sync configured scopes, a single page, or a branch
  tree       Display the clean page tree via AgentReadView
  search     Search unlocked pages using contentless FTS5 (bm25)
  get        Read a sanitized page with dual links and redactions
  db         Inspect databases (list, show)
  asset      Resolve local path for a public asset (code 4 if secret)
  diff       Compare redacted base/local/remote markdown for a page
  export     Export vault or page to Markdown or clean HTML (--format markdown|html --out <path>)
  ui         Start localhost web reader/editor (--host, --port, --app)
  open       Open a synced page offline by Notion URL or ID (--no-browser)
  shortcut   Install or remove native desktop launchers (install, uninstall)
`;

const routeCommand = async (
  command: string,
  args: ReturnType<typeof parseArgs>,
  config: ReturnType<typeof resolveSafeConfig>,
): Promise<number> => {
  switch (command) {
    case 'config': {
      const { handleConfig } = await import('./configHandlers.js');
      return handleConfig(args, config);
    }
    case 'auth': {
      const { handleAuth } = await import('./configHandlers.js');
      return handleAuth(args, config);
    }
    case 'scope': {
      const { handleScope } = await import('./syncHandlers.js');
      return await handleScope(args, config);
    }
    case 'sync': {
      const { handleSync } = await import('./syncHandlers.js');
      return await handleSync(args, config);
    }
    case 'tree': {
      const { handleTree } = await import('./readHandlers.js');
      return handleTree(args, config);
    }
    case 'search': {
      const { handleSearch } = await import('./readHandlers.js');
      return handleSearch(args, config);
    }
    case 'get': {
      const { handleGet } = await import('./readHandlers.js');
      return handleGet(args, config);
    }
    case 'db': {
      const { handleDb } = await import('./readHandlers.js');
      return handleDb(args, config);
    }
    case 'asset': {
      const { handleAsset } = await import('./readHandlers.js');
      return handleAsset(args, config);
    }
    case 'diff': {
      const { handleDiff } = await import('./syncHandlers.js');
      return handleDiff(args, config);
    }
    case 'export': {
      const { handleExport } = await import('./syncHandlers.js');
      return handleExport(args, config);
    }
    case 'ui': {
      const { handleUi } = await import('./syncHandlers.js');
      return await handleUi(args, config);
    }
    default:
      process.stderr.write(`Unknown command: ${command}\n\n${HELP_TEXT}`);
      return EXIT_USAGE;
  }
};

const dispatchCommand = async (command: string, args: ReturnType<typeof parseArgs>): Promise<number> => {
  const flagError = validateCommandFlags(command, args);
  if (flagError) {
    process.stderr.write(`${flagError}\n`);
    return EXIT_USAGE;
  }
  if (command === 'config' && args.positionals[1] === 'init') {
    const { handleConfigInit } = await import('./configHandlers.js');
    return handleConfigInit(args, getStringFlag(args, 'profile'));
  }
  if (command === 'shortcut') {
    const { handleShortcut } = await import('./shortcutHandler.js');
    return handleShortcut(args);
  }
  if (command === 'open') {
    const { handleOpen } = await import('./openHandler.js');
    return await handleOpen(args, resolveSafeConfig(args));
  }
  return routeCommand(command, args, resolveSafeConfig(args));
};

const parseCliArgs = () => {
  const args = parseArgs(process.argv.slice(2));
  if (getBoolFlag(args, 'no-update-notifier')) process.env.NO_UPDATE_NOTIFIER = '1';
  return args;
};

async function main(): Promise<void> {
  const args = parseCliArgs();
  const command = args.positionals[0];

  if (getBoolFlag(args, 'version') || command === 'version') {
    const globalErr = validateGlobalFlags(args);
    if (globalErr) {
      process.stderr.write(`${globalErr}\n`);
      process.exitCode = EXIT_USAGE;
      return;
    }
    process.stdout.write(`${packageMeta().version}\n`);
    process.exitCode = EXIT_OK;
    return;
  }
  if (!command || command === 'help' || getBoolFlag(args, 'help')) {
    const globalErr = validateGlobalFlags(args);
    if (globalErr) {
      process.stderr.write(`${globalErr}\n`);
      process.exitCode = EXIT_USAGE;
      return;
    }
    process.stdout.write(HELP_TEXT);
    process.exitCode = EXIT_OK;
    return;
  }
  if (command === 'init') {
    const flagError = validateCommandFlags(command, args);
    if (flagError) {
      process.stderr.write(`${flagError}\n`);
      process.exitCode = EXIT_USAGE;
      return;
    }
    const report = await runInit(getStringFlag(args, 'lang'));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = EXIT_OK;
    return;
  }
  if (command === 'update') {
    const flagError = validateCommandFlags(command, args);
    if (flagError) {
      process.stderr.write(`${flagError}\n`);
      process.exitCode = EXIT_USAGE;
      return;
    }
    process.exitCode = runUpdate();
    return;
  }

  await keepInstalledSkillsFresh({ checkUpdates: command !== 'ui' });

  try {
    process.exitCode = await dispatchCommand(command, args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = error instanceof ConfigError ? EXIT_USAGE : EXIT_RUNTIME;
  }
}

void main();
