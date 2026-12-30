import {
  collectStringValues,
  getCalleeName,
  isMarkdownRendererTs,
  isTypeOnlyImportOrExport,
  isWebFeatureTsx,
  normPath,
  staticStringValue,
} from './astHelpers.mjs';

const REFERENCE_DIRECTIVE_RE = /^\/\s*<reference(?:\s|>|$)/;
const LINE_DIRECTIVES = [
  /^(?:@ts-|prettier-|biome-|vitest-|@vitest-)/,
  /^(?:ts-nocheck|ts-check|istanbul|c8|v8)(?:$|\s)/,
];
const BLOCK_DIRECTIVE_RE = /^(?:istanbul|c8|v8)(?:$|\s)|^(?:@ts-|prettier-)/;

const RAW_JSX_MAP = {
  button: 'Button (@web/components/ui/button.tsx) or SidebarMenuButton (@web/components/ui/sidebar.tsx)',
  input: 'Input (@web/components/ui/input.tsx) or Checkbox (@web/components/ui/checkbox.tsx)',
  select: 'Select (@web/components/ui/select.tsx)',
  textarea: 'CodeMirror (@uiw/react-codemirror) or a shadcn primitive in @web/components/ui/',
  dialog: 'Dialog (@web/components/ui/dialog.tsx)',
};

const HEIGHT_OVERRIDE_RE =
  /(?:^|[\s:,])!?(?:(?:min-|max-)?h-(?:\d+(?:\.\d+|\/\d+)?|auto|fit|px|min|max|full|screen|dvh|svh|lvh|dvw|svw|lvw|lh|cap|none|\[[^\]]+\]|\([^)]+\))|size-(?:\d+(?:\.\d+|\/\d+)?|auto|fit|px|full|dvh|svh|lvh|\[[^\]]+\]|\([^)]+\)))!?(?=\s|,|$)/;
const RAW_HTML_CTRL_RE = /<(?:button|svg|input|select|textarea|dialog)\b/i;

const SIZE_LOCKED_COMPONENTS = {
  Button: 'src/ui/web/components/ui/button.tsx',
  SidebarMenuButton: 'src/ui/web/components/ui/sidebar.tsx',
  Input: 'src/ui/web/components/ui/input.tsx',
  SelectTrigger: 'src/ui/web/components/ui/select.tsx',
  TabsList: 'src/ui/web/components/ui/tabs.tsx',
};

const FORBIDDEN_AGENT_IMPORTS = [
  {
    re: /storage\/(?:vault(?:Store|Pages|Secrets|Meta|Blocks|Revisions|Sync)|db)(?:\.js|\.ts)?$/,
    msg: 'Direct internal storage module is forbidden in agent read CLI; use AgentReadView',
  },
  { re: /^node:sqlite$/, msg: 'direct node:sqlite is forbidden in agent read CLI; use AgentReadView' },
  {
    re: /config\/loader(?:\.js|\.ts)?$/,
    msg: 'config/loader (credentials) is forbidden in agent read CLI; use config/paths',
  },
];

const isAllowedComment = (comment) => {
  if (comment.type === 'Shebang') return true;
  const value = comment.value.trim();
  if (value.startsWith('owner:')) return true;
  if (comment.type === 'Line') {
    return REFERENCE_DIRECTIVE_RE.test(comment.value) || LINE_DIRECTIVES.some((d) => d.test(value));
  }
  return comment.type === 'Block' && BLOCK_DIRECTIVE_RE.test(value);
};

export const noComments = {
  meta: {
    type: 'problem',
    messages: {
      forbidden: 'comment is not allowed: only a shebang, tool directives and owner: marks',
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (!isAllowedComment(comment)) context.report({ loc: comment.loc, messageId: 'forbidden' });
        }
      },
    };
  },
};

const createMarkdownHtmlVisitors = (context) => {
  const checkText = (node, text) => {
    if (RAW_HTML_CTRL_RE.test(text)) context.report({ node, messageId: 'markdownHtml' });
  };
  return {
    Literal(node) {
      if (typeof node.value === 'string') checkText(node, node.value);
    },
    TemplateElement(node) {
      checkText(node, node.value.raw);
    },
  };
};

export const noRawUiHtml = {
  meta: {
    type: 'problem',
    messages: {
      jsxControl: 'raw <{{tag}}> is forbidden in UI features; use {{replacement}} instead',
      markdownHtml:
        'raw <button>, <svg>, <input>, <select>, <textarea>, or <dialog> HTML in markdown renderer is forbidden; ' +
        'emit a slot span and mount shadcn/ui + lucide-react in PageContentWidgets.tsx',
    },
  },
  create(context) {
    const filename = context.filename ?? '';
    if (isWebFeatureTsx(filename)) {
      return {
        JSXOpeningElement(node) {
          const replacement = node.name?.type === 'JSXIdentifier' ? RAW_JSX_MAP[node.name.name] : undefined;
          if (replacement) {
            context.report({ node, messageId: 'jsxControl', data: { tag: node.name.name, replacement } });
          }
        },
      };
    }
    return isMarkdownRendererTs(filename) ? createMarkdownHtmlVisitors(context) : {};
  },
};

const extractClassAttrStrings = (classAttr) => {
  const val = classAttr?.value;
  if (!val) return [];
  if (val.type === 'Literal' && typeof val.value === 'string') return [val.value];
  return val.type === 'JSXExpressionContainer' ? collectStringValues(val.expression) : [];
};

