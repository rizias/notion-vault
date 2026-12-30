import { formatConfigHuman, formatConfigJson } from '../config/commands.js';
import {
  bindDirectoryToProfile,
  initProfileFiles,
  listProfiles,
  renameProfile,
  type ResolvedConfig,
  saveServerAuth,
  setActiveProfile,
  unbindDirectory,
  updateProfileDescription,
} from '../config/loader.js';
import { PROFILE_NAME_RE } from '../config/schema.js';
import { getMessages } from '../i18n/index.js';
import { getBoolFlag, getStringFlag, type ParsedArgs } from './args.js';
import { EXIT_OK, EXIT_USAGE, readStdin, writeJson, writeOut } from './io.js';

export const handleConfigInit = (args: ParsedArgs, rawProfile?: string): number => {
  const asJson = getBoolFlag(args, 'json');
  const profileName = rawProfile ?? getStringFlag(args, 'profile') ?? 'default';
  if (!PROFILE_NAME_RE.test(profileName)) {
    const lang = getStringFlag(args, 'lang') === 'ru' ? 'ru' : 'en';
    process.stderr.write(`${getMessages(lang).usageError('invalid profile name')}\n`);
    return EXIT_USAGE;
  }
  const description = getStringFlag(args, 'description');
  const paths = initProfileFiles(profileName, description !== undefined ? { description } : undefined);
  if (asJson) writeJson({ profile: profileName, paths });
  else writeOut(`Initialized profile "${profileName}" at ${paths.profileDir}`);
  return EXIT_OK;
};

const handleConfigUse = (args: ParsedArgs, config: ResolvedConfig, asJson: boolean): number => {
  const target = args.positionals[2];
  if (!target || !PROFILE_NAME_RE.test(target)) {
    process.stderr.write(`${getMessages(config.language.value).usageError('config use <profile>')}\n`);
    return EXIT_USAGE;
  }
  setActiveProfile(target);
  if (asJson) writeJson({ profile: target });
  else writeOut(`Active profile set to ${target}`);
  return EXIT_OK;
};

const handleConfigBind = (args: ParsedArgs, config: ResolvedConfig, asJson: boolean): number => {
  const target = args.positionals[2] ?? config.profileName;
  if (!PROFILE_NAME_RE.test(target)) {
    process.stderr.write(`${getMessages(config.language.value).usageError('config bind [profile]')}\n`);
    return EXIT_USAGE;
  }
  const boundDir = bindDirectoryToProfile(process.cwd(), target);
  if (asJson) writeJson({ directory: boundDir, profile: target });
  else writeOut(`Bound directory ${boundDir} to profile "${target}"`);
  return EXIT_OK;
};

const handleConfigUnbind = (asJson: boolean): number => {
  const result = unbindDirectory(process.cwd());
  if (asJson) writeJson({ directory: result.resolved, removed: result.removed });
  else writeOut(result.removed ? `Unbound directory ${result.resolved}` : `No binding found for ${result.resolved}`);
  return EXIT_OK;
};

const handleConfigRename = (args: ParsedArgs, config: ResolvedConfig, asJson: boolean): number => {
  const oldName = args.positionals[2];
  const newName = args.positionals[3];
  if (!oldName || !newName) {
    process.stderr.write(
      `${getMessages(config.language.value).usageError('config rename <old> <new> [--description <text>]')}\n`,
    );
    return EXIT_USAGE;
  }
  const description = getStringFlag(args, 'description');
  const result = renameProfile(oldName, newName, description !== undefined ? { description } : undefined);
  if (asJson) {
    writeJson({ ok: true, ...result });
  } else {
    const count = result.updatedBindings.length;
    const noun = count === 1 ? 'directory' : 'directories';
    const boundNote = count > 0 ? ` (${count} bound ${noun} updated)` : '';
    writeOut(`Renamed profile "${result.oldProfile}" to "${result.profile}"${boundNote}.`);
  }
  return EXIT_OK;
};

