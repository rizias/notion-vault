# CLI and Web UI Specification

## Purpose

Notion Vault delivers a fast agent-friendly CLI and a lightweight localhost web reader/editor in English (`en`) and
Russian (`ru`).

## Requirements

### Requirement: Full CLI command surface and exit codes

The binary (`notion-vault` and `nvault`) SHALL expose `init`, `update`, `config`, `auth`, `scope`, `sync`, `tree`,
`search`, `get`, `db`, `asset`, `diff`, `export`, `ui`, `open`, and `shortcut` with `--json` and `--lang en|ru`, and
SHALL handle `EPIPE` on `process.stdout` by exiting cleanly with code `0` when a downstream pipe closes early. Unknown
flags (including typos such as `--redact`), missing or empty flag values, invalid `--mode` or `--depth` values, unknown
`config` or `shortcut` subcommands, missing `<notion-url-or-id>` on `open`, and invalid profile names SHALL fail with
exit code `2` and an error on stderr. `nvault tree [--root <url-or-id>] [--depth <n>] [--json]` SHALL optionally cap
returned hierarchy depth to `<n>` levels (`>= 1`), and `nvault get <url-or-id> --json` SHALL include `parentId`.
`nvault open <notion-url-or-id> [--no-browser] [--json]` SHALL resolve a Notion URL or UUID offline across the
active/bound profile and other local company profiles (exiting `3` when absent from all local vaults), resolve
CLI-printed page titles through `AgentReadView` (masking locked pages as `[SECRET PAGE]`), build `notionUrl` from the
matched page's stored `origin`, verify profile switching via `/api/health` when targeting a running local UI server, and
open the local Web UI directly to `/page/<id>` (preserving `?v=<viewId>` and `#block-<blockId>`). `nvault db show
--filter` and `--sort` SHALL resolve column names by both internal key and schema display name. Exit codes SHALL be: `0`
ok, `1` runtime/network error, `2` usage/config error, `3` not found, `4` secret redacted/locked item (`asset`, `diff`,
or locked `--clean` HTML export).

#### Scenario: Tree excludes database rows

- WHEN `nvault tree [--depth <n>] --json` runs
- THEN database rows are excluded from the page hierarchy and when `--depth <n>` is set, nested children deeper than
  `<n>` levels are omitted

#### Scenario: CLI open resolves Notion URL offline across local profiles with AgentReadView title masking

- WHEN `nvault open https://www.notion.so/acme/Roadmap-00000000000040008000000000001010?v=00000000000040008000000000002022#00000000000040008000000000003001 --no-browser --json` runs
- THEN it resolves the page offline without contacting Notion, masks restricted titles via `AgentReadView`, uses the
  page's stored `origin` for `notionUrl`, and prints `{ id, title, profile, localUrl, notionUrl, viewId, blockId, opened }`
  with exit code `0`

### Requirement: Localhost Notion-inspired web UI

