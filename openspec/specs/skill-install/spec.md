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

In interactive TTY terminals (outside CI and without `NO_UPDATE_NOTIFIER`), the CLI SHALL lazily load
`update-notifier` with a 24-hour interval. The `update` command SHALL execute `npm i -g @rizias/notion-vault@latest`
and return npm's exit code.

#### Scenario: Silent in CI or non-TTY

- WHEN `CI=1` is set or stdout is piped
- THEN no update notification is printed and no registry check is performed
