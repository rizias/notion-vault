const cliIsolationCases = [
  'prints help without update banner in CI mode',
  'isolates locked pages, redacts secret assets with exit code 4, and masks tree output',
  'never leaks credentials or private assets in search and redacted export CLI output',
  'rejects unknown flags on init and update with exit code 2',
  'rejects flag-like missing values on export --out -z with exit code 2',
];

const batchedLintCases = [
  'enforces native typescript/consistent-type-assertions with shadcn UI override',
  'rejects raw UI HTML tags in TSX, JSX, and markdown modules',
  'rejects height and size overrides on Button, SidebarMenuButton, Input, SelectTrigger, and TabsList',
  'enforces local/agent-read-boundary while allowing type-only config imports',
  'enforces local/no-logic-in-tests across control-flow probes',
  'enforces vitest focused/disabled rules and 50-line test-case cap',
  'enforces domain test filenames and bans root or wave names',
  'enforces markdown parsing boundary and acyclic layer DAG',
  'enforces max nesting depth (3) and function-length (80) thresholds',
  'enforces no-library-monkey-patch and no-unsafe-json-parse',
  'passes balanced test pyramid and rejects misplaced, hidden, or E2E-heavy suites',
  'allows token_v2, rejects malformed SemVer, and catches hidden prerelease migration files',
  'enforces UI quality rules for Badge, TableFrame, silent slices, and unbounded pages scans',
  'enforces no-node-child-process, no-cli-spawn, and no-subprocess-in-fast-tests',
  'normalizes file: URL diagnostic filenames emitted under JetBrains JediTerm',
];

const dpapiAndReleaseCases = [
  'enforces OS-native credential protection (Windows DPAPI round-trip and POSIX 0600 modes)',
  'serializes concurrent multi-process withFileLock writers and reclaims dead owner locks',
  'promotes Unreleased changelog section, stamps skill version, and stages both files in git',
];

export const processAllowlist = [
  {
    file: 'tests/integration/cli-agent-isolation.test.ts',
    category: 'cli',
    reason: 'Exercise the built CLI entry point and verify read-only secret isolation.',
    allowCliSpawn: true,
    batchedLint: false,
    expectedFixtures: 0,
    requiredCasesByPlatform: {
      win32: cliIsolationCases,
      linux: cliIsolationCases,
      darwin: cliIsolationCases,
    },
  },
  {
    file: 'tests/unit/lint-rules.test.ts',
    category: 'lint',
    reason: 'Validate all architecture, UI, test, and subprocess lint rules in an isolated temp workspace.',
    allowCliSpawn: false,
    batchedLint: true,
    expectedFixtures: 15,
    requiredCasesByPlatform: {
      win32: batchedLintCases,
      linux: batchedLintCases,
      darwin: batchedLintCases,
    },
  },
  {
    file: 'tests/integration/dpapi-and-release.test.ts',
    category: 'os-security',
    reason: 'Verify real OS credential protection, multi-process file lock contention, and release version hooks.',
    allowCliSpawn: false,
    batchedLint: false,
    expectedFixtures: 0,
    requiredCasesByPlatform: {
      win32: dpapiAndReleaseCases,
      linux: dpapiAndReleaseCases,
      darwin: dpapiAndReleaseCases,
    },
  },
];

export const processFiles = processAllowlist.map((entry) => entry.file);
export const cliSpawnAllowList = processAllowlist.filter((entry) => entry.allowCliSpawn).map((entry) => entry.file);
export const processHelperFiles = [];
