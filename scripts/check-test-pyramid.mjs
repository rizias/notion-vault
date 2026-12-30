import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync, Visitor } from 'oxc-parser';
import { createVitest } from 'vitest/node';
import { cliSpawnAllowList, processAllowlist, processFiles } from '../tests/process-allowlist.mjs';
import { checkEsmBoundaries } from './lib/esmBoundaries.mjs';
import { classifyTestBucket, countTestsInFile, runStaticRootCheck } from './lib/pyramidStatic.mjs';
import { walkFiles } from './lib/walkFiles.mjs';

const oxcParser = { parseSync, Visitor };
const root = fs.realpathSync.native(fileURLToPath(new URL('../', import.meta.url)));
const projects = ['unit', 'integration', 'process', 'e2e'];
const permissions = ['--permission', '--allow-fs-read=*', '--allow-fs-write=*', '--allow-worker', '--allow-addons'];
const windows = process.platform === 'win32';
const active = new Set();
const strictTiming = process.env.NOTION_VAULT_STRICT_TIMING === '1';
const skipBuild = process.argv.includes('--skip-build');
const skipE2e = process.argv.includes('--skip-e2e');
const TEST_FILE_RE = /(?:\.e2e)?\.test\.[cm]?[jt]sx?$/;

function killTree(child) {
  if (!child.pid) return;
  if (windows) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000,
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') console.error(error.message);
    }
  }
  child.kill('SIGKILL');
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function stopChildren() {
  for (const child of active) killTree(child);
}

function normalizeEnvPath(env) {
  const cleaned = {};
  let rawPath = '';
  for (const [key, value] of Object.entries(env)) {
    if (/^path$/i.test(key)) {
      if (!rawPath && value) rawPath = value;
      continue;
    }
    cleaned[key] = value;
  }
  const seen = new Set();
  const deduped = [];
  for (const entry of rawPath.split(path.delimiter)) {
    if (!entry) continue;
    const normKey = windows ? entry.replace(/[\\/]+$/, '').toLowerCase() : entry;
    if (seen.has(normKey)) continue;
    seen.add(normKey);
    deduped.push(entry);
  }
  cleaned.PATH = deduped.join(path.delimiter);
  return cleaned;
}

function run(label, command, args, { env = process.env, timeout = 120_000, quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env: normalizeEnvPath(env),
      windowsHide: true,
      detached: !windows,
      stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    active.add(child);
    let diagnostics = '';
    let failure;
    const collect = (chunk) => {
      diagnostics = (diagnostics + String(chunk)).slice(-12_000);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    const timer = setTimeout(() => {
      failure = new Error(`${label} exceeded hard timeout of ${timeout} ms`);
      killTree(child);
    }, timeout);
    child.once('error', (error) => {
      failure = error;
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      active.delete(child);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`${label} failed (${signal ?? code})\n${diagnostics.trim()}`));
      else resolve(diagnostics);
    });
  });
}

async function runBuildGate() {
  if (skipBuild) {
    console.log('[1/6] Using existing dist (--skip-build)');
    return;
  }
  if (process.env.npm_execpath) await run('build', process.execPath, [process.env.npm_execpath, 'run', 'build']);
  else if (windows) await run('build', process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'npm run build']);
  else await run('build', 'npm', ['run', 'build']);
  console.log('[1/6] Build passed');
}

const byAlpha = (a, b) => a.localeCompare(b);
const relative = (file) => path.relative(root, file).replaceAll('\\', '/');

const listAllTestFiles = () =>
  walkFiles(path.join(root, 'tests'))
    .map((full) => relative(full))
    .filter((rel) => !rel.startsWith('tests/helpers/') && TEST_FILE_RE.test(rel))
    .sort(byAlpha);

function verifyProjectConfig(project) {
  const { name, config } = project;
  if (name === 'process') {
    assert.equal(config.fileParallelism, false, 'process must run serially');
    assert.equal(config.pool, 'forks', 'process must use forks');
    assert.deepEqual(
      [...config.include].sort(byAlpha),
      [...processFiles].sort(byAlpha),
      'process include differs from allowlist',
    );
    return;
  }
  if (name === 'e2e') {
    assert.equal(config.fileParallelism, false, 'e2e must run serially');
    assert.equal(config.pool, 'forks', 'e2e must use forks');
    assert.equal(config.env?.NOTION_VAULT_DISABLE_DPAPI, '1', 'e2e must disable DPAPI PowerShell spawns');
    return;
  }
  assert.equal(config.pool, 'threads', `${name} must use threads`);
  assert.equal(config.isolate, true, `${name} requires file isolation`);
  assert.equal(config.env?.NOTION_VAULT_TEST_PROJECT, name);
  assert.equal(config.env?.NOTION_VAULT_FORBID_SUBPROCESS, '1', `${name} requires the subprocess guard`);
  assert.equal(config.env?.NOTION_VAULT_DISABLE_DPAPI, '1', `${name} must disable DPAPI PowerShell spawns`);
}

