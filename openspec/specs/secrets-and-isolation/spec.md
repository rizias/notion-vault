# Secret Isolation Specification

## Purpose

Humans see full pages, highlighted classified phrases, and assets in the local web UI, while AI agents and CLI read
commands read exclusively through the read-only `AgentReadView` gate backed by one `vault.sqlite` per project/profile
and disjoint asset directories (`assets-public/` and `assets-private/`).

## Requirements

### Requirement: Single-database storage per profile with read-only AgentReadView and disjoint assets

Each profile (project) SHALL store its data in ONE `vault.sqlite` database. Content
assets SHALL be stored in two strictly disjoint directories (`assets-public/` for verified-public blobs and
`assets-private/` for secret-only blobs, zero copies, zero NTFS hardlinks). All agent CLI read commands (`tree`,
`search`, `get`, `db`, `asset`, `diff`, and `export --redacted`) SHALL read exclusively through `AgentReadView`
(`new DatabaseSync(vaultDbFile, { readOnly: true })` with `PRAGMA busy_timeout = 5000` and `PRAGMA query_only = ON`)
without reading or decrypting `credentials.json`, creating missing database files, or importing `VaultStore` /
`node:sqlite` directly (enforced by Oxlint `local/agent-read-boundary`).

#### Honest threat model

For a cooperative AI agent running under the same OS user, isolation is enforced by `AgentReadView`,
`local/agent-read-boundary`, zero credential access on read commands, and disjoint asset directories. Against an
untrusted sandboxed agent, use `nvault export --out <dir> --redacted` (or a future localhost read-only `/api/agent/*`
endpoint) rather than mounting `~/.notion-vault/`.

#### Scenario: Locked page excluded from FTS5 and agent body

- WHEN a page or ancestor branch is locked
- THEN `AgentReadView` reports `isSecretLocked: true`, `title: '[SECRET PAGE]'`, `redactedMarkdown: ''`, omits raw page
  title and body from `agent_search_fts` (indexing only redacted `agentHint` in `body`), hides linked databases and
  locked rows, and masks secret asset metadata (`originalName`, `mime`, `ext`, `sha256`, `sizeBytes`, `publicPath`)

#### Scenario: Parent lookup gap retains branch lock

- WHEN a synced page snapshot returns no `parentId` and no `discoveredParentId` while an existing `parentId` is stored
- THEN sync preserves the existing `parentId` so child pages never lose inherited branch locks

### Requirement: Five manual protection levels including arbitrary phrase hiding

Users SHALL be able to protect (a) a page or branch, (b) inline `{{secret:...}}` and block `:::secret ... :::` spans,
(c) arbitrary classified phrases (`secret_phrases`, scoped to one page or globally across the profile) selected directly
in Reader mode without modifying Markdown or triggering `edited`/`diverged` sync states, (d) individual images and
non-image file attachments, and (e) database columns (masking cells as `[REDACTED:column]`, clearing `options` on secret
`select`/`multi_select`/`status` columns, and masking linked database row page titles when the database `title` column
is secret).

#### Scenario: Classified phrase hidden from AI while readable by human

- WHEN a user highlights an arbitrary phrase or name inside Reader mode and chooses Hide from AI (page or global)
- THEN the human continues reading the text clearly highlighted as classified, the page remains `synced`, and
  `AgentReadView` (`getPage`, `search`, `db`, `export --redacted`) replaces every occurrence with `[REDACTED:secret]`

#### Scenario: Secret database column masked including options and title column

- WHEN a `select`, `multi_select`, `status`, or `title` database column is marked secret
- THEN cell values render as `[REDACTED:column]`, `schema.options` is emptied for that column, and linked row page
  titles are masked in `AgentReadView`

#### Scenario: Secret file attachment redacted and never re-leaked

- WHEN a file attachment is marked secret or flagged by `inspectAssetForSecrets`
- THEN downloads stage in `assets-private/.staging/<uuid>.tmp` and are scanned BEFORE publishing, `reconcileBlobTier`
  places the single physical copy strictly in `assets-private/`, references become `[REDACTED:asset#<id>]`, and repeat
  syncs MUST NEVER copy a hidden file back into `assets-public/`

### Requirement: Fail-closed auto-detector and redactor

