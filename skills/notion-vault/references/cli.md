# CLI reference

Both `notion-vault` and `nvault` run the same CLI binary. Commands that accept `--json` print deterministic JSON to stdout while writing diagnostics and update notices to stderr. Interactive `init` writes its prompts and `[y/N]` path confirmation to stdout before printing its final JSON report; `update` streams `npm` output and `ui` runs the foreground HTTP server.

## Global flags

Global flags work on every command. Single-dash short flags (`-h`, `-v`) fail with exit code `2`. Boolean flags accept `--flag`, `--flag=true`, and `--flag=false`.

| Flag               | Purpose                                                               |
| ------------------ | --------------------------------------------------------------------- |
| `--profile <name>` | Select a profile explicitly (case-insensitive directory resolution)   |
| `--config <path>`  | Path to an explicit `profile.json` file (`~` expanded)                |
| `--lang <en\|ru>`  | Override CLI output language (`en` or `ru`)                           |
| `--host <ip>`      | Override `ui.host` (`127.0.0.1`, `localhost`, `::1`) for UI and links |
| `--port <n>`       | Override `ui.port` (`0..65535`) for UI and generated `localUrl` links |
| `--json`           | Print machine-readable JSON to stdout on non-interactive commands     |
| `--help`           | Print CLI usage (also `nvault help`)                                  |
| `--version`        | Print package version (also `nvault version`)                         |

## Commands