The `ui` command SHALL serve a local HTTP server bound to `127.0.0.1:<port>` (with optional `--app` launch) serving a
bundled React + Vite + Tailwind CSS web UI built from standard component libraries (`Radix UI / shadcn/ui`,
`lucide-react`, `cmdk`, `sonner`, `@tanstack/react-table`, `react-day-picker`, `react-resizable-panels`,
`CodeMirror 6` + `@codemirror/merge`, `i18next`) providing a resizable sidebar and page tree, Favorites/Recent/Edited
& Diverged/Errors/Library/Sync Map views (including separate regular page and database card counts plus auto-sync
interval display), in-app Back/Forward navigation, clear filter reset headers, `Ctrl+K` `cmdk` search with `Match case`
toggle (resolving synced Notion URLs offline across profiles and offering 1-click concurrent on-demand download-and-open
via `POST /api/pages/:id/sync` when a pasted Notion URL or UUID is not synced locally yet), breadcrumbs with page icons,
dynamic inline `[[TOC]]` and sidebar TOC, backlinks, metadata strip formatted in the user's local timezone
(`Intl.DateTimeFormat`) above a divider with deduplicated single page title and icon below without overlapping covers,
Notion-tight `7px` horizontal divider (`<hr>`) and quote margins, database Table/Board/List/Calendar/Gallery views, `highlight.js` code highlighting with line
wrapping enabled by default and a wrap toggle, Mermaid diagram code blocks with Lezer syntax highlighting, interactive
`Code` / `Code + Diagram` / `Diagram` view switching honoring Notion's saved mode (defaulting to `Code + Diagram` when
unset), dark/light theme sync, and toggle-safe lazy rendering, `katex` math rendering, multi-column layouts, embeds,
click-to-reveal
secrets, Reader text-selection popover to hide arbitrary classified phrases from AI (page or global scope, highlighted
for human viewing with one-click unhide and Undo), inline file/image cards with download and Hide-from-AI controls, lazy
`.thumb.webp` thumbnails (`> 150 KB` or `> 1200 px`), targeted `viewed_at` updates, split CodeMirror 6 Markdown editor
with live preview, `@codemirror/merge` 3-way diff and revision history dialogs, auto-detector review banner with
global/bulk/Undo (`sonner`) controls and a persistent decisions panel, lock controls, exclude/include branch controls,
manual single-page/branch refresh (`force: true` refreshes even excluded pages while automatic scope sync skips them),
dual links, clickable GitHub repository attribution (`https://github.com/rizias/notion-vault` via `/api/open-external`
with adjacent live `v<version>` badge in the sidebar footer, onboarding action bar, and Settings footer), uniform single-line scope rows with pre-sync
`Hide from AI` support (`POST /api/pages/:id/secret-lock`), unified update status reporting (`updateStatus`
discriminated union: `none`, `npm-release` with `currentVersion`, `latestVersion`, and `updateCommand: "nvault update"`,
or `local-build-newer`, with lightweight `GET /api/state?updates=1` polling for idle browser tabs), thin cross-platform
scrollbars, and EN/RU switching with server-injected `<html lang="${activeLang}" translate="no" class="notranslate">`,
`<meta name="google" content="notranslate">`, and hardened browser-app launch flags.

#### Scenario: Live language switching

- WHEN the user switches the UI language between `en` and `ru`
- THEN `PUT /api/settings/language` initializes `profile.json` if missing, reloads config, backend error codes and UI
  labels render in the selected language, and the active page `/api/pages/:id` is re-fetched immediately

#### Scenario: Unicode case-insensitive search with opt-in case sensitivity

- WHEN the user searches via `Ctrl+K` or `GET /api/search?q=...`
- THEN matching is Unicode/Cyrillic case-insensitive by default and treats `%` and `_` as literal characters; when
  `Match case` (`caseSensitive=1`) is enabled, matching requires exact character casing for ASCII and Cyrillic

#### Scenario: Sync Map and live progress

- WHEN the user opens the Sync Map view and starts synchronization
- THEN `/api/sync/map` and `/api/sync/status` report live completed/remaining/skipped/diverged/error/inaccessible counts,
  separate regular page and database card (`dbRowPages`) counts, `assetErrors`, and branch exclusion controls

#### Scenario: 1-click browser sign-in and root section discovery

- WHEN the user opens Settings or the onboarding screen and clicks browser sign-in or section discovery
- THEN the onboarding and pre-sync screen surfaces the default AI secret-hiding rules (`hideSecretsValueOnly` and
  `hideSecretTextAssets` enabled by default), `/api/auth/browser-login` launches an isolated Chromium window to capture
  and verify `token_v2`, `/api/auth` reloads live config and verifies credentials, `/api/scopes/discover` lists Notion
  root pages, `/api/scopes/batch` adds selected scopes without duplicating `rootPageId`, and `PATCH /api/scopes/:id`
  switches database depth (`all`, `smart`, `recent_days`, `table_only`) in place

