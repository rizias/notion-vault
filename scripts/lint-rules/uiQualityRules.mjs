import { collectStringValues, isWebFeatureTsx, normPath, staticStringValue } from './astHelpers.mjs';

const PILL_PADDING_RE = /(?:^|\s)p[xy]?-(?:\d|\[)/;
const ROUNDED_FULL_RE = /(?:^|\s)rounded-full(?:\s|$)/;
const NOTION_BG_RE = /\bnv-color-[a-z-]+-background\b/;
const SELECT_PAGES_RE = /\bSELECT\b[^;]*\bFROM\s+pages\b/i;
const BOUNDED_CLAUSE_RE = /\b(?:WHERE|LIMIT)\b/i;
const TAUTOLOGY_WHERE_RE =
  /\bWHERE\s+(?:\(\s*)?(?:1\s*=\s*1|true|0\s*=\s*0)(?:\s*\))?(?=\s*(?:$|;|ORDER\b|GROUP\b|HAVING\b))/i;
const TABLE_MODULE_RE = /(?:^|\/)table\.(?:tsx|ts|jsx|js)$/;

const findBindingInit = (scope, name) => {
  let cur = scope;
  while (cur) {
    const variable = cur.set?.get(name);
    if (variable?.defs?.length) {
      const def = variable.defs[0];
      if (def.type === 'Variable' && def.node?.init && def.node.parent?.kind === 'const') return def.node.init;
    }
    cur = cur.upper;
  }
  return null;
};

const getScopeSafe = (context, node) => {
  const sc = context.sourceCode;
  if (sc && typeof sc.getScope === 'function') return sc.getScope(node);
  return typeof context.getScope === 'function' ? context.getScope() : null;
};

const extractExprClassStrings = (expr, scope, seen) => {
  if (!expr) return [];
  if (expr.type === 'Identifier' && scope && !seen.has(expr.name)) {
    seen.add(expr.name);
    return extractExprClassStrings(findBindingInit(scope, expr.name), scope, seen);
  }
  return collectStringValues(expr);
};

const extractClassStrings = (node, scope) => {
  const attr = node.attributes?.find((a) => a.type === 'JSXAttribute' && a.name?.name === 'className');
  const val = attr?.value;
  if (!val) return [];
  if (val.type === 'Literal' && typeof val.value === 'string') return [val.value];
  return val.type === 'JSXExpressionContainer' ? extractExprClassStrings(val.expression, scope, new Set()) : [];
};

const isHandrolledPill = (tag, strings) => {
  const joined = strings.join(' ');
  if (ROUNDED_FULL_RE.test(joined) && PILL_PADDING_RE.test(joined)) return true;
  return tag === 'span' && NOTION_BG_RE.test(joined);
};

export const noHandrolledBadge = {
  meta: {
    type: 'problem',
    messages: {
      badge: 'do not hand-roll pill/chip styles on <{{tag}}>; use Badge (@web/components/ui/badge.tsx)',
    },
  },
  create(context) {
    if (!isWebFeatureTsx(context.filename ?? '')) return {};
    return {
      JSXOpeningElement(node) {
        const tag = node.name?.type === 'JSXIdentifier' ? node.name.name : '';
        if (tag === 'Badge' || tag === 'Button' || tag === 'SidebarMenuButton' || !/^[a-z]/.test(tag)) return;
        const strings = extractClassStrings(node, getScopeSafe(context, node));
        if (strings.length > 0 && isHandrolledPill(tag, strings)) {
          context.report({ node, messageId: 'badge', data: { tag } });
        }
      },
    };
  },
};

const hasTableFrameAncestor = (node, frameNames) => {
  let cur = node.parent;
  while (cur) {
    if (
      cur.type === 'JSXElement' &&
      cur.openingElement?.name?.type === 'JSXIdentifier' &&
      frameNames.has(cur.openingElement.name.name)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
};

const registerTableImports = (node, tableNames, frameNames) => {
  const src = String(node.source?.value ?? '').replaceAll('\\', '/');
  if (!TABLE_MODULE_RE.test(src)) return;
  for (const spec of node.specifiers ?? []) {
    if (spec.type !== 'ImportSpecifier') continue;
    const imported = spec.imported?.name ?? spec.imported?.value;
    const local = spec.local?.name;
    if (!local) continue;
    if (imported === 'Table') tableNames.add(local);
    if (imported === 'TableFrame') frameNames.add(local);
  }
};

export const requireTableFrame = {
  meta: {
    type: 'problem',
    messages: {
      missingFrame: '<Table> must be wrapped in TableFrame (@web/components/ui/table.tsx)',
    },
  },
  create(context) {
    if (!isWebFeatureTsx(context.filename ?? '')) return {};
    const tableNames = new Set(['Table']);
    const frameNames = new Set(['TableFrame']);
    return {
      ImportDeclaration(node) {
        registerTableImports(node, tableNames, frameNames);
      },
      JSXOpeningElement(node) {
        if (node.name?.type !== 'JSXIdentifier' || !tableNames.has(node.name.name)) return;
        if (!hasTableFrameAncestor(node, frameNames)) context.report({ node, messageId: 'missingFrame' });
      },
    };
  },
};

const resolveNumericValue = (node, scope, seen = new Set()) => {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'number') return node.value;
  if (node.type === 'Identifier' && scope && !seen.has(node.name)) {
    seen.add(node.name);
    return resolveNumericValue(findBindingInit(scope, node.name), scope, seen);
  }
  return null;
};

const isZeroToPositiveSlice = (expr, scope) => {
  if (expr?.type !== 'CallExpression' || expr.callee?.type !== 'MemberExpression') return false;
  if (expr.callee.property?.name !== 'slice' || expr.arguments.length !== 2) return false;
  const start = resolveNumericValue(expr.arguments[0], scope);
  const end = resolveNumericValue(expr.arguments[1], scope);
  return start === 0 && end !== null && end > 0;
};

const resolveSliceTarget = (expr, scope) => {
  if (isZeroToPositiveSlice(expr, scope)) return expr;
  if (expr?.type === 'Identifier' && scope) {
    const init = findBindingInit(scope, expr.name);
    if (isZeroToPositiveSlice(init, scope)) return init;
  }
  return null;
};

const isUiRouteTs = (filename) => /\/src\/ui\/(?:[^/]+Routes|routes)\.ts$/.test(`/${normPath(filename)}`);

const isAssetFetchFile = (filename) => {
  const f = `/${normPath(filename)}`;
  return /\/src\/assets\/.*\.ts$/.test(f) || /\/src\/sync\/(?:asset|pageMedia)[^/]*\.ts$/.test(f);
};

export const noSilentUiSlice = {
  meta: {
    type: 'problem',
    messages: {
      silentSlice:
        'do not silently truncate UI lists with .slice(0, N).map(); use pagination or an explicit show-all toggle',
    },
  },
  create(context) {
    const filename = context.filename ?? '';
    if (!isWebFeatureTsx(filename) && !isUiRouteTs(filename)) return {};
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (callee?.type !== 'MemberExpression' || callee.property?.name !== 'map') return;
        const target = resolveSliceTarget(callee.object, getScopeSafe(context, node));
        if (target) context.report({ node: target, messageId: 'silentSlice' });
      },
    };
  },
};

