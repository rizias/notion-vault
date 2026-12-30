# Drivers and Scoped Sync Specification

## Purpose

Notion Vault synchronizes only explicitly configured scopes via read-only calls behind a unified driver interface.

## Requirements

### Requirement: Dual read-only drivers

The tool SHALL support `session` (read-only `/api/v3/` allowlist) and `official-api` (`/v1/` integration token) behind
one `NotionDriver` interface. Non-read-only `/api/v3/` endpoints MUST be rejected before any network request.

#### Scenario: Write endpoint blocked in session driver

- WHEN a caller attempts to invoke a write endpoint on the session client
- THEN the request is rejected without issuing HTTP traffic

### Requirement: Safe graph traversal and incremental checks

The `session` driver MUST NOT follow `copied_from_pointer` blocks. Version checks SHALL batch up to 100 page IDs via
`syncRecordValues` and skip unchanged pages unless `--force` is specified. Rate limiting and `429` `Retry-After`
backoff SHALL apply to both drivers.

#### Scenario: Copied-from pointer ignored

- WHEN a block contains `format.copied_from_pointer`
- THEN the referenced foreign page is not queued or fetched

### Requirement: File signing with file_token and HTTP 400 fallback

The `session` driver SHALL call `getSignedFileUrls` in batches of up to 50, extract `file_token` from `Set-Cookie`, and
forward `Cookie: file_token=<value>` on asset downloads. If a batch signing request returns HTTP `400`, it SHALL fall
back to signing each attachment individually.

#### Scenario: Batch HTTP 400 falls back per item

- WHEN a batch `getSignedFileUrls` call returns HTTP `400`
- THEN each asset in the batch is retried individually

### Requirement: Scoped sync and database depth

Users SHALL manage scopes (root pages, branches, or arbitrary Notion URLs) with database depth `all`, `smart`,
`table_only`, or `recent_days` (`nvault scope add`, `nvault scope set-depth`, and `PATCH /api/scopes/:id`), and trigger
manual refresh for a single page or branch.

#### Scenario: Targeted page sync

- WHEN `sync --page <url-or-id>` is executed
- THEN only the targeted page is fetched and re-projected

### Requirement: Extended block rendering and future-proof fallback

Both drivers SHALL render `toggle`, `callout` (with color), `equation`, `column_list`, `column`, `table`, `table_row`,
`synced_block`, `embed`/`bookmark`/`link_preview`, internal Notion page links (`notion-page:<uuid>`),
`table_of_contents`, and `breadcrumb` blocks without dropping nested child content. Both drivers SHALL paginate huge
databases (`syncRecordValuesMain` hydration in `session`, `start_cursor` loop in `official-api`). Unknown future Notion
block types SHALL preserve any text properties and traverse child blocks safely. The `session` driver SHALL preserve
`format.code_preview_format` (`preview`, `split_view` -> `split`, `code`) on Mermaid code blocks as
`mode=<preview|split|code>` in the fence info string (omitting `mode=` when Notion leaves it unset). Both drivers SHALL
escape Markdown block-start markers (such as literal `-`, `1.`, `# `, `>`, and `---`) in plain `text` / `paragraph`
blocks and callout body lines so they render as literal paragraphs rather than empty lists or horizontal rules.

#### Scenario: Unknown future block preserves text

- WHEN a synced page contains an unrecognized Notion block type with text content
- THEN the driver emits the text content and traverses child blocks without failing the page sync

#### Scenario: Mermaid code block preserves Notion preview format and literal dash stays a paragraph

- WHEN a synced page contains a Mermaid `code` block with `format.code_preview_format: "preview"` and a plain `text`
  block containing `"-"`
