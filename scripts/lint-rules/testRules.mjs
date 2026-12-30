import path from 'node:path';
import { cliSpawnAllowList, processFiles, processHelperFiles } from '../../tests/process-allowlist.mjs';
import {
  getCalleeName,
  isSrcFile,
  isTestFile,
  isTypeOnlyImportOrExport,
  normPath,
  staticStringValue,
} from './astHelpers.mjs';

const BANNED_TEST_TOKENS = new Set([
  'astra',
  'interrogate',
  'round',
  'wave',
  'waves',
  'regression',
  'regressions',
  'fix',
  'fixes',
  'patch',
  'final',
  'hardening',
  'pyramid',
  'misc',
  'temp',
  'tmp',
  'audit',
  'review',
  'extra',
  'new',
  'v2',
  'bug',
  'bugs',
]);

const TEST_ONLY_IMPORTS = new Set(['vitest', '@playwright/test']);
const SMUGGLED_HELPER_RE = /(?:testHelper|testUtil|mockHelper|__test__)/i;
const TEST_RUNNER_ROOTS = new Set(['it', 'test']);
const TEST_RUNNER_MODS = new Set(['only', 'skip', 'concurrent', 'todo', 'fails', 'sequential']);
const MAX_TEST_CASE_LINES = 50;
const ALLOWED_TEST_DIRS = /\/tests\/(?:unit|integration|e2e)\//;
const TEST_FILE_EXT_RE = /(?:\.e2e)?\.test\.[cm]?[jt]sx?$/;
const CHILD_PROCESS_SOURCES = new Set(['child_process', 'node:child_process']);
const FAST_TEST_BANNED_SOURCES = new Set(['child_process', 'node:child_process', 'update-notifier']);
const MODULE_SOURCES = new Set(['module', 'node:module']);
const CLI_ENTRY_RE = /(?:^|[\s/])dist\/cli(?:\/index\.js|\.js|\/)/i;
const NODE_SPAWN_RE = /(?:^|\/)proc\/nodespawn(?:\.(?:js|ts|mjs|cjs))?$/i;
const PROCESS_ONLY_FILES = [...processFiles, ...processHelperFiles];

const filenameLower = (context) => normPath(context.filename ?? '').toLowerCase();

const fileMatches = (lowerFilename, allowed) =>
  allowed.some((entry) => {
    const target = normPath(entry).toLowerCase();
    return lowerFilename === target || lowerFilename.endsWith(`/${target}`);
  });

const createSrcSmuggleGuard = (context, filename) => {
  if (SMUGGLED_HELPER_RE.test(path.basename(filename))) {
    return {
      Program(node) {
        context.report({ node, messageId: 'smuggledHelper' });
      },
    };
  }
  const checkImport = (node) => {
    if (isTypeOnlyImportOrExport(node)) return;
    if (TEST_ONLY_IMPORTS.has(staticStringValue(node.source))) context.report({ node, messageId: 'testImportInSrc' });
  };
  return { ImportDeclaration: checkImport, ExportNamedDeclaration: checkImport, ImportExpression: checkImport };
};

const createNoLogicVisitors = (context) => {
  const report = (node) => context.report({ node, messageId: 'noLogic', data: { kind: node.type } });
  return {
    IfStatement: report,
    ConditionalExpression: report,
    SwitchStatement: report,
    ForStatement: report,
    ForInStatement: report,
    ForOfStatement: report,
    WhileStatement: report,
    DoWhileStatement: report,
    TryStatement: report,
    LogicalExpression(node) {
      if (node.operator === '&&' || node.operator === '||') report(node);
    },
  };
};

export const noLogicInTests = {
  meta: {
    type: 'problem',
    messages: {
      noLogic: 'control-flow/branching node ({{kind}}) is forbidden in tests/**; use flat it.each cases instead',
      smuggledHelper: 'test helper filenames are forbidden in src/; keep test logic out of production modules',
      testImportInSrc: 'importing test frameworks in src/ is forbidden',
    },
  },
  create(context) {
    const filename = context.filename ?? '';
    if (isTestFile(filename)) return createNoLogicVisitors(context);
    if (isSrcFile(filename)) return createSrcSmuggleGuard(context, filename);
    return {};
  },
};

