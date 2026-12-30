import { describe, expect, it } from 'vitest';
import {
  type AppRoute,
  formatAppRoute,
  parseAppRoute,
  readNavigationEntry,
  sameAppRoute,
} from '../../src/ui/web/features/state/appRoute.ts';

const parse = (path: string) => parseAppRoute(new URL(path, 'http://localhost'));
const base = { version: 1, session: 'tab', profile: 'demo', index: 0 };
const route: AppRoute = { kind: 'page', id: 'card', search: '?v=grid&view=ai', hash: '#block-intro' };

describe('vault route history', () => {
  it('round-trips an encoded page, database selection, AI preview and block', () => {
    const path = '/page/card%20one?v=grid&view=ai#block-intro';
    const page = { ...route, id: 'card one' };
    expect(parse(path)).toEqual(page);
    expect(formatAppRoute(page)).toBe(path);
    expect(sameAppRoute(route, { ...route })).toBe(true);
    expect(sameAppRoute(route, { ...route, hash: undefined })).toBe(false);
    expect(sameAppRoute(route, { ...route, search: '?v=board' })).toBe(false);
  });

  it.each(['/library', '/privacy', '/sync-map', '/sync-map?tab=assets&q=a+b&page=2&pageSize=50'])(
    'preserves the full view URL %s',
    (path) => {
      const parsed = parse(path);
      expect(parsed?.kind).toBe('view');
      expect(formatAppRoute(parsed ?? route)).toBe(path);
    },
  );

  it.each([
    '/',
    '/page',
    '/page/',
    '/page/a/',
    '/page/a/b',
    '/page/%',
    '/page/%20',
    '/page/%00',
    '/page/%2F',
    '/page/a%5Cb',
    '/page/%FE',
    '/sync-map/nested',
    '/other',
  ])('rejects invalid route %s', (path) => {
    expect(parse(path)).toBeNull();
  });

  it('reads repeated visits by position with provenance, independently of other history state', () => {
    const map: AppRoute = { kind: 'view', view: 'sync-map', search: '?tab=errors' };
    const visits = [route, map, { kind: 'page', id: 'other' }, map];
    const entries = visits.map((item, index) => readNavigationEntry({ nvault: { ...base, index, route: item } }));
    expect(entries.map((item) => item?.index)).toEqual([0, 1, 2, 3]);
    expect(entries[1]?.route).toEqual(entries[3]?.route);
    const jump = { ...base, route, cameFromPrivacy: true, privacyTab: 'people' };
    expect(readNavigationEntry({ other: 2, nvault: jump })).toEqual(jump);
  });

  it.each([
    { version: 2 },
    { index: -1 },
    { index: 2.5 },
    { profile: '' },
    { session: null },
    { route: { kind: 'view', view: 'other' } },
    { route: { kind: 'page', id: 'a/b' } },
    { route: { ...route, search: '/extra' } },
    { privacyTab: 'other' },
    { cameFromPrivacy: 1 },
  ])('rejects malformed entries %j', (invalid) => {
    expect(readNavigationEntry({ nvault: { ...base, route, ...invalid } })).toBeNull();
    expect(readNavigationEntry(null)).toBeNull();
  });
});
