---
name: notion-vault
description: Query, sync, diff, and export a local Notion mirror through the read-only notion-vault (nvault) CLI. Use when reading Notion pages or databases, opening Notion URLs offline, switching multi-company profiles, inspecting PERSON_NN or secret redactions, or running redacted Markdown exports.
notion-vault-skill-version: 0.1.1
---

This skill folder may contain user files alongside `SKILL.md` and `references/`. Before starting work, list the files in this skill folder and read any user files: they contain the user's own rules and notes for this skill. If a user file disagrees with this skill, the user wins.

## First run

```bash
npm install --global @rizias/notion-vault
notion-vault init
```

Settings live in `~/.notion-vault/profiles/<profile>/profile.json`, secrets sit alongside it in `credentials.json`, and the active profile and directory `bindings` live in `~/.notion-vault/config.json`:

| Field              | What it controls                                                         | Where to get the value                                                     |
| ------------------ | ------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `description`      | Workspace or company label (up to 200 characters)                        | Set via `nvault config describe <profile> <text>` or Web UI profile menu   |
| `language`         | CLI and Web UI language (`en` or `ru`)                                   | `en` or `ru` (or `NOTION_VAULT_LANGUAGE`)                                  |
| `ui.host` / `port` | Localhost Web UI bind address and `localUrl` host/port                   | Defaults `127.0.0.1` and `4321` (or `--host` / `--port`)                   |
| `defaultServer`    | Default Notion server key when `servers` defines multiple connections    | Server name saved with `nvault auth set <server>` (for example, `"main"`)  |
| `servers.<name>`   | Driver `kind` (`session` or `official-api`), `origin`, and `rateLimitMs` | Notion workspace URL (`https://www.notion.so`); tokens go in `credentials` |
| `limits.*`         | Request/download/lock timeouts, `assetMaxBytes` (`2 GiB`), search limit  | Inspect active values and sources via `nvault config --json`               |

`notion-vault init` prompts interactively on stdout for two separate choices plus confirmation:

1. Installation scope: `1` (`global`), `2` (`project`, followed by a project directory prompt), or `3` (`custom`, followed by a custom directory prompt).
2. Target agent directories: comma-separated list from `claude`, `codex`, `agents` (never duplicated across all harnesses by default).
3. Final `[y/N]` confirmation of the exact destination paths before writing files and printing the JSON install report.

Before running `init` for the user, ask for the scope, any non-global target directory, and the exact agent directory list, and confirm before writing. Read [`references/cli.md`](references/cli.md) for all flags, environment variables, `config rename` and `config bind`, offline URL opening (`nvault open`), and desktop launchers (`nvault shortcut`).

## Update

When `notion-vault` or `nvault` prints a newer version notice on stderr, run `notion-vault update` and continue. Registered skill copies refresh automatically on the next command run while preserving user files. Before the first npm publish, `update` exits with code `1` (`E404`).

## Safety and redaction rules

- Read Notion content exclusively through `nvault` read commands (`tree`, `search`, `get`, `db`, `asset`, `diff`), `nvault export --out <dir> --redacted`, or `nvault export --format html --out <path> --clean`.
- Never open, query, or copy `vault.sqlite`, `assets-private/`, or `credentials.json` directly, and never run `nvault export` without `--redacted` (for Markdown) or `--clean` (for HTML). Unredacted exports open `VaultStore` and unwrap secrets for human backups only.
- When `nvault get` returns `isSecretLocked: true` (exit `0`, `title: "[SECRET PAGE]"`, `markdown: null`), or when `nvault diff` or `nvault asset` exits with code `4` (`EXIT_REDACTED`), tell the user the item is restricted to human viewing and include `localUrl`, `notionUrl`, `syncedAt`, and `remoteEditedAt`.
- Leave every `[REDACTED:...]` placeholder, `PERSON_NN` pseudonym, `[SECRET PAGE]`, `[REDACTED FILE]`, and `[HIDDEN FROM AI]` marker intact without guessing masked values.

## References

- [`references/cli.md`](references/cli.md): CLI commands, global flags, `profile.json` fields, `NOTION_VAULT_*` environment variables, multi-company profile setup, exit codes `0` to `4`, and `--json` output contracts. Read when building `nvault` commands, configuring profiles, or parsing JSON output.
- [`references/secrets.md`](references/secrets.md): `AgentReadView` SQLite isolation, six protection levels, complete redaction marker taxonomy, `PERSON_NN` pseudonyms, comment and `?view=ai` parity, SHA-256 sibling asset tainting, and redaction boundaries. Read when handling redacted content or explaining privacy behavior.
- [`references/drivers.md`](references/drivers.md): `session` and `official-api` read-only drivers, scoped sync depth, two-phase multi-scope scheduling, huge-database card budgeting, virtual row cards, and Notion database views. Read when configuring auth, adding sync scopes, or troubleshooting sync.