| Command                                                                                                                               | Description                                                                                                                                                                  | Data source                            |
| ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `init [--lang en\|ru]`                                                                                                                | Prompt for scope, optional folder path, agent directories, and `[y/N]` confirmation on stdout, then print JSON install report                                                | `~/.notion-vault/skills-registry.json` |
| `update`                                                                                                                              | Run `npm i -g @rizias/notion-vault@latest` and return npm's exit code                                                                                                        | npm                                    |
| `config [show] [--json]`                                                                                                              | Inspect resolved config, active profile source, bound folders, paths, and credential `set` or `unset` status                                                                 | Config files (never prints secrets)    |
| `config init [--profile <name>] [--description <text>] [--json]`                                                                      | Create missing `config.json`, `profile.json`, and `credentials.json` files without overwriting existing ones                                                                 | Config files                           |
| `config use <profile> [--json]`                                                                                                       | Set the default active profile in `config.json#profile`                                                                                                                      | Config files                           |
| `config rename <old> <new> [--description <text>] [--json]`                                                                           | Atomically rename `profiles/<old>/` to `profiles/<new>/` and rewrite active profile and `bindings` (`sync.lock` guarded)                                                     | Config files                           |
| `config describe <profile> <description> [--description <text>] [--json]`                                                             | Update `profile.json#description` (up to 200 characters) without touching credentials or SQLite                                                                              | Config files                           |
| `config bind [profile] [--json]`                                                                                                      | Bind the current working directory to `[profile]` (defaults to the active profile) in `config.json#bindings`                                                                 | Config files                           |
| `config unbind [--json]`                                                                                                              | Remove the current working directory binding from `config.json#bindings`                                                                                                     | Config files                           |
| `config profiles [--json]`                                                                                                            | List all profiles with descriptions, active flag, and bound directory counts                                                                                                 | Config files                           |
| `auth set <server> --kind <session\|official-api> [--origin <url>] [--token-v2 <v>\|--cookie <v>\|--api-token <v>\|--stdin] [--json]` | Save server credentials and set `defaultServer` when unset                                                                                                                   | `credentials.json` and `profile.json`  |
| `auth status [--json]`                                                                                                                | Report configured servers and credential `set` or `unset` status and source without printing secret values                                                                   | Config files                           |
| `scope [list] [--json]`                                                                                                               | List configured sync scopes (`nvault scope` defaults to `scope list`)                                                                                                        | `vault.sqlite`                         |
| `scope add <url-or-id> [--server <name>] [--label <text>] [--db-depth all\|smart\|table_only\|recent_days] [--db-days <n>] [--json]`  | Add a root page or branch scope (defaults: `--server` uses `defaultServer` or `"main"`, `--db-depth all` for 100% full archive, `--db-days 30`)                              | `vault.sqlite`                         |
| `scope set-depth <id> <all\|smart\|table_only\|recent_days> [--json]`                                                                 | Update database card sync depth on an existing scope in place                                                                                                                | `vault.sqlite`                         |
| `scope remove <id> [--json]`                                                                                                          | Remove a sync scope by its 8-character scope ID                                                                                                                              | `vault.sqlite`                         |
| `scope discover [--server <name>] [--json]`                                                                                           | List accessible root workspace pages from Notion                                                                                                                             | Notion read-only API                   |
| `sync [--page <url-or-id>] [--branch <url-or-id>] [--scope <id>] [--force] [--json]`                                                  | Run read-only scoped, branch, or single-page sync (exits `1` only when `errors > 0` and `synced + skipped === 0`)                                                            | Notion to `vault.sqlite`               |
| `tree [--root <url-or-id>] [--depth <n>] [--json]`                                                                                    | Print the page hierarchy with database rows excluded (accepts Notion URL or UUID; optional positive `--depth <n>`)                                                           | `AgentReadView` (`{ readOnly: true }`) |
| `search <query...> [--limit <n>] [--json]`                                                                                            | Run `bm25` FTS5 search across unlocked pages and database rows (joins multi-word positionals; clamps `--limit` to `1..20`)                                                   | `AgentReadView` (`{ readOnly: true }`) |
| `get <url-or-id> [--json]`                                                                                                            | Read sanitized page Markdown, dual links, sync timestamps, asset records, and redaction summary                                                                              | `AgentReadView` (`{ readOnly: true }`) |
| `db [list] [--json]`                                                                                                                  | List synced unlocked databases (`nvault db` defaults to `db list`)                                                                                                           | `AgentReadView` (`{ readOnly: true }`) |
| `db show <url-or-id> [--filter col=val] [--sort col] [--json]`                                                                        | Inspect database schema and rows (no `db query` subcommand; `--filter` matches key or display name case-insensitively; `--sort` sorts ascending)                             | `AgentReadView` (`{ readOnly: true }`) |
| `asset <id> [--json]`                                                                                                                 | Resolve the local file path inside `assets-public/` (read-only, never downloads; exits `3` when missing, `4` when secret)                                                    | `AgentReadView` and `assets-public/`   |
| `diff <url-or-id> [--mode base-local\|base-remote\|local-remote] [--json]`                                                            | Compare redacted Markdown versions (default `--mode local-remote`; exits `4` on locked pages or unresolved hidden blocks)                                                    | `AgentReadView` (`{ readOnly: true }`) |
| `export [--format markdown] --out <dir> [--redacted] [--keep-markers] [--json]`                                                       | Export Markdown and Obsidian files with asset rewriting and `.nvault-export-manifest.json` pruning (`--keep-markers` requires Markdown; omitting `--redacted` is human-only) | `AgentReadView` (`--redacted`)         |
| `export --format html --out <path> [--page <url-or-id>] [--clean] [--subpages] [--json]`                                              | Export standalone `.html` or offline subtree folder (`--clean`, `--page`, `--subpages` require `--format html`; omitting `--clean` is human-only; exits `4` on locked root)  | `AgentReadView` (`--clean`)            |
| `ui [--host <ip>] [--port <n>] [--app]`                                                                                               | Start the localhost web reader and editor (`--app` opens a standalone browser app window)                                                                                    | Local HTTP server                      |
| `open <notion-url-or-id> [--no-browser] [--json]`                                                                                     | Resolve a Notion URL (`?p=`, `?v=`, `#block`) or UUID offline across local company profiles, mask CLI title via `AgentReadView`, and open in the Web UI                      | `AgentReadView` + read-only SQLite     |
| `shortcut [install\|uninstall] [--target-dir <dir>] [--json]`                                                                         | Install or remove a zero-console desktop launcher on Windows (`.lnk`), macOS (`.app`), or Linux (`.desktop`)                                                                 | Local OS desktop integration           |

## Multi-company profile workflow

Profile resolution checks `--config <path>`, `--profile <name>`, `NOTION_VAULT_PROFILE`, the longest matching directory in `config.json#bindings` (case-insensitive on case-insensitive filesystems such as NTFS and default macOS APFS), `config.json#profile`, and finally `default`.

Isolate each company into `~/.notion-vault/profiles/<company>/vault.sqlite` and bind project repositories so commands select the matching vault automatically:

```bash
nvault config rename default company-a --description "Company A Engineering"
nvault config init --profile company-b --description "Company B Client Workspace"

cd ~/work/company-a-service && nvault config bind company-a
cd ~/work/company-b-app && nvault config bind company-b

nvault config profiles --json
```