On every sync, local edit, and `AgentReadView` read, secret detection and redaction SHALL cover page bodies, page
`title`, `agentHint`, database titles/schemas/cells, and text/config/JSON attachments (including quoted JSON keys, URI
passwords, values starting with `example` that are not exact placeholders, nested `:::toggle` blocks inside
`:::secret`, unclosed `{{secret:` spans, and overlapping block/inline/literal spans). `assetScanner` SHALL scan `.json` files, `secret_phrases`, and large text files (`> 2.5 MB`, up to `64 MB`) in
overlapping byte-safe UTF-8 chunks with `StringDecoder`, carrying multi-line PEM block state and long literal/phrase
boundaries across chunks, normalizing CRLF, and failing closed on unreadable text files or NUL bytes inside high-risk
text/config/JSON files.

Global `secret_rules` SHALL clear `secret_value` on `'allowed'` rows and redact confirmed values across all formatting
regardless of length. `agent_search_fts` SHALL use `content='', contentless_delete=1` (`detail=full`,
`tokenize='unicode61'`, `rowid = pages.doc_id`), keeping Cyrillic U+0439/U+0451 distinct from U+0438/U+0435, folding
Latin diacritics (`café` ↔ `cafe`), splitting on `-`/`_`, and generating snippets mapped to raw source offsets across
combining marks. It SHALL be updated atomically inside `BEGIN IMMEDIATE ... COMMIT` transactions, and queried with
`bm25(agent_search_fts, 5.0, 1.0)` over `<= 20` hits. `GET /api/assets/:id` SHALL emit `Cache-Control: private, no-store`.

#### Scenario: Pending finding and un-scanned content redacted immediately

- WHEN a page contains a secret (even if `project`/detection has not persisted findings yet, or in `title`/`agentHint`)
- THEN `AgentReadView` redacts the raw secret in both returned output and `agent_search_fts`

#### Scenario: Global secret and secret phrase propagate across pages and files

- WHEN a user confirms a finding globally or adds a global secret phrase
- THEN matching values on all pages, database cells, and scannable text/JSON attachments are redacted in
  `AgentReadView`, removed from `agent_search_fts`, and moved to `assets-private/` (skipping binary MIME/extensions)

### Requirement: Honest dual-link agent feedback

When an agent requests a locked page, redacted fragment, or secret asset, the CLI SHALL explicitly state that the item
is protected for human viewing only and return both `localUrl` and `notionUrl` plus `syncedAt` and `remoteEditedAt`.
Blocked `nvault asset <id>` and `nvault diff <url-or-id>` calls (on locked pages or pages with unresolved hidden blocks)
SHALL exit with code `4`.

#### Scenario: Locked asset returns code 4 and dual links

- WHEN `nvault asset <secret-id>` is invoked
- THEN stdout/stderr identifies the asset as `[REDACTED]` with `localUrl` and `notionUrl`, and exit code is `4`

### Requirement: Safe AI search hints and block-level hiding

Users SHALL be able to attach a safe human-authored `agentHint` to a page so hidden-from-AI pages remain discoverable
via `nvault search` without indexing page body content (and with any secret inside `agentHint` redacted). Users SHALL
also be able to hide individual top-level Notion blocks by stable `block_id` across both `session` and `official-api`
drivers using compact `remote_block_map` storage in `page_bodies` (with `local_blocks_json` in `page_local_edits` when
edited).

#### Scenario: Locked page with hint is discoverable without leaking content

- WHEN a locked page has an `agentHint` describing its topic and secret body text
- THEN `AgentReadView.search` matches the hint while searching body text returns zero results and `redactedMarkdown`
  stays empty

### Requirement: Secret redaction parity for image captions and layout query parameters

Secret detection, classified-phrase hiding, and `AgentReadView` redaction SHALL inspect image captions (including rich
formatted captions) and redact secrets or hidden phrases inside captions while keeping human Reader highlights
functional.

When an image asset is secret (page lock, branch lock, manual hide, or auto-detected), `AgentReadView` and
`export --redacted` SHALL redact the entire image reference including its `?align=...`, `width=...`, and `fullWidth=1`
query parameters and caption text into `[REDACTED:asset#<id>]` without leaking the caption or asset metadata.

#### Scenario: Secret inside public image caption is redacted for agents

