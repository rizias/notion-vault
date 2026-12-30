import { describe, expect, it } from 'vitest';
import { SessionClient } from '../../src/drivers/session/client.js';
import { fetchSessionWorkspaceNav } from '../../src/drivers/session/workspaceNav.js';

describe('workspace navigation filtering', () => {
  it('excludes non-alive space pages and private pages from sharedRootIds while preserving order', async () => {
    const sharedA = '00000000-0000-4000-8000-000000000101';
    const sharedB = '00000000-0000-4000-8000-000000000102';
    const priv = '00000000-0000-4000-8000-000000000103';
    const dead = '00000000-0000-4000-8000-000000000104';
    const payload = {
      recordMap: {
        space_view: {
          sv1: {
            value: {
              bookmarked_pages: [sharedB],
              shared_pages_manual_sort: [sharedB, sharedA],
              private_pages: [priv],
            },
          },
        },
        space: {
          sp1: {
            value: {
              pages: [sharedA, sharedB, priv, dead],
            },
          },
        },
        block: {
          [sharedA]: { value: { id: sharedA, type: 'page', alive: true } },
          [sharedB]: { value: { id: sharedB, type: 'page', alive: true } },
          [priv]: { value: { id: priv, type: 'page', alive: true } },
          [dead]: { value: { id: dead, type: 'page', alive: false } },
        },
      },
    };
    const client = new SessionClient({
      origin: 'http://mock.local',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    const nav = await fetchSessionWorkspaceNav(client);
    expect(nav.favoriteIds).toEqual([sharedB]);
    expect(nav.privateRootIds).toEqual([priv]);
    expect(nav.sharedRootIds).toEqual([sharedB, sharedA]);
  });

  it('includes alive Teamspace roots in sharedRootIds and excludes dead or private pages', async () => {
    const teamPage = '00000000-0000-4000-8000-000000000201';
    const teamBlock = '00000000-0000-4000-8000-000000000202';
    const teamDead = '00000000-0000-4000-8000-000000000203';
    const priv = '00000000-0000-4000-8000-000000000204';
    const payload = {
      recordMap: {
        space_view: {
          sv1: { value: { private_pages: [priv] } },
        },
        team: {
          t1: { value: { id: 't1', pages: [teamPage, teamDead, priv] } },
        },
        block: {
          [teamPage]: { value: { id: teamPage, type: 'page', alive: true } },
          [teamBlock]: { value: { id: teamBlock, type: 'collection_view_page', parent_table: 'team', alive: true } },
          [teamDead]: { value: { id: teamDead, type: 'page', parent_table: 'team', alive: false } },
          [priv]: { value: { id: priv, type: 'page', parent_table: 'team', alive: true } },
        },
      },
    };
    const client = new SessionClient({
      origin: 'http://mock.local',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    const nav = await fetchSessionWorkspaceNav(client);
    expect(nav.privateRootIds).toEqual([priv]);
    expect(nav.sharedRootIds).toEqual([teamPage, teamBlock]);
  });
});