## Profile fields and environment variables

Scalar settings resolve in order: CLI flag, `NOTION_VAULT_*` environment variable, `profile.json` field, then built-in default. `<NAME>` is the uppercase server key from `profile.json#servers` with non-alphanumeric characters replaced by `_` (for example, `main` becomes `MAIN` and `corp-eu` becomes `CORP_EU`).

| `profile.json` field / scope  | Environment variable                       | Default                 | Constraints and behavior                                    |
| ----------------------------- | ------------------------------------------ | ----------------------- | ----------------------------------------------------------- |
| _(state root directory)_      | `NOTION_VAULT_HOME`                        | `~/.notion-vault`       | Root state directory (`~` expanded)                         |
| _(selected profile)_          | `NOTION_VAULT_PROFILE`                     | `config.json#profile`   | Active profile name override                                |
| `description`                 | _(file or `config describe`)_              | `""`                    | Profile label up to 200 characters                          |
| `language`                    | `NOTION_VAULT_LANGUAGE`                    | `en`                    | CLI and UI language (`en` or `ru`)                          |
| `ui.host`                     | `NOTION_VAULT_UI_HOST`                     | `127.0.0.1`             | Loopback bind host (`127.0.0.1`, `localhost`, or `::1`)     |
| `ui.port`                     | `NOTION_VAULT_UI_PORT`                     | `4321`                  | Port (`0..65535`) for `nvault ui` and `localUrl` links      |
| `defaultServer`               | _(file or `auth set`)_                     | auto                    | Default server key when `servers` has multiple entries      |
| `limits.requestTimeoutMs`     | `NOTION_VAULT_REQUEST_TIMEOUT_MS`          | `30000`                 | Per-request Notion HTTP timeout (`1..300000` ms)            |
| `limits.downloadTimeoutMs`    | `NOTION_VAULT_DOWNLOAD_TIMEOUT_MS`         | `600000`                | Per-asset download timeout (`1..3600000` ms)                |
| `limits.lockTimeoutMs`        | `NOTION_VAULT_LOCK_TIMEOUT_MS`             | `5000`                  | Inter-process file lock timeout (`1..60000` ms)             |
| `limits.assetMaxBytes`        | `NOTION_VAULT_ASSET_MAX_BYTES`             | `2147483648`            | Maximum streamed attachment size in bytes (`2 GiB` default) |
| `limits.searchLimitDefault`   | `NOTION_VAULT_SEARCH_LIMIT_DEFAULT`        | `20`                    | Default FTS5 hit limit (`1..200`; agent CLI clamps `1..20`) |
| `servers.<name>.kind`         | _(file or `auth set`)_                     | required                | Driver kind (`session` or `official-api`)                   |
| `servers.<name>.origin`       | `NOTION_VAULT_SERVER_<NAME>_ORIGIN`        | `https://www.notion.so` | Notion workspace origin URL                                 |
| `servers.<name>.rateLimitMs`  | `NOTION_VAULT_SERVER_<NAME>_RATE_LIMIT_MS` | `350`                   | Minimum delay between Notion read calls (`0..60000` ms)     |
| `credentials.<name>.tokenV2`  | `NOTION_VAULT_SERVER_<NAME>_TOKEN_V2`      | unset                   | Notion `token_v2` session cookie value                      |
| `credentials.<name>.cookie`   | `NOTION_VAULT_SERVER_<NAME>_COOKIE`        | unset                   | Full Notion session `Cookie` header                         |
| `credentials.<name>.apiToken` | `NOTION_VAULT_SERVER_<NAME>_API_TOKEN`     | unset                   | Official Notion API integration token                       |
| _(shortcut target dir)_       | `NOTION_VAULT_SHORTCUT_DIR`                | OS default              | Target directory override for `nvault shortcut`             |
| _(Windows DPAPI toggle)_      | `NOTION_VAULT_DISABLE_DPAPI`               | unset                   | Set to `1` to skip Windows DPAPI wrapping in `credentials`  |

## Exit codes