async function checkPartition() {
  assert.deepEqual(
    cliSpawnAllowList,
    ['tests/integration/cli-agent-isolation.test.ts'],
    'Only cli-agent-isolation may spawn the built CLI',
  );
  const batched = processAllowlist.filter((entry) => entry.batchedLint).map((entry) => entry.file);
  assert.deepEqual(batched, ['tests/unit/lint-rules.test.ts'], 'Only lint-rules may be marked batchedLint');

  const vitest = await createVitest({ root, watch: false, run: true });
  try {
    assert.deepEqual(
      vitest.projects.map((p) => p.name).sort(byAlpha),
      [...projects].sort(byAlpha),
      'Unexpected Vitest projects',
    );
    for (const project of vitest.projects) verifyProjectConfig(project);
    const files = Object.fromEntries(projects.map((name) => [name, []]));
    for (const spec of await vitest.globTestSpecifications()) {
      files[spec.project.name].push(relative(spec.moduleId));
    }
    const allFiles = listAllTestFiles();
    const misplaced = allFiles.filter((rel) => classifyTestBucket(rel) === 'misplaced');
    assert.deepEqual(misplaced, [], `Misplaced test files outside unit/integration/e2e: ${misplaced.join(', ')}`);
    assert.deepEqual(
      Object.values(files).flat().sort(byAlpha),
      allFiles,
      'Every test file must have exactly one Vitest project owner',
    );
    assert.deepEqual(
      [...files.process].sort(byAlpha),
      [...processFiles].sort(byAlpha),
      'process specs differ from allowlist',
    );
    assert.equal(files.e2e.length, 3, `Expected exactly 3 E2E files, found ${files.e2e.length}`);
    for (const name of projects) assert(files[name].length > 0, `${name} has no tests`);
    console.log(`[3/6] Vitest partition passed (${allFiles.length} files across 4 projects, misplaced=0)`);
    return files;
  } finally {
    await vitest.close();
  }
}

async function checkPermissionProbe() {
  const worker = [
    "const { spawnSync } = require('node:child_process');",
    "const { parentPort } = require('node:worker_threads');",
    'let code;',
    "try { code = spawnSync(process.execPath,['--version']).error?.code; } catch (e) { code = e.code; }",
    'parentPort.postMessage(code);',
  ].join('\n');
  const program = [
    "const { Worker } = require('node:worker_threads');",
    "const assert = require('node:assert/strict');",
    `const w = new Worker(${JSON.stringify(worker)},{eval:true,execArgv:${JSON.stringify(permissions)}});`,
    "w.once('message',code=>{assert.equal(code,'ERR_ACCESS_DENIED');console.log(code)});",
  ].join('\n');
  const output = await run('worker permission probe', process.execPath, [...permissions, '-e', program], {
    quiet: true,
    timeout: 15_000,
  });
  assert.match(output, /^ERR_ACCESS_DENIED$/m, 'Worker failed to prove subprocess denial');
  console.log('[4/6] Worker spawnSync blocked (ERR_ACCESS_DENIED)');
}

function createSubprocessAudit(dir, name) {
  const file = path.join(dir, `${name}.subprocess.log`);
  const header = `INIT ${randomUUID()}\n`;
  fs.writeFileSync(file, header, { flag: 'wx' });
  return {
    env: { ...process.env, NOTION_VAULT_SUBPROCESS_LOG: file, NOTION_VAULT_REQUIRE_PERMISSION: '1' },
    verify() {
      const actual = fs.readFileSync(file, 'utf8');
      assert.equal(actual, header, `${name} subprocess log contains violations: ${actual.slice(0, 1000)}`);
    },
  };
}