- THEN the `session` driver emits ` ```Mermaid mode=preview ` for the diagram block and `\-` for the plain-text
  dash block so Markdown renders `<p>-</p>` with no list element

### Requirement: Untitled inline databases and adjacent text formatting

Both drivers SHALL emit `title: ''` for untitled inline database blocks and keep the database UUID in the ID field.
Before applying Markdown wrappers, both drivers SHALL combine consecutive plain text runs with identical stylistic
marks or annotations, including color. Links, mentions, equations and unknown session marks SHALL stay separate.

#### Scenario: Consecutive bold text inside a page

- WHEN two adjacent text runs have the same bold formatting
- THEN the Markdown contains a single bold span with the original text and spacing

#### Scenario: Inline database without a name

- WHEN neither the collection nor its block supplies a title
- THEN the emitted database reference has an empty title and the database marker retains its ID

### Requirement: Branch exclusions and inaccessible links

Users SHALL be able to exclude pages or branches from synchronization (`sync_exclusions`). When syncing encounters HTTP
`403`/`404` or missing permissions on a page, it SHALL record `sync_status = 'inaccessible'` so internal links explain
missing permissions honestly.

#### Scenario: Excluded branch skipped during sync

- WHEN a page ID is listed in `sync_exclusions`
- THEN sync skips it without fetching or queueing its descendants

### Requirement: Linked database view resolution and fault isolation

The session driver SHALL load missing `collection_view` records and resolve `collection_id` from
`collection_pointer` without falling back to `block.id`. Databases SHALL persist their real host page ID in
`databases.page_id` alongside `block_id` and `view_ids_json`, and incremental sync SHALL refresh embedded databases and
their row pages even when the host page `version` is unchanged. Failure of a single linked database during sync SHALL
NOT fail the enclosing page snapshot.

#### Scenario: Missing linked database does not fail host page

- WHEN a page contains one broken linked database returning HTTP 400 and one healthy database
- THEN the host page and healthy database still finish syncing cleanly

### Requirement: Multi-level nested block loading and abort-safe batched sync

The session driver SHALL iteratively resolve nested child block IDs (inside toggles, callouts, columns, and synced
block references) in batches of up to `500` records without pulling child `page` subtrees into the parent document, and
SHALL skip child blocks or database rows explicitly returned by Notion with `{ role: "none" }` while failing closed when
requested records are silently omitted. The sync engine SHALL share visited IDs across scopes, batch `checkVersions`
calls in groups of up to 100, stream live row-hydration progress updates during large database syncs, always re-fetch
pages currently in `error` status, and exit cleanly on abort without marking unreached pages as failed or recording
abort errors.

#### Scenario: Nested toggle images and synced block resolve cleanly

- WHEN a page contains a 3-level nested toggle with an image and a `transclusion_reference` synced block
- THEN multi-pass block resolution loads the nested image and synced content while keeping child pages separate

#### Scenario: Cancelled sync leaves remaining pages untouched

- WHEN an active sync is aborted via `AbortSignal` or `POST /api/sync/cancel`
- THEN the queue exits immediately with zero recorded abort errors and records a `:cancelled` run mode

### Requirement: Offline page cover and icon caching with instant fallback

Page covers and icons SHALL be downloaded and cached under `assets-private/covers/` and `assets-private/icons/` during
`sync` (signing Notion URLs when required, rejecting HTML or oversized payloads, and writing atomically). The local UI
routes `GET /api/pages/:id/cover` and `GET /api/pages/:id/icon` SHALL serve strictly from cache without issuing live
network requests; when uncached, they SHALL return an instant local SVG fallback (`200`, `image/svg+xml`). Repeat
`sync` runs SHALL idempotently retry missing page covers, icons, and incomplete assets even when `remote_version` is
unchanged.

#### Scenario: Uncached cover and icon fall back immediately offline

- WHEN a page has uncached cover or icon metadata and the UI serves `/api/pages/:id/cover` or `/api/pages/:id/icon`
- THEN the server responds immediately with an inline SVG placeholder and makes zero outbound HTTP requests

### Requirement: Notion image alignment, sizing, and rich captions

The `session` driver SHALL extract `format.block_alignment` (`left`, `center`, or `right`, defaulting to `center` when
omitted and not full/page width), positive `format.block_width`, and `format.block_full_width` /
`format.block_page_width` from Notion `image` blocks and encode them as sanitized query parameters on
`nvault-asset://<id>`, render `properties.caption` via `renderRichText` (encoding line breaks as `<br>`), and emit an
empty alt label (`![]`) when no caption exists. The `official-api` driver SHALL render `image.caption` via
`joinRichText` (encoding line breaks as `<br>`) and emit an empty alt label (`![]`) when `image.caption` is empty.