#### Scenario: Signed-in startup skips onboarding

- WHEN an already authenticated user opens `/` and synced pages exist
- THEN the UI opens the last visited valid page or the Library view without flashing the sign-in onboarding screen

#### Scenario: Live sidebar sync controls and concurrent page refresh

- WHEN a scope synchronization is running in the background
- THEN the sidebar shows live progress, elapsed time, clickable current page link, and a Stop button wired to
  `POST /api/sync/cancel`, single-page `POST /api/pages/:id/sync` runs concurrently without HTTP 409 conflict, and Sync
  Map explains auto-sync scope, DB-card totals, localized run modes, and `↗ Notion` actions for inaccessible pages

#### Scenario: Live multi-profile switching, inline profile renaming, and section AI lock

- WHEN the user creates, switches, edits the description of, or renames a profile (such as `default` -> `company-a`,
  including an implicit first-run `default` profile) from the `ProfileSwitcher` edit dialog (`POST /api/profiles/rename`
  and `POST /api/profiles/description`) or clicks the No-AI control on a section
- THEN clicking a profile's edit button opens the edit dialog without switching the active company,
  `ProfileRuntimeRegistry` isolates `VaultStore`, `SyncCoordinator`, `SyncProgressTracker`, and `SecretUndoStore` per
  profile, refuses renaming a profile that is actively syncing with HTTP `409`, closes and evicts only the renamed
  profile's open `VaultStore` SQLite handle before atomic directory rename (restoring the live runtime on error),
  `GET /api/profiles` exposes profile `description`, `pageCount`, `configured`, and `syncing` status while
  `GET /api/state` and `GET /api/sync/status` expose `backgroundSyncs`, `POST /api/sync/cancel` supports targeting a
  background profile, and locking a section hides the entire branch and its descendants from AI agents

#### Scenario: Notion-faithful emphasis, toggles, and page links

- WHEN a page contains emphasis with trailing spaces, punctuation adjacent to `**`, fused italic-bold delimiters, globs
  (`file_*.log`, `dir/*.ts`), arithmetic (`2*3`), URLs or `{{secret:...}}` containing `*`, colored or italic toggle
  summaries, to-do checkboxes, sequential numbered lists with 3-space nested indent, rich-token TOC headings, embedded
  databases, `h5`/`h6` headings, or bulleted page-link lists
- THEN emphasis renders cleanly without raw `**`/`*` markers while preserving globs/arithmetic/URLs/secrets/thematic
  breaks, to-do items render Radix `<Checkbox>` slots without raw `<input>` elements, numbered lists preserve sequential
  numbering, TOC extracts text from color/underline/math tokens, block-mode rendering deduplicates `# Title`, embedded
  databases are isolated with `.not-prose`, and adjacent controls align at 32px height

#### Scenario: Web UI distinguishes npm release from newer local server build

- WHEN `GET /api/state` or `GET /api/state?updates=1` returns `updateStatus` with `kind: "npm-release"`
- THEN `#sidebar-update-banner` and a deduplicated toast display the exact `v<currentVersion> -> v<latestVersion>`
  upgrade and `nvault update` in EN or RU; WHEN `kind: "local-build-newer"`, they advise relaunching Notion Vault;
  WHEN `kind: "none"`, no banner is rendered and any prior update toast is dismissed

### Requirement: Graceful shutdown, service identity, and desktop launcher

