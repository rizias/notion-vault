import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { loadConfig, type ResolvedConfig } from '../config/loader.js';
import { formatHostForUrl } from '../config/schema.js';
import { getMessages } from '../i18n/index.js';
import { spawnChild } from '../proc/nodeSpawn.js';
import { AgentReadView } from '../secrets/agentReadView.js';
import { openVaultReadOnly } from '../storage/db.js';
import { buildDualLinks, parseNotionUrlTarget } from '../storage/links.js';
import { tryLaunchBrowserApp } from '../ui/appBrowser.js';
import { type OfflineUrlMatch, resolveOfflineNotionUrl } from '../ui/urlSearch.js';
import { getBoolFlag, getStringFlag, type ParsedArgs } from './args.js';
import { EXIT_NOT_FOUND, EXIT_OK, EXIT_USAGE, writeJson, writeOut } from './output.js';

const CLI_ENTRY_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'index.js');
const HealthSchema = z.object({ ok: z.boolean().optional(), profile: z.string().optional() }).passthrough();

export interface OpenCommandOptions {
  launchWindow?: (localUrl: string, targetConfig: ResolvedConfig) => Promise<boolean> | boolean;
  io?: { out?: (text: string) => void; err?: (text: string) => void };
}

export interface OpenCommandResult {
  id: string;
  title: string;
  profile: string;
  localUrl: string;
  notionUrl: string;
  viewId?: string;
  blockId?: string;
  opened: boolean;
}

const probeLocalHealth = async (baseUrl: string): Promise<z.infer<typeof HealthSchema> | null> => {
  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(400) });
    if (!res.ok) return null;
    const raw: unknown = await res.json();
    const parsed = HealthSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const matchesTargetProfile = (health: z.infer<typeof HealthSchema> | null, expectedProfile: string): boolean =>
  Boolean(health?.ok && (!health.profile || health.profile.toLowerCase() === expectedProfile.toLowerCase()));