#### Scenario: Session driver preserves image alignment, width, and rich caption

- WHEN a synced Notion `image` block has `block_alignment = "right"`, `block_width = 480`, and a rich caption
  containing bold text, a link, and a newline
- THEN the `session` driver emits `![...](nvault-asset://<id>?align=right&width=480)` with inline formatting, link
  markup, and `<br>` preserved inside the alt label

#### Scenario: Image without caption emits empty alt in both drivers

- WHEN an `image` block has no caption in either `session` or `official-api`
- THEN both drivers emit `![](nvault-asset://<id>...)` without inserting the asset filename as caption text

### Requirement: Shared users directory and full user resolution

Each profile's `vault.sqlite` SHALL maintain a shared `users` table (`id`, `name`, `email`, `avatar_url`, `is_secret`,
`updated_at`) created via `CREATE TABLE IF NOT EXISTS` on writable open without destructive schema rebuilds or
`ALTER TABLE`; upserts MUST preserve `is_secret` and MUST NOT overwrite a non-empty `name` with an empty string. The
`session` driver SHALL seed its user cache from `users`, absorb `recordMap.notion_user` records, batch-resolve missing
user IDs (up to 100) via `getRecordValues`, and resolve names for page authors/editors, database `person` columns (zero
raw `‣`), and `@Name` mentions. The `official-api` driver SHALL collect user records from authors/editors, `people`
properties, and `mention.type === "user"` nodes.

#### Scenario: Session driver resolves person columns and user mentions without raw placeholders

- WHEN a synced page contains an inline user mention and a database row contains a `person` column referencing
  `notion_user` IDs
- THEN both resolve to real names (`@Alice Smith` and `Alice Smith, Bob Jones`) with zero `‣` glyphs and are
  persisted in the shared `users` table

#### Scenario: Re-sync preserves hidden user flag

- WHEN a user has `is_secret = 1` in `users` and sync upserts updated profile metadata for that user ID
- THEN `is_secret` remains `1`

### Requirement: Database view metadata and page layout synchronization

The `session` driver SHALL parse Notion `collection_view` records attached to database blocks (`id`, `name`, `type`,
order matching `view_ids`, visible properties with order and widths, `table_wrap`, `query2.sort`, `query2.filter`, and
board grouping via `board_columns_by`, `collection_group_by`, `query2.group_by`, and `board_groups2`) and extract page
layout metadata (`pageType`: `'page' | 'collection_view_page'`, `isFullWidth`: boolean from `format.page_full_width` or
`collection_view_page`).

Storage SHALL persist these records in `database_views` and `page_layouts` tables created with
`CREATE TABLE IF NOT EXISTS` (without `ALTER TABLE`), preserving compatibility with existing `vault.sqlite` files.
Read-only readers MUST guard queries with table existence checks.

#### Scenario: Full-page database with two ordered views syncs full metadata

- WHEN the `session` driver syncs a `collection_view_page` with `format.page_full_width = true` and two views
  (`[board, table]`) including column widths, hidden columns, `table_wrap = false`, sorts, and board grouping
- THEN `page_layouts` stores `page_type = 'collection_view_page'` and `is_full_width = 1`, and `database_views` stores
  both views in order `0, 1` with their parsed configurations

### Requirement: Workspace nav includes Teamspaces and filters non-alive and private blocks

`fetchSessionWorkspaceNav` SHALL collect alive root page IDs from `space_view`, `space.pages`, `team.pages`, and alive
`recordMap.block` entries with `parent_table === 'team'` (`type === 'page' || type === 'collection_view_page'`). It
SHALL ignore entries whose block record has `alive === false` and SHALL remove all `privateRootIds` from
`sharedRootIds` while preserving `shared_pages_manual_sort` ordering.

#### Scenario: Teamspace roots appear in sharedRootIds while private and deleted pages stay excluded

- WHEN `loadUserContent` returns a Teamspace page in `recordMap.team`, a `parent_table: 'team'` block, a deleted block,
  and a private page
