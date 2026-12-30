import { z } from 'zod';

export type PersistedView = 'page' | 'library' | 'sync-map' | 'privacy';
export type PersistedPrivacyTab = 'findings' | 'people' | 'pages' | 'tables' | 'history';

const LAST_VIEW_KEY = 'nv-last-view';
const LAST_PAGE_SEARCH_KEY = 'nv-last-page-search';
const PRIVACY_TAB_KEY = 'nv-privacy-tab';
const SCROLL_PREFIX = 'nv-scroll:';
const PAGE_WIDE_PREFIX = 'nv-page-wide:';
const DB_COL_SIZING_PREFIX = 'nv-db-col-sizing:';
const DB_WRAP_PREFIX = 'nv-db-wrap:';
const ColumnSizingSchema = z.record(z.string(), z.number().finite().positive());

export const loadSavedView = (): PersistedView | null => {
  try {
    const raw = localStorage.getItem(LAST_VIEW_KEY);
    if (raw === 'page' || raw === 'library' || raw === 'sync-map' || raw === 'privacy') return raw;
    return null;
  } catch {
    return null;
  }
};

export const saveLastView = (view: PersistedView): void => {
  try {
    localStorage.setItem(LAST_VIEW_KEY, view);
  } catch {
    return;
  }
};

export const loadSavedPageSearch = (): string => {
  try {
    const raw = localStorage.getItem(LAST_PAGE_SEARCH_KEY) ?? '';
    return raw.startsWith('?') ? raw : '';
  } catch {
    return '';
  }
};

export const saveLastPageSearch = (search: string): void => {
  try {
    if (search && search.startsWith('?')) localStorage.setItem(LAST_PAGE_SEARCH_KEY, search);
    else localStorage.removeItem(LAST_PAGE_SEARCH_KEY);
  } catch {
    return;
  }
};

export const loadSavedPrivacyTab = (): PersistedPrivacyTab => {
  try {
    const raw = localStorage.getItem(PRIVACY_TAB_KEY);
    if (raw === 'people' || raw === 'pages' || raw === 'tables' || raw === 'history') return raw;
    return 'findings';
  } catch {
    return 'findings';
  }
};

export const savePrivacyTab = (tab: PersistedPrivacyTab): void => {
  try {
    localStorage.setItem(PRIVACY_TAB_KEY, tab);
  } catch {
    return;
  }
};

export const persistPageSelection = (pageId: string, preserveSearch: boolean): void => {
  try {
    localStorage.setItem('nv-last-page-id', pageId);
    saveLastView('page');
    saveLastPageSearch(preserveSearch ? window.location.search : '');
  } catch {
    return;
  }
};

export const restoreSavedPageSearch = (pageId: string): void => {
  const savedSearch = loadSavedPageSearch();
  if (savedSearch) window.history.replaceState({}, '', `/page/${encodeURIComponent(pageId)}${savedSearch}`);
};

export const clearPersistedNav = (): void => {
  try {
    localStorage.removeItem(LAST_VIEW_KEY);
    localStorage.removeItem(LAST_PAGE_SEARCH_KEY);
  } catch {
    return;
  }
};

export const loadPageScrollTop = (pageId: string): number => {
  try {
    const num = Number(sessionStorage.getItem(`${SCROLL_PREFIX}${pageId}`) ?? '0');
    return Number.isFinite(num) && num > 0 ? num : 0;
  } catch {
    return 0;
  }
};

export const savePageScrollTop = (pageId: string, scrollTop: number): void => {
  try {
    sessionStorage.setItem(`${SCROLL_PREFIX}${pageId}`, String(Math.max(0, Math.round(scrollTop))));
  } catch {
    return;
  }
};

export const loadPageWideOverride = (pageId: string): boolean | null => {
  try {
    const raw = localStorage.getItem(`${PAGE_WIDE_PREFIX}${pageId}`);
    if (raw === '1') return true;
    if (raw === '0') return false;
    return null;
  } catch {
    return null;
  }
};

export const savePageWideOverride = (pageId: string, wide: boolean): void => {
  try {
    localStorage.setItem(`${PAGE_WIDE_PREFIX}${pageId}`, wide ? '1' : '0');
  } catch {
    return;
  }
};

export const loadDbColumnSizing = (dbId: string, viewKey: string): Record<string, number> => {
  try {
    const rawText = localStorage.getItem(`${DB_COL_SIZING_PREFIX}${dbId}:${viewKey}`);
    if (!rawText) return {};
    const raw: unknown = JSON.parse(rawText);
    const parsed = ColumnSizingSchema.safeParse(raw);
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
};

export const saveDbColumnSizing = (dbId: string, viewKey: string, sizing: Record<string, number>): void => {
  try {
    const key = `${DB_COL_SIZING_PREFIX}${dbId}:${viewKey}`;
    if (Object.keys(sizing).length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(sizing));
  } catch {
    return;
  }
};

export const loadDbWrapOverride = (dbId: string, viewKey: string): boolean | null => {
  try {
    const raw = localStorage.getItem(`${DB_WRAP_PREFIX}${dbId}:${viewKey}`);
    if (raw === '1') return true;
    if (raw === '0') return false;
    return null;
  } catch {
    return null;
  }
};

export const saveDbWrapOverride = (dbId: string, viewKey: string, wrap: boolean): void => {
  try {
    localStorage.setItem(`${DB_WRAP_PREFIX}${dbId}:${viewKey}`, wrap ? '1' : '0');
  } catch {
    return;
  }
};
