import fs from 'node:fs';
import path from 'node:path';
import { walkFiles } from './walkFiles.mjs';

const TEST_FILE_RE = /(?:\.e2e)?\.test\.[cm]?[jt]sx?$/;
const TEST_NAMES = new Set(['it', 'test']);
const MODIFIERS = new Set(['only', 'skip', 'concurrent', 'todo', 'fails', 'sequential']);

export const classifyTestBucket = (relPath) => {
  if (relPath.startsWith('tests/unit/')) return 'unit';
  if (relPath.startsWith('tests/integration/')) return 'integration';
  if (relPath.startsWith('tests/e2e/')) return 'e2e';
  return 'misplaced';
};

const unwrapCalleeChain = (node) => {
  const parts = [];
  let cur = node;
  while (cur && cur.type === 'MemberExpression' && !cur.computed && cur.property?.type === 'Identifier') {
    parts.unshift(cur.property.name);
    cur = cur.object;
  }
  return cur?.type === 'Identifier' ? { base: cur.name, mods: parts } : null;
};

const isTestCallChain = (chain) =>
  chain !== null && TEST_NAMES.has(chain.base) && chain.mods.every((m) => MODIFIERS.has(m));

const countEachCall = (node, filePath) => {
  if (!node || node.type !== 'CallExpression') return null;
  const chain = unwrapCalleeChain(node.callee);
  if (!chain || !TEST_NAMES.has(chain.base) || chain.mods.at(-1) !== 'each') return null;
  if (!chain.mods.slice(0, -1).every((m) => MODIFIERS.has(m))) return null;
  const rawArg = node.arguments?.[0];
  const arg = rawArg?.type === 'TSSatisfiesExpression' ? rawArg.expression : rawArg;
  if (arg?.type === 'ArrayExpression') {
    if (arg.elements.some((el) => el === null || el?.type === 'SpreadElement')) {
      throw new Error(`Unsupported sparse or spread element in .each array in ${filePath}; use literal cases.`);
    }
    return arg.elements.length;
  }
  throw new Error(`Unsupported .each parameterization in ${filePath}; use an inline array literal.`);
};

const isEachTaggedTemplate = (node) => {
  if (!node || node.type !== 'TaggedTemplateExpression') return false;
  const chain = unwrapCalleeChain(node.tag);
  return chain !== null && TEST_NAMES.has(chain.base) && chain.mods.at(-1) === 'each';
};

const countCallNode = (node, filePath) => {
  if (isEachTaggedTemplate(node.callee)) {
    throw new Error(`Unsupported tagged-template .each in ${filePath}; use an inline array literal.`);
  }
  const eachCount = countEachCall(node.callee, filePath);
  if (eachCount !== null) return eachCount;
  return isTestCallChain(unwrapCalleeChain(node.callee)) ? 1 : 0;
};

export const countTestsInFile = (filePath, { parseSync, Visitor }) => {
  const source = fs.readFileSync(filePath, 'utf8');
  const parsed = parseSync(filePath, source);
  if (parsed.errors.length > 0) {
    throw new Error(`Failed to parse ${filePath}: ${parsed.errors[0]?.message ?? 'syntax error'}`);
  }
  let count = 0;
  const visitor = new Visitor({
    CallExpression(node) {
      count += countCallNode(node, filePath);
    },
  });
  visitor.visit(parsed.program);
  return count;
};

const summarizeStaticPyramid = (rootDir, parser) => {
  const testsDir = path.join(rootDir, 'tests');
  const files = walkFiles(testsDir)
    .map((full) => ({ full, rel: path.relative(rootDir, full).replaceAll('\\', '/') }))
    .filter(({ rel }) => !rel.startsWith('tests/helpers/') && TEST_FILE_RE.test(rel));
  const counts = { unit: 0, integration: 0, e2e: 0, misplaced: 0 };
  const fileCounts = { unit: 0, integration: 0, e2e: 0, misplaced: 0 };
  for (const item of files) {
    const bucket = classifyTestBucket(item.rel);
    counts[bucket] += countTestsInFile(item.full, parser);
    fileCounts[bucket] += 1;
  }
  const total = counts.unit + counts.integration + counts.e2e + counts.misplaced;
  return { counts, fileCounts, total };
};

const collectStaticViolations = ({ counts, fileCounts, total }) => {
  const violations = [];
  if (fileCounts.misplaced > 0) {
    violations.push(`misplaced test files outside unit/integration/e2e: ${fileCounts.misplaced}`);
  }
  if (total === 0) return [...violations, 'no tests found under tests/'];
  const pct = (n) => (n / total) * 100;
  if (pct(counts.unit) < 70) violations.push(`unit share ${pct(counts.unit).toFixed(1)}% < 70%`);
  if (pct(counts.integration) < 20 || pct(counts.integration) > 35) {
    violations.push(`integration share ${pct(counts.integration).toFixed(1)}% outside 20%..35%`);
  }
  if (pct(counts.e2e) > 10) violations.push(`e2e share ${pct(counts.e2e).toFixed(1)}% > 10%`);
  if (fileCounts.e2e > 4) violations.push(`e2e files ${fileCounts.e2e} > 4`);
  return violations;
};

export const runStaticRootCheck = (rootDir, parser) => {
  const summary = summarizeStaticPyramid(rootDir, parser);
  const { counts, fileCounts, total } = summary;
  const pct = (n) => (total === 0 ? '0.0' : ((n / total) * 100).toFixed(1));
  console.log(
    `test-pyramid: total=${total} unit=${counts.unit} (${pct(counts.unit)}%, ${fileCounts.unit}f) ` +
      `integration=${counts.integration} (${pct(counts.integration)}%, ${fileCounts.integration}f) ` +
      `e2e=${counts.e2e} (${pct(counts.e2e)}%, ${fileCounts.e2e}f) misplaced=${fileCounts.misplaced}f`,
  );
  const violations = collectStaticViolations(summary);
  for (const v of violations) console.error(`pyramid-violation: ${v}`);
  return violations.length === 0;
};