- THEN `fetchSessionWorkspaceNav` includes the alive Teamspace roots in `sharedRootIds`, excludes the deleted and
  private pages from `sharedRootIds`, and keeps the private page in `privateRootIds`

### Requirement: Amortized O(1) sync queue version priming and cooperative yielding

`drainSyncQueue` and `createVersionBatchChecker` MUST inspect each queued item at most once in amortized O(1) time via
batched metadata-only SQLite queries (without loading page markdown bodies), maintain a shared `knownIds` set across
enqueued entries, and yield cooperatively to the event loop so UI HTTP endpoints remain responsive during large
database-row synchronizations.

#### Scenario: Large unsynced database-row queue primes in bounded windows without stalling

- WHEN `createVersionBatchChecker.primeQueue` scans a queue of 20,000 unsynced IDs
- THEN it advances the cursor in bounded windows using batched metadata lookups, completes quickly without rescanning
  earlier entries, and calls `checkVersions` only for eligible existing pages

### Requirement: Sync progress tracks synced count and phase

`SyncProgressTracker` SHALL record a `synced` counter (incremented on `'synced'` outcomes) and the current `phase`
(`'pages' | 'db_rows'`), transitioning to `'db_rows'` during deferred database row synchronization.

#### Scenario: Progress snapshot reports synced count and active phase

- WHEN `runSync` runs phase 1 pages followed by deferred database rows
- THEN `getSnapshot()` exposes `synced` count and transitions `phase` from `'pages'` to `'db_rows'`

### Requirement: Notion board column metadata parsing and missing-view backfill

The session driver SHALL parse board column metadata from `format.board_columns` (falling back to `board_groups2`,
`board_groups`, and `collection_groups`), including structured `status` option/group values, empty/unassigned sentinels
(`""`), `hidden` flags, `board_columns_by.hideEmptyGroups`, `disableBoardColorColumns`, `board_columns_by.groupBy`,
`format.board_cover_size`, `view.page_sort`, and `collection.schema[k].groups`. When `fetchSessionDatabase` runs with
non-empty `viewIds` and empty `views`, it SHALL fetch `collection` and `collection_view` records via
`syncRecordValuesMain` and return fresh `schema` and `views`. Scope sync SHALL also batch-fetch missing `collection` and
`collection_view` records (refreshing stale `view_ids` from the live Notion block when needed) via
`fetchDatabaseViewsBatch` / `backfillMissingDatabaseViews` for all databases with empty `database_views`.

#### Scenario: Status board with hidden columns and missing-view backfill

- WHEN a Notion board view defines `format.board_columns` with `{ type: 'option', option }` entries including hidden
  items, or when `fetchSessionDatabase` runs without cached `views`
- THEN `manualOrder` and `hiddenValues` preserve Notion's exact column configuration and fresh `schema`/`views` are
  returned

### Requirement: Page discussions and comments sync

Both `session` and `official-api` drivers SHALL sync page discussions and comments into `page_discussions` and
`page_comments` SQLite tables (created with `CREATE TABLE IF NOT EXISTS`, without `ALTER TABLE`).

#### Scenario: Session and official-api comment sync

- WHEN the `session` driver receives `block.discussions` / `recordMap.discussion` or the `official-api` driver calls
  `GET /v1/comments?block_id=<pageId>`
- THEN alive comments are hydrated, authors are resolved, and discussions are persisted sorted by `created_time`
  (with HTTP 403/404 in `official-api` degrading gracefully to an empty list)

### Requirement: Incremental comment backfill on unchanged pages

`PageVersionInfo` SHALL expose `hasDiscussions` from `block.discussions`, and `versionCheck.ts` SHALL re-fetch
unchanged pages when `cached.hasDiscussions` is true and `page_comment_sync` has no record for that page ID. Batched
block-level discussion scanning (`scanBlocksForDiscussions` / `backfillMissingPageComments`) SHALL detect and hydrate
discussions attached to child and nested container blocks as well as root page blocks, persisting `nestedBlockIds` for
container blocks so nested inline comments anchor to their enclosing rendered block.

#### Scenario: Previously synced page with discussions triggers backfill

