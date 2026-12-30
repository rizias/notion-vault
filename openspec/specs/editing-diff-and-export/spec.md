# Editing, Diff, and Export Specification

## Purpose

Users can edit pages locally in Markdown without losing edits during remote sync or errors, resolve conflicts via 3-way
diff, and export clean Markdown/Obsidian vaults without stale secret artifacts.

## Requirements

### Requirement: Non-destructive local editing backed by sparse `page_local_edits`

Remote page content SHALL live in `page_bodies` (`remote_markdown` + compact `remote_block_map`). Local edits SHALL live
solely in sparse `page_local_edits` (`base_markdown`, `local_markdown`, `local_blocks_json`) created only when a page
is edited or diverged and deleted only when reconciled back to `'synced'`. Sync errors (`error`), access failures
(`inaccessible`, HTTP `403`/`404`), deletions (`deleted`), and concurrent fetch failures MUST NEVER overwrite or drop
`page_local_edits`.

#### Scenario: Remote change on edited page marks diverged

- WHEN a page has a row in `page_local_edits` and Notion returns a newer version
- THEN `remote_markdown` is updated, `local_markdown` is preserved, and `sync_status` becomes `diverged`

#### Scenario: Sync error, 403, or deletion preserves local edits across retry

- WHEN an edited page hits a network error, HTTP 403, or temporary deletion and later syncs successfully
- THEN `page_local_edits` remains intact and the next successful sync marks it `edited` or `diverged` without
  overwriting `local_markdown`

#### Scenario: Concurrent edit during fetch failure is never clobbered

- WHEN a user saves a local edit while a remote fetch is in flight and that fetch fails
- THEN `recordFetchFailure` updates only `sync_status`, `last_error`, and `synced_at` without touching `page_local_edits`

### Requirement: Three-way diff and resolution

The tool SHALL compute `base -> local`, `base -> remote`, and `local <-> remote` line diffs plus a 3-way line merge
detecting conflicts. Users SHALL be able to apply `keep-local`, `reset-remote`, or `apply-merge`. When `apply-merge`
contains unresolved conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`), it SHALL open in the editor with a warning banner
and both UI and backend SHALL refuse saving until markers are removed. `apply-merge` and `reset-remote` SHALL record a
local revision snapshot. `keep-local` SHALL keep `sync_status = 'synced'` (and remove `page_local_edits`) when
`local_markdown` equals `remote_markdown`.

#### Scenario: Non-overlapping changes auto-merge

- WHEN local edits touch the top section and remote edits touch the bottom section
- THEN 3-way merge combines both cleanly with zero conflict markers

### Requirement: Copy-on-Write page revision history with diffs

The tool SHALL record local `page_revisions` snapshots using Copy-on-Write (0 rows for single-version unchanged pages;
archive the prior baseline before inserting the first change; bounded per page and deduplicated when consecutive
content is unchanged) on sync changes, local edits, `apply-merge`, and `reset-remote`, and expose
`GET /api/pages/:id/history` returning both local snapshot diffs (synthesizing the initial entry when 0 rows exist) and
read-only Notion activity history (`getActivityLog` for session accounts) with line-level diffs. The history dialog
SHALL clear stale state when changing `pageId` or closing and guard against out-of-order responses.

#### Scenario: History preserves v1-to-v2 diff without storing initial duplicate rows

- WHEN a page syncs at v1 (0 revision rows written) and later changes to v2
- THEN the recorder archives v1 before inserting v2 so the History diff compares v1 -> v2 accurately

### Requirement: One-way Markdown and Obsidian export with stale-file pruning

The `export --out <dir>` command SHALL write Markdown files with frontmatter, rewrite `nvault-asset://<id>` links to
`../assets/<sha256><ext>` and `notion-page:<id>` links to relative `.md` files (or Notion URLs) outside fenced code
blocks, and copy assets. With `--redacted`, it SHALL read strictly through `AgentReadView` (never touching
`credentials.json`), emit stub notices with dual links for locked pages, and prune stale `.md` files in `pages/` and
stale files in `assets/` left over from earlier exports.

#### Scenario: Repeat redacted export removes newly locked pages and assets

- WHEN `export --out <dir> --redacted` runs again after a page or asset becomes secret
- THEN previous unredacted `.md` and asset files in `<dir>` are removed and no raw secret text remains

#### Scenario: Strict manifest validation, long frontmatter ownership, and win32 case-insensitivity

- WHEN export reconciles stale files in `<dir>`
- THEN `.nvault-export-manifest.json` is validated as a whole with strict single-segment Zod rules, ownership checks
  stream frontmatter headers up to 8 MiB (beyond 32 KB) with UTF-8 decoding before removing any `.md` file, non-owned
  user notes are preserved, and pruning plus `nvault-asset://` link rewriting match case-insensitively on
  case-insensitive filesystems (including Windows NTFS and default macOS APFS)