function logFailedReport(file) {
  if (!fs.existsSync(file)) return;
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const suite of (report.testResults ?? []).filter((s) => s.status === 'failed')) {
    const messages = (suite.assertionResults ?? []).flatMap((t) => t.failureMessages ?? []).join('\n');
    console.error(suite.name, suite.message, messages);
  }
}

async function runVitestProject(name, dir) {
  const fast = name === 'unit' || name === 'integration';
  const audit = fast ? createSubprocessAudit(dir, name) : undefined;
  const file = path.join(dir, `${name}.json`);
  assert(!fs.existsSync(file), `Refusing existing report ${file}`);
  const args = [
    ...(fast ? permissions : []),
    './node_modules/vitest/vitest.mjs',
    'run',
    '--project',
    name,
    '--reporter=json',
    `--outputFile=${file}`,
  ];
  const started = Date.now();
  try {
    await run(name, process.execPath, args, {
      env: audit?.env ?? process.env,
      quiet: true,
      timeout: fast ? 90_000 : 180_000,
    });
  } catch (error) {
    logFailedReport(file);
    throw error;
  }
  audit?.verify();
  return { file, started };
}

async function runFastProjects(dir) {
  const tasks = ['unit', 'integration'].map((name) => runVitestProject(name, dir));
  try {
    return await Promise.all(tasks);
  } catch (error) {
    stopChildren();
    await Promise.allSettled(tasks);
    throw error;
  }
}

function validateJsonReport(file, started, expectedFiles) {
  assert(fs.statSync(file).size > 0, `Empty report ${file}`);
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert(report.startTime >= started - 2000 && report.startTime <= Date.now() + 2000, `Stale report ${file}`);
  assert.equal(report.success, true, `Unsuccessful report ${file}`);
  assert.equal(report.numFailedTests, 0, `Failed tests in ${file}`);
  assert.equal(report.numFailedTestSuites, 0, `Failed test suites in ${file}`);
  for (const suite of report.testResults) {
    assert.equal(suite.status, 'passed', `${suite.name} did not pass`);
    assert(suite.assertionResults.length > 0, `No cases reported for ${suite.name}`);
  }
  const reportedFiles = report.testResults.map((suite) => relative(suite.name)).sort(byAlpha);
  assert.deepEqual(reportedFiles, [...expectedFiles].sort(byAlpha), `Incomplete or duplicated suites in ${file}`);
  const cases = report.testResults.flatMap((suite) => suite.assertionResults);
  assert(cases.length > 0 && report.numTotalTests === cases.length, `Incomplete assertions in ${file}`);
  const executed = cases.filter((test) => test.status === 'passed').length;
  assert.equal(report.numPassedTests, executed);
  return { executed, suites: report.testResults };
}

function validateProcessReport(report) {
  const byFile = new Map(report.suites.map((suite) => [relative(suite.name), suite.assertionResults]));
  let lintExecuted = 0;
  let processUnit = 0;
  let processIntegration = 0;
  for (const entry of processAllowlist) {
    const cases = byFile.get(entry.file);
    assert(cases, `Missing process report for ${entry.file}`);
    const required = entry.requiredCasesByPlatform[process.platform];
    assert(required?.length, `Missing required platform cases for ${entry.file} on ${process.platform}`);
    for (const title of required) {
      const statuses = cases.filter((test) => test.title === title).map((test) => test.status);
      assert.deepEqual(statuses, ['passed'], `${entry.file} requires exactly one passed case for "${title}"`);
    }
    const executed = cases.filter((test) => test.status === 'passed').length;
    if (entry.batchedLint) {
      assert.equal(executed, entry.expectedFixtures, `Expected ${entry.expectedFixtures} lint cases, got ${executed}`);
      lintExecuted += executed;
    } else if (classifyTestBucket(entry.file) === 'unit') {
      processUnit += executed;
    } else {
      processIntegration += executed;
    }
  }
  assert(lintExecuted > 0, 'Missing batched lint cases');
  return { lintExecuted, processUnit, processIntegration };
}

