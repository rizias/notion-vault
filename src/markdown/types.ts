export interface TocHeading {
  level: number;
  text: string;
  anchor: string;
}

export interface RenderAssetInfo {
  id: string;
  originalName: string;
  mime: string | null;
  isSecret: boolean;
  autoSecretReason?: string | null;
  status: string;
  sizeBytes: number | null;
  lastError?: string | null;
}

export interface MarkdownLinkStatus {
  id: string;
  status: 'synced' | 'unsynced' | 'inaccessible' | 'error';
  title: string | null;
  icon: string | null;
  parentId: string | null;
  isSecretLocked: boolean;
  lastError: string | null;
}

export interface RenderLabels {
  tocAriaLabel: string;
  tocEmpty: string;
  toggleFallback: string;
  secretBlockTitle: string;
  hiddenFromAi: string;
  secretInlineTitle: string;
  notSynced: string;
  noAccess: string;
  codePlaintext: string;
  sizeUnits: readonly [string, string, string];
  embedKinds: Record<string, string>;
}

export interface RenderBlockInput {
  blockId: string;
  blockType: string;
  markdown: string;
  nestedBlockIds?: string[];
}

export interface RenderOptions {
  pageTitle?: string;
  aiView?: boolean;
  currentPageId?: string;
  profile?: string;
  language?: 'en' | 'ru';
  labels?: Partial<RenderLabels>;
  linkStatuses?: Record<string, MarkdownLinkStatus>;
  assetsById?: Record<string, RenderAssetInfo>;
  tocEmptyLabel?: string;
  blocks?: readonly RenderBlockInput[];
  hiddenBlockIds?: ReadonlySet<string>;
  blockLabels?: { hide?: string; show?: string; hiddenChip?: string };
}

export interface RenderedMarkdown {
  html: string;
  toc: TocHeading[];
}

export interface SecretPhraseInput {
  id: string;
  pageId: string | null;
  phrase: string;
}

export interface DelimPair {
  openStart: number;
  openEnd: number;
  closeStart: number;
  closeEnd: number;
}

export interface VisibleProjection {
  text: string;
  offsets: number[];
  ends: number[];
  pairs: DelimPair[];
}
