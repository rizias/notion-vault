# Changelog

All notable changes to this project will be documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Interactive Mermaid diagrams with syntax highlighting and Code / Split / Diagram view modes.

### Fixed

- Plain-text dash placeholders now stay literal dashes instead of turning into empty lists.

## [0.1.1] — 2026-12-30

### Fixed

- Faster database card sync with batched loading, empty-card skipping, and HTTP 429 retries.
- Unified page and database-card counts with clickable, paginated Sync Map diagnostics.
- Reliable Back, Forward, and Alt+Arrow history across Library, Sync Map, Privacy, and pages.
- Strict AI preview masking for public filenames, attachment downloads, and disabled editing.
- Compact inline tables, clean adjacent bold text, and Web UI update notifications.

## [0.1.0] — 2026-12-30

### Added

- Local read-only Notion mirror (`notion-vault` / `nvault`) with offline search.
- Web reader and editor (`nvault ui`, EN/RU) with database views, diff, and HTML export.
- Full 100% offline database card archive and `2 GiB` disk-streamed attachments.
- AI secret and `PERSON_NN` isolation, multi-company profiles, and agent skill.