const checkSizeLockedElement = (context, node) => {
  const source = node.name?.type === 'JSXIdentifier' ? SIZE_LOCKED_COMPONENTS[node.name.name] : undefined;
  if (!source) return;
  const classAttr = node.attributes.find((attr) => attr.type === 'JSXAttribute' && attr.name?.name === 'className');
  const match = extractClassAttrStrings(classAttr)
    .map((str) => HEIGHT_OVERRIDE_RE.exec(str)?.[0])
    .find(Boolean);
  if (match) {
    context.report({
      node: classAttr,
      messageId: 'heightOverride',
      data: { component: node.name.name, match: match.trim(), source },
    });
  }
};

export const noButtonSizeOverride = {
  meta: {
    type: 'problem',
    messages: {
      heightOverride: 'do not override <{{component}}> height with "{{match}}"; use a size variant from {{source}}',
    },
  },
  create(context) {
    if (!isWebFeatureTsx(context.filename ?? '')) return {};
    return { JSXOpeningElement: (node) => checkSizeLockedElement(context, node) };
  },
};

const isAgentReadCli = (filename) => /\/src\/cli\/(?:read[^/]*|diffHandler)\.ts$/.test(`/${normPath(filename)}`);

const stripQueryHash = (src) => src.split(/[?#]/, 1)[0] ?? '';

const checkForbiddenSource = (context, node, rawSrc) => {
  const src = stripQueryHash(rawSrc);
  const hit = FORBIDDEN_AGENT_IMPORTS.find((rule) => rule.re.test(src));
  if (!hit) return false;
  context.report({ node, messageId: 'forbiddenImport', data: { reason: hit.msg } });
  return true;
};

const specImportedName = (spec) => {
  const target = spec.type === 'ExportSpecifier' ? spec.local : spec.imported;
  if (target?.type === 'Identifier') return target.name;
  return target?.type === 'Literal' && typeof target.value === 'string' ? target.value : '';
};

const checkSpecifiers = (context, node) => {
  for (const spec of node.specifiers ?? []) {
    if (isTypeOnlyImportOrExport(spec)) continue;
    const name = specImportedName(spec);
    if (name === 'openVaultWritable' || name === 'loadConfig') {
      context.report({ node: spec, messageId: 'forbiddenSpecifier' });
    }
  }
};

const isDynamicImportSource = (node) =>
  node.source?.type === 'TemplateLiteral' || node.source?.type === 'BinaryExpression';

const matchesForbiddenDynamicPath = (src) =>
  /(?:^|\/)storage(?:\/|$)/.test(src) || /node:sqlite|sqlite|vault|credentials/.test(src);

const checkAgentDynamicImport = (context, node) => {
  const src = staticStringValue(node.source);
  if (src && checkForbiddenSource(context, node, src)) return;
  const vaultMatch = /vault(?:Store|Pages|Secrets|Meta|Blocks|Revisions|Sync)/.test(src);
  if (vaultMatch || (isDynamicImportSource(node) && matchesForbiddenDynamicPath(src))) {
    context.report({ node, messageId: 'forbiddenSpecifier' });
  }
};

const checkAgentRequireCall = (context, node) => {
  const name = getCalleeName(node.callee);
  if (name !== 'require' && name !== 'createRequire' && name !== 'getBuiltinModule') return;
  const arg = staticStringValue(node.arguments?.[0]);
  if (name === 'createRequire' || checkForbiddenSource(context, node, arg) || arg.includes('sqlite')) {
    context.report({ node, messageId: 'forbiddenSpecifier' });
  }
};

const checkPrivateAssetsPattern = (context, node) => {
  const propKey = (prop) =>
    prop.type === 'Property' &&
    ((!prop.computed && prop.key?.type === 'Identifier' && prop.key.name) || staticStringValue(prop.key));
  for (const prop of node.properties ?? []) {
    if (propKey(prop) === 'privateAssetsDir') context.report({ node: prop, messageId: 'forbiddenSpecifier' });
  }
};

export const agentReadBoundary = {
  meta: {
    type: 'problem',
    messages: {
      forbiddenImport: '{{reason}}',
      forbiddenSpecifier: 'openVaultWritable / loadConfig / privateAssetsDir is forbidden in agent read CLI',
    },
  },
  create(context) {
    if (!isAgentReadCli(context.filename ?? '')) return {};
    const checkSourceNode = (node) => {
      if (isTypeOnlyImportOrExport(node)) return;
      const src = staticStringValue(node.source);
      if (src && checkForbiddenSource(context, node, src)) return;
      checkSpecifiers(context, node);
    };
    const reportIfPrivateLiteral = (node, text) => {
      if (text.includes('assets-private')) context.report({ node, messageId: 'forbiddenSpecifier' });
    };
    return {
      ImportDeclaration: checkSourceNode,
      ExportNamedDeclaration: checkSourceNode,
      ExportAllDeclaration: checkSourceNode,
      ImportExpression: (node) => checkAgentDynamicImport(context, node),
      CallExpression: (node) => checkAgentRequireCall(context, node),
      MemberExpression(node) {
        const name = node.computed ? staticStringValue(node.property) : node.property?.name;
        if (name === 'privateAssetsDir') context.report({ node, messageId: 'forbiddenSpecifier' });
      },
      ObjectPattern: (node) => checkPrivateAssetsPattern(context, node),
      Literal: (node) => typeof node.value === 'string' && reportIfPrivateLiteral(node, node.value),
      TemplateLiteral: (node) => reportIfPrivateLiteral(node, staticStringValue(node)),
      BinaryExpression: (node) => node.operator === '+' && reportIfPrivateLiteral(node, staticStringValue(node)),
    };
  },
};
