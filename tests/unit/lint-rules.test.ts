import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { z } from 'zod';
import { cleanupTempDir, makeTempDir } from '../helpers/temp.js';

const REPO_ROOT = fs.realpathSync.native(path.resolve('.'));
const OXLINT_BIN = path.join(REPO_ROOT, 'node_modules', 'oxlint', 'bin', 'oxlint');
const BIN_DIR = path.join(REPO_ROOT, 'node_modules', '.bin');
const PYRAMID_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-test-pyramid.mjs');
const MIGRATIONS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-no-prerelease-migrations.mjs');
const STRIPPED_ENV_RE = /^(?:GIT_|PWD$|PATH$)/i;
const TSGOLINT_BIN_NAME = new Map<string, string>([['win32', 'tsgolint.exe']]).get(process.platform) ?? 'tsgolint';
const TSGOLINT_NATIVE_PATH = path.join(
  REPO_ROOT,
  'node_modules',
  '@oxlint-tsgolint',
  `${process.platform}-${process.arch}`,
  TSGOLINT_BIN_NAME,
);
const PATH_NORMALIZERS = new Map<string, (entry: string) => string>([
  ['win32', (entry: string) => entry.replace(/[\\/]+$/, '').toLowerCase()],
]);

const DiagnosticSchema = z.object({
  code: z.string(),
  filename: z.string(),
  message: z.string(),
});

const OxlintJsonSchema = z.object({
  diagnostics: z.array(DiagnosticSchema),
  number_of_files: z.number(),
});

const OxlintConfigSchema = z
  .object({
    jsPlugins: z.array(z.object({ name: z.string(), specifier: z.string() })).optional(),
  })
  .passthrough();

type Diag = z.infer<typeof DiagnosticSchema>;

const LONG_TEST_BODY = Array.from({ length: 52 }, (_, idx) => `  const v${idx} = ${idx};`).join('\n');
const LONG_SRC_FN_BODY = Array.from({ length: 82 }, (_, idx) => `  const v${idx} = ${idx};`).join('\n');
const LONG_TEST_SRC = [
  "import { expect, it } from 'vitest';",
  "it('long', () => {",
  LONG_TEST_BODY,
  '  expect(v0).toBe(0);',
  '});',
].join('\n');

const WORKSPACE_STUBS: Record<string, string> = {
  'src/config/loader.ts': 'export interface ResolvedConfig { readonly profileName: string; }\n',
  'src/secrets/agentReadView.ts':
    "import type { ResolvedConfig } from '../config/loader.js';\n" +
    'export const AgentReadView = {\n' +
    '  open: (cfg: ResolvedConfig): { readonly name: string } => ({ name: cfg.profileName }),\n' +
    '};\n',
  'src/ui/web/components/ui/button.tsx':
    "import type { ReactNode } from 'react';\n" +
    'export const Button = (p: { size?: string; className?: string; children?: ReactNode }) => (\n' +
    '  <span>{p.children}</span>\n' +
    ');\n',
  'src/ui/web/components/ui/badge.tsx':
    "import type { ReactNode } from 'react';\n" +
    'export const Badge = (p: { size?: string; children?: ReactNode }) => <span>{p.children}</span>;\n',
  'src/ui/web/components/ui/table.tsx':
    "import type { ReactNode } from 'react';\n" +
    'export const Table = () => <table />;\n' +
    'export const TableFrame = (p: { children?: ReactNode }) => <div>{p.children}</div>;\n',
};