The local UI server SHALL expose `GET /api/health` returning `{ ok: true, app: "notion-vault", version, pid, profile, serverStartedMs }`
and `POST /api/shutdown` on localhost to close databases and exit cleanly, and serve vector and raster application icons
(`favicon.svg`, `favicon.ico`, `apple-touch-icon.png`, `site.webmanifest`). The desktop launcher SHALL verify
`app === "notion-vault"` before stopping a stale Vault instance (refusing to shut down or terminate unrelated processes
occupying the port). The CLI SHALL provide `nvault shortcut [install|uninstall] [--target-dir <dir>] [--json]` to
install or remove native zero-console desktop launchers across Windows (`.lnk` + `notion-vault.ico`), macOS
(`Notion Vault.app` + `notion-vault.icns`), and Linux (`notion-vault.desktop` + `hicolor` icons). App launch (`ui --app`
and desktop shortcuts) SHALL discover native Chromium-based browsers across Windows, macOS, and Linux (omitting hidden
`--user-data-dir` paths for sandboxed Linux Snap/Flatpak binaries) and fall back to the OS default URL opener.

#### Scenario: Shutdown endpoint stops the server and launcher installs OS-native files

- WHEN `POST /api/shutdown` is sent to the running local UI server or `nvault shortcut install --json` runs
- THEN `/api/shutdown` responds HTTP 200 `{ "ok": true }` and triggers clean shutdown, and `shortcut install` creates
  the OS-native launcher and icons and prints the installed paths as JSON

### Requirement: Image alignment, sizing, and rich caption rendering

The Markdown renderer and localhost web UI SHALL parse `align` (`left` | `center` | `right`), positive `width` (clamped
to `max-width: 100%`), and `fullWidth=1` from `nvault-asset://<id>` image URLs, apply alignment classes and constrained
width to `<figure class="nv-media-card">`, render non-empty captions as formatted inline HTML inside `<figcaption>`
while keeping escaped plain text in `alt`, and omit `<figcaption>` when the caption is empty.

#### Scenario: Centered resized captioned image and uncaptioned image

- WHEN a page renders `nvault-asset://<id>?align=center&width=480` with a bold caption and an uncaptioned image
- THEN the first applies center alignment, constrained width, and formatted `<figcaption>`, and the second omits
  `<figcaption>`

### Requirement: Privacy and AI hub, AI preview toggle, unmasked human review, and revertible audit history

The local web UI SHALL expose a full-screen `"Privacy & AI"` section in the left sidebar with 5 tabs (`Pending`,
`People`, `Pages & Blocks`, `Tables & Files`, and `History` backed by `privacy_audit_log` with single-step revert),
trigger-matched `SelectContent` dropdown widths (`--radix-select-trigger-width`), and a page Topbar `"AI View"` toggle
backed by `GET /api/pages/:id?view=ai` rendering exact `AgentReadView` output (`findings: []`, `secretPhrases: []`)
alongside per-page person overrides (`show` / `hide` / `inherit`) and unresolved namesake banners.

`Pending` SHALL support search, status/type filters (`pending`, `confirmed`, `allowed`, `all`, `Namesakes without @`),
duplicate collapsing (enabled by default in the UI and computed before page-body hydration when `q` is empty), bulk
decisions (`POST /api/secret-findings/bulk`), selectable redaction boundaries with unmasked human review context,
pagination (`25`/`50`/`100`), and `↗` navigation preserving Back/Forward Privacy state. `People`
SHALL support `PERSON_NN` management, aliases, namesake warnings, and lazy paginated (`20` per page)
`GET /api/privacy/people/:id/pages` role-filtered (`all`/`text`/`email`/`table`/`author`) mention lists backed by a
write-invalidated (`pragma_data_version` + `total_changes()`) SQLite mention cache, while capping inline
`GET /api/privacy/people` previews at `20` items. `PendingFindingsBanner` and `ReviewedFindingsBar` SHALL display
unmasked line context with locate-in-page block flash and 1-click Reset, and `PrivacyHistoryTab` SHALL render localized
revertible audit entries.

#### Scenario: Hiding a person, reviewing findings, toggling AI view, and reverting from History

- WHEN the user hides a person chip or confirms a finding, jumps from Privacy hub to the page, toggles `"AI View"`,
  returns Back, and clicks Revert in Privacy History
