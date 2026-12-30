import type { ResolvedConfig } from '../config/loader.js';
import type { DiffMode } from '../diff/merge3.js';
import { getMessages } from '../i18n/index.js';
import { AgentReadView } from '../secrets/agentReadView.js';
import { buildDualLinks, normalizeNotionId } from '../storage/links.js';
import { getBoolFlag, getStringFlag, type ParsedArgs } from './args.js';
import { EXIT_NOT_FOUND, EXIT_OK, EXIT_REDACTED, EXIT_USAGE, writeJson, writeOut } from './output.js';

const formatDiffOutput = (
  result: NonNullable<ReturnType<AgentReadView['getDiff']>>,
  links: { localUrl: string; notionUrl: string },
  config: ResolvedConfig,
  asJson: boolean,
): number => {
  const m = getMessages(config.language.value);
  if (result.isSecretLocked) {
    const notice = m.lockedPageNotice(
      links.localUrl,
      links.notionUrl,
      result.syncedAt ?? '',
      result.remoteEditedAt ?? '',
    );
    if (asJson) {
      writeJson({
        id: result.id,
        isSecretLocked: true,
        notice,
        localUrl: links.localUrl,
        notionUrl: links.notionUrl,
        syncedAt: result.syncedAt,
        remoteEditedAt: result.remoteEditedAt,
      });
    } else writeOut(notice);
    return EXIT_REDACTED;
  }
  if (asJson) {
    writeJson({
      id: result.id,
      syncStatus: result.syncStatus,
      mode: result.mode,
      redacted: result.redacted,
      lines: result.lines,
      hasConflicts: result.hasConflicts,
      syncedAt: result.syncedAt,
      remoteEditedAt: result.remoteEditedAt,
      localUrl: links.localUrl,
      notionUrl: links.notionUrl,
    });
    return EXIT_OK;
  }
  if (result.redacted) {
    const syncPart = result.syncedAt || 'never';
    const editPart = result.remoteEditedAt || 'unknown';
    process.stderr.write(
      `${m.redactionNotice(1, links.localUrl, links.notionUrl)} ` +
        `| Synced: ${syncPart} | Notion edited: ${editPart}\n`,
    );
  }
  for (const line of result.lines) {
    writeOut(`${line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}${line.text}`);
  }
  return EXIT_OK;
};

export function handleDiff(args: ParsedArgs, config: ResolvedConfig): number {
  const raw = args.positionals[1];
  if (!raw) {
    process.stderr.write('Usage: diff <url-or-id> [--mode base-local|base-remote|local-remote] [--json]\n');
    return EXIT_USAGE;
  }
  const modeRaw = getStringFlag(args, 'mode') ?? 'local-remote';
  const mode: DiffMode | null =
    modeRaw === 'base-local' || modeRaw === 'base-remote' || modeRaw === 'local-remote' ? modeRaw : null;
  if (!mode) {
    process.stderr.write('Invalid --mode. Use base-local, base-remote, or local-remote.\n');
    return EXIT_USAGE;
  }
  const id = normalizeNotionId(raw) ?? raw;
  const view = AgentReadView.open(config);
  try {
    const result = view.getDiff(id, mode);
    if (!result) {
      process.stderr.write(`${getMessages(config.language.value).notFound('page', id)}\n`);
      return EXIT_NOT_FOUND;
    }
    const links = buildDualLinks(result.id, config.ui.host.value, config.ui.port.value, result.origin);
    return formatDiffOutput(result, links, config, getBoolFlag(args, 'json'));
  } finally {
    view.close();
  }
}