const PROBES: Record<string, string> = {
  'src/config/__lint_probe_cast.ts': 'export const f = (x: unknown) => x as string;\n',
  'src/config/__lint_probe_angle.ts': 'export const f = (x: unknown) => <string>x;\n',
  'src/config/__lint_probe_const.ts': 'export const f = () => ({ ok: true }) as const;\n',
  'src/ui/web/components/ui/__lint_probe_shadcn.tsx': 'export const f = (x: unknown) => x as string;\n',
  'src/ui/web/features/__lint_probe_raw.tsx': 'export function Probe() { return <button>Click</button>; }\n',
  'src/ui/web/features/__lint_probe_jsx.jsx': 'export const Probe = () => <button>Raw</button>;\n',
  'src/ui/markdown__lint_probe_btn.ts': 'export const html = \'<button type="button">Wrap</button>\';\n',
  'src/ui/markdown__lint_probe_svg.ts': 'export const icon = `<svg viewBox="0 0 16 16"></svg>`;\n',
  'src/ui/markdown/__lint_probe_nested.ts': 'export const h = "<input type=checkbox />";\n',
  'src/ui/web/features/__lint_probe_h8.tsx':
    "import { Button } from '@web/components/ui/button.tsx';\n" +
    'export const Probe = () => <Button className="h-8 w-full">Sync</Button>;\n',
  'src/ui/web/features/__lint_probe_clean.tsx':
    "import { Button } from '@web/components/ui/button.tsx';\n" +
    'export const Probe = () => <Button size="md" className="w-full">Sync</Button>;\n',
  'src/ui/web/features/__lint_probe_obj.tsx':
    "import { Button } from '@web/components/ui/button.tsx';\n" +
    "import { cn } from '@web/lib/utils.ts';\n" +
    "export const Probe = () => <Button className={cn({ 'h-8': true })}>X</Button>;\n",
  'src/ui/web/features/__lint_probe_sb.tsx':
    "import { SidebarMenuButton } from '@web/components/ui/sidebar.tsx';\n" +
    'export const Probe = () => <SidebarMenuButton className="h-9">Nav</SidebarMenuButton>;\n',
  'src/ui/web/features/__lint_probe_input.tsx':
    'import { Input } from \'@web/components/ui/input.tsx\';\nexport const Probe = () => <Input className="h-7" />;\n',
  'src/ui/web/features/__lint_probe_select.tsx':
    "import { SelectTrigger } from '@web/components/ui/select.tsx';\n" +
    'export const Probe = () => <SelectTrigger className="h-9" />;\n',
  'src/ui/web/features/__lint_probe_tabs.tsx':
    "import { TabsList } from '@web/components/ui/tabs.tsx';\n" +
    'export const Probe = () => <TabsList className="h-6" />;\n',
  'src/cli/read__lint_probe_vault.ts':
    "import { VaultStore } from '../storage/vaultStore.js';\nexport const x = VaultStore;\n",
  'src/cli/read__lint_probe_sqlite.ts': "import { DatabaseSync } from 'node:sqlite';\nexport const x = DatabaseSync;\n",
  'src/cli/read__lint_probe_dyn.ts': "export const f = async () => import('node:sqlite');\n",
  'src/cli/read__lint_probe_priv.ts': "export const p = 'assets-private';\n",
  'src/cli/read__lint_probe_gbm.ts': "export const s = process.getBuiltinModule('node:sqlite');\n",
  'src/cli/read__lint_probe_ok.ts':
    "import type { ResolvedConfig } from '../config/loader.js';\n" +
    "import { AgentReadView } from '../secrets/agentReadView.js';\n" +
    'export const open = (cfg: ResolvedConfig) => AgentReadView.open(cfg);\n',
  'tests/unit/__lint_probe_if.test.ts': 'export const f = (x: number) => { if (x > 0) return 1; return 0; };\n',
  'tests/unit/__lint_probe_ternary.test.ts': 'export const f = (x: number) => (x > 0 ? 1 : 0);\n',
  'tests/unit/__lint_probe_for.test.ts': 'export const f = () => { for (let i = 0; i < 2; i += 1) void i; };\n',
  'tests/unit/__lint_probe_try.test.ts': 'export const f = () => { try { return 1; } catch { return 0; } };\n',
  'tests/unit/__lint_probe_and.test.ts': 'export const f = (a: boolean, b: boolean) => a && b;\n',
  'tests/unit/__lint_probe_focus.test.ts': `import { it } from 'vitest';\nit.${'only'}('x', () => undefined);\n`,
  'tests/unit/__lint_probe_skip.test.ts': `import { it } from 'vitest';\nit.${'skip'}('x', () => undefined);\n`,
  'tests/unit/__lint_probe_long.test.ts': LONG_TEST_SRC,
  'tests/unit/__lint_probe_flat.test.ts':
    "import { expect, it } from 'vitest';\nit('ok', () => {\n  expect(1).toBe(1);\n});\n",
  'tests/unit/astra__lint_probe.test.ts': 'export const ok = 1;\n',
  'tests/unit/round4__lint_probe.test.ts': 'export const ok = 1;\n',
  'tests/unit/waveA__lint_probe.test.ts': 'export const ok = 1;\n',
  'tests/__lint_probe_root.test.ts': 'export const ok = 1;\n',
  'src/storage/__lint_probe_md.ts': "import MarkdownIt from 'markdown-it';\nexport const m = MarkdownIt;\n",
  'src/sync/__lint_probe_parse5.ts': "import { parseFragment } from 'parse5';\nexport const p = parseFragment;\n",
  'src/markdown/__lint_probe_ok.ts': "import MarkdownIt from 'markdown-it';\nexport const m = MarkdownIt;\n",
  'src/storage/__lint_probe_up.ts': "import { runSync } from '../sync/engine.js';\nexport const f = runSync;\n",
  'src/assets/__lint_probe_sec.ts':
    "import { detectSecrets } from '../secrets/detector.js';\nexport const f = detectSecrets;\n",
  'src/config/__lint_probe_depth.ts':
    'export const f = (a: boolean, b: boolean, c: boolean, d: boolean) => {\n' +
    '  if (a) { if (b) { if (c) { if (d) return 1; } } }\n  return 0;\n};\n',
  'src/config/__lint_probe_longfn.ts': `export const f = () => {\n${LONG_SRC_FN_BODY}\n  return v0;\n};\n`,
  'src/markdown/__lint_probe_patch.ts':
    'export const f = (md: { inline: { tokenize: unknown } }) => { md.inline.tokenize = () => undefined; };\n',
  'src/config/__lint_probe_json_bad.ts':
    'export const f = (raw: string) => { const data: { a: number } = JSON.parse(raw); return data; };\n',
  'src/config/__lint_probe_json_unannotated.ts':
    'export const f = (raw: string) => { const data = JSON.parse(raw); return data; };\n',
  'src/config/__lint_probe_json_nonnull.ts':
    'export const f = (raw: string): unknown => { const data = JSON.parse(raw)!; return data; };\n',
  'src/config/__lint_probe_json_assign.ts':
    'export const f = (raw: string) => { let data: unknown = null; data = JSON.parse(raw); return data; };\n',
  'src/config/__lint_probe_json_paren.ts':
    'export const f = (raw: string) => { const data = (JSON.parse)(raw); return data; };\n',
  'src/config/__lint_probe_json_computed.ts':
    "export const f = (raw: string) => { const data = JSON['parse'](raw); return data; };\n",
  'src/config/__lint_probe_json_ok.ts':
    'export const f = (raw: string): unknown => { const data: unknown = JSON.parse(raw); return data; };\n',
  'src/ui/web/features/__lint_probe_badge_bad.tsx':
    'export const P = () => (\n' +
    '  <span className="inline-flex items-center rounded-full border px-1.5 py-0.5">Alice</span>\n' +
    ');\n',
  'src/ui/web/features/__lint_probe_badge_bg.tsx':
    'export const P = () => <span className="inline-flex rounded px-1.5 nv-color-green-background">Done</span>;\n',
  'src/ui/web/features/__lint_probe_badge_ok.tsx':
    "import { Badge } from '@web/components/ui/badge.tsx';\n" +
    'export const P = () => <Badge size="chip"><span className="h-4 w-4 rounded-full">A</span>Alice</Badge>;\n',
  'src/ui/web/features/__lint_probe_table_bad.tsx':
    "import { Table } from '@web/components/ui/table.tsx';\nexport const P = () => <div><Table /></div>;\n",
  'src/ui/web/features/__lint_probe_table_ok.tsx':
    "import { Table, TableFrame } from '@web/components/ui/table.tsx';\n" +
    'export const P = () => <TableFrame><Table /></TableFrame>;\n',
  'src/ui/web/features/__lint_probe_slice_bad.tsx':
    'export const P = (items: string[]) => <div>{items.slice(0, 12).map((x) => <span key={x}>{x}</span>)}</div>;\n',
  'src/ui/web/features/__lint_probe_slice_ok.tsx':
    'export const P = (items: string[], start: number, size: number) => (\n' +
    '  <div>{items.slice(start, start + size).map((x) => <span key={x}>{x}</span>)}</div>\n' +
    ');\n',
  'src/ui/__lint_probe_scan_bad.ts':
    "export const f = (db: { prepare: (s: string) => unknown }) => db.prepare('SELECT id FROM pages');\n",
  'src/ui/web/features/__lint_probe_slice_var.tsx':
    'export const P = (items: string[]) => {\n' +
    '  const shown = items.slice(0, 10);\n' +
    '  return <div>{shown.map((x) => <span key={x}>{x}</span>)}</div>;\n' +
    '};\n',
  'src/ui/web/features/__lint_probe_slice_const.tsx':
    'const MAX = 10;\n' +
    'export const P = (items: string[]) => <div>{items.slice(0, MAX).map((x) => <span key={x}>{x}</span>)}</div>;\n',
  'src/ui/web/features/__lint_probe_badge_arb.tsx':
    'export const P = () => <span className="rounded-full px-[8px] py-[2px] bg-red-100">Tag</span>;\n',
  'src/ui/web/features/__lint_probe_badge_var.tsx':
    'const cls = "rounded-full px-2 py-0.5 bg-red-100";\nexport const P = () => <span className={cls}>Tag</span>;\n',
  'src/ui/web/features/__lint_probe_table_alias.tsx':
    "import { Table as DataGrid } from '@web/components/ui/table.tsx';\n" +
    'export const P = () => <div><DataGrid /></div>;\n',
  'src/ui/__lint_probe_scan_taut.ts':
    "export const f = (db: { prepare: (s: string) => unknown }) => db.prepare('SELECT id FROM pages WHERE 1=1');\n",
  'src/ui/__lint_probe_scan_concat.ts':
    "export const f = (db: { prepare: (s: string) => unknown }) => db.prepare('SELECT id ' + 'FROM pages');\n",
  'src/ui/__lint_probe_scan_ok.ts':
    "export const f = (db: { prepare: (s: string) => unknown }) => db.prepare('SELECT id FROM pages WHERE id = ?');\n",
  'src/config/__lint_probe_cp.ts': "import { spawn } from 'node:child_process';\nexport const s = spawn;\n",
  'src/proc/nodeSpawn.ts': "import { spawn } from 'node:child_process';\nexport const spawnChild = spawn;\n",
  'tests/unit/__lint_probe_cli.test.ts': "export const entry = 'dist/cli/index.js';\n",
  'src/ui/__lint_probe_syncRoutes.ts':
    'export const collect = (items: string[]) => items.slice(0, 50).map((x) => ({ id: x }));\n',
  'src/assets/__lint_probe_raw_fetch.ts': 'export const dl = (url: string) => fetch(url);\n',
  'src/sync/asset__lint_probe_raw.ts': 'export const dl = (url: string) => globalThis.fetch(url);\n',
  'src/assets/__lint_probe_raw_fallback.ts':
    'export const dl = (opts: { fetchImpl?: typeof fetch }) => opts.fetchImpl ?? fetch;\n',
  'src/assets/__lint_probe_injected_fetch.ts':
    'export const dl = (url: string, fetchImpl: typeof fetch) => fetchImpl(url);\n',
  'tests/unit/__lint_probe_subproc.test.ts':
    "import { spawnSync } from 'node:child_process';\nexport const s = spawnSync;\n",
  'tests/integration/cli-agent-isolation.test.ts':
    "import { spawnSync } from 'node:child_process';\nexport const cli = { spawnSync, entry: 'dist/cli/index.js' };\n",
};

