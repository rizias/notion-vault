import path from 'node:path';
import { getCalleeName, isSrcFile, isTypeOnlyImportOrExport, normPath, staticStringValue } from './astHelpers.mjs';

const MARKDOWN_LIBS = new Set(['markdown-it', 'parse5']);
const FENCE_SCANNER_RE = /`\{3,|~\{3,|\^<\(\\\/\?\)|\[a-z0-9\]\+\)/;

const ALLOWED_LAYER_DEPS = {
  proc: new Set([]),
  i18n: new Set([]),
  config: new Set(['i18n', 'proc']),
  diff: new Set(['markdown']),
  markdown: new Set(['i18n']),
  storage: new Set(['config', 'markdown']),
  skills: new Set(['config', 'i18n', 'proc']),
  assets: new Set(['config', 'storage']),
  secrets: new Set(['config', 'diff', 'markdown', 'storage', 'assets']),
  drivers: new Set(['config', 'diff', 'storage']),
  sync: new Set(['config', 'diff', 'markdown', 'storage', 'assets', 'secrets', 'drivers']),
  export: new Set(['i18n', 'config', 'markdown', 'storage', 'assets', 'secrets']),
  ui: new Set([
    'proc',
    'i18n',
    'config',
    'diff',
    'markdown',
    'storage',
    'assets',
    'secrets',
    'drivers',
    'sync',
    'export',
  ]),
  cli: new Set([
    'proc',
    'i18n',
    'config',
    'skills',
    'diff',
    'markdown',
    'storage',
    'assets',
    'secrets',
    'sync',
    'export',
    'ui',
  ]),
};

const isMarkdownExempt = (filename) => {
  const f = `/${normPath(filename)}`;
  return f.includes('/src/markdown/') || f.includes('/src/ui/web/');
};

const checkMarkdownLibSource = (context, node, sourceNode) => {
  const src = staticStringValue(sourceNode);
  if (MARKDOWN_LIBS.has(src)) context.report({ node, messageId: 'forbiddenLib', data: { lib: src } });
};

const isFenceScannerPattern = (pattern) =>
  pattern.includes('`{3,') || pattern.includes('~{3,') || pattern.includes('`{3}') || FENCE_SCANNER_RE.test(pattern);

export const noMarkdownParsingOutsideMarkdownLayer = {
  meta: {
    type: 'problem',
    messages: {
      forbiddenLib: 'importing "{{lib}}" is forbidden outside src/markdown/ and src/ui/web/',
      forbiddenScanner: 'custom markdown code-fence or HTML tag scanner regex is forbidden outside src/markdown/',
    },
  },
  create(context) {
    const filename = context.filename ?? '';
    if (!isSrcFile(filename) || isMarkdownExempt(filename)) return {};
    const checkSource = (node) => checkMarkdownLibSource(context, node, node.source);
    return {
      ImportDeclaration: checkSource,
      ExportNamedDeclaration: checkSource,
      ExportAllDeclaration: checkSource,
      ImportExpression: checkSource,
      CallExpression(node) {
        if (getCalleeName(node.callee) === 'require') checkMarkdownLibSource(context, node, node.arguments?.[0]);
      },
      Literal(node) {
        if (node.regex && isFenceScannerPattern(node.regex.pattern)) {
          context.report({ node, messageId: 'forbiddenScanner' });
        }
        if (typeof node.value === 'string' && isFenceScannerPattern(node.value)) {
          context.report({ node, messageId: 'forbiddenScanner' });
        }
      },
    };
  },
};

const extractSrcInfo = (filename) => {
  const normalized = path.posix.normalize(`/${normPath(filename)}`);
  const markerIdx = normalized.lastIndexOf('/src/');
  if (markerIdx === -1) return null;
  const rel = normalized.slice(markerIdx + 5);
  const layer = rel.split('/', 1)[0] ?? '';
  return { root: normalized.slice(0, markerIdx + 4), dir: path.posix.dirname(normalized), layer };
};

const resolveTargetLayer = (srcInfo, spec) => {
  if (!spec.startsWith('.')) return null;
  const resolved = path.posix.resolve(srcInfo.dir, spec);
  const prefix = `${srcInfo.root}/`;
  if (!resolved.startsWith(prefix)) return null;
  const target = resolved.slice(prefix.length).split('/', 1)[0] ?? '';
  return target && target !== srcInfo.layer ? target : null;
};

export const noCrossLayerImports = {
  meta: {
    type: 'problem',
    messages: {
      forbiddenEdge: 'cross-layer import from "{{from}}" to "{{to}}" violates the acyclic layer DAG',
    },
  },
  create(context) {
    const srcInfo = extractSrcInfo(context.filename ?? '');
    if (!srcInfo || srcInfo.layer === 'types') return {};
    const allowed = ALLOWED_LAYER_DEPS[srcInfo.layer];
    if (!allowed) return {};
    const checkEdge = (node) => {
      if (isTypeOnlyImportOrExport(node)) return;
      const spec = staticStringValue(node.source);
      const targetLayer = resolveTargetLayer(srcInfo, spec);
      if (targetLayer && targetLayer !== 'types' && !allowed.has(targetLayer)) {
        context.report({ node, messageId: 'forbiddenEdge', data: { from: srcInfo.layer, to: targetLayer } });
      }
    };
    return {
      ImportDeclaration: checkEdge,
      ExportNamedDeclaration: checkEdge,
      ExportAllDeclaration: checkEdge,
      ImportExpression: checkEdge,
    };
  },
};

const PATCHED_LIBRARY_METHODS = new Set(['tokenize', 'push', 'pushPending']);

const memberPropName = (member) =>
  member.computed ? staticStringValue(member.property) : (member.property?.name ?? '');

const isPrototypeMember = (member) =>
  member.object?.type === 'MemberExpression' && memberPropName(member.object) === 'prototype';

export const noLibraryMonkeyPatch = {
  meta: {
    type: 'problem',
    messages: {
      forbiddenPatch:
        'monkey-patching library method "{{prop}}" is forbidden; use official extension APIs or propose a ' +
        'standard AST library with native offsets (e.g. mdast-util-from-markdown)',
    },
  },
  create(context) {
    const filename = `/${normPath(context.filename ?? '')}`;
    if (!isSrcFile(filename)) return {};
    return {
      AssignmentExpression(node) {
        if (node.left?.type !== 'MemberExpression') return;
        const prop = memberPropName(node.left);
        if (isPrototypeMember(node.left) || PATCHED_LIBRARY_METHODS.has(prop)) {
          context.report({ node, messageId: 'forbiddenPatch', data: { prop: prop || 'prototype' } });
        }
      },
    };
  },
};
