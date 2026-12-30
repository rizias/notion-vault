import { z } from 'zod';

const pageId = z
  .string()
  .refine(
    (id) =>
      id.trim() !== '' && id !== '.' && id !== '..' && !id.includes('/') && !id.includes('\\') && !id.includes('\0'),
  );
const search = z
  .string()
  .startsWith('?')
  .refine((s) => !s.includes('#'))
  .optional();
const hash = z.string().startsWith('#').optional();
const AppRouteSchema = z.union([
  z.strictObject({ kind: z.literal('page'), id: pageId, search, hash }),
  z.strictObject({ kind: z.literal('view'), view: z.enum(['library', 'privacy']) }),
  z.strictObject({ kind: z.literal('view'), view: z.literal('sync-map'), search }),
]);
export type AppRoute = z.infer<typeof AppRouteSchema>;

export const NavigationEntrySchema = z.strictObject({
  version: z.literal(1),
  session: z.string().trim().min(1),
  profile: z.string().min(1),
  index: z.int().nonnegative(),
  route: AppRouteSchema,
  aiView: z.boolean().optional(),
  cameFromPrivacy: z.boolean().optional(),
  privacyTab: z.enum(['findings', 'people', 'pages', 'tables', 'history']).optional(),
});
export type NavigationEntry = z.infer<typeof NavigationEntrySchema>;

export function parseAppRoute(url: URL): AppRoute | null {
  const { pathname, search, hash } = url;
  if (pathname === '/privacy') return { kind: 'view', view: 'privacy' };
  if (pathname === '/library') return { kind: 'view', view: 'library' };
  if (pathname === '/sync-map') return { kind: 'view', view: 'sync-map', ...(search && { search }) };
  const encoded = /^\/page\/([^/]+)$/.exec(pathname)?.[1];
  if (!encoded) return null;
  try {
    const id = pageId.safeParse(decodeURIComponent(encoded));
    if (!id.success) return null;
    if (hash) decodeURIComponent(hash);
    return { kind: 'page', id: id.data, ...(search && { search }), ...(hash && { hash }) };
  } catch {
    return null;
  }
}

const stateSchema = z.looseObject({ nvault: z.unknown().optional() });

export function clearNavigation() {
  const state = stateSchema.safeParse(window.history.state).data;
  if (state) delete state.nvault;
  window.history.replaceState(state, '', '/');
  window.dispatchEvent(new Event('nvault:urlchange'));
}

export function pageRoute(id: string, aiView: boolean, suffix?: string): AppRoute {
  const path = formatAppRoute({ kind: 'page', id });
  const url = new URL(path, window.location.origin);
  const current = parseAppRoute(new URL(window.location.href));
  if (current?.kind === 'page' && current.id === id) {
    url.search = current.search ?? '';
    url.hash = current.hash ?? '';
  }
  if (suffix) {
    const target = new URL(path + suffix, window.location.origin);
    if (suffix.startsWith('?')) url.search = target.search;
    url.hash = target.hash;
  }
  if (aiView && url.searchParams.get('view') !== 'ai') url.searchParams.set('view', 'ai');
  if (!aiView && url.searchParams.get('view') === 'ai') url.searchParams.delete('view');
  const route = parseAppRoute(url);
  if (!route || route.kind !== 'page' || route.id !== id) throw new Error('Invalid page URL');
  return route;
}

type TopView = Extract<AppRoute, { kind: 'view' }>;

export function viewForPreview(route: TopView, aiView: boolean): TopView {
  if (!aiView || route.view !== 'sync-map') return route;
  const params = new URLSearchParams(route.search);
  if (params.get('view') === 'ai') return route;
  params.set('view', 'ai');
  return { ...route, search: '?' + params.toString() };
}

export function formatAppRoute(route: AppRoute): string {
  if (route.kind === 'page') return `/page/${encodeURIComponent(route.id)}${route.search ?? ''}${route.hash ?? ''}`;
  return '/' + route.view + (route.view === 'sync-map' ? (route.search ?? '') : '');
}

export const sameAppRoute = (a: AppRoute, b: AppRoute) => formatAppRoute(a) === formatAppRoute(b);

export function readNavigationEntry(state: unknown): NavigationEntry | null {
  const parsed = NavigationEntrySchema.safeParse(stateSchema.safeParse(state).data?.nvault);
  return parsed.success ? parsed.data : null;
}

export function currentLocation(profile: string) {
  const state = stateSchema.safeParse(window.history.state).data;
  const entry = readNavigationEntry(state);
  const route = parseAppRoute(new URL(window.location.href));
  const rejected = state?.nvault !== undefined && (!entry || entry.profile !== profile);
  const matches = !rejected && entry && route && sameAppRoute(entry.route, route);
  return { route: rejected ? null : route, entry: matches ? entry : null, rejected };
}

const boundsKey = (entry: NavigationEntry) => `nv-history:${entry.profile}:${entry.session}`;
const fallbackBounds = new Map<string, number>();

