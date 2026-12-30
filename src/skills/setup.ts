import { readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { stateDir } from '../config/paths.js';
import { getMessages, parseLanguage } from '../i18n/index.js';
import { spawnChildSync } from '../proc/nodeSpawn.js';
import { installSkills, maybeRefreshSkills } from './updater.js';
import { type AgentKind, type Ask, type ChosenTarget, type InstallReport, note } from './updaterState.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PackageMetaSchema = z.object({ name: z.string(), version: z.string() });

export { stateDir };

export function packageMeta(): { name: string; version: string } {
  return PackageMetaSchema.parse(JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')));
}

function templatesDir(): string {
  return path.join(packageRoot, 'skills');
}

interface Terminal {
  question(prompt: string): Promise<string>;
  close(): void;
}

function createTerminal(): Terminal {
  const reader = readline.createInterface({ input: process.stdin, output: process.stdout });
  const lines: string[] = [];
  const waiters: ((line: string) => void)[] = [];
  let closed = false;
  reader.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else lines.push(line);
  });
  reader.on('close', () => {
    closed = true;
    while (waiters.length > 0) waiters.shift()?.('');
  });
  return {
    question(prompt: string): Promise<string> {
      process.stdout.write(prompt);
      const ready = lines.shift();
      if (ready !== undefined) return Promise.resolve(ready);
      if (closed) return Promise.resolve('');
      return new Promise((resolve) => waiters.push(resolve));
    },
    close(): void {
      reader.close();
    },
  };
}

const VALID_HARNESSES: readonly AgentKind[] = ['claude', 'codex', 'agents'];

function parseHarnesses(input: string, allowed: readonly AgentKind[]): AgentKind[] {
  const found: AgentKind[] = [];
  for (const part of input.split(',')) {
    const raw = part.trim().toLowerCase();
    const key = VALID_HARNESSES.find((item) => item === raw);
    if (key && allowed.includes(key) && !found.includes(key)) found.push(key);
  }
  return found;
}

const parseScopeChoice = (raw: string): 'global' | 'project' | 'custom' | null => {
  if (raw === '1') return 'global';
  if (raw === '2') return 'project';
  return raw === '3' ? 'custom' : null;
};

const promptScopeRoot = async (
  terminal: Terminal,
  scope: 'global' | 'project' | 'custom',
  language?: string,
): Promise<string | undefined | null> => {
  const messages = getMessages(parseLanguage(language ?? process.env.NOTION_VAULT_LANGUAGE));
  if (scope === 'global') return undefined;
  const prompt = scope === 'project' ? messages.skillInitProjectPrompt : messages.skillInitCustomPrompt;
  const entered = (await terminal.question(prompt)).trim();
  if (entered !== '') return entered;
  return scope === 'project' ? process.cwd() : null;
};

function createAsk(terminal: Terminal, language?: string): Ask {
  const messages = getMessages(parseLanguage(language ?? process.env.NOTION_VAULT_LANGUAGE));
  return {
    async chooseTargets({ skills }) {
      process.stdout.write(`${messages.skillInitSkills(skills.join(', '))}\n`);
      const scope = parseScopeChoice((await terminal.question(messages.skillInitScopePrompt)).trim());
      if (scope === null) return [];
      const root = await promptScopeRoot(terminal, scope, language);
      if (root === null) return [];
      const allowed: AgentKind[] = ['claude', 'codex', 'agents'];
      const harnesses = parseHarnesses(await terminal.question(messages.skillInitHarnessPrompt), allowed);
      if (harnesses.length === 0) return [];
      const chosen: ChosenTarget = root !== undefined ? { id: scope, root, harnesses } : { id: scope, harnesses };
      return [chosen];
    },

    async confirm({ message, paths }) {
      if (message.includes('overwrite existing files')) process.stdout.write(`${message}\n`);
      for (const target of paths) process.stdout.write(`  ${target}\n`);
      const answer = (await terminal.question(messages.skillInitConfirm(paths.length))).trim().toLowerCase();
      return ['y', 'yes', 'д', 'да'].includes(answer);
    },
  };
}

export async function runInit(language?: string): Promise<InstallReport> {
  const meta = packageMeta();
  const terminal = createTerminal();
  try {
    return await installSkills({
      pkgName: meta.name,
      version: meta.version,
      templates: templatesDir(),
      stateDir: stateDir(),
      ask: createAsk(terminal, language),
    });
  } finally {
    terminal.close();
  }
}

export function runUpdate(): number {
  const meta = packageMeta();
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnChildSync(npm, ['i', '-g', `${meta.name}@latest`], {
    stdio: ['inherit', 'inherit', 'inherit'],
    windowsHide: false,
    shell: process.platform === 'win32',
  });
  return result.status ?? 1;
}

export async function keepInstalledSkillsFresh(): Promise<void> {
  const messages = getMessages(parseLanguage(process.env.NOTION_VAULT_LANGUAGE));
  try {
    const meta = packageMeta();
    if (process.stdout.isTTY) {
      const { default: updateNotifier } = await import('update-notifier');
      updateNotifier({ pkg: meta, updateCheckInterval: 1000 * 60 * 60 * 24 }).notify();
    }
    maybeRefreshSkills({ pkgName: meta.name, version: meta.version, templates: templatesDir(), stateDir: stateDir() });
  } catch (error) {
    note(false, messages.skillRefreshError(error instanceof Error ? error.message : String(error)));
  }
}
