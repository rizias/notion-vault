import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { z } from 'zod';
import { isDpapiEncrypted, protectSecret, unprotectSecret } from '../../src/config/dpapi.js';
import { initProfileFiles, loadConfig, saveServerAuth } from '../../src/config/loader.js';
import { makeTempHome } from '../helpers/seedFixtures.js';
import { cleanupTempDir, makeTempDir } from '../helpers/temp.js';

const LOCK_MODULE_URL = pathToFileURL(path.resolve('dist/config/lock.js')).href;
const CHANGELOG_SCRIPT = path.resolve('scripts/changelog-release.mjs');
const SKILL_VERSION_SCRIPT = path.resolve('scripts/skill-version.mjs');

const CounterStateSchema = z.object({
  count: z.number(),
  history: z.array(z.number()),
});

const verifyWindowsDpapiRoundTrip = (): boolean => {
  makeTempHome('nv-dpapi-win-');
  process.env.PSMODULEPATH = 'C:\\NonExistent\\Pwsh7\\Modules';
  const plain = 'v02:dpapi-roundtrip-secret-token-9876543210';
  const encrypted = protectSecret(plain);
  expect(isDpapiEncrypted(encrypted)).toBe(true);
  expect(encrypted).not.toContain('dpapi-roundtrip-secret-token');
  expect(unprotectSecret(encrypted)).toBe(plain);
  initProfileFiles('default');
  const cfg = loadConfig();
  saveServerAuth(cfg, { serverName: 'main', kind: 'session', creds: { tokenV2: plain } });
  const diskRaw = fs.readFileSync(cfg.paths.credentialsFile, 'utf8');
  expect(diskRaw).toContain('dpapi:');
  expect(diskRaw).not.toContain(plain);
  expect(loadConfig().rawCredentials.main?.tokenV2).toBe(plain);
  return true;
};

const verifyPosixCredentialModesAndDpapiGuard = (): boolean => {
  makeTempHome('nv-dpapi-posix-');
  const plain = 'v02:posix-plaintext-secret-token-9876543210';
  expect(protectSecret(plain)).toBe(plain);
  expect(() => unprotectSecret('dpapi:synthetic-dpapi-blob')).toThrow(/Windows DPAPI/i);
  initProfileFiles('default');
  const cfg = loadConfig();
  saveServerAuth(cfg, { serverName: 'main', kind: 'session', creds: { tokenV2: plain } });
  expect(fs.statSync(cfg.paths.credentialsFile).mode & 0o777).toBe(0o600);
  expect(fs.statSync(cfg.paths.profileFile).mode & 0o777).toBe(0o600);
  expect(loadConfig().rawCredentials.main?.tokenV2).toBe(plain);
  return true;
};

const spawnNodeWorker = (scriptPath: string, args: string[]): Promise<number> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', reject);
    child.once('close', (code) => {
      const outcomes = new Map<boolean, () => void>([
        [true, () => resolve(0)],
        [false, () => reject(new Error(`Worker exited with ${String(code)}: ${stderr}`))],
      ]);
      (outcomes.get(code === 0) ?? (() => reject(new Error(stderr))))();
    });
  });

const buildLockContentionScript = (): string =>
  [
    `import fs from 'node:fs';`,
    `import { withFileLock, writeFileAtomic } from ${JSON.stringify(LOCK_MODULE_URL)};`,
    `const [counterFile, lockFile, iterationsRaw] = process.argv.slice(2);`,
    `const iterations = Number(iterationsRaw);`,
    `const pause = new Int32Array(new SharedArrayBuffer(4));`,
    `for (let i = 0; i < iterations; i += 1) {`,
    `  withFileLock(lockFile, { timeoutMs: 15000, pollMs: 10 }, () => {`,
    `    const state = JSON.parse(fs.readFileSync(counterFile, 'utf8'));`,
    `    Atomics.wait(pause, 0, 0, 4);`,
    `    const next = state.count + 1;`,
    `    writeFileAtomic(counterFile, JSON.stringify({ count: next, history: [...state.history, next] }));`,
    `  });`,
    `}`,
  ].join('\n');

const runGit = (cwd: string, args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });

