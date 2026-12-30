# AGENTS.md

Notion Vault (`@rizias/notion-vault`) is a local-first Notion mirror with one `vault.sqlite` database per project,
read-only `AgentReadView` secret isolation for AI agents, disjoint `assets-public/` and `assets-private/` folders,
classified phrase hiding, a fast CLI (`notion-vault` / `nvault`), and a localhost web reader/editor (`nvault ui`). On
Notion it performs only read operations via the `session` or `official-api` driver; locally it stores state under
`~/.notion-vault/`.

## Commands

- Install dependencies: `npm ci`
- Enable git hooks: `npx lefthook install`
- Full verification (format, lint, typecheck, build, dead code, tests): `npm run check`
- Build only: `npm run build`
- Tests only: `npm test`
- End-to-end UI/sync/scale/privacy verification (runs in CI): `npm run verify:all`
- Validate specs: `openspec validate --all`
- Update OpenSpec tooling: `openspec update`

## Specification as Source of Truth

User-visible requirements live in `openspec/specs/`, one directory per capability. Code must match the specification.
Any behavior change starts as a proposal in `openspec/changes/` before code is edited; after archiving a change,
remove its directory under `openspec/changes/` in the same commit.

## Code Rules

- No comments in `.ts`, `.js`, or `.mjs` source files (shebangs, tool directives, and explicit `owner:` marks only).
- Line width limit is 120 characters, enforced by Prettier and Oxlint `@stylistic/max-len`.
- Type-aware linting runs via `oxlint-tsgolint` (`typeAware: true`, `plugins: ["typescript", "import", "oxc"]`, `categories: { correctness: "error" }`).
- Maximum cyclomatic complexity is 15 per function (`complexity: ["error", 15]`).
- In `src/**`: `max-lines: 500`, `max-lines-per-function: 80`, `max-depth: 3` (shadcn UI primitives under `src/ui/web/components/ui/**` exempt from length/depth/complexity/assertion rules).
- Native `typescript/consistent-type-assertions: ["error", { "assertionStyle": "never" }]` forbids blind type assertions outside `src/ui/web/components/ui/**`.
- In `tests/**`: zero control flow (`local/no-logic-in-tests`), max 50 non-blank lines per `it()` (`local/max-test-case-lines`), domain filenames (`local/domain-test-filenames`), and `vitest/no-focused-tests`, `vitest/no-disabled-tests`, `vitest/warn-todo`.
- Zero unused code or exports (`knip` runs inside `npm run check`).
- Client HTML, CSS, and JavaScript live as standalone files under `src/ui/web/`, not inside TypeScript template strings.
- Test pyramid enforced by `npm run check:pyramid` (`unit/` >= 60%, `integration/` 20–35%, `e2e/` <= 10% and <= 4 files, `misplaced = 0`); current suite targets `unit >= 70%` and exactly 3 thin E2E files.
- Any test that spawns a CLI or child process must be listed in `processTests` in `vitest.config.ts`.
- Pre-commit runs formatting, Oxlint (`--deny-warnings`), and `gitleaks` via `scripts/gitleaks-if-present.mjs`.
- Pre-push runs `npm run check`. Never bypass hooks with `--no-verify`.
- Use `node_modules` types and APIs directly; never layer custom patches over third-party libraries.

### UI & Architecture Enforcement Table

