import { isSrcFile, staticStringValue } from './astHelpers.mjs';

const unwrapExpr = (node) => {
  let cur = node;
  while (
    cur &&
    (cur.type === 'TSNonNullExpression' ||
      cur.type === 'TSAsExpression' ||
      cur.type === 'TSSatisfiesExpression' ||
      cur.type === 'TSTypeAssertion' ||
      cur.type === 'ParenthesizedExpression')
  ) {
    cur = cur.expression;
  }
  return cur;
};

const isJsonParseCall = (node) => {
  const expr = unwrapExpr(node);
  if (expr?.type !== 'CallExpression') return false;
  const callee = unwrapExpr(expr.callee);
  if (callee?.type !== 'MemberExpression') return false;
  const obj = unwrapExpr(callee.object);
  if (obj?.type !== 'Identifier' || obj.name !== 'JSON') return false;
  const propName = callee.computed ? staticStringValue(callee.property) : callee.property?.name;
  return propName === 'parse';
};

export const noUnsafeJsonParse = {
  meta: {
    type: 'problem',
    messages: {
      unsafeParse: 'JSON.parse() returns any; type as unknown and validate with Zod or a type guard instead',
    },
  },
  create(context) {
    const filename = context.filename ?? '';
    if (!isSrcFile(filename)) return {};
    return {
      VariableDeclarator(node) {
        if (!isJsonParseCall(node.init)) return;
        const ann = node.id?.typeAnnotation?.typeAnnotation;
        if (!ann || ann.type !== 'TSUnknownKeyword') context.report({ node, messageId: 'unsafeParse' });
      },
      AssignmentExpression(node) {
        if (isJsonParseCall(node.right)) context.report({ node, messageId: 'unsafeParse' });
      },
    };
  },
};
