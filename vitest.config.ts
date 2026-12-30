import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';
import { processFiles } from './tests/process-allowlist.mjs';

const e2eTests = ['tests/e2e/**/*.e2e.test.ts'];
const parallelProjects = process.env.NOTION_VAULT_REQUIRE_PERMISSION === '1';
const processors = availableParallelism();
const integrationWorkers = Math.ceil(processors * 0.5);
const unitWorkers = Math.max(1, processors - integrationWorkers);
const execArgv = process.execArgv.filter((arg) => arg === '--permission' || arg.startsWith('--allow-'));

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          maxWorkers: parallelProjects ? unitWorkers : undefined,
          pool: 'threads',
          execArgv,
          isolate: true,
          include: ['tests/unit/**/*.test.ts'],
          exclude: [...processFiles, '**/node_modules/**', '**/.git/**'],
          environment: 'node',
          setupFiles: ['./tests/setup.ts'],
          env: {
            NOTION_VAULT_TEST_PROJECT: 'unit',
            NOTION_VAULT_FORBID_SUBPROCESS: '1',
            NOTION_VAULT_DISABLE_DPAPI: '1',
          },
        },
      },
      {
        test: {
          name: 'integration',
          maxWorkers: parallelProjects ? integrationWorkers : undefined,
          pool: 'threads',
          execArgv,
          isolate: true,
          include: ['tests/integration/**/*.test.ts'],
          exclude: [...processFiles, '**/node_modules/**', '**/.git/**'],
          environment: 'node',
          setupFiles: ['./tests/setup.ts'],
          env: {
            NOTION_VAULT_TEST_PROJECT: 'integration',
            NOTION_VAULT_FORBID_SUBPROCESS: '1',
            NOTION_VAULT_DISABLE_DPAPI: '1',
          },
        },
      },
      {
        test: {
          name: 'process',
          pool: 'forks',
          include: processFiles,
          fileParallelism: false,
          testTimeout: 60_000,
          environment: 'node',
          setupFiles: ['./tests/setup.ts'],
          env: {
            NOTION_VAULT_TEST_PROJECT: 'process',
          },
        },
      },
      {
        test: {
          name: 'e2e',
          pool: 'forks',
          include: e2eTests,
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 30_000,
          environment: 'node',
          setupFiles: ['./tests/setup.ts'],
          env: {
            NOTION_VAULT_TEST_PROJECT: 'e2e',
            NOTION_VAULT_DISABLE_DPAPI: '1',
          },
        },
      },
    ],
  },
});