function sessionEnd(entry: NavigationEntry) {
  const key = boundsKey(entry);
  const fallback = fallbackBounds.get(key);
  if (fallback !== undefined) return fallback;
  try {
    const end = Number(sessionStorage.getItem(key));
    if (Number.isSafeInteger(end) && end >= entry.index) return end;
  } catch {
    return entry.index;
  }
  return entry.index;
}

function recordBounds(entry: NavigationEntry, mode: 'push' | 'replace') {
  const end = mode === 'push' ? entry.index : sessionEnd(entry);
  const key = boundsKey(entry);
  try {
    sessionStorage.setItem(key, String(end));
    fallbackBounds.delete(key);
  } catch {
    fallbackBounds.set(key, end);
  }
}

export function sessionBounds(entry: NavigationEntry | null) {
  return {
    canGoBack: Boolean(entry && entry.index > 0),
    canGoForward: Boolean(entry && entry.index < sessionEnd(entry)),
  };
}

export function writeNavigationState(entry: NavigationEntry, mode: 'push' | 'replace') {
  const nvault = NavigationEntrySchema.parse(entry);
  const existing = stateSchema.safeParse(window.history.state).data;
  const state = { ...existing, nvault };
  const path = formatAppRoute(nvault.route);
  const sameMap = window.location.pathname === '/sync-map' && path.startsWith('/sync-map');
  const url = mode === 'replace' && sameMap ? path + window.location.hash : path;
  if (mode === 'push') window.history.pushState(state, '', url);
  else window.history.replaceState(state, '', url);
  recordBounds(nvault, mode);
  window.dispatchEvent(new Event('nvault:urlchange'));
}

function navigationPosition(previous: NavigationEntry | null, route: AppRoute, replace = false) {
  const push = Boolean(previous && !replace && !sameAppRoute(previous.route, route));
  const keep = !push && previous?.route.kind === route.kind ? previous : null;
  const session = previous?.session ?? crypto.randomUUID();
  const index = (previous?.index ?? 0) + Number(push);
  return { session, index, keep, push };
}

export function commitRoute(
  profile: string,
  route: AppRoute,
  options: Pick<NavigationEntry, 'cameFromPrivacy' | 'privacyTab' | 'aiView'> & {
    replace?: boolean;
    reset?: boolean;
  } = {},
) {
  const previous = options.reset ? null : currentLocation(profile).entry;
  const { session, index, keep, push } = navigationPosition(previous, route, options.replace);
  const source = options.cameFromPrivacy ? previous : keep;
  const entry: NavigationEntry = {
    version: 1,
    profile,
    session,
    index,
    route,
    aiView: options.aiView,
    cameFromPrivacy: options.cameFromPrivacy ?? keep?.cameFromPrivacy,
    privacyTab: options.privacyTab ?? source?.privacyTab,
  };
  writeNavigationState(entry, push ? 'push' : 'replace');
}

export function replaceCurrentRouteSearch(search: string) {
  const url = new URL(window.location.href);
  const entry = readNavigationEntry(window.history.state);
  if (url.pathname === '/sync-map' && entry?.route.kind === 'view' && entry.route.view === 'sync-map') {
    url.search = entry.route.search ?? '';
  }
  const params = new URLSearchParams(search);
  const managed = url.pathname === '/sync-map' ? ['tab', 'kind', 'row', 'status', 'q', 'page', 'pageSize'] : ['v'];
  for (const key of managed) url.searchParams.delete(key);
  for (const key of params.keys()) url.searchParams.delete(key);
  for (const [key, value] of params) url.searchParams.append(key, value);
  const route = parseAppRoute(url);
  if (!route) return;
  if (entry) {
    writeNavigationState({ ...entry, route }, 'replace');
  } else {
    window.history.replaceState(window.history.state, '', url);
    window.dispatchEvent(new Event('nvault:urlchange'));
  }
}

export function restoreDraftHistoryPosition(
  profile: string,
  draftEntry: NavigationEntry,
): { session: string; index: number } | null {
  const current = currentLocation(profile).entry;
  const delta = current && current.session === draftEntry.session ? draftEntry.index - current.index : 0;
  if (delta !== 0) {
    window.history.go(delta);
    return { session: draftEntry.session, index: draftEntry.index };
  }
  writeNavigationState(draftEntry, 'replace');
  return null;
}

export function matchesSkipTarget(profile: string, skip: { session: string; index: number } | null): boolean {
  const loc = currentLocation(profile).entry;
  return Boolean(skip && loc && loc.session === skip.session && loc.index === skip.index);
}

export function syncMapNavTarget(
  view: string,
  entry: NavigationEntry | null,
  tab?: 'errors' | 'changed',
): { route: Extract<AppRoute, { kind: 'view' }>; replace: boolean } {
  const search = tab ? `?tab=${tab}` : '';
  const current = entry?.route.kind === 'view' && entry.route.view === 'sync-map' ? (entry.route.search ?? '') : '';
  return {
    route: { kind: 'view', view: 'sync-map', ...(search ? { search } : {}) },
    replace: view === 'sync-map' && current === search,
  };
}
