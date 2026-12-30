import assert from 'node:assert/strict';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { walkFiles } from './walkFiles.mjs';

const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map((mod) => `node:${mod}`)]);
const CHILD_PROC_SPECS = new Set(['child_process', 'node:child_process']);
const NON_CODE_ASSET_RE = /\.(?:css|json|svg|png|jpg|jpeg|webp|gif|ico|woff2?)$/i;
const ALLOWED_WEB_BACKEND_IMPORTS = new Set(['src/diff/conflictMarkers.ts']);

const AGENT_READ_ENTRY_FILES = [
  'dist/cli/readHandlers.js',
  'dist/cli/readResourceHandlers.js',
  'dist/cli/readExportHandler.js',
  'dist/cli/diffHandler.js',
];

const FORBIDDEN_AGENT_EXACT = new Set([
  'dist/storage/vaultStore.js',
  'dist/config/dpapi.js',
  'dist/config/loader.js',
  'dist/config/mutators.js',
]);

const FORBIDDEN_AGENT_PREFIXES = ['dist/drivers/', 'dist/sync/', 'dist/ui/', 'dist/skills/'];

const toRel = (rootDir, fullPath) => path.relative(rootDir, fullPath).replaceAll('\\', '/');
const cleanSpec = (spec) => spec.split(/[?#]/, 1)[0] ?? '';

const isTypeOnlyDecl = (node, kindProp) => {
  if (node[kindProp] === 'type') return true;
  return Boolean(node.specifiers?.length) && node.specifiers.every((s) => s[kindProp] === 'type');
};

const byAlpha = (a, b) => a.localeCompare(b);

const isProcessGetBuiltinModule = (callee) => {
  if (!callee || callee.type !== 'MemberExpression') return false;
  return callee.object?.name === 'process' && callee.property?.name === 'getBuiltinModule';
};

const extractLoaderCallSpec = (node) => {
  const firstArg = node.arguments?.[0];
  if (!firstArg || firstArg.type !== 'Literal' || typeof firstArg.value !== 'string') return null;
  if (node.callee?.type === 'Identifier' && node.callee.name === 'require') return firstArg.value;
  return isProcessGetBuiltinModule(node.callee) ? firstArg.value : null;
};

const extractRuntimeSpecifiers = (rootDir, relFile, { parseSync, Visitor }) => {
  const fullPath = path.join(rootDir, relFile);
  const source = fs.readFileSync(fullPath, 'utf8');
  const parsed = parseSync(fullPath, source);
  assert.equal(parsed.errors.length, 0, `Parse error in ${relFile}: ${parsed.errors[0]?.message ?? ''}`);
  const specs = [];
  const visitor = new Visitor({
    ImportDeclaration(node) {
      if (!isTypeOnlyDecl(node, 'importKind') && typeof node.source?.value === 'string') {
        specs.push(node.source.value);
      }
    },
    ExportNamedDeclaration(node) {
      if (node.source && !isTypeOnlyDecl(node, 'exportKind') && typeof node.source.value === 'string') {
        specs.push(node.source.value);
      }
    },
    ExportAllDeclaration(node) {
      if (node.exportKind !== 'type' && typeof node.source?.value === 'string') {
        specs.push(node.source.value);
      }
    },
    ImportExpression(node) {
      if (node.source?.type === 'Literal' && typeof node.source.value === 'string') {
        specs.push(node.source.value);
      }
    },
    CallExpression(node) {
      const hit = extractLoaderCallSpec(node);
      if (hit) specs.push(hit);
    },
  });
  visitor.visit(parsed.program);
  return specs;
};

const isForbiddenAgentTarget = (relFile) =>
  FORBIDDEN_AGENT_EXACT.has(relFile) || FORBIDDEN_AGENT_PREFIXES.some((prefix) => relFile.startsWith(prefix));

const assertNoForbiddenAgentReachability = (graph, source) => {
  assert(graph.has(source), `Missing compiled module ${source}`);
  const seen = new Set();
  const visit = (file, via) => {
    if (seen.has(file)) return;
    seen.add(file);
    const edges = graph.get(file);
    assert(edges, `Unresolved relative ESM import ${file} from ${via.join(' -> ')}`);
    for (const next of edges) {
      const chain = [...via, file, next].join(' -> ');
      assert(!isForbiddenAgentTarget(next), `Forbidden ESM dependency: ${chain}`);
      visit(next, [...via, file]);
    }
  };
  visit(source, []);
};

const checkDistBackendGraph = (rootDir, parser) => {
  const distDir = path.join(rootDir, 'dist');
  const distFiles = walkFiles(distDir)
    .map((full) => toRel(rootDir, full))
    .filter((rel) => rel.endsWith('.js') && !rel.startsWith('dist/ui/web/'))
    .sort(byAlpha);
  assert(distFiles.length > 0, 'No compiled backend modules found under dist/');

  const graph = new Map();
  const childProcessImporters = [];
  for (const relFile of distFiles) {
    const specs = extractRuntimeSpecifiers(rootDir, relFile, parser);
    if (specs.some((spec) => CHILD_PROC_SPECS.has(cleanSpec(spec)))) {
      childProcessImporters.push(relFile);
    }
    const localEdges = specs
      .filter((spec) => spec.startsWith('.'))
      .map((spec) => path.posix.join(path.posix.dirname(relFile), cleanSpec(spec)));
    graph.set(relFile, localEdges);
  }

  for (const importer of childProcessImporters) {
    assert.equal(
      importer,
      'dist/proc/nodeSpawn.js',
      `Only dist/proc/nodeSpawn.js may import node:child_process in dist/, found ${importer}`,
    );
  }

  const secretFiles = distFiles.filter((rel) => rel.startsWith('dist/secrets/'));
  assert(secretFiles.length > 0, 'No compiled dist/secrets/*.js modules found');
  for (const entry of [...AGENT_READ_ENTRY_FILES, ...secretFiles]) {
    assertNoForbiddenAgentReachability(graph, entry);
  }
  return distFiles.length;
};

const resolveSourceModule = (rootDir, candidateBase) => {
  const stripped = candidateBase.replace(/\.(?:js|jsx|mjs)$/, '');
  const candidates = [
    candidateBase,
    `${candidateBase}.ts`,
    `${candidateBase}.tsx`,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${candidateBase}/index.ts`,
    `${candidateBase}/index.tsx`,
  ];
  return candidates.find(
    (rel) => fs.existsSync(path.join(rootDir, rel)) && fs.statSync(path.join(rootDir, rel)).isFile(),
  );
};

const resolveWebTarget = (rootDir, fromFile, rawSpec) => {
  const spec = cleanSpec(rawSpec);
  if (spec.startsWith('@web/')) {
    return resolveSourceModule(rootDir, `src/ui/web/${spec.slice('@web/'.length)}`);
  }
  if (spec.startsWith('.')) {
    return resolveSourceModule(rootDir, path.posix.join(path.posix.dirname(fromFile), spec));
  }
  return null;
};

const checkWebBrowserGraph = (rootDir, parser) => {
  const webDir = path.join(rootDir, 'src', 'ui', 'web');
  const webFiles = walkFiles(webDir)
    .map((full) => toRel(rootDir, full))
    .filter((rel) => rel.endsWith('.ts') || rel.endsWith('.tsx'))
    .sort(byAlpha);
  assert(webFiles.length > 0, 'No src/ui/web/**/*.{ts,tsx} files found');

  const visited = new Set();
  const walkWebModule = (relFile, chain) => {
    if (visited.has(relFile) || NON_CODE_ASSET_RE.test(relFile)) return;
    visited.add(relFile);
    const specs = extractRuntimeSpecifiers(rootDir, relFile, parser);
    for (const rawSpec of specs) {
      const spec = cleanSpec(rawSpec);
      assert(
        !spec.startsWith('node:') && !NODE_BUILTINS.has(spec),
        `Forbidden Node builtin "${spec}" in browser graph: ${[...chain, relFile].join(' -> ')}`,
      );
      if (!spec.startsWith('.') && !spec.startsWith('@web/')) continue;
      const target = resolveWebTarget(rootDir, relFile, spec);
      assert(target, `Unresolved browser import "${rawSpec}" in ${relFile}`);
      if (relFile.startsWith('src/ui/web/') && !target.startsWith('src/ui/web/')) {
        assert(
          ALLOWED_WEB_BACKEND_IMPORTS.has(target),
          `Browser UI module ${relFile} cannot import backend module ${target}`,
        );
      }
      walkWebModule(target, [...chain, relFile]);
    }
  };

  for (const file of webFiles) walkWebModule(file, []);
  return webFiles.length;
};

export const checkEsmBoundaries = (rootDir, parser) => {
  const distCount = checkDistBackendGraph(rootDir, parser);
  const webCount = checkWebBrowserGraph(rootDir, parser);
  console.log(`[2/6] ESM boundaries passed (${distCount} dist modules, ${webCount} web modules)`);
};
