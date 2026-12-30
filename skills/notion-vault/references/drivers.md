# Drivers and scoped sync reference

Both drivers implement the read-only `NotionDriver` interface and never write back to Notion.

## Session driver (`/api/v3/`)

- Authenticates with a user session cookie (`token_v2` or full `Cookie` header) stored in `credentials.json` (Windows DPAPI or POSIX `0600`) or `NOTION_VAULT_SERVER_<NAME>_TOKEN_V2` / `_COOKIE`. In `nvault ui`, a 1-click isolated browser sign-in window captures and verifies `token_v2` automatically.
- Enforces a 12-endpoint read-only allowlist before issuing any HTTP request: `loadUserContent`, `loadPageChunk`, `loadCachedPageChunk`, `syncRecordValues`, `syncRecordValuesMain`, `syncRecordValuesSpaceInitial`, `getRecordValues`, `queryCollection`, `getSignedFileUrls`, `search`, `getActivityLog`, and `getSnapshotsList`.
- Checks page versions incrementally in batches of up to 100 via `syncRecordValues` and `syncRecordValuesMain`, re-fetches unchanged pages when `block.discussions` appears without a prior `page_comment_sync` record, and derives per-page `x-notion-space-id` headers for multi-workspace accounts.
- Ignores `copied_from_pointer` blocks so sync never follows foreign cross-page pointers.
- Signs private attachment URLs via `getSignedFileUrls` in batches of up to 50 (retrying per item on HTTP `400`), extracts `file_token` from `Set-Cookie` (or refreshes via `GET <origin>/f/refresh`), and sends `Cookie: file_token=<value>` to trusted Notion file hosts (`file.notion.so`, `file.notion.com`, `secure.notion-static.com`, `prod-files-secure.s3*.amazonaws.com`, `s3.us-west-2.amazonaws.com/secure.notion-static.com/*`, and `<origin>/signed/*`).
- Applies `rateLimitMs` delays (default `350` ms) and 4-attempt exponential backoff honoring `Retry-After` on HTTP `429`, `502`, `503`, and `504`.

## Official API driver (`/v1/`) and capability boundary

- Authenticates with a Notion integration token (`apiToken` in `credentials.json` or `NOTION_VAULT_SERVER_<NAME>_API_TOKEN`) using `Notion-Version: 2022-06-28` and `Authorization: Bearer <token>`.
- Applies 4-attempt exponential backoff honoring `Retry-After` on HTTP `429`, `502`, `503`, and `504`, and syncs page discussions via `GET /v1/comments?block_id=<id>` (returning an empty list on HTTP `403` or `404` when comment read access is disabled on the integration).
- Normalizes pages, blocks, databases, users, comments, and attachments into the shared `vault.sqlite` schema. Notion's public `/v1/` API omits view layouts and workspace navigation, so exact Notion database views (`collection_view` tabs, filters, sorts, column widths, board groupings), workspace sidebar groups (`Favorites`, `Shared`, `Private`, and Teamspaces), image alignment and pixel width, and remote `getActivityLog` revision history require the `session` driver.

## Scoped sync and database depth

Add explicit scopes with `nvault scope add <url-or-id>` (or switch an existing scope with `nvault scope set-depth <id> <depth>`) to mirror selected workspace roots or branches:

- `all` (default): 100% full offline archive. Syncs database schema, full `database_rows` table properties (hydrating cross-database `relation` target titles), and 100% of row card page bodies, nested subpages, comments, and disk-streamed attachments (up to `2 GiB` per file by default) across databases of any size without card count caps.
- `smart`: syncs full `database_rows` table properties and all row cards for databases up to `200` rows, while capping databases over `200` rows to previously synced cards, commented cards (`hasDiscussions === true`), and the `50` most recently edited rows.
- `table_only`: syncs database schema and all `database_rows` table properties without queueing row card page bodies.
- `recent_days`: syncs the full `database_rows` table and fetches row card page bodies only for cards edited within `--db-days <n>` (default `30`).

## Two-phase multi-scope sync and database card modes

- **Two-phase fairness across scopes.** Phase 1 syncs regular pages and embedded database schemas and row tables across all configured scopes before Phase 2 drains deferred database row card bodies, so a large database in Scope A does not delay regular pages in Scope B. Each shared or linked database refreshes at most once per sync run (`refreshedDbIds`).
- **Full archive (`all`) vs smart budgeting (`smart`).** Under `dbDepth === 'all'`, every database refreshes fresh rows on each sync and queues 100% of row cards and nested card subtrees. Under `dbDepth === 'smart'`, synced databases with `>= 2,000` rows updated within the last 24 hours skip full table re-hydration on routine syncs (unless `--force` is set) and backfill missing view metadata via `fetchDatabaseViewsOnly`. Databases over `500` rows index header metadata rather than inlining every row into the host page's FTS body.
- **Disk-streamed attachments and on-demand virtual row cards.** Attachments stream directly to `.staging/` on disk (`O(64 KB)` memory, `2 GiB` default limit, `10` minute default download timeout). Opening an unsynced row card (under `smart`, `recent_days`, or `table_only`) in the web UI renders its `database_rows` properties immediately (`needsOnDemandSync: true`) and fetches its Markdown body and comments in the background.

## Exact Notion database views

- Supported Notion view types (`table`, `board`, `list`, `calendar`, `gallery`) render in their Notion tab order, stay synchronized with `?v=<viewId>`, and apply Notion column visibility, widths, cell wrapping, filters, sorts, status/multi-select/relation board lanes, and collapsible hidden board columns.
- Databases with zero synced view records render a single plain table with an unsynced-views notice rather than synthetic fallback tabs. Unsupported Notion view types (`chart`, `form`, `form_editor`, `timeline`, `feed`, `map`, or unknown types) display an unsupported-view notice with a collapsible raw-records table.
