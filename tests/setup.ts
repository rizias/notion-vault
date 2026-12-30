import assert from 'node:assert/strict';
import { afterAll, afterEach, beforeEach } from 'vitest';
import { cleanupTempDirs, makeTempDir } from './helpers/temp.js';

const noop = (): void => undefined;
const initialEnv: NodeJS.ProcessEnv = { ...process.env };

const permissionChecks = new Map<string, () => void>([
  [
    '1',
    () => {
      assert.equal(process.permission?.has('child'), false, 'test worker must run with subprocess permissions denied');
    },
  ],
]);

(permissionChecks.get(process.env.NOTION_VAULT_REQUIRE_PERMISSION ?? '') ?? noop)();

process.env.NOTION_VAULT_HOME ??= makeTempDir('nvault-home-');

process.once('exit', () => {
  cleanupTempDirs();
});

function restoreEnv(snapshot: NodeJS.ProcessEnv): void {
  Object.keys(process.env)
    .filter((name) => !Object.hasOwn(snapshot, name))
    .forEach((name) => {
      delete process.env[name];
    });
  Object.entries(snapshot).forEach(([name, value]) => {
    const setters = new Map<boolean, () => void>([
      [
        true,
        () => {
          process.env[name] = value;
        },
      ],
    ]);
    (setters.get(value !== undefined) ?? noop)();
  });
}

let testEnvSnapshot: NodeJS.ProcessEnv = { ...process.env };

beforeEach(() => {
  testEnvSnapshot = { ...process.env };
});

afterEach(() => {
  restoreEnv(testEnvSnapshot);
});

afterAll(() => {
  restoreEnv(initialEnv);
  cleanupTempDirs();
});