const switchRunningUiProfile = async (baseUrl: string, targetProfile: string): Promise<boolean> => {
  try {
    const res = await fetch(`${baseUrl}/api/profiles/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: targetProfile }),
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return false;
  } catch {
    return false;
  }
  const confirmed = await probeLocalHealth(baseUrl);
  return Boolean(confirmed?.ok && (confirmed.profile ?? '').toLowerCase() === targetProfile.toLowerCase());
};

const ensureUiServerReady = async (baseUrl: string, targetConfig: ResolvedConfig): Promise<boolean> => {
  const existing = await probeLocalHealth(baseUrl);
  if (existing?.ok) {
    if ((existing.profile ?? '').toLowerCase() === targetConfig.profileName.toLowerCase()) return true;
    return switchRunningUiProfile(baseUrl, targetConfig.profileName);
  }
  const uiArgs = [
    CLI_ENTRY_PATH,
    'ui',
    '--host',
    targetConfig.ui.host.value,
    '--port',
    String(targetConfig.ui.port.value),
    ...(targetConfig.explicitConfigFile
      ? ['--config', targetConfig.explicitConfigFile]
      : ['--profile', targetConfig.profileName]),
  ];
  const child = spawnChild(process.execPath, uiArgs, { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const health = await probeLocalHealth(baseUrl);
    if (matchesTargetProfile(health, targetConfig.profileName)) return true;
    await delay(100);
  }
  return false;
};

const defaultLaunchWindow = async (localUrl: string, targetConfig: ResolvedConfig): Promise<boolean> => {
  const baseUrl = new URL(localUrl).origin;
  const ready = await ensureUiServerReady(baseUrl, targetConfig);
  if (!ready) return false;
  tryLaunchBrowserApp(localUrl, targetConfig.paths.stateDir);
  return true;
};

const buildOpenUrls = (hit: OfflineUrlMatch, targetConfig: ResolvedConfig) => {
  const host = targetConfig.ui.host.value;
  const port = targetConfig.ui.port.value;
  const origin = hit.origin || targetConfig.servers[0]?.origin.value || 'https://www.notion.so';
  const base = buildDualLinks(hit.id, host, port, origin);
  const query = hit.viewId ? `?v=${encodeURIComponent(hit.viewId)}` : '';
  const hash = hit.blockId ? `#block-${encodeURIComponent(hit.blockId)}` : '';
  const localUrl = `http://${formatHostForUrl(host)}:${port}/page/${encodeURIComponent(hit.id)}${query}${hash}`;
  return { localUrl, notionUrl: base.notionUrl };
};

const resolveTargetConfig = (hitProfile: string, args: ParsedArgs, initialConfig: ResolvedConfig): ResolvedConfig => {
  if (initialConfig.explicitConfigFile || hitProfile.toLowerCase() === initialConfig.profileName.toLowerCase()) {
    return initialConfig;
  }
  return loadConfig(
    { profile: hitProfile, host: getStringFlag(args, 'host'), port: getStringFlag(args, 'port') },
    process.cwd(),
    { loadCredentials: false, ignoreUndecryptableDpapi: true },
  );
};

const lookupOfflineHit = (rawTarget: string, config: ResolvedConfig): OfflineUrlMatch | null => {
  const activeDb = openVaultReadOnly(config.paths.vaultDbFile);
  try {
    return resolveOfflineNotionUrl(rawTarget, {
      activeProfile: config.profileName,
      activeDb,
      explicitConfigFile: config.explicitConfigFile,
    });
  } finally {
    activeDb?.close();
  }
};

const resolveAgentSafeOpenTitle = (hit: OfflineUrlMatch, targetConfig: ResolvedConfig): string => {
  const lockedTitle = getMessages(targetConfig.language.value).lockedPageTitle;
  if (hit.isSecretLocked) return lockedTitle;
  const view = AgentReadView.open(targetConfig);
  try {
    const page = view.getPage(hit.id);
    if (page) return page.isSecretLocked ? lockedTitle : page.title;
    if (hit.databaseId) {
      const dbRes = view.getDatabase(hit.databaseId);
      const row = dbRes?.rows.find((item) => item.pageId === hit.id || item.id === hit.id);
      return row ? row.title : lockedTitle;
    }
    return lockedTitle;
  } finally {
    view.close();
  }
};

const buildOpenResultPayload = (
  hit: OfflineUrlMatch,
  safeTitle: string,
  localUrl: string,
  notionUrl: string,
  opened: boolean,
): OpenCommandResult => ({
  id: hit.id,
  title: safeTitle,
  profile: hit.profile,
  localUrl,
  notionUrl,
  ...(hit.viewId ? { viewId: hit.viewId } : {}),
  ...(hit.blockId ? { blockId: hit.blockId } : {}),
  opened,
});

const renderOpenOutput = (payload: OpenCommandResult, asJson: boolean, io?: OpenCommandOptions['io']): void => {
  if (asJson) {
    if (io?.out) io.out(JSON.stringify(payload, null, 2));
    else writeJson(payload);
    return;
  }
  const emitOut = io?.out ?? writeOut;
  emitOut(`${payload.title} (${payload.profile})\n  ${payload.localUrl}`);
};

const writeOpenErr = (message: string, io?: OpenCommandOptions['io']): void => {
  if (io?.err) io.err(message);
  else process.stderr.write(message);
};

export async function handleOpen(
  args: ParsedArgs,
  config: ResolvedConfig,
  overrides?: OpenCommandOptions,
): Promise<number> {
  const rawTarget = args.positionals[1]?.trim() ?? '';
  if (!rawTarget || !parseNotionUrlTarget(rawTarget)) {
    writeOpenErr('Usage: nvault open <notion-url-or-id> [--no-browser] [--json]\n', overrides?.io);
    return EXIT_USAGE;
  }
  const hit = lookupOfflineHit(rawTarget, config);
  if (!hit) {
    writeOpenErr(`Page not found in local vault: ${rawTarget}\n`, overrides?.io);
    return EXIT_NOT_FOUND;
  }
  const targetCfg = resolveTargetConfig(hit.profile, args, config);
  const safeTitle = resolveAgentSafeOpenTitle(hit, targetCfg);
  const { localUrl, notionUrl } = buildOpenUrls(hit, targetCfg);
  const launch = overrides?.launchWindow ?? defaultLaunchWindow;
  const opened = getBoolFlag(args, 'no-browser') ? false : Boolean(await launch(localUrl, targetCfg));
  const payload = buildOpenResultPayload(hit, safeTitle, localUrl, notionUrl, opened);
  renderOpenOutput(payload, getBoolFlag(args, 'json'), overrides?.io);
  return EXIT_OK;
}