- WHEN a public image carries a rich caption containing a confirmed secret or hidden phrase
- THEN `AgentReadView` replaces the secret/phrase inside the caption with its redaction placeholder while humans
  still see the formatted caption in the web reader

#### Scenario: Secret image with alignment query and caption redacts completely

- WHEN an image referenced as `![Sensitive diagram](nvault-asset://<id>?align=right&width=400)` is marked secret
- THEN `AgentReadView` and `export --redacted` emit `[REDACTED:asset#<id>]` with no leftover layout query parameters
  or caption text

### Requirement: Per-person AI isolation

Users SHALL be able to mark any individual record in `users` as hidden from AI (`is_secret = 1`). When a person is
hidden, they SHALL receive a permanent sequential local pseudonym (`PERSON_01`, `PERSON_02`, ...) stored in
`user_privacy` (never exporting the real Notion user ID to AI and retaining the assigned pseudonym even if the person is
later unhidden and hidden again). `AgentReadView` (`getPage`, `listPages`, `search`, `getDatabase`, `listDatabases`,
`getAsset`), FTS5 search indexing (including redacted embedded database rows and row properties), and scannable
text/JSON attachment scanning (`assets-private/`) SHALL redact `@name`, `name`, `email`, previous/manual aliases, and
Notion user `id` for that person into their `PERSON_NN` pseudonym.

When a user's `name` or `email` changes during sync, previous values SHALL be automatically retained as protected
aliases in `user_privacy.aliases_json`; users MAY also add or edit manual aliases. People references in database cells
(`database_row_people`) and page authors/editors (`page_authors`) SHALL be bound by internal Notion user ID so homonyms
and comma-containing names never collide. Multi-person database cells MUST mask only hidden people while keeping
visible people readable.

When no namesake shares the same normalized name in `users`, bare-text mentions without `@` SHALL auto-redact to
`PERSON_NN`. When two or more directory records share the same normalized name, ID-bound locations (`@`-mentions,
database cells, authors) SHALL resolve by ID, while bare-text mentions without `@` MUST NOT be guessed silently and
SHALL surface as pending namesake warnings (`namesake_decisions`) offering explicit per-page choices
(`hide` as `PERSON_NN` or `allow`). Page-level overrides in `page_user_overrides` (`show` / `hide`) SHALL take
precedence over the global `users.is_secret` flag (with reset back to global).

`AgentReadView`'s policy generation hash SHALL include `users`, `user_privacy`, `page_user_overrides`,
`namesake_decisions`, `finding_boundaries`, `database_row_people`, and `page_authors` when those tables exist so
redacted exports detect privacy changes.

#### Scenario: Hidden person redacted to permanent PERSON_01 across prose, database rows, search, and attachments

- WHEN `Bob Jones` is marked `is_secret = 1`, later unhidden, and hidden again
- THEN he retains `PERSON_01`, `AgentReadView` masks `@Bob Jones`, `Bob Jones`, his email, aliases, and user ID as
  `PERSON_01` in page bodies, database cells (`"Alice Smith, Bob Jones"` becomes `"Alice Smith, PERSON_01"`), titles,
  and hints; `agent_search_fts` matches `PERSON_01` across both prose pages and database rows while returning zero hits
  for `Bob Jones`; and text attachments mentioning `Bob Jones` are placed in `assets-private/`

#### Scenario: Homonym bare-text mention waits for explicit decision and page override beats global

- WHEN two users share the name `Alex Smith` (one hidden as `PERSON_01`, one visible) and a page contains bare text
  `Alex Smith` without `@`
- THEN `AgentReadView` leaves the undecided bare-text mention unguessed and surfaces a namesake warning until the user
  chooses `hide` as `PERSON_01` or `allow`, and setting a page-level `show` override for `PERSON_01` reveals that
  person only on that page while keeping `PERSON_01` on all other pages

### Requirement: Per-secret redaction boundaries and import privacy defaults

Each auto-detected finding fingerprint SHALL support selectable redaction boundaries stored in `finding_boundaries`,
defaulting to `secret_only` (for example, inside `DATABASE_URL=postgres://user:pass@host:5432/db`, only `pass` is
redacted while parameter name, host, and port `5432` remain visible to AI). URI findings SHALL support `secret_only`,
`credentials`, `full_url`, and `full_value`; key-value findings SHALL support `secret_only` and `full_value`.

