# Configuration Specification

## Purpose

Notion Vault stores user configuration, credentials, one SQLite database, and disjoint asset directories per
project/profile under `~/.notion-vault/` (overridable via `NOTION_VAULT_HOME`) so repositories stay free of
credentials and projects remain isolated.

## Requirements

### Requirement: Single-database profile directory layout

Configuration and data SHALL reside under `~/.notion-vault/` with `config.json` (active profile name and optional
directory `bindings`) and `skills-registry.json` at the root. Each profile (project) SHALL live in `profiles/<name>/`
containing `profile.json`, `credentials.json`, ONE `vault.sqlite` database (`user_version = 1`), disjoint
`assets-private/` and `assets-public/` directories, and optional `notes.md`. The default profile name SHALL be
`default`.

#### Scenario: First run without config files

- WHEN neither `config.json` nor `profiles/default/profile.json` exists
- THEN the CLI runs with defaults using profile `default`

### Requirement: Profile and value precedence

Profile selection SHALL follow: `--config <path>` -> `--profile <name>` -> `NOTION_VAULT_PROFILE` -> longest matching
entry in `config.json#bindings` (normalized case-insensitively on case-insensitive filesystems, including Windows NTFS
and default case-insensitive macOS APFS, while preserving case sensitivity on case-sensitive volumes) ->
`config.json#profile` -> `default`. Leading `~` (`~`, `~/`, `~\`) in `NOTION_VAULT_HOME` and `--config` SHALL expand to
the user's home directory, and existing profile directories SHALL resolve case-insensitively across platforms while
rejecting case-colliding duplicate names. Scalar field values SHALL follow: CLI flag -> `NOTION_VAULT_*` environment
variable -> profile file -> default. Explicitly missing profile or `--config` paths SHALL fail with exit code 2 and the
full file path.

#### Scenario: Explicit missing config file

- WHEN `config --config /nonexistent/profile.json` is executed
- THEN the command exits with code 2 and prints the full missing path

#### Scenario: Environment variable override

- WHEN `NOTION_VAULT_LANGUAGE=ru` is set
- THEN `config --json` reports `language` as `ru` with source `env`

### Requirement: Credential protection without OS keychain

On Windows, secrets written to `credentials.json` SHALL be encrypted with Windows DPAPI (prefixed `dpapi:`). On POSIX
platforms, Vault-owned private directories (`~/.notion-vault/`, `profiles/`, `profiles/<name>/`, `assets-private/`,
`.staging/`) SHALL be created and maintained with mode `0700` without altering permissions on pre-existing external
directories referenced via `--config`, while `credentials.json`, `vault.sqlite`, and `assets-private/` blobs SHALL be
written with mode `0600`. The tool MUST NOT require an OS keychain daemon.

#### Scenario: Secret values never echoed

- WHEN `config --json` or `auth status --json` is executed
- THEN secret fields report only `set` or `unset` status and source, never the secret value

#### Scenario: Corrupt credentials file error safety

- WHEN `credentials.json` contains malformed JSON or is passed via `--config`
- THEN the error reports only the file path without leaking secret values or unknown keys

### Requirement: Inter-process locking and atomic writes

All read-modify-write operations on `config.json`, `skills-registry.json`, and sync (`sync.lock`)
SHALL run under an exclusive file lock with dead-PID stale lock recovery and atomic temp-file rename
writes.

#### Scenario: Concurrent updates preserve integrity

- WHEN multiple CLI processes update shared state files simultaneously
- THEN the resulting JSON remains valid with no lost updates

### Requirement: Config and project binding commands

The CLI SHALL provide `config [show] [--json]`, `config init [--profile <name>] [--description <text>] [--json]`,
`config use <profile> [--json]`, `config rename <old> <new> [--description <text>] [--json]`,
`config describe <profile> <description> [--json]`, `config profiles [--json]`, `config bind [profile] [--json]`, and
`config unbind [--json]`. `config init` SHALL create missing files exclusively, set `config.json#profile` to `<name>`
when creating `config.json` for the first time, and leave existing files untouched. `config bind [profile]` SHALL bind
the current working directory to a profile in `config.json#bindings` so project directories automatically resolve to
their own `vault.sqlite`. `config rename <old> <new>` SHALL validate both names, refuse with exit code 1 if `sync.lock`
is active on `<old>`, and under `config.json.lock` atomically rename `profiles/<old>/` to `profiles/<new>/` (supporting
case-only renames on case-insensitive filesystems), update default `profile.json#description` (or apply
`--description`), update `config.json#profile` when `<old>` was active, and rewrite matching `config.json#bindings`
entries to `<new>`.

#### Scenario: Idempotent config init

- WHEN `config init` is executed twice
- THEN the second run exits with code 0 without overwriting existing files

#### Scenario: Directory binding switches active project database

- WHEN a user runs `nvault config bind work` inside a project directory
- THEN subsequent `nvault` commands in that directory automatically use profile `work` and its `vault.sqlite`

#### Scenario: Renaming default profile updates active profile and bound repositories

- WHEN `default` is active with a repository bound to `default` and `nvault config rename default company-a` runs
- THEN `profiles/default/` moves to `profiles/company-a/`, `config.json#profile` and the repository binding update to
  `company-a`, and `vault.sqlite` data remains intact