function verifyPyramidRatios(metrics) {
  const { unit, integration, e2e, lintExecuted, e2eFiles, fastWallMs, processWallMs, e2eWallMs } = metrics;
  const processNonLint = metrics.processUnit + metrics.processIntegration;
  const total = unit + integration + e2e;
  const pct = (n) => (n / total) * 100;
  console.log(
    `test-pyramid: total=${total} (+${lintExecuted} batched-lint) ` +
      `unit=${unit} (${pct(unit).toFixed(1)}%) ` +
      `integration=${integration} (${pct(integration).toFixed(1)}%) ` +
      `e2e=${e2e} (${pct(e2e).toFixed(1)}%, ${e2eFiles}f${skipE2e ? ', --skip-e2e' : ''}) ` +
      `process=${processNonLint} (${pct(processNonLint).toFixed(1)}%)`,
  );
  console.log(`wall-clock: fast=${fastWallMs}ms process=${processWallMs}ms e2e=${e2eWallMs}ms`);
  assert(pct(unit) >= 70, `unit share ${pct(unit).toFixed(1)}% < 70.0%`);
  assert(
    pct(integration) >= 20 && pct(integration) <= 35,
    `integration share ${pct(integration).toFixed(1)}% outside 20.0%..35.0%`,
  );
  assert(pct(e2e) <= 10, `e2e share ${pct(e2e).toFixed(1)}% > 10.0%`);
  assert.equal(e2eFiles, 3, `e2e file count ${e2eFiles} !== 3`);
  assert(pct(processNonLint) <= 10, `process non-lint share ${pct(processNonLint).toFixed(1)}% > 10.0%`);
  assert(processNonLint <= 25, `process non-lint count ${processNonLint} > 25`);
  if (strictTiming) {
    assert(fastWallMs <= 15_000, `Fast projects exceeded 15000 ms (${fastWallMs} ms)`);
    assert(processWallMs <= 90_000, `Process project exceeded 90000 ms (${processWallMs} ms)`);
  }
  console.log(`[6/6] Pyramid ratios & reports passed${strictTiming ? ' (strict timing)' : ''}`);
}

async function runAndValidateSuites(dir, files) {
  const startFast = performance.now();
  const [unitRun, integrationRun] = await runFastProjects(dir);
  const fastWallMs = Math.ceil(performance.now() - startFast);

  const startProcess = performance.now();
  const processRun = await runVitestProject('process', dir);
  const processWallMs = Math.ceil(performance.now() - startProcess);

  const startE2e = performance.now();
  const e2eRun = skipE2e ? null : await runVitestProject('e2e', dir);
  const e2eWallMs = skipE2e ? 0 : Math.ceil(performance.now() - startE2e);
  console.log(`[5/6] Test execution passed (0 fast subprocess violations${skipE2e ? ', --skip-e2e' : ''})`);

  const unitRep = validateJsonReport(unitRun.file, unitRun.started, files.unit);
  const integrationRep = validateJsonReport(integrationRun.file, integrationRun.started, files.integration);
  const processRep = validateJsonReport(processRun.file, processRun.started, files.process);
  const { lintExecuted, processUnit, processIntegration } = validateProcessReport(processRep);
  const e2eExecuted = e2eRun
    ? validateJsonReport(e2eRun.file, e2eRun.started, files.e2e).executed
    : files.e2e.reduce((sum, rel) => sum + countTestsInFile(path.join(root, rel), oxcParser), 0);

  verifyPyramidRatios({
    unit: unitRep.executed + processUnit,
    integration: integrationRep.executed + processIntegration,
    e2e: e2eExecuted,
    e2eFiles: files.e2e.length,
    lintExecuted,
    processUnit,
    processIntegration,
    fastWallMs,
    processWallMs,
    e2eWallMs,
  });
}

async function runFullPyramid() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nvault-pyramid-')));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  const stop = (signal) => {
    stopChildren();
    cleanup();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  const watchdog = setTimeout(() => {
    console.error('Test pyramid exceeded the five-minute hard timeout');
    stop('timeout');
  }, 300_000);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await runBuildGate();
    checkEsmBoundaries(root, oxcParser);
    const files = await checkPartition();
    await checkPermissionProbe();
    await runAndValidateSuites(dir, files);
  } finally {
    clearTimeout(watchdog);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    stopChildren();
    cleanup();
  }
}

async function main() {
  const rootArgIdx = process.argv.indexOf('--root');
  if (rootArgIdx !== -1 && process.argv[rootArgIdx + 1]) {
    const ok = runStaticRootCheck(path.resolve(process.argv[rootArgIdx + 1]), oxcParser);
    if (!ok) process.exitCode = 1;
    return;
  }
  await runFullPyramid();
}

try {
  await main();
} catch (error) {
  console.error('Test pyramid failed:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