- THEN `"AI View"` renders exact `AgentReadView` redactions (`PERSON_NN` and secret placeholders), Back restores the
  exact Privacy hub tab/filter/page, and History Revert restores the prior state

### Requirement: High-contrast syntax highlighting, Notion sidebar groups, live sync metrics, and persistent layout

Web assets SHALL bundle `atom-one-light.min.css` and `atom-one-dark.min.css`, preserve multi-word Notion code labels
(`Plain Text`, `C++`, `C#`, `Objective C`, `Visual Basic`), and fall back to `properties` grammar on `.properties`
snippets tagged `Java`. `PageTree` SHALL display only Notion sidebar groups (`Favorites` with show-all toggle above `8`
items, `Shared` ordered by `workspaceNav.sharedRootIds`, and `Private`), omitting childless `inaccessible` stubs from
the default `all` view and showing a `LibraryView` (`Shared`) synced-root count hint. `LiveSyncBox` and `SyncMapView`
SHALL display remaining items, `synced` vs `skipped`, throughput (`items/min`), ETA, phase (`pages` vs `db_rows`),
`nextAutoSyncAt`, and `updateStatus`. Browser storage and desktop launchers SHALL persist window placement, sidebar
width, active view, last page/`?v=<viewId>` query, Privacy tab, and per-page scroll position.

#### Scenario: Properties highlight fallback, Notion sidebar groups, and live sync telemetry

- WHEN a page renders a `Java`-tagged `.properties` block while a multi-phase sync runs with `workspaceNav` configured
- THEN the block highlights with `properties` tokens, `PageTree` renders only `Favorites`/`Shared`/`Private`, and sync
  views report active phase, remaining count, rate, ETA, and next auto-sync time

### Requirement: HTML export CLI flags, HTTP endpoints, and Reader Save HTML dialog

The `nvault export` command SHALL accept `--format markdown|html` (defaulting to `markdown`), `--out <path>`,
`[--page <url-or-id>]`, `[--clean|--redacted]`, and `[--subpages]` while keeping existing `--out <dir> [--redacted]`
Markdown export backwards-compatible. When `--format html` is combined with `--clean` or `--redacted`, CLI execution
SHALL read strictly through `AgentReadView` (`{ readOnly: true }`) and `assets-public/`, exiting with code `3` when
`--page` is not found and code `4` (`EXIT_REDACTED`) when `--page` is secret-locked.

The localhost web UI server SHALL expose `GET /api/pages/:id/export-html?mode=original|clean` (streaming a single
self-contained `.html` download with `Content-Disposition: attachment`) and `POST /api/pages/:id/export-html` accepting
`{ mode: 'original' | 'clean', includeSubpages: boolean, outDir?: string }` (writing the offline HTML folder to
`outDir` or `<os.homedir()>/Downloads/notion-vault-html/<slug>-<timestamp>` when `includeSubpages` is `true` or
`outDir` is provided and returning `{ ok: true, outPath, pageCount, mode }`, or streaming a direct `.html` download
when `includeSubpages` is `false` without `outDir`). Locked root pages requested in `clean` mode SHALL return HTTP
`403`. The Reader Topbar SHALL include a `Save HTML` (`Сохранить HTML`) button opening `ExportHtmlDialog` with mode
selection (`original` vs `clean`), an `Include subpages with offline local links` checkbox, optional output directory
input, and a 1-click path copy readout after folder export.

#### Scenario: Browser downloads standalone clean HTML and exports offline subtree folder

- WHEN a user clicks `Save HTML` in the Reader Topbar or calls `GET` and `POST /api/pages/:id/export-html`
- THEN single-page export streams a `Content-Disposition: attachment` standalone `.html` file (or HTTP `403` for a
  locked root page in `clean` mode) and subtree export writes the linked offline HTML folder and returns
  `{ ok: true, outPath, pageCount, mode }`

