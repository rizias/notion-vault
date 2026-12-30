# @rizias/notion-vault

**English** | [Русский](README.ru.md)

<img src="docs/assets/icon.svg" width="72" height="72" alt="Notion Vault" align="left" />

[![GitHub: rizias/notion-vault](https://img.shields.io/badge/github-rizias%2Fnotion--vault-181717?logo=github)](https://github.com/rizias/notion-vault)
[![Node.js >= 22.18.0](https://img.shields.io/badge/node-%3E%3D22.18.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Platform: Windows | macOS | Linux](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D4)](#installation-and-quick-start)
[![Notion: Read-Only](https://img.shields.io/badge/Notion-Read--Only-000000?logo=notion&logoColor=white)](#scope-and-non-goals)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Notion Vault** (`notion-vault` / `nvault`) saves selected Notion sections into a local database on your machine with instant full-text search (sub-`2 ms` local lookups, `~3 ms` median redacted page reads, `< 250 ms` UI `/api/state` and `/api/tree` p50 at `5,000` pages) so you can read docs offline and let AI coding agents query project notes without exposing credentials, secrets, or employee names.

<br clear="left" />

## Table of contents

- [Why Notion Vault](#why-notion-vault)
- [Architecture](#architecture)
- [Installation and quick start](#installation-and-quick-start)
- [Multi-company workspaces](#multi-company-workspaces)
- [Configuration and environment variables](#configuration-and-environment-variables)
- [CLI commands](#cli-commands)
- [Output contract and exit codes](#output-contract-and-exit-codes)
- [Agent skill and specifications](#agent-skill-and-specifications)
- [Scope and non-goals](#scope-and-non-goals)

## Why Notion Vault

- **Complete offline Notion archive with instant full-text search (sub-`2 ms` lookups, `~3 ms` median redacted reads, offline Notion URL opening).** Default `all` scope depth archives 100% of pages, multi-thousand-row relational matrix databases, every row card body and nested subpage, exact Notion view tabs (`Table`, `Board`, `List`, `Calendar`, `Gallery`), `KaTeX` math, Atom One code blocks, block-anchored discussion threads, and disk-streamed attachments up to `2 GiB` per file (optional `smart`, `recent_days`, and `table_only` depths available per scope). Paste any `https://www.notion.so/...` link into `Ctrl+K`, open `http://127.0.0.1:4321/?url=<link>`, or run `nvault open <url>` to jump directly to the local page, `?v=` view, or `#block` anchor.
- **Database-level AI secret isolation (`AgentReadView` vs raw MCP servers or Markdown exports).** Detected keys, passwords, and secret text/JSON attachments are hidden from AI by default during sync (configurable right on the first-run onboarding screen and Settings). Humans read and edit full pages on `http://127.0.0.1:4321` with a 5-tab **Privacy & AI** workspace (duplicate secrets grouped out of the box across huge tables) and a live **AI View** toggle, while AI coding agents read strictly through SQLite `{ readOnly: true }` `AgentReadView` (`PRAGMA query_only = ON`) and `assets-public/`. API tokens, password boundaries inside `DATABASE_URL`, locked pages and blocks, secret database columns, highlighted classified phrases, employee names (`PERSON_01..NN`), and private comments are redacted in-process before reaching stdout, returning `localUrl` and `notionUrl` links for human handoff.
- **Read-only toward Notion by architecture.** Both the `session` driver (1-click isolated browser sign-in enforcing a 12-endpoint read-only allowlist) and the `official-api` driver never send mutating requests to Notion. Local Markdown edits live in a separate SQLite table with non-destructive 3-way diff and merge (`base` to `local`, `base` to `remote`, `local` vs `remote`) and revision history diffs, alongside clean standalone or linked-subtree HTML export (`Save HTML` and `nvault export --format html`) in full `original` or de-identified `clean` mode (`••••••••` masks and `Member 1..N` labels without AI review chrome).
- **Zero-Electron Node.js `>= 22.18.0` app across Windows, macOS, and Linux.** `nvault shortcut install` creates native desktop launchers without a console window (`.lnk`, `.app`, `.desktop`). Multi-company profiles (`nvault config rename default company-a`, `nvault config bind`) isolate each organization's `credentials.json`, `vault.sqlite`, asset directories, and parallel background sync loop per repository.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/ui-board-dark.png" />
  <img src="docs/screenshots/ui-reader-light.png" alt="Notion Vault local reader and Kanban board" width="100%" />
</picture>

<details>
  <summary>More screenshots: Database table, AI View, Privacy &amp; AI Hub, Sync Map</summary>
  <p align="center">
    <img src="docs/screenshots/ui-database-table.png" alt="Resizable wide database table with wrap and expand controls, teammate chips, secret column badge, and row comments" width="49%" />
    <img src="docs/screenshots/ui-ai-view.png" alt="Live AI View preview showing exact AgentReadView secret and PERSON_01 redactions" width="49%" />
  </p>
  <p align="center">
    <img src="docs/screenshots/ui-privacy-hub.png" alt="Full-screen Privacy and AI Hub with PERSON_01 pseudonyms, aliases, namesake guards, and revertible audit history" width="49%" />
    <img src="docs/screenshots/ui-sync-map.png" alt="Sync Map showing pages vs database cards, phase, throughput, ETA, auto-sync schedule, and branch exclusions" width="49%" />
  </p>
</details>

## Architecture

```mermaid
flowchart LR
  Notion["Notion (Read-Only)\nsession / official-api"] --> Sync["Two-Phase Scoped Sync\n100% Full Archive · 2 GiB Stream"]
  subgraph Profiles["Multi-Company Profiles (~/.notion-vault/profiles/{company}/ + config bind)"]
    Vault["vault.sqlite (FTS5)\n+ assets-public/ & assets-private/"]
    Privacy["Privacy & AI Hub\nPERSON_NN · Boundaries · Phrases · Comments"]
    Privacy --> Vault
  end
  Sync --> Vault
  Vault --> WebUI["Local Web UI (127.0.0.1:4321)\nHuman Reader/Editor + AI View"]
  Vault --> Gate["AgentReadView ({ readOnly: true })\nZero Credential Access · Redactor"]
  Gate --> CLI["AI Agent CLI\ntree / search / get / db / asset / diff / export --redacted"]
```

## Installation and quick start

Requires [Node.js >= 22.18.0](https://nodejs.org/) on Windows, macOS, or Linux:

```bash
npm install -g @rizias/notion-vault
```

### Desktop app on Windows, macOS, and Linux

Install a native zero-console launcher (`.lnk` on Windows Desktop and Start Menu, `~/Applications/Notion Vault.app` on macOS, `~/.local/share/applications/notion-vault.desktop` on Linux):

```bash
nvault shortcut install
```

Open **Notion Vault**, click **Sign in with Notion (Browser)** to authenticate in an isolated browser window without manual cookie copying, click **Discover my Notion pages** to select sections, and start syncing. Remove the launcher anytime with `nvault shortcut uninstall`.

### CLI quick start

```bash
nvault config init
nvault auth set main --kind session --stdin
nvault scope add https://www.notion.so/0123456789abcdef0123456789abcdef
nvault sync
nvault search "architecture" --json
nvault ui --app
```

## Multi-company workspaces

Keep multiple companies or clients isolated, each with its own `credentials.json`, `vault.sqlite`, asset folders, and parallel background sync loop:

1. **Rename `default` to your first company.** Run the CLI command or click the edit icon in the Web UI `ProfileSwitcher` header. Renaming closes only that profile's SQLite handle without interrupting syncs on other companies:
   ```bash
   nvault config rename default company-a --description "Company A Engineering"
   ```
2. **Add a second company profile and sign in.** Each browser sign-in uses an isolated temporary cookie jar so sessions never collide across accounts:
   ```bash
   nvault config init --profile company-b --description "Company B Workspace"
   ```
3. **Bind repository directories.** Commands and AI coding agents automatically select the matching company vault from the current working directory:
   ```bash
   cd ~/work/company-a-api && nvault config bind company-a
   cd ~/work/company-b-web && nvault config bind company-b
   ```

## Configuration and environment variables

State lives in `~/.notion-vault/` (`NOTION_VAULT_HOME`), with the default active profile and folder `bindings` in `config.json`. Each profile directory `profiles/<company>/` (`0700` on POSIX) stores `profile.json`, `credentials.json` (Windows DPAPI or POSIX `0600`), `vault.sqlite`, `assets-public/`, and `assets-private/`.

Profile resolution order: `--config <path>`, `--profile <name>`, `NOTION_VAULT_PROFILE`, longest matching path in `config.json#bindings`, `config.json#profile`, then `default`.

| Config field / scope          | Environment variable                       | Default                 | Description                                           |
| ----------------------------- | ------------------------------------------ | ----------------------- | ----------------------------------------------------- |
| _(state directory)_           | `NOTION_VAULT_HOME`                        | `~/.notion-vault`       | Root state directory (`~` expanded)                   |
| _(selected profile)_          | `NOTION_VAULT_PROFILE`                     | `config.json#profile`   | Active profile override                               |
| `description`                 | _(file or `config describe`)_              | `""`                    | One-line company or workspace label (up to 200 chars) |
| `language`                    | `NOTION_VAULT_LANGUAGE`                    | `en`                    | CLI and Web UI language (`en` or `ru`)                |
| `ui.host`                     | `NOTION_VAULT_UI_HOST`                     | `127.0.0.1`             | Loopback bind host (`127.0.0.1`, `localhost`, `::1`)  |
| `ui.port`                     | `NOTION_VAULT_UI_PORT`                     | `4321`                  | Port (`0..65535`) for `nvault ui` and `localUrl`      |
| `defaultServer`               | _(file or `auth set`)_                     | auto                    | Default server key when multiple servers exist        |
| `limits.requestTimeoutMs`     | `NOTION_VAULT_REQUEST_TIMEOUT_MS`          | `30000`                 | Per-request Notion HTTP timeout (`1..300000` ms)      |
| `limits.downloadTimeoutMs`    | `NOTION_VAULT_DOWNLOAD_TIMEOUT_MS`         | `600000`                | Per-asset download timeout (`1..3600000` ms)          |
| `limits.lockTimeoutMs`        | `NOTION_VAULT_LOCK_TIMEOUT_MS`             | `5000`                  | Inter-process file lock timeout (`1..60000` ms)       |
| `limits.assetMaxBytes`        | `NOTION_VAULT_ASSET_MAX_BYTES`             | `2147483648`            | Max streamed attachment size (`2 GiB` default)        |
| `limits.searchLimitDefault`   | `NOTION_VAULT_SEARCH_LIMIT_DEFAULT`        | `20`                    | Default FTS5 hit limit (`1..200`, agent CLI `<= 20`)  |
| `servers.<name>.kind`         | _(file or `auth set`)_                     | required                | Driver type (`session` or `official-api`)             |
| `servers.<name>.origin`       | `NOTION_VAULT_SERVER_<NAME>_ORIGIN`        | `https://www.notion.so` | Notion workspace origin URL                           |
| `servers.<name>.rateLimitMs`  | `NOTION_VAULT_SERVER_<NAME>_RATE_LIMIT_MS` | `350`                   | Minimum delay between Notion calls (`0..60000` ms)    |
| `credentials.<name>.tokenV2`  | `NOTION_VAULT_SERVER_<NAME>_TOKEN_V2`      | unset                   | Notion `token_v2` session value                       |
| `credentials.<name>.cookie`   | `NOTION_VAULT_SERVER_<NAME>_COOKIE`        | unset                   | Full session `Cookie` header                          |
| `credentials.<name>.apiToken` | `NOTION_VAULT_SERVER_<NAME>_API_TOKEN`     | unset                   | Official Notion API integration token                 |
| _(shortcut target dir)_       | `NOTION_VAULT_SHORTCUT_DIR`                | OS default              | Target directory override for `nvault shortcut`       |
| _(Windows DPAPI toggle)_      | `NOTION_VAULT_DISABLE_DPAPI`               | unset                   | Set to `1` to skip Windows DPAPI wrapping             |

## CLI commands

Global flags accepted on all commands: `--profile <name>`, `--config <path>`, `--lang <en|ru>`, `--host <ip>`, `--port <n>`, `--json`, `--help`, `--version`.

| Command                                                                  | Description                                                                                                          |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `init [--lang en\|ru]`                                                   | Interactively install the packaged skill into chosen scope and agent directories (`claude`, `codex`, `agents`)       |
| `update`                                                                 | Upgrade `@rizias/notion-vault` globally via npm                                                                      |
| `config [show\|init\|use\|rename\|describe\|bind\|unbind\|profiles]`     | Inspect settings without secrets, manage company profiles, rename profiles, or bind repository folders               |
| `auth set\|status`                                                       | Save or inspect server credentials (`session` or `official-api`) without echoing secret values                       |
| `scope [list\|add\|set-depth\|remove\|discover]`                         | Discover Notion roots and manage sync scopes and DB depth (`all` 100% archive, `smart`, `table_only`, `recent_days`) |
| `sync [--page\|--branch\|--scope\|--force]`                              | Run read-only two-phase incremental or targeted synchronization                                                      |
| `tree [--root <url-or-id>] [--depth <n>]`                                | Print clean page hierarchy via `AgentReadView` (database rows excluded, optional `--depth <n>`)                      |
| `search <query...> [--limit <n>]`                                        | Run `bm25` FTS5 search across unlocked pages, database rows, `PERSON_NN`, and `agentHint`                            |
| `get <url-or-id>`                                                        | Read sanitized Markdown, redaction summary, public and redacted assets, timestamps, and dual links                   |
| `db [list\|show <url-or-id>] [--filter col=val] [--sort col]`            | List databases or inspect schema and rows with secret columns and views masked                                       |
| `asset <id>`                                                             | Print local path in `assets-public/` (read-only, never downloads; exits `3` when missing, `4` when secret)           |
| `diff <url-or-id> [--mode base-local\|base-remote\|local-remote]`        | Compare redacted Markdown revisions (exits `4` on locked pages or unresolved hidden blocks)                          |
| `export --out <dir> [--redacted] [--keep-markers]`                       | Export Markdown and Obsidian notes with asset links and stale-file pruning (agents must pass `--redacted`)           |
| `export --format html --out <path> [--page <id>] [--clean] [--subpages]` | Export standalone or linked offline-subtree HTML (agents must pass `--clean`; exits `4` on locked root)              |
| `ui [--host <ip>] [--port <n>] [--app]`                                  | Launch localhost web reader, editor, Sync Map, Privacy & AI Hub, and 3-way diff UI                                   |
| `open <url-or-id> [--no-browser]`                                        | Resolve any Notion URL (`?p=`, `?v=`, `#block`) offline across company profiles and open it in the Web UI            |
| `shortcut [install\|uninstall] [--target-dir <dir>]`                     | Install or remove native zero-console desktop launchers on Windows, macOS, and Linux                                 |

## Output contract and exit codes

Pass `--json` for deterministic JSON on `stdout`; diagnostics and daily `update-notifier` alerts write only to `stderr`.

```json
{
  "id": "00000000-0000-4000-8000-000000000001",
  "parentId": null,
  "title": "[SECRET PAGE]",
  "isSecretLocked": true,
  "agentHint": "Production billing runbook. Ask the human owner.",
  "localUrl": "http://127.0.0.1:4321/page/00000000-0000-4000-8000-000000000001",
  "notionUrl": "https://www.notion.so/00000000000040008000000000000001",
  "syncedAt": "2026-12-29T12:00:00.000Z",
  "remoteEditedAt": "2026-12-29T11:55:00.000Z",
  "markdown": null,
  "redactions": []
}
```

| Exit code | Class          | Meaning                                                                                             |
| --------- | -------------- | --------------------------------------------------------------------------------------------------- |
| `0`       | Success        | Command succeeded (`get` on a locked page exits `0` with `isSecretLocked: true`)                    |
| `1`       | Runtime        | Network, filesystem, active `sync.lock` contention, or total sync failure                           |
| `2`       | Usage / config | Invalid flags, invalid or colliding profile name, missing `--profile` or `--config`                 |
| `3`       | Not found      | Requested page, database, scope, offline URL, or local public asset does not exist                  |
| `4`       | Redacted       | Secret asset (`nvault asset`), locked diff (`nvault diff`), or locked `--clean` HTML export blocked |

## Agent skill and specifications

`notion-vault init` (`nvault init`) prompts for target scope (`global`, a `project` path, or a `custom` path), target agent directories (`claude` for `.claude/skills`, `codex` for `.codex/skills`, `agents` for `.agents/skills`), and a final `[y/N]` path confirmation before writing files. Installed copies refresh automatically on startup while preserving user-added files:

- [skills/notion-vault/SKILL.md](skills/notion-vault/SKILL.md): packaged AI agent skill entry point and core guardrails.
- [skills/notion-vault/references/cli.md](skills/notion-vault/references/cli.md): complete CLI flags, environment variables, exit codes, and `--json` output shapes.
- [skills/notion-vault/references/secrets.md](skills/notion-vault/references/secrets.md): `AgentReadView` isolation, six protection levels (`PERSON_NN`, phrases, comments), and redaction boundaries.
- [skills/notion-vault/references/drivers.md](skills/notion-vault/references/drivers.md): `session` and `official-api` drivers, two-phase 100% archive vs smart DB sync, `2 GiB` disk streaming, and Notion views.
- [openspec/specs/](openspec/specs/), [CHANGELOG.md](CHANGELOG.md), and [LICENSE](LICENSE): behavior specifications, release changelog, and MIT license.

## Scope and non-goals

- Never writes, edits, comments, or deletes data in Notion (read-only).
- Does not bundle Electron or depend on an OS keychain daemon.
- Does not run as an MCP server (CLI and localhost HTTP UI only).
- Never exposes `vault.sqlite`, `assets-private/`, or `credentials.json` to agent read commands.