const diagsByFile = new Map<string, Diag[]>();
let probeRoot = '';

const resolvePluginSpecifier = (name: string, specifier: string): string => {
  const mapping = new Map<string, string>([['local', path.join(REPO_ROOT, 'eslint.config.mjs')]]);
  return mapping.get(name) ?? path.join(REPO_ROOT, 'node_modules', specifier);
};

const writeWorkspaceFiles = (rootDir: string, entries: Record<string, string>): string[] =>
  Object.entries(entries).map(([rel, content]) => {
    const full = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    return rel;
  });

const dedupePath = (entries: readonly string[]): string => {
  const normKey = PATH_NORMALIZERS.get(process.platform) ?? ((entry: string) => entry);
  const nonEmpty = entries.filter((entry) => entry.length > 0);
  return nonEmpty
    .filter((entry, idx) => nonEmpty.findIndex((other) => normKey(other) === normKey(entry)) === idx)
    .join(path.delimiter);
};

const buildOxlintEnv = (overrides: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const inherited = Object.entries(process.env).filter(([key]) => !STRIPPED_ENV_RE.test(key));
  const rawPath = process.env.PATH ?? '';
  const mergedPath = dedupePath([BIN_DIR, path.dirname(process.execPath), ...rawPath.split(path.delimiter)]);
  const tsgolintEntries =
    new Map<boolean, [string, string][]>([[true, [['OXLINT_TSGOLINT_PATH', TSGOLINT_NATIVE_PATH]]]]).get(
      fs.existsSync(TSGOLINT_NATIVE_PATH),
    ) ?? [];
  return {
    ...Object.fromEntries([...inherited, ...tsgolintEntries, ['PATH', mergedPath]]),
    ...overrides,
  };
};