### Requirement: Offline Notion URL resolution in Web UI search and deep links

`GET /api/search?q=...` SHALL detect pasted Notion URLs (`https://*.notion.so/*`, `https://*.notion.site/*`,
`notion://*`) and raw 32-hex/UUID identifiers, extract the target ID (`?p=<peekId>` or pathname UUID), optional database
view ID (`?v=<viewId>`), and optional block anchor (`#<32hex>` or `#block-<id>`), and resolve the target offline with
zero network calls against synced `pages`, virtual `database_rows` cards, `databases` host pages, and inactive local
company profiles in `listProfiles()` via read-only SQLite access. Selecting the top `matchedByUrl: true` hit in `Ctrl+K`
or opening `/?url=<encoded-notion-url>` SHALL switch to `profile` if needed, navigate to `/page/<id>?v=<viewId>`, and
update the active database view tab and `[data-block-id]` scroll/flash highlight even when navigating within the same
already-open page.

#### Scenario: Pasting a Notion URL in Ctrl+K or opening ?url= resolves offline across profiles and same-page targets

- WHEN a user pastes a `https://www.notion.so/...?v=<viewId>#<blockId>` URL belonging to the current page, active
  profile, or an inactive company profile into `Ctrl+K` or opens `/?url=<encoded-url>`
- THEN `/api/search` returns `matchedByUrl: true` with `profile`, `viewId`, and `blockId`, switches profiles if needed,
  selects `<viewId>`, and scrolls/flashes `<blockId>`

### Requirement: Unified sync counters, paginated diagnostics, clickable KPIs, and reader asset errors

`/api/state`, `/api/sync/status` (`?lite=1` remaining strictly in-memory `{ progress, backgroundSyncs }`), `/api/sync/map`,
and the Sidebar SHALL share a single coherent read snapshot (`src/ui/syncOverview.ts` backed by `getPageStatusCounts`,
`syncPageWindow`, `listAssetWindow`, and `getLastCompletedScopeRun`) where `synced`, `edited`, `diverged`,
`inaccessible`, `error`, and `deleted` count both regular pages and database row cards, while keeping `updateStatus`,
`GET /api/state?updates=1`, `GET /api/sync/assets`, `GET /api/sync/asset-errors`, `GET /api/sync/pages`, and
`POST /api/assets/retry?async=1` intact. `SyncMapView` SHALL render one tab-scoped, filtered, searchable,
server-paginated table (`All`, `Errors`, `Changed`, `Excluded`, `Files`) without a duplicate pinned diagnostics panel
or silent 50-item truncation, deduplicating persisted page failures against structured `RunIssue` records (bounded at
5,000 entries for the tracked run).

All inventory KPI cards (`Pages`, `DB cards`, `Synced`, `Diverged`, `Inaccessible`, `Files saved`, `Files pending`,
`File errors`) SHALL be clickable `<Button size="auto">` controls inside `<Card>` opening their matching filtered list,
and `Skipped` SHALL report live progress during `scope`/`branch` sync or the latest completed `scope` run in SQLite
when idle (jumping to and highlighting that run in collapsible `Recent runs`). The left sidebar top navigation SHALL
render `Library`, `Sync Map`, `Edited / Diverged` (opening `/sync-map?tab=changed`), `Errors` (opening
`/sync-map?tab=errors`), and `Privacy & AI` as mutually exclusive workspace items with at most one active item at a
time (zero when viewing a page), while `All / Favorites / Recent` SHALL live inside the `PAGES` tree section as a
local tree filter bar. Exclusion SHALL display independently
from sync status, inherited `stillExcluded` outcomes SHALL be surfaced, `currentPageExists` SHALL prevent labeling
existing DB cards as new, and `useSyncPolling` SHALL refresh both Sync Map and lightweight `/api/state` during
`db_rows` without weakening `shouldRefreshLiveTree`. In Reader, inline image/file slots and orphan attachments SHALL
display explicit `Error` (with sanitized `lastError`) or `Pending` status without auto-requesting thumbnails or
rendering broken download links, `/api/assets/:id` SHALL return sanitized errors on failure, and `?view=ai` SHALL mask
secret attachment metadata (`originalName`, `lastError`, `autoSecretReason`, `mime`, `sizeBytes`) and count/search
only masked projections.