### Requirement: Portable asset paths for layout-annotated images on export

`nvault export --out <dir>` SHALL strip internal Notion Vault image layout query parameters (`align`, `width`,
`fullWidth`) when rewriting `nvault-asset://<id>?...` image links to relative `../assets/<sha256><ext>` paths so
exported Markdown and Obsidian notes resolve local image files cleanly while preserving image captions.

#### Scenario: Export strips image layout query parameters

- WHEN a page containing `![Diagram caption](nvault-asset://<id>?align=center&width=480)` is exported with
  `nvault export --out <dir>`
- THEN the exported Markdown contains `![Diagram caption](../assets/<sha256><ext>)` without `?align=...` or
  `&width=...` while preserving the caption

### Requirement: Clean human-facing HTML page and offline subtree export

Notion Vault SHALL support exporting a single page or linked page subtree (or full vault) to clean standalone HTML free
of internal AI-wrapper UI chrome (zero secret review banners, zero dotted selection highlights, zero `No AI` controls,
and zero `[REDACTED:...]` or `PERSON_NN` debug tokens) in two modes:

- `original`: renders `page.localMarkdown`, page title, locally cached icon/cover, row properties table, embedded
  databases as clean static HTML tables, syntax-highlighted code blocks, KaTeX math, callouts, columns, and toggles
  with inline/fenced secret markers unwrapped for personal archiving.
- `clean`: refuses locked root pages (`isPageEffectivelyLocked` or unresolved hidden blocks) with HTTP `403` / CLI exit
  code `4`, seamlessly omits locked or unresolved hidden-block pages from subtrees and embedded tables, unlinks
  references to locked or unresolved hidden-block pages into masked `••••••••` plain text spans without `[SECRET PAGE]`
  banners, masks links to secret-title-column rows as `••••••••`, never reads `assets-private/` (including cached covers
  and icons), seamlessly omits hidden blocks, `:::secret ... :::` blocks, secret database columns, locked databases, and
  secret attachments (`isAssetEffectivelySecretDb`), sanitizes public attachment filenames and default export folder
  slugs, masks inline secret spans and classified phrases with `••••••••` (`8` bullets), replaces hidden people with
  deterministic localized neutral labels (`Member 1`, `Member 2`, ... in `en`; `Участник 1`, `Участник 2`, ... in `ru`),
  and tracks exported folder files in `.nvault-html-export-manifest.json` so re-exporting to an existing folder prunes
  stale HTML pages and assets.

When `includeSubpages` is `false`, export SHALL produce one self-contained `.html` file (`<slug>-<shortId>.html`)
embedding responsive light/dark + `@media print` + syntax highlight + KaTeX CSS, inlining local assets up to `10 MB` as
`data:<mime>;base64,...` URIs, and rewriting `notion-page:<id>` links via `parse5` AST to `https://www.notion.so/<32hex>`
(or plain text spans for locked targets in `clean` mode). When `includeSubpages` is `true`, export SHALL collect the
root page, non-excluded descendant subpages, and synced embedded database row pages (omitting locked pages in `clean`
mode) into an offline folder (`index.html`, `pages/<slug>-<shortId>.html`, `assets/<file>`, `styles.css`) with a
collapsible hierarchical sidebar TOC and `parse5`-rewritten relative links (`./pages/<slug>-<shortId>.html` and
`../index.html`) working offline over `file:///`.

#### Scenario: De-identified clean HTML masks secrets with bullets and neutral member labels without AI chrome

- WHEN a page containing a `DATABASE_URL` password finding, an inline secret, a classified phrase, a hidden block, a
  secret database column, a secret attachment, a link to a locked subpage, and a hidden person (`PERSON_01`) is
  exported in `clean` mode
- THEN the exported HTML contains zero AI-wrapper classes/banners/debug tokens (`[REDACTED:...]`, `[SECRET PAGE]`,
  `PERSON_01`, `No AI`), masks inline secrets and phrases as `••••••••`, renders the hidden person as `Member 1` (or
  `Участник 1` in `ru`), omits the hidden block, secret column, and secret attachment cleanly, and renders the locked
  page reference as a `••••••••` plain text span

#### Scenario: Linked subtree HTML export rewrites cross-page links for offline file navigation

- WHEN a root page with descendant subpages and embedded database row pages is exported with `includeSubpages: true`
- THEN `index.html` and `pages/<slug>-<shortId>.html` include a collapsible hierarchical sidebar TOC, copy referenced
  local assets into `assets/`, share `styles.css`, and rewrite internal links between exported pages via `parse5` AST
  to relative `./pages/<slug>-<shortId>.html` and `../index.html` paths