const decodeDiagnosticPath = (filename: string): string => {
  const decoder =
    new Map<boolean, (raw: string) => string>([[true, (raw) => fileURLToPath(raw)]]).get(/^file:/i.test(filename)) ??
    ((raw: string) => raw);
  return decoder(filename).replace(/^\\\\\?\\/, '');
};

const normalizeDiagnosticKey = (rootDir: string, filename: string): string =>
  path.relative(rootDir, path.resolve(rootDir, decodeDiagnosticPath(filename))).replaceAll('\\', '/');

const runOxlintProbe = (files: readonly string[], envOverrides: Record<string, string> = {}) => {
  const res = spawnSync(
    process.execPath,
    [
      OXLINT_BIN,
      '-c',
      '.oxlintrc.json',
      '--deny-warnings',
      '--format=json',
      '--no-ignore=vcs',
      '--disable-nested-config',
      '--threads=1',
      ...files,
    ],
    {
      cwd: probeRoot,
      env: buildOxlintEnv(envOverrides),
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    },
  );
  const oxlintFailureInfo = `status=${String(res.status)} stderr=${res.stderr}`;
  assert.equal(res.error, undefined, oxlintFailureInfo);
  assert.equal(res.signal, null, oxlintFailureInfo);
  assert.equal(res.status, 1, oxlintFailureInfo);
  const raw: unknown = JSON.parse(res.stdout);
  const parsed = OxlintJsonSchema.parse(raw);
  assert.equal(parsed.number_of_files, files.length, oxlintFailureInfo);
  assert.ok(parsed.diagnostics.length > 0, oxlintFailureInfo);
  return parsed;
};

