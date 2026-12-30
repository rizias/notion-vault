export const normPath = (filename) => String(filename || '').replaceAll('\\', '/');

export const isSrcFile = (filename) => /\/src\//.test(`/${normPath(filename)}`);

export const isTestFile = (filename) => /\/tests\//.test(`/${normPath(filename)}`);

export const isShadcnUiFile = (filename) => /\/src\/ui\/web\/components\/ui\//.test(`/${normPath(filename)}`);

export const isWebFeatureTsx = (filename) => {
  const f = `/${normPath(filename)}`;
  return f.includes('/src/ui/web/') && !f.includes('/src/ui/web/components/ui/') && /\.(?:tsx|jsx)$/.test(f);
};

export const isMarkdownRendererTs = (filename) => {
  const f = `/${normPath(filename)}`;
  return (
    /\/src\/markdown\/.*\.(?:ts|tsx|js|jsx|mjs)$/.test(f) ||
    /\/src\/ui\/markdown(?:\/.*|[^/]*)\.(?:ts|tsx|js|jsx|mjs)$/.test(f)
  );
};

const templateStaticParts = (node) =>
  node.quasis.flatMap((quasi, idx) => {
    const cooked = quasi.value.cooked ?? quasi.value.raw;
    return idx < node.expressions.length ? [cooked, staticStringValue(node.expressions[idx])] : [cooked];
  });

export const staticStringValue = (node) => {
  if (!node) return '';
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') return templateStaticParts(node).join('');
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    return staticStringValue(node.left) + staticStringValue(node.right);
  }
  return '';
};

const collectPropertyKey = (prop) => {
  if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value;
  return prop.key?.type === 'Identifier' ? prop.key.name : '';
};

const collectObjectValues = (properties) =>
  properties.flatMap((prop) => {
    if (prop.type === 'SpreadElement') return collectStringValues(prop.argument);
    const keyStr = collectPropertyKey(prop);
    const computedVals = prop.computed ? collectStringValues(prop.key) : [];
    return keyStr ? [keyStr, ...computedVals] : computedVals;
  });

const collectCallValues = (expr) => {
  const calleeVals = expr.callee?.type === 'MemberExpression' ? collectStringValues(expr.callee.object) : [];
  return [...calleeVals, ...expr.arguments.flatMap((arg) => collectStringValues(arg))];
};

const STRING_COLLECTORS = {
  Literal: (expr) => (typeof expr.value === 'string' ? [expr.value] : []),
  TemplateLiteral: (expr) => [
    ...expr.quasis.map((q) => q.value.raw),
    ...expr.expressions.flatMap((inner) => collectStringValues(inner)),
  ],
  TSAsExpression: (expr) => collectStringValues(expr.expression),
  TSSatisfiesExpression: (expr) => collectStringValues(expr.expression),
  ParenthesizedExpression: (expr) => collectStringValues(expr.expression),
  CallExpression: collectCallValues,
  ArrayExpression: (expr) => expr.elements.flatMap((el) => collectStringValues(el)),
  ObjectExpression: (expr) => collectObjectValues(expr.properties),
  BinaryExpression: (expr) => [...collectStringValues(expr.left), ...collectStringValues(expr.right)],
  LogicalExpression: (expr) => [...collectStringValues(expr.left), ...collectStringValues(expr.right)],
  ConditionalExpression: (expr) => [...collectStringValues(expr.consequent), ...collectStringValues(expr.alternate)],
};

export const collectStringValues = (expr) => {
  const collector = expr ? STRING_COLLECTORS[expr.type] : undefined;
  return collector ? collector(expr) : [];
};

export const getCalleeName = (callee) => {
  if (callee?.type === 'Identifier') return callee.name;
  if (callee?.type !== 'MemberExpression') return '';
  if (callee.computed) return staticStringValue(callee.property);
  return callee.property?.type === 'Identifier' ? callee.property.name : '';
};

export const isTypeOnlyImportOrExport = (node) => node.importKind === 'type' || node.exportKind === 'type';
