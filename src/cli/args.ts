import fs from 'node:fs';
import path from 'node:path';
import { parseArgs as parseNodeArgs } from 'node:util';
import { expandHomePath } from '../config/paths.js';
import { PROFILE_NAME_RE } from '../config/schema.js';

export interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
  missingValueFlags: string[];
  invalidFlagErrors: string[];
}

const VALUE_FLAGS = new Set([
  'config',
  'profile',
  'lang',
  'host',
  'port',
  'server',
  'kind',
  'origin',
  'token-v2',
  'cookie',
  'api-token',
  'db-depth',
  'db-days',
  'label',
  'page',
  'branch',
  'scope',
  'root',
  'depth',
  'limit',
  'filter',
  'sort',
  'mode',
  'format',
  'out',
  'description',
  'target-dir',
]);

const BOOLEAN_FLAGS = new Set([
  'json',
  'help',
  'version',
  'stdin',
  'force',
  'redacted',
  'clean',
  'subpages',
  'keep-markers',
  'app',
  'no-browser',
  'no-update-notifier',
]);
const GLOBAL_FLAGS = new Set([
  'config',
  'profile',
  'lang',
  'host',
  'port',
  'json',
  'help',
  'version',
  'no-update-notifier',
]);
const ALLOWED_LANGS = new Set(['en', 'ru']);
const NEG_NUMBER_RE = /^-\d+(?:\.\d+)?$/;

const COMMAND_FLAGS = new Map<string, ReadonlySet<string>>([
  ['init', new Set()],
  ['update', new Set()],
  ['config', new Set(['description'])],
  ['auth', new Set(['kind', 'origin', 'token-v2', 'cookie', 'api-token', 'stdin'])],
  ['scope', new Set(['server', 'db-depth', 'db-days', 'label'])],
  ['sync', new Set(['page', 'branch', 'scope', 'force'])],
  ['tree', new Set(['root', 'depth'])],
  ['search', new Set(['limit'])],
  ['get', new Set()],
  ['db', new Set(['filter', 'sort'])],
  ['asset', new Set()],
  ['diff', new Set(['mode'])],
  ['export', new Set(['out', 'redacted', 'keep-markers', 'format', 'page', 'clean', 'subpages'])],
  ['ui', new Set(['app'])],
  ['open', new Set(['no-browser'])],
  ['shortcut', new Set(['target-dir'])],
]);

const NODE_OPTIONS: Record<string, { type: 'string' | 'boolean' }> = {
  ...Object.fromEntries([...VALUE_FLAGS].map((k) => [k, { type: 'string' as const }])),
  ...Object.fromEntries([...BOOLEAN_FLAGS].map((k) => [k, { type: 'boolean' as const }])),
};

const isFlagLikeValue = (val: string): boolean => val.startsWith('-') && !NEG_NUMBER_RE.test(val);

const applyOptionToken = (
  tok: { name: string; rawName: string; value?: string; inlineValue?: boolean },
  state: ParsedArgs,
): void => {
  if (!tok.rawName.startsWith('--')) {
    state.invalidFlagErrors.push(`Unknown flag ${tok.rawName}.`);
    return;
  }
  if (BOOLEAN_FLAGS.has(tok.name)) {
    if (!tok.inlineValue || tok.value === 'true') state.flags.set(tok.name, true);
    else if (tok.value === 'false') state.flags.set(tok.name, false);
    else state.invalidFlagErrors.push(`Boolean flag --${tok.name} only accepts =true or =false.`);
    return;
  }
  if (!VALUE_FLAGS.has(tok.name)) {
    state.flags.set(tok.name, true);
    return;
  }
  const val = tok.value ?? '';
  if (val.trim() === '' || (!tok.inlineValue && isFlagLikeValue(val))) {
    state.missingValueFlags.push(tok.name);
    state.flags.set(tok.name, '');
    return;
  }
  state.flags.set(tok.name, val);
};

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const { tokens } = parseNodeArgs({
    args: [...argv],
    options: NODE_OPTIONS,
    strict: false,
    allowPositionals: true,
    allowNegative: false,
    tokens: true,
  });
  const state: ParsedArgs = { positionals: [], flags: new Map(), missingValueFlags: [], invalidFlagErrors: [] };
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok || tok.kind === 'option-terminator') continue;
    if (tok.kind === 'positional') {
      state.positionals.push(tok.value);
      continue;
    }
    if (tok.value !== undefined && !tok.inlineValue && isFlagLikeValue(tok.value) && VALUE_FLAGS.has(tok.name)) {
      state.missingValueFlags.push(tok.name);
      state.flags.set(tok.name, '');
      state.invalidFlagErrors.push(`Unknown flag ${tok.value}.`);
      continue;
    }
    applyOptionToken(tok, state);
  }
  return state;
}

export function validateGlobalValues(args: ParsedArgs): string | null {
  const lang = getStringFlag(args, 'lang');
  if (lang !== undefined && !ALLOWED_LANGS.has(lang.trim().toLowerCase())) {
    return `Invalid --lang value "${lang}". Expected en or ru.`;
  }
  const profile = getStringFlag(args, 'profile');
  if (profile !== undefined && !PROFILE_NAME_RE.test(profile)) {
    return `Invalid --profile value "${profile}".`;
  }
  const port = getStringFlag(args, 'port');
  if (port !== undefined && (!/^\d+$/.test(port) || Number(port) < 0 || Number(port) > 65_535)) {
    return `Invalid --port value "${port}".`;
  }
  const configPath = getStringFlag(args, 'config');
  if (configPath !== undefined) {
    const resolvedConfigPath = path.resolve(expandHomePath(configPath));
    if (!fs.existsSync(resolvedConfigPath)) {
      return `Config file not found: ${resolvedConfigPath}`;
    }
  }
  return null;
}

export function validateCommandFlags(command: string, args: ParsedArgs): string | null {
  if (args.missingValueFlags.length > 0) {
    return `Flag --${args.missingValueFlags[0]} requires a non-empty value.`;
  }
  if (args.invalidFlagErrors.length > 0) return args.invalidFlagErrors[0] ?? null;
  const allowed = COMMAND_FLAGS.get(command);
  if (allowed) {
    for (const flag of args.flags.keys()) {
      if (GLOBAL_FLAGS.has(flag) || allowed.has(flag)) continue;
      const hint = command === 'export' && flag === 'redact' ? ' Did you mean --redacted?' : '';
      return `Unknown flag --${flag} for command "${command}".${hint}`;
    }
  }
  return validateGlobalValues(args);
}

export const validateGlobalFlags = (args: ParsedArgs): string | null => {
  if (args.missingValueFlags.length > 0) return `Flag --${args.missingValueFlags[0]} requires a non-empty value.`;
  if (args.invalidFlagErrors.length > 0) return args.invalidFlagErrors[0] ?? null;
  for (const flag of args.flags.keys()) {
    if (!GLOBAL_FLAGS.has(flag)) return `Unknown flag --${flag}.`;
  }
  return validateGlobalValues(args);
};

export const getStringFlag = (args: ParsedArgs, name: string): string | undefined => {
  const value = args.flags.get(name);
  return typeof value === 'string' ? value : undefined;
};

export const getBoolFlag = (args: ParsedArgs, name: string): boolean => args.flags.get(name) === true;