- WHEN `syncRecordValues` returns `block.discussions` for a page whose `remoteVersion` matches SQLite and
  `page_comment_sync` has no row for it
- THEN `isUnchanged` returns `false` so sync fetches the page and persists its discussions and `page_comment_sync`
  timestamp

### Requirement: Relation board columns, property filters, and rich property links

The session driver SHALL parse `format.property_filters`, merge them with `query2.filter`, resolve relation board
column pointers `{ id, table, spaceId }` and cross-database `relation` cell pointers to target page titles (hydrating
missing target blocks in batches), and preserve inline page mentions and links inside database text properties.

#### Scenario: Relation-grouped board resolves column titles

- WHEN a board view defines `board_columns` with `{ id, table, spaceId }` values or a database row references rows in
  another database via a `relation` property
- THEN missing target blocks are hydrated and column names and relation cells use the target page titles

### Requirement: Full offline archive mode, smart database card budgeting, and disk-streamed attachments

Under `dbDepth === 'all'`, sync SHALL download 100% of all row card pages across databases of any size without card
count caps or 24-hour re-hydration skipping so complete company archives remain readable offline, while skipping
Phase-2 `fetchPage` HTTP calls for unsynced session rows whose hydrated block record already proves an empty card body
(`hasBodyContent === false && !hasDiscussions && !existingSyncedRowPageIds.has(pageId)` — zero child blocks, nested
views, cover, image icon, or discussions). Under
`dbDepth === 'smart'`, databases with `<= 200` rows SHALL queue all row card pages, while databases with `> 200` rows
SHALL queue all already-synced row pages, all rows with discussions, and the 50 most recently edited rows, and
already-synced databases with `>= 2,000` rows synced within the last 24 hours (`!force`) SHALL skip full table
re-hydration while backfilling missing views via `fetchDatabaseViewsOnly` and returning stored smart row targets. Each
database SHALL be refreshed at most once per sync run via `refreshedDbIds`, and database snapshot persistence
(`database_rows` and `database_row_people`) SHALL apply delta upserts and targeted deletes (writing zero unchanged rows)
with `PRAGMA journal_size_limit = 67108864` (`64 MiB`) and passive WAL checkpointing after scope/branch sync runs.
Attachment downloads SHALL stream response
chunks directly to `.staging/` on disk with incremental SHA-256 hashing (`limits.assetMaxBytes` defaulting to
`2,147,483,648` bytes = `2 GiB`, `limits.downloadTimeoutMs` defaulting to `600,000` ms = `10` minutes).

#### Scenario: Full archive downloads all cards while smart mode caps huge databases

- WHEN a database contains 650 rows with 2 already-synced cards
- THEN `selectAutoRowPageIds` queues all 650 row cards when `dbDepth === 'all'` and queues the 2 already-synced cards
  plus the 50 most recently edited rows when `dbDepth === 'smart'`

### Requirement: Database row card discussion prioritization and backfill

`RemoteDatabaseRow` SHALL expose `hasDiscussions` when the session row block carries non-empty `discussions`.
`selectAutoRowPageIds` SHALL always queue rows with `hasDiscussions === true` even when a database exceeds
`AUTO_FULL_DB_CARD_LIMIT` (200 rows). `listPagesMissingCommentSync` and `backfillMissingPageComments` SHALL support
`onlyDbRows` and `onlyBoardRows` filters so database row cards (prioritizing board views) can be scanned and hydrated
with their discussions.

#### Scenario: Commented row card is prioritized in a large database

- WHEN a database has more than 200 rows and an older unsynced row has `hasDiscussions: true`
- THEN `selectAutoRowPageIds` includes that commented row alongside already-synced and newest rows

### Requirement: Persisted database row content flags and lossless shared-scope scheduling

Each profile's `vault.sqlite` SHALL store nullable `has_body_content` and `has_discussions` flags in an additive
`database_row_flags` table (`CREATE TABLE IF NOT EXISTS`, keyed by `(database_id, row_id)`) without `ALTER TABLE` or
bumping `VAULT_SCHEMA_VERSION`. Sync SHALL skip a database row card's body fetch only when BOTH
`has_body_content === false` AND `has_discussions === false` AND the page does not already exist in `pages` (checked
via `listExistingPageIds`). Incomplete session blocks and `official-api` rows SHALL leave flags unknown (`NULL`) and
fail open.