beforeAll(() => {
  probeRoot = makeTempDir('nvault-oxlint-');
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(probeRoot, 'node_modules'), 'junction');
  fs.copyFileSync(path.join(REPO_ROOT, 'tsconfig.json'), path.join(probeRoot, 'tsconfig.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'tsconfig.web.json'), path.join(probeRoot, 'tsconfig.web.json'));

  const rawConfig: unknown = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.oxlintrc.json'), 'utf8'));
  const parsedConfig = OxlintConfigSchema.parse(rawConfig);
  const isolatedConfig = {
    ...parsedConfig,
    jsPlugins: (parsedConfig.jsPlugins ?? []).map((plugin) => ({
      name: plugin.name,
      specifier: resolvePluginSpecifier(plugin.name, plugin.specifier),
    })),
  };
  fs.writeFileSync(path.join(probeRoot, '.oxlintrc.json'), JSON.stringify(isolatedConfig, null, 2), 'utf8');

  writeWorkspaceFiles(probeRoot, WORKSPACE_STUBS);
  const probeFiles = writeWorkspaceFiles(probeRoot, PROBES);

  const parsed = runOxlintProbe(probeFiles);
  parsed.diagnostics.forEach((diag) => {
    const key = normalizeDiagnosticKey(probeRoot, diag.filename);
    const list = diagsByFile.get(key) ?? [];
    list.push(diag);
    diagsByFile.set(key, list);
  });
}, 30_000);

afterAll(() => {
  cleanupTempDir(probeRoot);
});

const getDiags = (rel: string): Diag[] => diagsByFile.get(rel.replaceAll('\\', '/')) ?? [];
const diagText = (rel: string): string =>
  getDiags(rel)
    .map((d) => `${d.code}: ${d.message}`)
    .join('\n');

const makeTempRoot = (files: Record<string, string>): string => {
  const root = makeTempDir('nv-gate-');
  onTestFinished(() => cleanupTempDir(root));
  writeWorkspaceFiles(root, files);
  return root;
};

const runGateScript = (scriptPath: string, rootDir: string): { status: number; output: string } => {
  const res = spawnSync(process.execPath, [scriptPath, '--root', rootDir], { encoding: 'utf8', windowsHide: true });
  return { status: res.status ?? 1, output: `${res.stdout}\n${res.stderr}` };
};

describe('batched oxlint architecture and standard rules', () => {
  it('enforces native typescript/consistent-type-assertions with shadcn UI override', () => {
    expect(diagText('src/config/__lint_probe_cast.ts')).toContain('consistent-type-assertions');
    expect(diagText('src/config/__lint_probe_angle.ts')).toContain('consistent-type-assertions');
    expect(getDiags('src/config/__lint_probe_const.ts')).toEqual([]);
    expect(getDiags('src/ui/web/components/ui/__lint_probe_shadcn.tsx')).toEqual([]);
  });

  it('rejects raw UI HTML tags in TSX, JSX, and markdown modules', () => {
    expect(diagText('src/ui/web/features/__lint_probe_raw.tsx')).toContain('@web/components/ui/button.tsx');
    expect(diagText('src/ui/web/features/__lint_probe_jsx.jsx')).toContain('no-raw-ui-html');
    expect(diagText('src/ui/markdown__lint_probe_btn.ts')).toContain('PageContentWidgets.tsx');
    expect(diagText('src/ui/markdown__lint_probe_svg.ts')).toContain('PageContentWidgets.tsx');
    expect(diagText('src/ui/markdown/__lint_probe_nested.ts')).toContain('no-raw-ui-html');
  });

  it('rejects height and size overrides on Button, SidebarMenuButton, Input, SelectTrigger, and TabsList', () => {
    expect(diagText('src/ui/web/features/__lint_probe_h8.tsx')).toContain('button.tsx');
    expect(getDiags('src/ui/web/features/__lint_probe_clean.tsx')).toEqual([]);
    expect(diagText('src/ui/web/features/__lint_probe_obj.tsx')).toContain('no-button-size-override');
    expect(diagText('src/ui/web/features/__lint_probe_sb.tsx')).toContain('no-button-size-override');
    expect(diagText('src/ui/web/features/__lint_probe_input.tsx')).toContain('input.tsx');
    expect(diagText('src/ui/web/features/__lint_probe_select.tsx')).toContain('select.tsx');
    expect(diagText('src/ui/web/features/__lint_probe_tabs.tsx')).toContain('tabs.tsx');
  });

  it('enforces local/agent-read-boundary while allowing type-only config imports', () => {
    expect(diagText('src/cli/read__lint_probe_vault.ts')).toContain('agent-read-boundary');
    expect(diagText('src/cli/read__lint_probe_sqlite.ts')).toContain('agent-read-boundary');
    expect(diagText('src/cli/read__lint_probe_dyn.ts')).toContain('agent-read-boundary');
    expect(diagText('src/cli/read__lint_probe_priv.ts')).toContain('agent-read-boundary');
    expect(diagText('src/cli/read__lint_probe_gbm.ts')).toContain('agent-read-boundary');
    expect(getDiags('src/cli/read__lint_probe_ok.ts')).toEqual([]);
  });

  it('enforces local/no-logic-in-tests across control-flow probes', () => {
    expect(diagText('tests/unit/__lint_probe_if.test.ts')).toContain('no-logic-in-tests');
    expect(diagText('tests/unit/__lint_probe_ternary.test.ts')).toContain('no-logic-in-tests');
    expect(diagText('tests/unit/__lint_probe_for.test.ts')).toContain('no-logic-in-tests');
    expect(diagText('tests/unit/__lint_probe_try.test.ts')).toContain('no-logic-in-tests');
    expect(diagText('tests/unit/__lint_probe_and.test.ts')).toContain('no-logic-in-tests');
  });

  it('enforces vitest focused/disabled rules and 50-line test-case cap', () => {
    expect(diagText('tests/unit/__lint_probe_focus.test.ts')).toContain('no-focused-tests');
    expect(diagText('tests/unit/__lint_probe_skip.test.ts')).toContain('no-disabled-tests');
    expect(diagText('tests/unit/__lint_probe_long.test.ts')).toContain('max-test-case-lines');
    expect(getDiags('tests/unit/__lint_probe_flat.test.ts')).toEqual([]);
  });

  it('enforces domain test filenames and bans root or wave names', () => {
    expect(diagText('tests/unit/astra__lint_probe.test.ts')).toContain('banned token');
    expect(diagText('tests/unit/round4__lint_probe.test.ts')).toContain('banned token');
    expect(diagText('tests/unit/waveA__lint_probe.test.ts')).toContain('banned token');
    expect(diagText('tests/__lint_probe_root.test.ts')).toContain('tests/unit/');
  });

  it('enforces markdown parsing boundary and acyclic layer DAG', () => {
    expect(diagText('src/storage/__lint_probe_md.ts')).toContain('no-markdown-parsing-outside-markdown-layer');
    expect(diagText('src/sync/__lint_probe_parse5.ts')).toContain('no-markdown-parsing-outside-markdown-layer');
    expect(getDiags('src/markdown/__lint_probe_ok.ts')).toEqual([]);
    expect(diagText('src/storage/__lint_probe_up.ts')).toContain('no-cross-layer-imports');
    expect(diagText('src/assets/__lint_probe_sec.ts')).toContain('no-cross-layer-imports');
  });

  it('enforces max nesting depth (3) and function-length (80) thresholds', () => {
    expect(diagText('src/config/__lint_probe_depth.ts')).toContain('max-depth');
    expect(diagText('src/config/__lint_probe_longfn.ts')).toContain('max-lines-per-function');
  });

  it('enforces no-library-monkey-patch and no-unsafe-json-parse', () => {
    expect(diagText('src/markdown/__lint_probe_patch.ts')).toContain('no-library-monkey-patch');
    expect(diagText('src/config/__lint_probe_json_bad.ts')).toContain('no-unsafe-json-parse');
    expect(diagText('src/config/__lint_probe_json_unannotated.ts')).toContain('no-unsafe-json-parse');
    expect(diagText('src/config/__lint_probe_json_nonnull.ts')).toContain('no-unsafe-json-parse');
    expect(diagText('src/config/__lint_probe_json_assign.ts')).toContain('no-unsafe-json-parse');
    expect(diagText('src/config/__lint_probe_json_paren.ts')).toContain('no-unsafe-json-parse');
    expect(diagText('src/config/__lint_probe_json_computed.ts')).toContain('no-unsafe-json-parse');
    expect(getDiags('src/config/__lint_probe_json_ok.ts')).toEqual([]);
  });

  it('passes balanced test pyramid and rejects misplaced, hidden, or E2E-heavy suites', () => {
    const okRoot = makeTempRoot({
      'tests/unit/a.test.ts': Array.from({ length: 7 }, (_, i) => `it('${i}', () => {});`).join('\n'),
      'tests/integration/b.test.ts': Array.from({ length: 2 }, (_, i) => `it('${i}', () => {});`).join('\n'),
      'tests/e2e/c.e2e.test.ts': "it('e2e', () => {});\n",
    });
    expect(runGateScript(PYRAMID_SCRIPT, okRoot).status).toBe(0);
    const badRoot = makeTempRoot({
      'tests/root.test.ts': "it('x', () => {});\n",
      'tests/.extra/x.test.ts': "it('h', () => {});\n",
      'tests/e2e/a.e2e.test.ts': "it('1', () => {});\n",
    });
    const bad = runGateScript(PYRAMID_SCRIPT, badRoot);
    expect(bad.status).not.toBe(0);
    expect(bad.output).toContain('misplaced=2f');
    const e2eHeavy = makeTempRoot({
      'tests/unit/a.test.ts': Array.from({ length: 70 }, (_, i) => `it('${i}', () => {});`).join('\n'),
      'tests/integration/b.test.ts': Array.from({ length: 25 }, (_, i) => `it('${i}', () => {});`).join('\n'),
      'tests/e2e/e1.e2e.test.ts': "it('1', () => {});\n",
      'tests/e2e/e2.e2e.test.ts': "it('2', () => {});\n",
      'tests/e2e/e3.e2e.test.ts': "it('3', () => {});\n",
      'tests/e2e/e4.e2e.test.ts': "it('4', () => {});\n",
      'tests/e2e/e5.e2e.test.ts': "it('5', () => {});\n",
    });
    const heavyRes = runGateScript(PYRAMID_SCRIPT, e2eHeavy);
    expect(heavyRes.status).not.toBe(0);
    expect(heavyRes.output).toContain('e2e files 5 > 4');
  });

  it('allows token_v2, rejects malformed SemVer, and catches hidden prerelease migration files', () => {
    const okRoot = makeTempRoot({
      'package.json': JSON.stringify({ version: '0.1.0' }),
      'src/config/auth.ts': "export const key = 'token_v2';\n",
    });
    expect(runGateScript(MIGRATIONS_SCRIPT, okRoot).status).toBe(0);
    const badRoot = makeTempRoot({
      'package.json': JSON.stringify({ version: '0.1.0' }),
      'src/storage/migrateOld.ts': 'export const sql = "ALTER TABLE pages ADD COLUMN x TEXT";\n',
      'src/.internal/migrate.ts': 'export const x = 1;\n',
    });
    const bad = runGateScript(MIGRATIONS_SCRIPT, badRoot);
    expect(bad.status).not.toBe(0);
    expect(bad.output).toContain('migration-violation:');
    expect(bad.output).toContain('.internal/migrate.ts');
    const badVerA = makeTempRoot({ 'package.json': JSON.stringify({ version: '00.1.2' }) });
    expect(runGateScript(MIGRATIONS_SCRIPT, badVerA).status).not.toBe(0);
    const badVerB = makeTempRoot({ 'package.json': JSON.stringify({ version: '1.2.3-..' }) });
    expect(runGateScript(MIGRATIONS_SCRIPT, badVerB).status).not.toBe(0);
  });

  it('enforces UI quality rules for Badge, TableFrame, silent slices, and unbounded pages scans', () => {
    expect(diagText('src/ui/web/features/__lint_probe_badge_bad.tsx')).toContain('badge.tsx');
    expect(diagText('src/ui/web/features/__lint_probe_badge_bg.tsx')).toContain('no-handrolled-badge');
    expect(diagText('src/ui/web/features/__lint_probe_badge_arb.tsx')).toContain('no-handrolled-badge');
    expect(diagText('src/ui/web/features/__lint_probe_badge_var.tsx')).toContain('no-handrolled-badge');
    expect(getDiags('src/ui/web/features/__lint_probe_badge_ok.tsx')).toEqual([]);
    expect(diagText('src/ui/web/features/__lint_probe_table_bad.tsx')).toContain('table.tsx');
    expect(diagText('src/ui/web/features/__lint_probe_table_alias.tsx')).toContain('require-table-frame');
    expect(getDiags('src/ui/web/features/__lint_probe_table_ok.tsx')).toEqual([]);
    expect(diagText('src/ui/web/features/__lint_probe_slice_bad.tsx')).toContain('no-silent-ui-slice');
    expect(diagText('src/ui/web/features/__lint_probe_slice_var.tsx')).toContain('no-silent-ui-slice');
    expect(diagText('src/ui/web/features/__lint_probe_slice_const.tsx')).toContain('no-silent-ui-slice');
    expect(getDiags('src/ui/web/features/__lint_probe_slice_ok.tsx')).toEqual([]);
    expect(diagText('src/ui/__lint_probe_syncRoutes.ts')).toContain('no-silent-ui-slice');
    expect(diagText('src/assets/__lint_probe_raw_fetch.ts')).toContain('no-raw-asset-fetch');
    expect(diagText('src/sync/asset__lint_probe_raw.ts')).toContain('no-raw-asset-fetch');
    expect(diagText('src/assets/__lint_probe_raw_fallback.ts')).toContain('no-raw-asset-fetch');
    expect(getDiags('src/assets/__lint_probe_injected_fetch.ts')).toEqual([]);
    expect(diagText('src/ui/__lint_probe_scan_bad.ts')).toContain('listExistingPageIds');
    expect(diagText('src/ui/__lint_probe_scan_taut.ts')).toContain('no-unbounded-pages-scan');
    expect(diagText('src/ui/__lint_probe_scan_concat.ts')).toContain('no-unbounded-pages-scan');
    expect(getDiags('src/ui/__lint_probe_scan_ok.ts')).toEqual([]);
  });

  it('enforces no-node-child-process, no-cli-spawn, and no-subprocess-in-fast-tests', () => {
    expect(diagText('src/config/__lint_probe_cp.ts')).toContain('no-node-child-process');
    expect(getDiags('src/proc/nodeSpawn.ts')).toEqual([]);
    expect(diagText('tests/unit/__lint_probe_cli.test.ts')).toContain('no-cli-spawn');
    expect(diagText('tests/unit/__lint_probe_subproc.test.ts')).toContain('no-subprocess-in-fast-tests');
    expect(getDiags('tests/integration/cli-agent-isolation.test.ts')).toEqual([]);
  });

  it('normalizes file: URL diagnostic filenames emitted under JetBrains JediTerm', () => {
    const probeRel = 'src/config/__lint_probe_cast.ts';
    const probeAbs = path.join(probeRoot, probeRel);
    expect(normalizeDiagnosticKey(probeRoot, pathToFileURL(probeAbs).href)).toBe(probeRel);
    expect(normalizeDiagnosticKey(probeRoot, probeRel)).toBe(probeRel);
    expect(normalizeDiagnosticKey(probeRoot, `\\\\?\\${probeAbs}`)).toBe(probeRel);
    const parsed = runOxlintProbe([probeRel], { TERMINAL_EMULATOR: 'JetBrains-JediTerm' });
    expect(parsed.diagnostics.some((d) => /^file:/i.test(d.filename))).toBe(true);
    expect(parsed.diagnostics.map((d) => normalizeDiagnosticKey(probeRoot, d.filename))).toContain(probeRel);
    expect(parsed.diagnostics.map((d) => d.code).join('\n')).toContain('consistent-type-assertions');
  });
});