#### Scenario: 51 file errors, pending files, and an inaccessible DB card are all discoverable in Sync Map and Reader

- WHEN a vault contains 51+ failed assets, pending assets, an inaccessible database row card, a completed `scope` run
  with `skipped > 0`, and 16 newer single-page runs
- THEN `/api/state`, `/api/sync/status`, `/api/sync/map`, and Sidebar badges report matching counts including DB cards,
  `skippedMetric` still reports the completed `scope` run, clicking each KPI opens its exact filtered paginated list
  across pages 1 and 2, excluded items retain their sync status badge, `Retry` handles inherited `stillExcluded`, and
  opening a page with `error`/`pending` attachments shows safe badges with zero thumbnail requests and AI-view masking

### Requirement: Full-screen navigation history stack and browser history parity

The web UI SHALL store Zod-validated typed `AppRoute` entries (`/library`, `/sync-map` with search, `/privacy`, and
`/page/:id` with search and hash) in `history.state.nvault` (`src/ui/web/features/state/appRoute.ts`), unify
`Alt+ArrowLeft`/`Alt+ArrowRight`, Topbar arrows, and browser Back/Forward through `history.go(delta)` with
session-bounded `canGoBack`/`canGoForward`, invalidate stale page fetches on every route change, preserve `DatabaseEmbed`
`?v=` state (including `?v=` removal), persist Privacy tab and sub-filters (`findings`, `people`) across reload,
propagate `aiView` across navigation, keep AI masking active when `Back` returns to a pre-AI Sync Map entry, disable
`Edit` and block `PageEditor` while viewing redacted AI preview, and preserve return-to-Privacy navigation. The HTTP
server SHALL serve `index.html` strictly for `/`, `/library`, `/sync-map`, `/privacy`, and single non-empty encoded
segment `/page/:id`, returning HTTP `404` for nested or malformed `/page/` paths.

#### Scenario: Top-level screens participate in Back, Forward, Alt+ArrowLeft/Right, and direct reload

- WHEN a user navigates `Page A -> Sync Map -> Page B -> Page A`, presses `Alt+ArrowLeft`, `Alt+ArrowRight`, or
  browser Back/Forward, reloads `/sync-map`, `/library`, `/privacy` (with active filters), or toggles AI preview
- THEN navigation visits the exact repeated stack positions, restores Sync Map query filters and Privacy filters on
  reload, keeps AI masking active on `Back` to Sync Map, keeps `Edit` disabled during AI preview, returns HTTP `404`
  on `/page/a/b`, and preserves return-to-Privacy navigation

### Requirement: Safe and responsive Sync Map diagnostics

AI search SHALL apply agent filename and title rules before matching, counting or returning results, without reading
page bodies. Stored attachment errors SHALL count once even when the current run also reports them.

#### Scenario: Search during retries

- WHEN typing in Sync Map
- THEN search waits about 150 ms after the last edit, Enter and clearing apply immediately and history restores the query

#### Scenario: Public filename contains a hidden phrase

- WHEN a public file containing a hidden phrase in its name fails to download
- THEN the AI file list, map and reader mask the phrase, searching it finds no match and the failure counts once

### Requirement: Preserve page actions across asynchronous navigation

The reader SHALL keep a draft until page navigation succeeds and refresh only the originating navigation entry,
profile, page and preview mode.

#### Scenario: Failed or superseded navigation

- WHEN a page fails to load or an earlier refresh completes after navigation
- THEN the draft survives the failure and the late refresh cannot change the active page or preview
