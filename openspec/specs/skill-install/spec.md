# Skill Installation Specification

## Purpose

The `notion-vault` skill ships inside the npm package and stays byte-identical with installed copies across agent
harnesses.

## Requirements

### Requirement: Packaged skill and version stamp

The package SHALL ship `skills/notion-vault/SKILL.md` (with `notion-vault-skill-version: <version>` in frontmatter)
and `skills/notion-vault/references/`. Installed copies MUST be byte-identical to the packaged files.

#### Scenario: Version bump updates stamp

- WHEN a new package version is prepared
- THEN `notion-vault-skill-version` updates to match `package.json#version`

### Requirement: Explicit two-step skill installation

The `init` command SHALL ask the user explicitly for (1) scope (`global`, `project`, or `custom`) and (2) exact target
harnesses (`claude`, `codex`, `agents`). It MUST NOT silently duplicate the skill across all harnesses or write files
before confirmation.

#### Scenario: Declined confirmation writes nothing

- WHEN the user declines the final path confirmation in `init`
- THEN no skill files are created or modified

### Requirement: Skill registry safety and auto-refresh

Installed paths SHALL be tracked in `~/.notion-vault/skills-registry.json` under an inter-process lock. Corrupt
registry JSON MUST NOT be overwritten with `{}`. On startup, commands SHALL refresh outdated copies without touching
user-added files and SHALL prune unavailable parent directories during `init`.

#### Scenario: User file collision skipped

- WHEN a destination directory contains an unowned file colliding with a shipped skill file
- THEN refresh skips that destination and reports the collision

### Requirement: Update notifications and explicit update

Outside CI, `NO_UPDATE_NOTIFIER`, `NODE_ENV=test`, and `--no-update-notifier`, the CLI and `nvault ui` server SHALL
share a single update-check service (`src/config/updateNotifier.ts`) that lazily loads `update-notifier` with a 24-hour
interval in the background without blocking startup, validates cached versions with `semver` (`latest > current`),
tolerates offline networks and corrupt or unwritable cache files, and retains valid results in memory across repeated
reads. Terminal boxen output mentioning `nvault update` SHALL remain gated on `process.stdout.isTTY`, while non-TTY
`nvault ui` surfaces update status via `GET /api/state` and `GET /api/state?updates=1`. The `update` command SHALL
execute `npm i -g @rizias/notion-vault@latest` and return npm's exit code.

#### Scenario: Silent in CI or non-TTY

- WHEN `CI=1`, `NO_UPDATE_NOTIFIER`, or `--no-update-notifier` is set
- THEN no `update-notifier` check is started, no registry request is performed, and no update banner is printed
- WHEN stdout is piped in CLI mode
- THEN no terminal update banner is printed to stdout or stderr

#### Scenario: Non-TTY UI server surfaces npm updates via API

- WHEN stdout is piped in CLI mode or `nvault ui` runs with `stdio: 'ignore'`
- THEN CLI stdout and stderr emit no terminal update banner, while `nvault ui` exposes the validated `npm-release`
  status in `GET /api/state` without blocking server startup