Workspace metadata (`privacy_import_defaults`) SHALL store 4 import/setup defaults: `hideSecretsValueOnly` (default
`true`), `hideNewPeople` (default `false`), `hideSecretTextAssets` (default `true`), and `hideExtraContacts` (default
`false`, enabling optional email/phone detection during secret scanning).

#### Scenario: DATABASE_URL defaults to password-only boundary

- WHEN a page contains `DATABASE_URL=postgres://app:s3cr3t@db.internal:5432/main`
- THEN default `secret_only` boundary redacts only `s3cr3t`, keeping `DATABASE_URL=postgres://app:` and
  `@db.internal:5432/main` readable to AI unless the user selects a wider boundary

### Requirement: Secret redaction of database view metadata

`redactDatabaseForAgentDb` and `GET /api/databases/:id?view=ai` SHALL redact `view.name` and string filter values using
active secret rules/phrases/hidden people, remove secret columns from `view.properties`, `view.sorts`, and
`view.groupBy`, and strip filter leaf rules referencing secret columns. `AgentReadView` policy generation hashing
SHALL include `database_views` when the table exists.

#### Scenario: Secret column and filter values do not leak through database views

- WHEN a database has a secret column referenced by a view's `properties`, `sorts`, `groupBy`, and `filter`
- THEN `AgentReadView.getDatabase` and `GET /api/databases/:id?view=ai` omit that column and its filter rule from the
  returned view metadata

### Requirement: Comment privacy isolation in AI views

Page discussions and comments SHALL follow the same secret isolation rules as page content in AI views and
`AgentReadView` policy generation.

#### Scenario: Locked page and secret author/phrase redaction in comments

- WHEN a page is effectively secret-locked or a comment references a secret person, confirmed secret value, or secret
  phrase
- THEN locked pages return no discussions, secret authors are replaced with their pseudonym (or `[REDACTED:person]`),
  secret values and phrases are redacted in both quoted context and comment body, and `computePolicyGeneration` tracks
  `page_discussions` and `page_comments`

### Requirement: CLI basicAuth flag detection and row property AI redaction

The secret detector SHALL match `--basicAuth user@secret`, `--basic-auth user:secret`, `--user user:secret`, and `-u
user:secret` (quoted or unquoted) flags and redact the password/secret portion in both pages and comments while skipping
template identifiers and pure numeric UID:GID pairs. Key-value secret detection (`kv_secret`) SHALL stop unquoted values
at URL query and Markdown link delimiters (`&`, `)`, `>`), verify opening quote parity on the line before quoted
values so string concatenation (`"?auth_token=" + token + "&..."`) is not misread as a quoted secret, and ignore bare
code variable/type identifiers (`password`, `token`, `Response`), dotted member accesses (`GetCreds.password`), and
leading-slash paths (`/etc/passwd`). On `AgentReadView` and `clean` HTML reads, stale `pending` rule findings no longer
emitted by `detectSecrets` SHALL be skipped while `confirmed` findings remain enforced. Compound underscored or
hyphenated `AgentReadView.search` tokens (such as `PERSON_01` or `auth_token`) SHALL require contiguous sub-token
matching rather than matching unrelated words far apart on the same page. `GET /api/pages/:id?view=ai` SHALL redact
`rowProperties` identically to database views (locked databases return `null`, secret columns become
`[REDACTED:column]`, hidden people become `PERSON_NN`).

#### Scenario: Comment containing basicAuth credentials is redacted in AI view

- WHEN a page or comment contains `--basicAuth user@s3cr3tpass` or `curl -u "client99:S3cr3tOAuthVal99"`, alongside
  `"?auth_token=" + token + "&lang=ru"`, `?auth_token=TOKEN&lang=ru`, and `this.password = password;`
- THEN `redactPageDiscussionsForAgentDb`, `AgentReadView`, and `GET /api/pages/:id?view=ai` redact `s3cr3tpass` and
  `S3cr3tOAuthVal99` while leaving the code concatenation, short URL placeholder, and variable assignment unredacted

### Requirement: Public-only AI attachment responses

AI file and thumbnail requests SHALL reject effectively secret attachments before download and after classification
with a generic HTTP 403, and SHALL serve only public sources.

#### Scenario: A download becomes secret

- WHEN a newly downloaded file is classified as secret
- THEN neither the bytes nor a thumbnail are returned to the AI request