| Code | Constant         | Meaning                                                                                                                                                                                     |
| ---- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | `EXIT_OK`        | Command succeeded (`nvault get` on a locked page also exits `0` with `isSecretLocked: true` and `markdown: null`)                                                                           |
| `1`  | `EXIT_RUNTIME`   | Runtime, network, lock contention (`config rename` while `sync.lock` is active), or sync failure (`errors > 0`, `0` synced)                                                                 |
| `2`  | `EXIT_USAGE`     | Invalid flags or arguments, invalid or colliding profile name, missing explicit `--profile` or `--config`, or schema error                                                                  |
| `3`  | `EXIT_NOT_FOUND` | Requested page, database, scope, offline Notion URL, or public asset file does not exist locally                                                                                            |
| `4`  | `EXIT_REDACTED`  | Blocked by secret policy: `nvault asset <id>` on a secret asset, `nvault diff <id>` on a locked or hidden-block page, or `nvault export --format html --clean --page <id>` on a locked page |

## JSON output shapes

- **`init` (final line block after interactive prompts)**: `{ "skills": ["notion-vault"], "installed": ["..."], "skipped": [{ "path": "...", "reason": "foreign-files" | "unavailable" | "failed" }], "pruned": ["..."] }`
- **`config [show] --json`**: `{ "profile": "company-a", "profileSource": "flag" | "env" | "binding" | "config" | "default", "description": "...", "bindings": ["..."], "paths": { "globalConfig": "...", "globalConfigExists": true, "profileFile": "...", "profileFileExists": true, "credentialsFile": "...", "credentialsFileExists": true, "vaultDbFile": "..." }, "language": { "value": "en", "source": "..." }, "ui": { "host": { "value": "127.0.0.1", "source": "..." }, "port": { "value": 4321, "source": "..." } }, "limits": { ... }, "defaultServer": "main" | null, "servers": [{ "name": "main", "kind": "session", "origin": { "value": "https://www.notion.so", "source": "..." }, "rateLimitMs": { "value": 350, "source": "..." }, "credentials": { "tokenV2": { "set": true, "source": "file" }, "cookie": { "set": false, "source": "unset" }, "apiToken": { "set": false, "source": "unset" } } }] }`
- **`config init --json`**: `{ "profile": "company-a", "paths": { "stateDir": "...", "globalConfigFile": "...", "profileDir": "...", "profileFile": "...", "credentialsFile": "...", "notesFile": "...", "vaultDbFile": "...", "privateAssetsDir": "...", "publicAssetsDir": "...", "skillsRegistryFile": "..." } }`
- **`config use <profile> --json`**: `{ "profile": "company-a" }`
- **`config rename <old> <new> --json`**: `{ "ok": true, "oldProfile": "default", "profile": "company-a", "description": "Company A", "active": true, "updatedBindings": ["..."] }`
- **`config describe <profile> <text> --json`**: `{ "ok": true, "profile": "company-a", "description": "Company A" }`
- **`config bind [profile] --json`**: `{ "directory": "...", "profile": "company-a" }`
- **`config unbind --json`**: `{ "directory": "...", "removed": true }`
- **`config profiles --json`**: `{ "profiles": [{ "name": "company-a", "description": "Company A", "active": true, "boundDirs": 1 }] }`
- **`auth status --json`**: `{ "servers": [{ "name": "main", "kind": "session", "origin": "https://www.notion.so", "credentials": { "tokenV2": { "set": true, "source": "file" }, "cookie": { "set": false, "source": "unset" }, "apiToken": { "set": false, "source": "unset" } } }] }`
- **`auth set ... --json`**: `{ "ok": true, "server": "main", "kind": "session" }`
- **`scope [list] --json`**: `{ "scopes": [{ "id": "a1b2c3d4", "serverName": "main", "rootPageId": "...", "label": "...", "dbDepth": "all", "dbDays": 30, "createdAt": "..." }] }`
- **`scope add ... --json` / `scope set-depth ... --json`**: `{ "scope": { "id": "a1b2c3d4", "serverName": "main", "rootPageId": "...", "label": "...", "dbDepth": "all" | "smart" | "table_only" | "recent_days", "dbDays": 30, "createdAt": "..." } }`
- **`scope remove <id> --json`**: `{ "removed": true, "id": "a1b2c3d4" }`
- **`scope discover --json`**: `{ "roots": [{ "id": "...", "title": "Engineering", "workspaceId"?: "..." }] }`
- **`sync --json`**: `{ "synced": 12, "skipped": 40, "diverged": 0, "errors": 0, "details": [] }`
- **`tree --json`**: `{ "tree": [{ "id": "...", "title": "Engineering", "isSecretLocked": false, "syncStatus": "synced", "children": [] }] }`
- **`search <query> --json`**: `{ "query": "PERSON_01", "results": [{ "id": "...", "title": "Runbook", "isSecretLocked": false, "agentHint"?: "...", "snippet": "...", "localUrl": "http://127.0.0.1:4321/page/...", "notionUrl": "https://www.notion.so/...", "syncedAt": "...", "remoteEditedAt": "..." }] }`
- **`get <id> --json` (unlocked, exit `0`)**: `{ "id": "...", "parentId": "..." | null, "title": "Runbook", "isSecretLocked": false, "syncStatus": "synced", "localUrl": "...", "notionUrl": "...", "syncedAt": "...", "remoteEditedAt": "...", "redactions": [{ "index": 1, "kind": "inline" | "block" | "auto" | "asset" | "phrase", "placeholder": "[REDACTED:secret#1]", "localUrl": "...#secret-1", "notionUrl": "...", "detail"?: "..." }], "assets": [{ "id": "...", "originalName": "arch.png", "mime": "image/png", "sizeBytes": 1024, "isSecret": false, "publicPath": "..." } | { "id": "...", "originalName": "[REDACTED FILE]", "isSecret": true, "localUrl": "...", "notionUrl": "...", "publicPath": null }], "markdown": "..." }`
- **`get <id> --json` (locked, exit `0`)**: `{ "id": "...", "parentId": "..." | null, "title": "[SECRET PAGE]", "isSecretLocked": true, "agentHint": "..." | null, "notice": "...", "localUrl": "...", "notionUrl": "...", "syncedAt": "...", "remoteEditedAt": "...", "markdown": null, "redactions": [] }`
- **`db [list] --json`**: `{ "databases": [{ "id": "...", "pageId": "..." | null, "blockId": "..." | null, "viewIds": ["..."], "title": "Tasks", "schema": { ... }, "views"?: [...], "secretColumns": ["..."], "syncedAt": "..." | null, "revision": 1 }] }`
- **`db show <id> --json`**: `{ "database": { "id": "...", "pageId": "..." | null, "blockId": "..." | null, "viewIds": ["..."], "title": "Tasks", "schema": { "<colKey>": { "name": "Status", "type": "status", "isSecret"?: true, "options"?: [...], "groups"?: [...] } }, "views"?: [...], "secretColumns": ["..."], "syncedAt": "..." | null, "revision": 1 }, "rows": [{ "id": "...", "databaseId": "...", "pageId": "..." | null, "title": "...", "properties": { "<colKey>": "..." }, "remoteEditedAt": "..." | null, "syncedAt": "..." | null }] }`
- **`asset <id> --json` (public, exit `0`)**: `{ "id": "...", "isSecret": false, "path": "...", "localUrl": "...", "notionUrl": "..." }`
- **`asset <id> --json` (secret, exit `4`)**: `{ "id": "...", "isSecret": true, "notice": "...", "localUrl": "...", "notionUrl": "...", "syncedAt": "...", "remoteEditedAt": "...", "path": null }`
- **`diff <id> --json` (unlocked, exit `0`)**: `{ "id": "...", "syncStatus": "edited" | "diverged" | "synced", "mode": "local-remote", "redacted": false, "lines": [{ "kind": "context" | "add" | "remove", "text": "..." }], "hasConflicts": false, "syncedAt": "...", "remoteEditedAt": "...", "localUrl": "...", "notionUrl": "..." }`
- **`diff <id> --json` (locked, exit `4`)**: `{ "id": "...", "isSecretLocked": true, "notice": "...", "localUrl": "...", "notionUrl": "...", "syncedAt": "...", "remoteEditedAt": "..." }`
- **`export --out <dir> --redacted --json`**: `{ "outDir": "...", "pages": 24, "assets": 9, "redacted": true }`
- **`export --format html --out <path> [--page <id>] [--clean] [--subpages] --json`**: `{ "format": "html", "mode": "clean" | "original", "includeSubpages": false | true, "outPath": "...", "pages": 1, "assets": 2 }`
- **`open <url-or-id> [--no-browser] --json`**: `{ "id": "...", "title": "Roadmap" | "[SECRET PAGE]", "profile": "company-a", "localUrl": "http://127.0.0.1:4321/page/...?v=...#block-...", "notionUrl": "https://www.notion.so/...", "viewId"?: "...", "blockId"?: "...", "opened": true }`
- **`shortcut [install|uninstall] [--target-dir <dir>] --json`**: `{ "action": "install" | "uninstall", "platform": "win32" | "darwin" | "linux", "paths": ["..."] }`
