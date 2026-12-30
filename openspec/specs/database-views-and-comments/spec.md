# Database Views, Row Cards, and Comments Specification

## Purpose

Notion Vault renders synced Notion databases, views, virtual row cards, and block-anchored or row-level discussion
threads faithfully in the localhost web reader while enforcing 1:1 `AgentReadView` redaction in `AI View`.

## Requirements

### Requirement: Full-width database pages and real Notion database views

The localhost web UI SHALL render `collection_view_page` and `page_full_width` pages across the full available reader
width (`max-w-none`) instead of constraining them inside `max-w-[900px]`, including pre-resync pages whose body
consists solely of a `:::database <id>` block.

When a database has synced `views` metadata, `DatabaseEmbed` SHALL render only those views in their exact Notion order
with their localized type fallback label, visible columns, column order and widths, cell wrapping, filters, sorts, and
board grouping/order, and SHALL synchronize the selected view with the `?v=<viewId>` URL query parameter (including
reactive updates on same-page `?v=` navigation). When a database has zero synced view rows, `DatabaseEmbed` MUST NOT
render fabricated fallback view tabs; it SHALL display zero `[role="tab"]` buttons, an explicit unsynced-views notice
(`data-db-views-unsynced="1"`), and a single plain table. Unsupported Notion view types (`chart`, `form_editor`, `form`,
`timeline`, `feed`, `map`, or unknown future types) MUST render an explicit unsupported-view status notice
(`data-unsupported-view-type="<type>"`) with an opt-in collapsed raw-records disclosure. Full-page databases SHALL
default to a `100`-row page size with pagination controls, and `GET /api/databases/:id` SHALL check `hasPage` only for
the returned row slice via `listExistingPageIds`.

#### Scenario: Switching real Notion views updates URL query and applies view settings

- WHEN a user opens a synced full-page database whose views are `[Kanban Board, All Items]`
- THEN only those two tabs appear in order, the page spans the viewport width, `All Items` hides columns marked
  `visible: false`, applies column widths, respects `table_wrap`, displays all 52 rows without cutting off at 25, and
  updates `?v=<viewId>`

### Requirement: Clean sidebar tree and Notion-aligned Library Shared view

`GET /api/tree` SHALL exclude all pages that are database rows (`is_database_row = 1`) or descendants of any database
row at any depth (cycle-safe traversal), while keeping those pages accessible through their database row cards, direct
URLs, breadcrumbs, and search.

`LibraryView` (`Shared` tab) SHALL display synced pages matching `workspaceNav.sharedRootIds` in order (falling back to
`parentId === null` root pages when `sharedRootIds` has zero matches), excluding database-row descendants and non-root
orphans with unsynced parents, and paginate `Page name`, `Created by`, `Edited by`, and `Last edited` columns at `100`
rows per page using `@tanstack/react-table`.

#### Scenario: Subpages inside database row cards never float to sidebar or Library Shared

- WHEN multiple `is_database_row = 0` subpages have `parent_id` values pointing to `is_database_row = 1` cards and an
  orphan page points to an unsynced non-scope parent ID
- THEN neither the sidebar `Shared` tree nor `Library > Shared` displays those subpages or the orphan as roots, while
  search and the parent database card still reach the subpages

### Requirement: Notion-faithful board view rendering, empty state, and inclusive date filters

The web UI SHALL render database board views using Notion's column order, colored tints, status/select pill headers with
counts, `cardSize` widths, `multi_select` multi-column placement, `statusGroupBy` grouping, `pageSort` card order,
virtualized long columns via `@tanstack/react-virtual`, a collapsible hidden-columns drawer, left-aligned view tabs, and
a clean empty-state notice when a board has zero visible columns or cards. `viewEngine.ts` SHALL support
`date_is_on_or_after` and `date_is_on_or_before`.

#### Scenario: Hidden columns drawer, multi-select placement, and empty board notice

- WHEN a board view defines hidden columns, groups by a `multi_select` property, or filters down to zero buckets
- THEN hidden columns stay inside a collapsible "Hidden columns (N)" drawer, multi-value cards appear in each matching
  bucket, and an empty board displays a readable empty-state card

### Requirement: Stretchable table view with native column resizing, person chips, and wide-mode expand