| Rule                                                                      | Automated Enforcement                                                                                    |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| No comments in `.ts`, `.js`, `.mjs` (except directives)                   | `local/no-comments` in `eslint.config.mjs` / `.oxlintrc.json`                                            |
| No raw `<button>/<input>/<select>/<textarea>/<dialog>` in UI              | `local/no-raw-ui-html` (`.tsx`/`.jsx`, names `@web/components/ui/*`)                                     |
| No raw `<button>/<svg>/<input>/<select>/<textarea>/<dialog>` in md        | `local/no-raw-ui-html` (`src/ui/markdown*`, mounts in `PageContentWidgets`)                              |
| No `h-*`/`size-*` overrides on `<Button>` or `<SidebarMenuButton>`        | `local/no-button-size-override` (strings, `cn({})`, arrays, templates)                                   |
| Document typography matches Tailwind standard                             | `@tailwindcss/typography` (`prose` + `not-prose` + `@layer utilities`)                                   |
| Validated API payloads & discriminated unions (no blind `as`)             | Zod schemas in `src/ui/web/api/schemas.ts` + native `typescript/consistent-type-assertions`              |
| No direct `VaultStore` / `node:sqlite` in agent CLI read modules          | `local/agent-read-boundary` in `eslint.config.mjs` (must use `AgentReadView`)                            |
| Single DB-backed asset secrecy evaluator (`isAssetEffectivelySecretDb`)   | `isAssetEffectivelySecret` unexported (TS error) + `tests/unit/secret-policy.test.ts`                    |
| Fail-closed secrecy metadata & HTTP secrecy routes                        | Strict Zod parsers (`rowParsers.ts`, route schemas) + `tests/unit/secret-policy.test.ts`                 |
| Render <-> Redact parity for secret markers & destinations                | Single-source helpers in `src/markdown/parser.ts` + `tests/unit/secret-render-parity.test.ts`            |
| No library monkey-patching (`tokenize`/`push`/`pushPending`/`.prototype`) | `local/no-library-monkey-patch` in `.oxlintrc.json` (zero overrides) + `tests/unit/lint-rules.test.ts`   |
| Single AST source for visible offsets & link spans                        | `mdast-util-from-markdown` + `mdast-util-gfm` + `micromark-extension-gfm` (`visibleRules.ts`)            |
| No untyped `JSON.parse()` binding (must be `unknown` + Zod)               | `local/no-unsafe-json-parse` in `.oxlintrc.json` (zero overrides in `src/`)                              |
| No hand-rolled pills/chips outside `<Badge>`                              | `local/no-handrolled-badge` (`scripts/lint-rules/uiQualityRules.mjs`, names `badge.tsx`)                 |
| Every `<Table>` wrapped in `<TableFrame>`                                 | `local/require-table-frame` (`scripts/lint-rules/uiQualityRules.mjs`, names `table.tsx`)                 |
| No silent `.slice(0, N).map()` truncation in UI features & route handlers | `local/no-silent-ui-slice` (`src/ui/web/features/**` + `src/ui/*Routes.ts`, requires paging/toggle)      |
| No unbounded `SELECT ... FROM pages` in `src/ui/` routes                  | `local/no-unbounded-pages-scan` (`scripts/lint-rules/uiQualityRules.mjs`, names `listExistingPageIds`)   |
| No bare `fetch()` or `?? fetch` in asset/media download modules           | `local/no-raw-asset-fetch` + required `fetchImpl` on `downloadAndStageAsset`/`downloadAndCachePageMedia` |
| Persisted DB row content/discussion flags & lossless shared-scope queues  | `database_row_flags` (`dbSchema.ts`) + `tests/unit/smart-db-sync.test.ts` + `sync-engine.test.ts`        |
| Batched DB card hydration with safe comments & phase-accurate ETA         | `SessionDriver.fetchPages` (`pageBatch.ts`) + `tests/integration/drivers.test.ts`                        |
| Unified page/DB-card counts, clickable KPIs & top-view history parity     | `src/ui/syncOverview.ts` + `appRoute.ts` + `sync-overview.test.ts` + `app-route.test.ts` + E2E           |
| Uniform button heights, prose styles, and Diff/History flows              | 3 thin headless Chromium E2E files (`tests/e2e/*.e2e.test.ts`) + batched `tests/unit/lint-rules.test.ts` |
| End-to-end UI geometry, 5,000-page scale, sync, boards, and privacy       | `npm run verify:all` (`verify-harness.mjs run-all`, 9 isolated scenarios, automated in CI `verify` job)  |
| Exact Notion DB views & unsupported view guard (zero fake 4-tab fallback) | `DatabaseEmbed.tsx` + `isSupportedDbViewType` + `tests/e2e/workspace-and-profiles.e2e.test.ts`           |
| Block-anchored comments inside `[data-block-id]` via `PageContentWidgets` | `commentAnchoring.ts` + `PageContentWidgets.tsx` + `tests/e2e/reader-and-secrets.e2e.test.ts`            |
| DB row/card comment badges with AI redaction & stretchable table controls | `RowCommentBadge.tsx` + `DatabaseTable.tsx` + `tests/e2e/workspace-and-profiles.e2e.test.ts`             |
| Live real-vault + live Notion API/Web read-only parity audit              | `npm run audit:live` (`scripts/audit-live-notion.mjs`, reports & screenshots strictly in `os.tmpdir()`)  |
| Unified non-TTY npm & local-build update status (24h, CI-safe)            | `src/config/updateNotifier.ts` + `tests/unit/update-notifier-service.test.ts` + `http-api.test.ts`       |
| Localized EN/RU update banners, idle polling & offline-safe E2E           | `useUpdateStatus.ts` + `Sidebar.tsx` + `tests/e2e/editor-diff-and-offline.e2e.test.ts`                   |

## Working Rules

- Keep agent read paths strictly isolated to `AgentReadView` (`{ readOnly: true }`) and `assets-public/`. Never read
  `credentials.json`, `VaultStore`, or `assets-private/` from agent-facing CLI read commands (`tree`, `search`, `get`,
  `db`, `asset`, `diff`, `export --redacted`).
- Never silently write a custom component, parser, scanner, algorithm, or workaround when standard libraries exist
  (even if a task note mentions avoiding a new dependency). Stop first, warn the owner, propose ready-made libraries
  with honest trade-offs, and wait for explicit approval before coding.
- Keep `CHANGELOG.md` ultra-concise under `## [Unreleased]`: one short plain-language phrase (`<= 100` chars) per
  user-visible change without internal filenames, flags, or library lists (`<= 10` bullets per release; before the
  first release, 3–5 summary bullets and `<= 20` lines total for `v0.1.0` release notes without duplicating `README.md`).
- Keep commit messages single-line without assistant attribution.
- Operational watchdog: set `NotificationTimeoutSeconds` on long commands and a `schedule` watchdog on subagents / `dlg run`; never pipe multi-line scripts via `@'...'@ | node -` in Windows PowerShell 5.1.
- Do not publish packages, push tags, or create releases unless explicitly asked by the owner.

## Release Process

GitHub Actions -> workflow "Release" -> select `patch`, `minor`, or `major`. The workflow runs `npm run check`,
bumps `package.json`, moves `## [Unreleased]` in `CHANGELOG.md` into the dated version section, updates
`notion-vault-skill-version` in `skills/notion-vault/SKILL.md`, pushes the commit and tag, publishes to npm via OIDC
trusted publishing, and creates the GitHub Release entry.

One-time npmjs.com setup: package settings -> Trusted Publisher -> GitHub Actions, owner `rizias`, repository
`notion-vault`, workflow `release.yml`.

## Repository Data Safety

Never commit real tokens, `token_v2` cookies, internal URLs, corporate names, private emails, account IDs, or personal
filesystem paths in code, tests, fixtures, skills, or documentation. Use synthetic placeholders in all fixtures.