const handleConfigDescribe = (args: ParsedArgs, config: ResolvedConfig, asJson: boolean): number => {
  const target = args.positionals[2];
  const descFlag = getStringFlag(args, 'description');
  const descPos = args.positionals.length > 3 ? args.positionals.slice(3).join(' ') : undefined;
  const description = descFlag ?? descPos;
  if (!target || description === undefined) {
    const msg = getMessages(config.language.value).usageError('config describe <profile> <description>');
    process.stderr.write(`${msg}\n`);
    return EXIT_USAGE;
  }
  const result = updateProfileDescription(target, description);
  if (asJson) writeJson({ ok: true, ...result });
  else writeOut(`Updated description for profile "${result.profile}".`);
  return EXIT_OK;
};

const printConfigProfiles = (asJson: boolean): number => {
  const profiles = listProfiles();
  if (asJson) {
    writeJson({ profiles });
    return EXIT_OK;
  }
  for (const item of profiles) {
    const desc = item.description ? ` - ${item.description}` : '';
    const bound = item.boundDirs > 0 ? ` (${item.boundDirs} bound)` : '';
    writeOut(`${item.active ? '*' : ' '} ${item.name}${desc}${bound}`);
  }
  return EXIT_OK;
};

export function handleConfig(args: ParsedArgs, config: ResolvedConfig): number {
  const sub = args.positionals[1];
  const asJson = getBoolFlag(args, 'json');
  if (sub === 'init') return handleConfigInit(args, getStringFlag(args, 'profile'));
  if (sub === 'use') return handleConfigUse(args, config, asJson);
  if (sub === 'bind') return handleConfigBind(args, config, asJson);
  if (sub === 'unbind') return handleConfigUnbind(asJson);
  if (sub === 'rename') return handleConfigRename(args, config, asJson);
  if (sub === 'describe') return handleConfigDescribe(args, config, asJson);
  if (sub === 'profiles') return printConfigProfiles(asJson);
  if (sub !== undefined && sub !== 'show') {
    process.stderr.write(
      `Unknown config subcommand: ${sub}\nUsage: config [show|init|use|bind|unbind|profiles|rename|describe]\n`,
    );
    return EXIT_USAGE;
  }
  if (asJson) writeJson(formatConfigJson(config));
  else writeOut(formatConfigHuman(config));
  return EXIT_OK;
}

export function handleAuth(args: ParsedArgs, config: ResolvedConfig): number {
  const sub = args.positionals[1];
  const asJson = getBoolFlag(args, 'json');
  if (sub === 'status') {
    const servers = config.servers.map((s) => ({
      name: s.name,
      kind: s.kind,
      origin: s.origin.value,
      credentials: s.credentials,
    }));
    if (asJson) writeJson({ servers });
    else writeOut(formatConfigHuman(config));
    return EXIT_OK;
  }
  if (sub === 'set') {
    const serverName = args.positionals[2];
    const rawKind = getStringFlag(args, 'kind');
    if (!serverName || (rawKind !== 'session' && rawKind !== 'official-api')) {
      process.stderr.write(
        'Usage: auth set <server> --kind session|official-api [--token-v2|--cookie|--api-token|--stdin]\n',
      );
      return EXIT_USAGE;
    }
    const kind = rawKind;
    const stdinVal = getBoolFlag(args, 'stdin') ? readStdin() : '';
    const tokenV2 = getStringFlag(args, 'token-v2') ?? (kind === 'session' && stdinVal !== '' ? stdinVal : undefined);
    const cookie = getStringFlag(args, 'cookie');
    const apiToken =
      getStringFlag(args, 'api-token') ?? (kind === 'official-api' && stdinVal !== '' ? stdinVal : undefined);
    saveServerAuth(config, {
      serverName,
      kind,
      creds: { tokenV2, cookie, apiToken },
      origin: getStringFlag(args, 'origin'),
    });
    if (asJson) writeJson({ ok: true, server: serverName, kind });
    else writeOut(`Saved credentials for server "${serverName}" (${kind}).`);
    return EXIT_OK;
  }
  process.stderr.write('Usage: auth status | auth set <server> --kind session|official-api ...\n');
  return EXIT_USAGE;
}