const isBareFetchRef = (node) => {
  if (!node) return false;
  if (node.type === 'Identifier' && node.name === 'fetch') return true;
  if (node.type !== 'MemberExpression') return false;
  const objName = node.object?.type === 'Identifier' ? node.object.name : '';
  const propName = node.property?.type === 'Identifier' ? node.property.name : '';
  return propName === 'fetch' && (objName === 'globalThis' || objName === 'window');
};

export const noRawAssetFetch = {
  meta: {
    type: 'problem',
    messages: {
      rawFetch:
        'do not call or fall back to bare fetch() in asset/media sync modules; ' +
        'require fetchImpl from createControlledFetch() in src/sync/download.ts',
    },
  },
  create(context) {
    if (!isAssetFetchFile(context.filename ?? '')) return {};
    return {
      CallExpression(node) {
        if (isBareFetchRef(node.callee)) context.report({ node, messageId: 'rawFetch' });
      },
      LogicalExpression(node) {
        if ((node.operator === '??' || node.operator === '||') && isBareFetchRef(node.right)) {
          context.report({ node: node.right, messageId: 'rawFetch' });
        }
      },
    };
  },
};

const isUiServerTs = (filename) => {
  const f = `/${normPath(filename)}`;
  return f.includes('/src/ui/') && !f.includes('/src/ui/web/') && /\.ts$/.test(f);
};

const isInsidePlusConcat = (node) => node.parent?.type === 'BinaryExpression' && node.parent.operator === '+';

const isUnboundedPagesSql = (text) => {
  if (!SELECT_PAGES_RE.test(text)) return false;
  const stripped = text.replace(TAUTOLOGY_WHERE_RE, '');
  return !BOUNDED_CLAUSE_RE.test(stripped);
};

export const noUnboundedPagesScan = {
  meta: {
    type: 'problem',
    messages: {
      unboundedScan:
        'unbounded SELECT ... FROM pages is forbidden in src/ui/; use VaultStore.listExistingPageIds() or cached index',
    },
  },
  create(context) {
    if (!isUiServerTs(context.filename ?? '')) return {};
    const check = (node, text) => {
      if (isUnboundedPagesSql(text)) context.report({ node, messageId: 'unboundedScan' });
    };
    return {
      Literal(node) {
        if (typeof node.value === 'string' && !isInsidePlusConcat(node)) check(node, node.value);
      },
      TemplateLiteral(node) {
        if (!isInsidePlusConcat(node)) check(node, staticStringValue(node));
      },
      BinaryExpression(node) {
        if (node.operator === '+' && !isInsidePlusConcat(node)) check(node, staticStringValue(node));
      },
    };
  },
};
