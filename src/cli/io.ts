import fs from 'node:fs';
import { type ConfigFlags, loadConfig, type ResolvedConfig } from '../config/loader.js';
import { getBoolFlag, getStringFlag, type ParsedArgs } from './args.js';
export { EXIT_NOT_FOUND, EXIT_OK, EXIT_REDACTED, EXIT_RUNTIME, EXIT_USAGE, writeJson, writeOut } from './output.js';

const AGENT_READ_COMMANDS = new Set(['tree', 'search', 'get', 'db', 'asset', 'diff']);

export const readStdin = (): string => {
  try {
    return fs.readFileSync(0, 'utf8').trim();
  } catch {
    return '';
  }
};

export const resolveSafeConfig = (args: ParsedArgs): ResolvedConfig => {
  const command = args.positionals[0] ?? '';
  const sub = args.positionals[1] ?? '';
  const isRedactedExport = command === 'export' && (getBoolFlag(args, 'redacted') || getBoolFlag(args, 'clean'));
  const isAuthSet = command === 'auth' && sub === 'set';
  const isConfigMetaSub = command === 'config' && sub !== '' && sub !== 'show';
  const isOpenCmd = command === 'open';
  const flags: ConfigFlags = {
    config: getStringFlag(args, 'config'),
    profile: getStringFlag(args, 'profile'),
    lang: getStringFlag(args, 'lang'),
    host: getStringFlag(args, 'host'),
    port: getStringFlag(args, 'port'),
  };
  const loadCredentials =
    !AGENT_READ_COMMANDS.has(command) && !isRedactedExport && !isAuthSet && !isConfigMetaSub && !isOpenCmd;
  return loadConfig(flags, process.cwd(), {
    loadCredentials,
    ignoreUndecryptableDpapi: command === 'ui' || isOpenCmd,
  });
};
