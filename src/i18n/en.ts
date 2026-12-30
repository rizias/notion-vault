import type { Messages } from './types.js';

export const en: Messages = {
  appName: 'Notion Vault',
  lockedPageTitle: '[SECRET PAGE]',
  lockedPageNotice: (localUrl, notionUrl, syncedAt, editedAt) =>
    `[REDACTED] This page is marked as secret and can only be viewed by a human. ` +
    `Local UI: ${localUrl} | Notion: ${notionUrl} | Synced: ${syncedAt || 'never'} | ` +
    `Notion edited: ${editedAt || 'unknown'}`,
  secretAssetNotice: (assetId, localUrl, notionUrl) =>
    `[REDACTED] Asset ${assetId} is protected and cannot be exposed to agents. ` +
    `Local UI: ${localUrl} | Notion: ${notionUrl}`,
  redactionNotice: (count, localUrl, notionUrl) =>
    `This page contains ${count} redacted secret(s). Ask the user to inspect them at ${localUrl} or ${notionUrl}.`,
  notFound: (kind, id) => `${kind} not found: ${id}`,
  usageError: (detail) => `Invalid usage: ${detail}`,
  configMissingFile: (file) => `Configuration file not found: ${file}`,
  configInvalidJson: (file, detail) => `Invalid JSON in ${file}: ${detail}`,
  secretFileError: (file) => `Unable to read or validate credentials file safely: ${file}`,
  skillInitSkills: (skills) => `Skills available to install: ${skills}`,
  skillInitScopePrompt: 'Scope (1=global, 2=project, 3=custom, empty=cancel): ',
  skillInitHarnessPrompt: 'Harnesses (comma-separated: claude, codex, agents; empty=cancel): ',
  skillInitProjectPrompt: 'Project directory (empty=current directory): ',
  skillInitCustomPrompt: 'Custom directory path: ',
  skillInitConfirm: (count) => `Install skill into ${count} path(s)? [y/N]: `,
  skillInitCancelled: 'Skill installation cancelled.',
  skillRefreshError: (detail) => `Failed to refresh installed skills: ${detail}`,
  exportDone: (dir, pages, assets) => `Exported ${pages} page(s) and ${assets} asset(s) to ${dir}`,
  syncDone: (synced, skipped, diverged, errors) =>
    `Sync complete: ${synced} updated, ${skipped} unchanged, ${diverged} diverged, ${errors} error(s)`,
  uiStarted: (url) => `Notion Vault UI running at ${url}`,
  configHeaderProfile: 'Profile',
  configHeaderSource: 'Selected by',
  configHeaderGlobal: 'Global config',
  configHeaderProfileFile: 'Profile file',
  configHeaderCredentials: 'Credentials file',
  configSet: 'set',
  configUnset: 'unset',
  noResults: 'No results found.',
};