const isDirectTestCallee = (callee) => {
  if (callee?.type === 'Identifier') return TEST_RUNNER_ROOTS.has(callee.name);
  if (callee?.type !== 'MemberExpression' || callee.object?.type !== 'Identifier') return false;
  return TEST_RUNNER_ROOTS.has(callee.object.name) && TEST_RUNNER_MODS.has(callee.property?.name);
};

const isEachTestCall = (callee) => {
  let inner = null;
  if (callee?.type === 'CallExpression') inner = callee.callee;
  if (callee?.type === 'TaggedTemplateExpression') inner = callee.tag;
  if (inner?.type !== 'MemberExpression' || inner.property?.name !== 'each') return false;
  return isDirectTestCallee(inner.object);
};

const findTestCallback = (node) => {
  if (!isDirectTestCallee(node.callee) && !isEachTestCall(node.callee)) return null;
  return node.arguments.find((arg) => arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression');
};

const countNonBlankLines = (lines, loc) =>
  lines.slice(loc.start.line - 1, loc.end.line).filter((line) => line.trim() !== '').length;

export const maxTestCaseLines = {
  meta: {
    type: 'problem',
    messages: {
      tooLong: `test case callback has {{count}} non-blank lines (max ${MAX_TEST_CASE_LINES})`,
    },
  },
  create(context) {
    if (!isTestFile(context.filename ?? '')) return {};
    return {
      CallExpression(node) {
        const callback = findTestCallback(node);
        if (!callback?.loc) return;
        const count = countNonBlankLines(context.sourceCode.lines, callback.loc);
        if (count > MAX_TEST_CASE_LINES) {
          context.report({ node: callback, messageId: 'tooLong', data: { count: String(count) } });
        }
      },
    };
  },
};

const splitFilenameTokens = (baseName) => {
  const withoutExt = baseName.replace(/(?:\.e2e)?\.test\.[cm]?[jt]sx?$/, '').replace(/\.[cm]?[jt]sx?$/, '');
  const camelSplit = withoutExt.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  const rawTokens = camelSplit
    .split(/[\s\-_.]+/)
    .map((tok) => tok.toLowerCase())
    .filter(Boolean);
  return rawTokens.flatMap((tok) => {
    const stripped = tok.replace(/\d+$/g, '');
    return stripped && stripped !== tok ? [tok, stripped] : [tok];
  });
};

export const domainTestFilenames = {
  meta: {
    type: 'problem',
    messages: {
      wrongDir: 'test file must live inside tests/unit/, tests/integration/, or tests/e2e/',
      bannedToken: 'test filename contains banned token "{{token}}"; name files after the domain behavior',
    },
  },
  create(context) {
    const filename = `/${normPath(context.filename ?? '')}`;
    const lower = filenameLower(context);
    if (!isTestFile(filename) || fileMatches(lower, ['tests/helpers/temp.ts'])) return {};
    const baseName = path.basename(filename);
    const banned = splitFilenameTokens(baseName).find((tok) => BANNED_TEST_TOKENS.has(tok));
    const misplaced = TEST_FILE_EXT_RE.test(baseName) && !ALLOWED_TEST_DIRS.test(filename);
    return {
      Program(node) {
        if (misplaced) context.report({ node, messageId: 'wrongDir' });
        if (banned) context.report({ node, messageId: 'bannedToken', data: { token: banned } });
      },
    };
  },
};

const importsCreateRequire = (node) =>
  MODULE_SOURCES.has(staticStringValue(node.source)) &&
  (node.specifiers ?? []).some(
    (spec) => (spec.imported?.name ?? spec.imported?.value ?? spec.local?.name) === 'createRequire',
  );

const isForbiddenChildProcessCall = (node) => {
  const name = getCalleeName(node.callee);
  if (name === 'createRequire') return true;
  if (!CHILD_PROCESS_SOURCES.has(staticStringValue(node.arguments?.[0]))) return false;
  if (name === 'require') return true;
  return name === 'getBuiltinModule' && node.callee?.object?.name === 'process';
};

export const noNodeChildProcess = {
  meta: {
    type: 'problem',
    messages: {
      forbidden: 'Use src/proc/nodeSpawn.ts for subprocesses and their types',
    },
  },
  create(context) {
    const rawName = context.filename ?? '';
    const lower = filenameLower(context);
    if (!isSrcFile(rawName) || fileMatches(lower, ['src/proc/nodeSpawn.ts'])) return {};
    const report = (node) => context.report({ node, messageId: 'forbidden' });
    const checkSource = (node) => {
      if (CHILD_PROCESS_SOURCES.has(staticStringValue(node.source))) report(node);
    };
    return {
      ImportDeclaration(node) {
        checkSource(node);
        if (importsCreateRequire(node)) report(node);
      },
      ExportAllDeclaration: checkSource,
      ExportNamedDeclaration: checkSource,
      ImportExpression: checkSource,
      TSImportType(node) {
        const arg = node.argument?.literal ?? node.source;
        if (CHILD_PROCESS_SOURCES.has(staticStringValue(arg))) report(node);
      },
      TSExternalModuleReference(node) {
        if (CHILD_PROCESS_SOURCES.has(staticStringValue(node.expression))) report(node);
      },
      CallExpression(node) {
        if (isForbiddenChildProcessCall(node)) report(node);
      },
    };
  },
};

const pathExpression = (node) => {
  if (!node) return '';
  const literal = staticStringValue(node);
  if (literal !== '') return literal;
  if (node.type === 'CallExpression' && ['join', 'resolve'].includes(getCalleeName(node.callee))) {
    return node.arguments.map(pathExpression).join('/');
  }
  return '*';
};

const matchesCliEntry = (value) => CLI_ENTRY_RE.test(value.replaceAll('\\', '/').replaceAll(/\/+/g, '/'));

export const noCliSpawn = {
  meta: {
    type: 'problem',
    messages: {
      forbidden: 'Only tests/integration/cli-agent-isolation.test.ts may reference a built CLI entry point',
    },
  },
  create(context) {
    const rawName = context.filename ?? '';
    const lower = filenameLower(context);
    if (!isTestFile(rawName) || fileMatches(lower, cliSpawnAllowList)) return {};
    const check = (node) => {
      if (matchesCliEntry(pathExpression(node))) context.report({ node, messageId: 'forbidden' });
    };
    return {
      Literal: check,
      TemplateLiteral: check,
      BinaryExpression: check,
      CallExpression: check,
    };
  },
};

const isAllSpecifiersTypeOnly = (node) =>
  isTypeOnlyImportOrExport(node) ||
  (Boolean(node.specifiers?.length) && node.specifiers.every((spec) => isTypeOnlyImportOrExport(spec)));

const isRestrictedFastTestSource = (source, lowerFilename) => {
  if (!source) return false;
  if (FAST_TEST_BANNED_SOURCES.has(source)) return true;
  const clean = source.replaceAll('\\', '/').toLowerCase().split(/[?#]/, 1)[0] ?? '';
  if (NODE_SPAWN_RE.test(clean)) return true;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(lowerFilename), clean));
  const withTs = `${resolved.replace(/\.(?:mjs|cjs|js|ts)$/, '')}.ts`;
  return fileMatches(withTs, PROCESS_ONLY_FILES) || fileMatches(clean, PROCESS_ONLY_FILES);
};

export const noSubprocessInFastTests = {
  meta: {
    type: 'problem',
    messages: {
      forbidden: 'Subprocesses, nodeSpawn, process tests, and update-notifier are forbidden in fast tests',
    },
  },
  create(context) {
    const rawName = context.filename ?? '';
    const lower = filenameLower(context);
    if (!isTestFile(rawName) || fileMatches(lower, PROCESS_ONLY_FILES)) return {};
    const report = (node) => context.report({ node, messageId: 'forbidden' });
    const checkModuleNode = (node) => {
      if (isAllSpecifiersTypeOnly(node)) return;
      const src = pathExpression(node.source ?? node.expression);
      if (importsCreateRequire(node) || isRestrictedFastTestSource(src, lower)) report(node);
    };
    return {
      ImportDeclaration: checkModuleNode,
      ExportAllDeclaration: checkModuleNode,
      ExportNamedDeclaration(node) {
        if (node.source) checkModuleNode(node);
      },
      ImportExpression: checkModuleNode,
      TSExternalModuleReference: checkModuleNode,
      CallExpression(node) {
        const name = getCalleeName(node.callee);
        if (name === 'createRequire') {
          report(node);
          return;
        }
        if ((name === 'require' || name === 'getBuiltinModule') && node.arguments.length > 0) {
          const arg = pathExpression(node.arguments[0]);
          if (isRestrictedFastTestSource(arg, lower)) report(node);
        }
      },
    };
  },
};