Database refresh state SHALL be separated from per-scope card selection: `refreshedDbIds` SHALL record only
successfully applied full refreshes (never `stale`, `error`, or `smart` TTL skips), a subsequent `all` scope SHALL
re-select or refresh cards independently, and `refreshHostDatabases` SHALL NOT overwrite freshly filtered databases
with unfiltered SQLite fallback rows.

#### Scenario: Empty cards stay skipped on repeat refresh while shared all scope receives all non-empty cards

- WHEN a 5,000-row database contains 4,997 confirmed-empty cards with no discussions and 3 non-empty or commented cards
- THEN both the initial refresh and repeat `refreshHostDatabases` queue only those 3 cards, and a shared database
  visited under `table_only` or `smart` before `all` still delivers 100% of eligible cards to the `all` scope

### Requirement: Batched database row card loading with comment safety and phase-accurate ETA

`NotionDriver` SHALL expose an optional `fetchPages(pageIds, signal)` returning per-card discriminated results
(`ok`, `fallback`, or `error`). The `session` driver SHALL implement batched loading via `syncRecordValuesMain` (root
blocks up to `100`, nested blocks up to `500`, collections/views/discussions/comments up to `100`, users up to `100`)
with binary-split isolation on HTTP `400/403/404`, shared snapshot assembly matching single `fetchPage`, explicit
permission-denial handling, and per-card fallback when a record or nested block is silently omitted.

Comment hydration SHALL exclude child-page blocks from a parent page's discussion ownership and SHALL omit
`discussions` from the snapshot whenever any requested discussion or comment is silently omitted so previously saved
comments are never overwritten and `page_comment_sync` is not stamped prematurely. `SyncProgressTracker` SHALL track
`phaseStartedAt` and `phaseCompleted` so ETA reflects the active phase's throughput.

#### Scenario: 101 row cards hydrate in bounded batches without losing comments

- WHEN sync drains 101 database row cards with the `session` driver
- THEN root cards load via at most 2 `syncRecordValuesMain` calls instead of 101 `loadPageChunk` calls, omitted
  comments preserve existing saved discussions, and child-page discussions stay on the child page

### Requirement: Rate-limited retried asset and media downloads with chunked signing

Attachment and page-media downloads SHALL run through a shared per-profile/server rate-limited fetch transport
honoring configured `rateLimitMs` (default `350 ms`), retrying HTTP `429`, `502`, `503`, and `504` up to 4 total
attempts, honoring `Retry-After` up to 5 minutes, and extending the shared cooldown on every `429` response (with
waiters rechecking extended cooldowns). Attachment sync SHALL filter out already-saved and stale assets before signing,
sign and download in chunks of `50`, re-sign once on HTTP `403`, loop on short disk writes, and sanitize upstream
URLs/credentials before persisting `last_error` or emitting diagnostic errors. `POST /api/assets/retry?async=1` SHALL
run bulk retries as a cancellable background job.

#### Scenario: HTTP 429 retries with shared cooldown and chunked signing avoids expiring URLs

- WHEN asset or cover downloads encounter HTTP `429` with `Retry-After` across more than 50 pending files
- THEN requests wait for the shared cooldown, retry and recover cleanly, sign at most 50 items before downloading each
  chunk, and store sanitized errors without leaking signed URLs

### Requirement: Recover incomplete comment hydration

Session sync SHALL preserve saved discussions and invalidate prior completion after incomplete hydration. Lack of
comment support alone SHALL NOT mark a snapshot incomplete.

#### Scenario: Missing reply on a nested block

- WHEN a reply is omitted but the card version stays unchanged
- THEN the next incremental sync retries the card and only complete hydration replaces the saved thread

### Requirement: Isolate shared download cooldowns

Downloads and retries SHALL share cooldowns only for the same profile, resolved server and rate.

#### Scenario: Matching rates across servers

- WHEN two servers have equal rates
- THEN a cooldown on one leaves the other unaffected
