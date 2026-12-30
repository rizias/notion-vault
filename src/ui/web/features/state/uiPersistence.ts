import { z } from 'zod';
import type { PrivacyViewState } from '../privacy/PrivacyView.tsx';
import {
  NavigationEntrySchema,
  type AppRoute,
  formatAppRoute,
  type NavigationEntry,
  parseAppRoute,
} from './appRoute.ts';

const privacyPage = {
  q: z.string(),
  page: z.int().positive(),
  pageSize: z.literal([25, 50, 100]),
};
const PrivacyStateSchema = z.strictObject({
  tab: NavigationEntrySchema.shape.privacyTab.unwrap(),
  findings: z.strictObject({
    ...privacyPage,
    type: z.enum(['all', 'kv', 'uri', 'namesake', 'other']),
    status: z.enum(['pending', 'confirmed', 'allowed', 'all']),
    groupDuplicates: z.boolean(),
  }),
  people: z.strictObject({ ...privacyPage, filter: z.enum(['all', 'hidden', 'mentioned']) }),
});

export function loadPrivacyState(key: string): PrivacyViewState | null {
  try {
    const raw = sessionStorage.getItem('nv-privacy:' + key);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    return PrivacyStateSchema.safeParse(value).data ?? null;
  } catch {
    return null;
  }
}

export function savePrivacyState(key: string, value: PrivacyViewState): void {
  try {
    sessionStorage.setItem('nv-privacy:' + key, JSON.stringify(PrivacyStateSchema.parse(value)));
  } catch {
    return;
  }
}

const SCROLL_PREFIX = 'nv-scroll:';
const PAGE_WIDE_PREFIX = 'nv-page-wide:';
const DB_COL_SIZING_PREFIX = 'nv-db-col-sizing:';
const DB_WRAP_PREFIX = 'nv-db-wrap:';
const ColumnSizingSchema = z.record(z.string(), z.number().finite().positive());

export function loadSavedRoute(profile: string): AppRoute | null {
  try {
    const raw = localStorage.getItem('nv-last-route:' + profile);
    if (!raw) return null;
    const url = new URL(raw, window.location.origin);
    return url.origin === window.location.origin ? parseAppRoute(url) : null;
  } catch {
    return null;
  }
}

export function saveLastRoute(entry: NavigationEntry) {
  try {
    localStorage.setItem('nv-last-route:' + entry.profile, formatAppRoute(entry.route));
    if (entry.privacyTab) localStorage.setItem('nv-privacy-tab:' + entry.profile, entry.privacyTab);
  } catch {
    return;
  }
}

export function loadSavedPrivacyTab(profile: string): NonNullable<NavigationEntry['privacyTab']> {
  try {
    const raw = localStorage.getItem('nv-privacy-tab:' + profile);
    if (raw === 'people' || raw === 'pages' || raw === 'tables' || raw === 'history') return raw;
    return 'findings';
  } catch {
    return 'findings';
  }
}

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