const runReleaseHook = (scriptPath: string, cwd: string) => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'npm_package_version'),
  );
  return spawnSync(process.execPath, [scriptPath], { cwd, env, encoding: 'utf8', windowsHide: true });
};

describe('OS credential protection, multi-process lock contention, and release hooks', () => {
  it('enforces OS-native credential protection (Windows DPAPI round-trip and POSIX 0600 modes)', () => {
    const osCredentialChecks = new Map<string, () => boolean>([
      ['win32', verifyWindowsDpapiRoundTrip],
      ['linux', verifyPosixCredentialModesAndDpapiGuard],
      ['darwin', verifyPosixCredentialModesAndDpapiGuard],
    ]);
    const verified = (osCredentialChecks.get(process.platform) ?? verifyPosixCredentialModesAndDpapiGuard)();
    expect(verified).toBe(true);
  });

  it('serializes concurrent multi-process withFileLock writers and reclaims dead owner locks', async () => {
    const dir = makeTempDir('nv-lock-mp-');
    onTestFinished(() => cleanupTempDir(dir));
    const counterFile = path.join(dir, 'counter.json');
    const lockFile = `${counterFile}.lock`;
    const workerScript = path.join(dir, 'worker.mjs');
    fs.writeFileSync(counterFile, JSON.stringify({ count: 0, history: [] }), 'utf8');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999_999_991, token: 'dead-owner', at: 1000 }), 'utf8');
    fs.writeFileSync(workerScript, buildLockContentionScript(), 'utf8');

    const codes = await Promise.all(
      Array.from({ length: 4 }, () => spawnNodeWorker(workerScript, [counterFile, lockFile, '5'])),
    );
    expect(codes).toEqual([0, 0, 0, 0]);
    expect(fs.existsSync(lockFile)).toBe(false);
    const raw: unknown = JSON.parse(fs.readFileSync(counterFile, 'utf8'));
    const finalState = CounterStateSchema.parse(raw);
    expect(finalState.count).toBe(20);
    expect(finalState.history).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('promotes Unreleased changelog section, stamps skill version, and stages both files in git', () => {
    const repo = makeTempDir('nv-release-hooks-');
    const emptyDir = makeTempDir('nv-release-missing-');
    onTestFinished(() => {
      cleanupTempDir(repo);
      cleanupTempDir(emptyDir);
    });
    expect(runGit(repo, ['init']).status).toBe(0);
    expect(runGit(repo, ['config', 'user.email', 'release@example.test']).status).toBe(0);
    expect(runGit(repo, ['config', 'user.name', 'Release Test']).status).toBe(0);

    fs.mkdirSync(path.join(repo, 'skills', 'notion-vault'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: '@rizias/notion-vault', version: '0.2.0' }),
    );
    fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n- Added vault sync.\n');
    fs.writeFileSync(
      path.join(repo, 'skills', 'notion-vault', 'SKILL.md'),
      '---\nname: notion-vault\nnotion-vault-skill-version: 0.1.0\n---\nSkill guide.\n',
    );

    const chgRes = runReleaseHook(CHANGELOG_SCRIPT, repo);
    const sklRes = runReleaseHook(SKILL_VERSION_SCRIPT, repo);
    expect(chgRes.status).toBe(0);
    expect(sklRes.status).toBe(0);
    expect(fs.readFileSync(path.join(repo, 'CHANGELOG.md'), 'utf8')).toMatch(
      /## \[Unreleased\]\s+## \[0\.2\.0\] — \d{4}-\d{2}-\d{2}/,
    );
    expect(fs.readFileSync(path.join(repo, 'skills', 'notion-vault', 'SKILL.md'), 'utf8')).toContain(
      'notion-vault-skill-version: 0.2.0',
    );
    const staged = runGit(repo, ['diff', '--cached', '--name-only']).stdout.trim().split(/\r?\n/).sort();
    expect(staged).toEqual(['CHANGELOG.md', 'skills/notion-vault/SKILL.md']);

    fs.writeFileSync(path.join(emptyDir, 'package.json'), JSON.stringify({ version: '0.2.0' }));
    expect(runReleaseHook(CHANGELOG_SCRIPT, emptyDir).status).toBe(1);
  });
});