`DatabaseTable` SHALL enable `@tanstack/react-table` `columnSizingFeature` and `columnResizingFeature` (`onChange` mode,
column bounds `80..1200px`) with drag handles (`data-col-resize-handle`), double-click reset, a reset-widths toolbar
control (`data-table-reset-widths`), Zod-validated `localStorage` persistence per database and view, a wrap-cells toggle
(`data-table-wrap-toggle`), full-column-width `RichTextCellValue`, and ID-bound `person`/`people` chips (`rowPersonIds`)
with inline Hide-from-AI toggles and `PERSON_NN` badges. Embedded databases on standard-width pages SHALL expose a
persisted per-page expand-width toggle (`data-db-expand-width`) switching between `max-w-[900px]` and `max-w-none`.

#### Scenario: Resizing a table column and expanding an embedded database

- WHEN a user clicks the expand-width toggle on an embedded table or drags a column resize handle
- THEN the database widens to full width without page overflow, the dragged column width persists across reload, and
  Reset widths restores default sizing

### Requirement: Compact inline databases

Inline databases SHALL use a single table frame without an outer `Card`. The header SHALL omit blank titles and
titles matching the database ID after trimming whitespace and ignoring case and hyphens. It SHALL retain the expand
control and a tab for every synced view, even when there is just one.

Tables SHALL respect explicit Notion widths. Where widths are missing, tables SHALL estimate compact defaults from
the property type, header and longest visible line in the first 50 rows, measuring links by label. Headers SHALL show
subtle property-type icons and reveal sorting and AI visibility controls on hover. Active sort indicators and hidden
column indicators SHALL remain visible. Wrap and reset controls SHALL remain available independently of filtering.

#### Scenario: Small unnamed inline table

- WHEN an inline database has a UUID fallback title, one synced view and at most five rows
- THEN its header shows the view tab without the UUID and the empty filter starts behind
  `[data-table-filter-toggle="1"]`
- AND activating the search button reveals the input, while larger tables show the input immediately

### Requirement: Instant on-demand database row card opening and row properties

`GET /api/pages/:id` SHALL include `rowProperties` for database row pages and serve virtual row card details (with
`rowProperties` and `needsOnDemandSync: true` in human mode, and redacted properties with `needsOnDemandSync: false` in
`?view=ai`) when a row exists in `database_rows` but has not yet been synced into `pages`. Table, Board, List, Gallery,
and Calendar views SHALL make every row with a `pageId` clickable, and `PageReader` SHALL render `PagePropertiesPanel`
below `#page-title` and silently fetch the full card once in the background when `needsOnDemandSync` is true.

#### Scenario: Clicking an unsynced archive row card renders properties immediately

- WHEN a user opens a database row page ID present only in `database_rows`
- THEN `GET /api/pages/:id` returns HTTP 200 with `rowProperties` and `needsOnDemandSync: true`, and `?view=ai` returns
  redacted properties without leaving a loading spinner active

### Requirement: Page discussions, block-anchored comments, and database row comment badges

The web reader SHALL display synced discussions and comments with Open/Resolved tabs, inline quoted context, rich text,
author badges, timestamps, and a jump badge in the page meta bar. Page-level discussions
(`!context && (!blockId || blockId === page.id)`) SHALL render directly below `PagePropertiesPanel` and above page
content; discussions matching a rendered `[data-block-id]` (including nested blocks via `data-nested-block-ids`) SHALL
mount directly inside that block via `PageContentWidgets` (`[data-block-comments-for]`); unattached discussions SHALL
fall back to `#page-comments` below page content.

`GET /api/databases/:id` SHALL include `rowCommentCounts` (`{ open, total }`) computed via a bounded `IN (...)` query
and redacted via `redactPageDiscussionsForAgentDb` in `?view=ai` so locked pages and hidden-block comment counts are
omitted. Board cards, Table title cells, List rows, and Gallery cards SHALL render `RowCommentBadge` when `total > 0`.

#### Scenario: Block-anchored threads and AI-redacted row comment badges

- WHEN a page has open/resolved block discussions and a database has commented unlocked and locked row cards
- THEN block threads mount inside their `[data-block-id]` containers, human mode shows `[data-row-comment-count]` on
  both cards, and `?view=ai` omits the locked card's badge
