export type Language = 'en' | 'ru';

export interface Messages {
  readonly appName: string;
  readonly lockedPageTitle: string;
  readonly lockedPageNotice: (localUrl: string, notionUrl: string, syncedAt: string, editedAt: string) => string;
  readonly secretAssetNotice: (assetId: string, localUrl: string, notionUrl: string) => string;
  readonly redactionNotice: (count: number, localUrl: string, notionUrl: string) => string;
  readonly notFound: (kind: string, id: string) => string;
  readonly usageError: (detail: string) => string;
  readonly configMissingFile: (file: string) => string;
  readonly configInvalidJson: (file: string, detail: string) => string;
  readonly secretFileError: (file: string) => string;
  readonly skillInitSkills: (skills: string) => string;
  readonly skillInitScopePrompt: string;
  readonly skillInitHarnessPrompt: string;
  readonly skillInitProjectPrompt: string;
  readonly skillInitCustomPrompt: string;
  readonly skillInitConfirm: (count: number) => string;
  readonly skillInitCancelled: string;
  readonly skillRefreshError: (detail: string) => string;
  readonly exportDone: (dir: string, pages: number, assets: number) => string;
  readonly syncDone: (synced: number, skipped: number, diverged: number, errors: number) => string;
  readonly uiStarted: (url: string) => string;
  readonly configHeaderProfile: string;
  readonly configHeaderSource: string;
  readonly configHeaderGlobal: string;
  readonly configHeaderProfileFile: string;
  readonly configHeaderCredentials: string;
  readonly configSet: string;
  readonly configUnset: string;
  readonly noResults: string;
}
