#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const VERIFY_IDS = {
  spaceId: '00000000-0000-4000-8000-000000000001',
  spaceViewId: '00000000-0000-4000-8000-000000000002',
  userAlice: '00000000-0000-4000-8000-000000000011',
  userSamOne: '00000000-0000-4000-8000-000000000012',
  userSamTwo: '00000000-0000-4000-8000-000000000013',
  scopeAlpha: '00000000-0000-4000-8000-000000001001',
  scopeBeta: '00000000-0000-4000-8000-000000001002',
  componentsGuide: '00000000-0000-4000-8000-000000001003',
  largeDbBlock: '00000000-0000-4000-8000-000000002000',
  largeDbId: '00000000-0000-4000-8000-000000002001',
  largeDbViewId: '00000000-0000-4000-8000-000000002002',
  componentsDbBlock: '00000000-0000-4000-8000-000000002010',
  componentsDbId: '00000000-0000-4000-8000-000000002011',
  componentsDbViewId: '00000000-0000-4000-8000-000000002012',
  paragraphAlpha: '00000000-0000-4000-8000-000000003001',
  paragraphBeta: '00000000-0000-4000-8000-000000003002',
  paragraphComp: '00000000-0000-4000-8000-000000003003',
  paragraphSam: '00000000-0000-4000-8000-000000003004',
  configPage: '00000000-0000-4000-8000-000000001030',
  codePropsBlock: '00000000-0000-4000-8000-000000003010',
  codePlainBlock: '00000000-0000-4000-8000-000000003011',
  roadmapPage: '00000000-0000-4000-8000-000000001010',
  roadmapDbId: '00000000-0000-4000-8000-000000002021',
  roadmapBoardViewId: '00000000-0000-4000-8000-000000002022',
  roadmapTableViewId: '00000000-0000-4000-8000-000000002023',
  orphanParentId: '00000000-0000-4000-8000-000000009999',
  orphanPage: '00000000-0000-4000-8000-000000001020',
};

const NOW_MS = Date.parse('2026-12-26T12:00:00.000Z');
const largeRowId = (idx) => `00000000-0000-4000-8000-${(0x10000 + idx).toString(16).padStart(12, '0')}`;
const largeRowChildId = (idx) => `00000000-0000-4000-8000-${(0x18000 + idx).toString(16).padStart(12, '0')}`;
const compRowId = (idx) => `00000000-0000-4000-8000-${(0x20000 + idx).toString(16).padStart(12, '0')}`;
const compChildId = (idx) => `00000000-0000-4000-8000-${(0x25000 + idx).toString(16).padStart(12, '0')}`;
const roadmapRowId = (idx) => `00000000-0000-4000-8000-${(0x30000 + idx).toString(16).padStart(12, '0')}`;
const wrap = (value) => ({ value });

const parseFlagInt = (argv, flag, fallback) => {
  const idx = argv.indexOf(flag);
  const raw = idx >= 0 ? Number(argv[idx + 1]) : fallback;
  return Number.isInteger(raw) && raw > 0 ? raw : fallback;
};

const buildUsers = () => ({
  [VERIFY_IDS.userAlice]: {
    id: VERIFY_IDS.userAlice,
    name: 'Alice Novak',
    email: 'alice@example.test',
  },
  [VERIFY_IDS.userSamOne]: {
    id: VERIFY_IDS.userSamOne,
    name: 'Sam Lee',
    email: 'sam.one@example.test',
  },
  [VERIFY_IDS.userSamTwo]: {
    id: VERIFY_IDS.userSamTwo,
    name: 'Sam Lee',
    email: 'sam.two@example.test',
  },
});

const buildBaseMeta = () => ({
  version: 1,
  alive: true,
  space_id: VERIFY_IDS.spaceId,
  created_time: NOW_MS,
  last_edited_time: NOW_MS,
  created_by_id: VERIFY_IDS.userAlice,
  last_edited_by_id: VERIFY_IDS.userAlice,
});

const buildStaticBlocks = () => {
  const base = buildBaseMeta();
  return {
    [VERIFY_IDS.scopeAlpha]: {
      ...base,
      id: VERIFY_IDS.scopeAlpha,
      type: 'page',
      parent_table: 'space',
      parent_id: VERIFY_IDS.spaceId,
      properties: { title: [['Scope Alpha']] },
      content: [VERIFY_IDS.paragraphAlpha, VERIFY_IDS.largeDbBlock],
    },
    [VERIFY_IDS.paragraphAlpha]: {
      ...base,
      id: VERIFY_IDS.paragraphAlpha,
      type: 'text',
      parent_table: 'block',
      parent_id: VERIFY_IDS.scopeAlpha,
      properties: { title: [['Primary workspace section with an oversized catalog database.']] },
    },
    [VERIFY_IDS.largeDbBlock]: {
      ...base,
      id: VERIFY_IDS.largeDbBlock,
      type: 'collection_view',
      parent_table: 'block',
      parent_id: VERIFY_IDS.scopeAlpha,
      collection_id: VERIFY_IDS.largeDbId,
      view_ids: [VERIFY_IDS.largeDbViewId],
    },
    [VERIFY_IDS.scopeBeta]: {
      ...base,
      id: VERIFY_IDS.scopeBeta,
      type: 'page',
      parent_table: 'space',
      parent_id: VERIFY_IDS.spaceId,
      properties: { title: [['Scope Beta']] },
      content: [VERIFY_IDS.paragraphBeta, VERIFY_IDS.componentsGuide, VERIFY_IDS.roadmapPage, VERIFY_IDS.configPage],
    },
    [VERIFY_IDS.configPage]: {
      ...base,
      id: VERIFY_IDS.configPage,
      type: 'page',
      parent_table: 'block',
      parent_id: VERIFY_IDS.scopeBeta,
      properties: { title: [['Local Config Notes']] },
      content: [VERIFY_IDS.codePropsBlock, VERIFY_IDS.codePlainBlock],
    },
    [VERIFY_IDS.codePropsBlock]: {
      ...base,
      id: VERIFY_IDS.codePropsBlock,
      type: 'code',
      parent_table: 'block',
      parent_id: VERIFY_IDS.configPage,
      properties: {
        title: [
          [
            '# synthetic local.properties sample\n' +
              'sdk.dir=C:/Tools/Sdk\n' +
              'api_key=demo_synthetic_token_9876543210abcdef\n' +
              'service.endpoint=https://api.example.test/v1',
          ],
        ],
        language: [['Java']],
      },
    },
    [VERIFY_IDS.codePlainBlock]: {
      ...base,
      id: VERIFY_IDS.codePlainBlock,
      type: 'code',
      parent_table: 'block',
      parent_id: VERIFY_IDS.configPage,
      properties: {
        title: [['Plain log note line 1\nPlain log note line 2']],
        language: [['Plain Text']],
      },
    },
    [VERIFY_IDS.roadmapPage]: {
      ...base,
      id: VERIFY_IDS.roadmapPage,
      type: 'collection_view_page',
      parent_table: 'block',
      parent_id: VERIFY_IDS.scopeBeta,
      collection_id: VERIFY_IDS.roadmapDbId,
      view_ids: [VERIFY_IDS.roadmapBoardViewId, VERIFY_IDS.roadmapTableViewId],
      format: { page_full_width: true },
    },
    [VERIFY_IDS.paragraphBeta]: {
      ...base,
      id: VERIFY_IDS.paragraphBeta,
      type: 'text',
      parent_table: 'block',
      parent_id: VERIFY_IDS.scopeBeta,
      properties: { title: [['Secondary wiki section that must sync before deferred database rows.']] },
    },
    [VERIFY_IDS.componentsGuide]: {
      ...base,
      id: VERIFY_IDS.componentsGuide,
      type: 'page',
      parent_table: 'block',
      parent_id: VERIFY_IDS.scopeBeta,
      properties: { title: [['Components Guide']] },
      content: [VERIFY_IDS.paragraphComp, VERIFY_IDS.paragraphSam, VERIFY_IDS.componentsDbBlock],
    },
    [VERIFY_IDS.paragraphComp]: {
      ...base,
      id: VERIFY_IDS.paragraphComp,
      type: 'text',
      parent_table: 'block',
      parent_id: VERIFY_IDS.componentsGuide,
      properties: { title: [['Maintainer: '], ['‣', [['u', VERIFY_IDS.userAlice]]]] },
    },
    [VERIFY_IDS.paragraphSam]: {
      ...base,
      id: VERIFY_IDS.paragraphSam,
      type: 'text',
      parent_table: 'block',
      parent_id: VERIFY_IDS.componentsGuide,
      properties: { title: [['Reviewer note mentioning Sam Lee as bare text.']] },
    },
    [VERIFY_IDS.componentsDbBlock]: {
      ...base,
      id: VERIFY_IDS.componentsDbBlock,
      type: 'collection_view',
      parent_table: 'block',
      parent_id: VERIFY_IDS.componentsGuide,
      collection_id: VERIFY_IDS.componentsDbId,
      view_ids: [VERIFY_IDS.componentsDbViewId],
    },
  };
};

const buildCollections = () => ({
  [VERIFY_IDS.largeDbId]: {
    id: VERIFY_IDS.largeDbId,
    name: [['Large Catalog']],
    parent_table: 'block',
    parent_id: VERIFY_IDS.largeDbBlock,
    schema: {
      title: { name: 'Item', type: 'title' },
      note: { name: 'Notes', type: 'text' },
      status: { name: 'Status', type: 'select', options: [{ value: 'Active', color: 'green' }] },
    },
  },
  [VERIFY_IDS.componentsDbId]: {
    id: VERIFY_IDS.componentsDbId,
    name: [['Components List']],
    parent_table: 'block',
    parent_id: VERIFY_IDS.componentsDbBlock,
    schema: {
      title: { name: 'Component', type: 'title' },
      team: { name: 'Team', type: 'select', options: [{ value: 'Platform', color: 'blue' }] },
      owner: { name: 'Owner', type: 'person' },
    },
  },
  [VERIFY_IDS.roadmapDbId]: {
    id: VERIFY_IDS.roadmapDbId,
    name: [['Delivery Roadmap']],
    parent_table: 'block',
    parent_id: VERIFY_IDS.roadmapPage,
    schema: {
      title: { name: 'Task', type: 'title' },
      status: {
        name: 'Status',
        type: 'status',
        options: [
          { value: 'Backlog', color: 'gray' },
          { value: 'In Progress', color: 'blue' },
          { value: 'Review', color: 'yellow' },
          { value: 'Done', color: 'green' },
        ],
      },
      category: {
        name: 'Area',
        type: 'select',
        options: [
          { value: 'Frontend', color: 'purple' },
          { value: 'Backend', color: 'orange' },
          { value: 'Sync', color: 'teal' },
        ],
      },
      tags: {
        name: 'Tags',
        type: 'multi_select',
        options: [
          { value: 'UI', color: 'pink' },
          { value: 'Performance', color: 'green' },
          { value: 'Security', color: 'red' },
        ],
      },
      owner: { name: 'Owner', type: 'person' },
      date: { name: 'Target Date', type: 'date' },
      url: { name: 'Spec URL', type: 'url' },
      notes: { name: 'Internal Notes', type: 'text' },
    },
  },
});

const buildCollectionViews = () => ({
  [VERIFY_IDS.largeDbViewId]: {
    id: VERIFY_IDS.largeDbViewId,
    type: 'table',
    format: { collection_pointer: { id: VERIFY_IDS.largeDbId, table: 'collection' } },
  },
  [VERIFY_IDS.componentsDbViewId]: {
    id: VERIFY_IDS.componentsDbViewId,
    type: 'table',
    format: { collection_pointer: { id: VERIFY_IDS.componentsDbId, table: 'collection' } },
  },
  [VERIFY_IDS.roadmapBoardViewId]: {
    id: VERIFY_IDS.roadmapBoardViewId,
    name: 'Kanban Board',
    type: 'board',
    format: {
      collection_pointer: { id: VERIFY_IDS.roadmapDbId, table: 'collection' },
      board_columns_by: { property: 'status', type: 'status' },
      board_groups2: [
        { property: 'status', value: { type: 'exact', value: 'In Progress' } },
        { property: 'status', value: { type: 'exact', value: 'Review' } },
        { property: 'status', value: { type: 'exact', value: 'Backlog' } },
        { property: 'status', value: { type: 'exact', value: 'Done' } },
      ],
      board_properties: [
        { property: 'title', visible: true },
        { property: 'category', visible: true },
        { property: 'owner', visible: true },
        { property: 'notes', visible: false },
      ],
    },
    query2: {
      sort: [{ property: 'date', direction: 'ascending' }],
    },
  },
  [VERIFY_IDS.roadmapTableViewId]: {
    id: VERIFY_IDS.roadmapTableViewId,
    name: 'All Items',
    type: 'table',
    format: {
      collection_pointer: { id: VERIFY_IDS.roadmapDbId, table: 'collection' },
      table_wrap: false,
      table_properties: [
        { property: 'title', visible: true, width: 260 },
        { property: 'status', visible: true, width: 150 },
        { property: 'category', visible: true, width: 130 },
        { property: 'tags', visible: true, width: 170 },
        { property: 'owner', visible: true, width: 160 },
        { property: 'date', visible: true, width: 130 },
        { property: 'url', visible: true, width: 210 },
        { property: 'notes', visible: false, width: 220 },
      ],
    },
    query2: {
      sort: [{ property: 'date', direction: 'descending' }],
    },
  },
});

const buildWorkspace = (largeDbRows) => {
  const base = buildBaseMeta();
  const blocks = buildStaticBlocks();
  const largeRowIds = [];
  for (let i = 0; i < largeDbRows; i += 1) {
    const id = largeRowId(i);
    const hasInnerDoc = i === 0 || i === Math.floor(largeDbRows / 2) || i === largeDbRows - 1;
    const childId = hasInnerDoc ? largeRowChildId(i) : null;
    largeRowIds.push(id);
    blocks[id] = {
      ...base,
      id,
      type: 'page',
      parent_table: 'collection',
      parent_id: VERIFY_IDS.largeDbId,
      properties: {
        title: [[`Catalog Item ${i + 1}`]],
        note: [[i === 0 ? 'unique-large-needle-token' : `Generated row payload ${i + 1}`]],
        status: [['Active']],
      },
      content: childId ? [childId] : [],
    };
    if (childId) {
      blocks[childId] = {
        ...base,
        id: childId,
        type: 'text',
        parent_table: 'block',
        parent_id: id,
        properties: { title: [[`Detailed specification body for catalog item ${i + 1}.`]] },
      };
    }
  }
  const compRowIds = [];
  const compNames = ['Header Bar', 'Sidebar Tree', 'Database Grid', 'Search Dialog', 'Privacy Hub'];
  for (let i = 0; i < compNames.length; i += 1) {
    const id = compRowId(i);
    const childId = i < 4 ? compChildId(i) : null;
    compRowIds.push(id);
    blocks[id] = {
      ...base,
      id,
      type: 'page',
      parent_table: 'collection',
      parent_id: VERIFY_IDS.componentsDbId,
      properties: {
        title: [[compNames[i]]],
        team: [['Platform']],
        owner: [['‣', [['u', VERIFY_IDS.userAlice]]]],
      },
      content: childId ? [childId] : [],
    };
    if (childId) {
      blocks[childId] = {
        ...base,
        id: childId,
        type: 'page',
        parent_table: 'block',
        parent_id: id,
        properties: { title: [['Card Checklist']] },
        content: [],
      };
    }
  }
  const roadmapRowIds = [];
  const statuses = ['In Progress', 'Review', 'Backlog', 'Done'];
  const areas = ['Frontend', 'Backend', 'Sync'];
  const tags = ['UI', 'Performance', 'Security'];
  for (let i = 0; i < 52; i += 1) {
    const id = roadmapRowId(i);
    roadmapRowIds.push(id);
    const day = String((i % 28) + 1).padStart(2, '0');
    const month = i < 28 ? '11' : '12';
    blocks[id] = {
      ...base,
      id,
      type: 'page',
      parent_table: 'collection',
      parent_id: VERIFY_IDS.roadmapDbId,
      properties: {
        title: [[`Roadmap Item ${String(i + 1).padStart(2, '0')}`]],
        status: [[statuses[i % statuses.length]]],
        category: [[areas[i % areas.length]]],
        tags: [[tags[i % tags.length]]],
        owner: [['‣', [['u', VERIFY_IDS.userAlice]]]],
        date: [['‣', [['d', { type: 'date', start_date: `2026-${month}-${day}` }]]]],
        url: [[`https://specs.example.test/item-${i + 1}`]],
        notes: [[`Hidden internal note ${i + 1} with extra long text for column wrapping tests.`]],
      },
      content: [],
    };
  }
  return {
    users: buildUsers(),
    blocks,
    collections: buildCollections(),
    collectionViews: buildCollectionViews(),
    rowsByCollection: {
      [VERIFY_IDS.largeDbId]: largeRowIds,
      [VERIFY_IDS.componentsDbId]: compRowIds,
      [VERIFY_IDS.roadmapDbId]: roadmapRowIds,
    },
  };
};

const wrapMap = (obj) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, wrap(v)]));

const readJsonBody = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
};

const sendJson = (res, status, payload) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
};

const collectChunkBlocks = (ws, rootId) => {
  const out = {};
  const queue = [rootId];
  const seen = new Set();
  while (queue.length > 0) {
    const id = queue.shift();
    if (!id || seen.has(id) || !ws.blocks[id]) continue;
    seen.add(id);
    const blk = ws.blocks[id];
    out[id] = wrap(blk);
    for (const cid of blk.content ?? []) queue.push(cid);
  }
  return out;
};

const handleSyncRecordValues = (ws, requests) => {
  const block = {};
  const collection = {};
  const collection_view = {};
  const notion_user = {};
  for (const reqItem of requests) {
    const id = reqItem?.id;
    const table = reqItem?.table;
    if (table === 'block' && ws.blocks[id]) block[id] = wrap(ws.blocks[id]);
    if (table === 'collection' && ws.collections[id]) collection[id] = wrap(ws.collections[id]);
    if (table === 'collection_view' && ws.collectionViews[id]) collection_view[id] = wrap(ws.collectionViews[id]);
    if (table === 'notion_user' && ws.users[id]) notion_user[id] = wrap(ws.users[id]);
  }
  return { recordMap: { block, collection, collection_view, notion_user } };
};

const handleQueryCollection = (ws, body, trace) => {
  const colId = body?.collection?.id ?? body?.source?.id ?? '';
  trace.queryCollectionIds.push(colId);
  const rowIds = ws.rowsByCollection[colId] ?? [];
  const block = {};
  for (const rid of rowIds) block[rid] = wrap(ws.blocks[rid]);
  return {
    recordMap: { block, notion_user: wrapMap(ws.users) },
    result: {
      reducerResults: {
        collection_group_results: {
          blockIds: rowIds,
          total: rowIds.length,
          hasMore: false,
        },
      },
    },
  };
};

const buildUserContent = (ws) => ({
  recordMap: {
    space: {
      [VERIFY_IDS.spaceId]: wrap({
        id: VERIFY_IDS.spaceId,
        pages: [VERIFY_IDS.scopeAlpha, VERIFY_IDS.scopeBeta],
      }),
    },
    space_view: {
      [VERIFY_IDS.spaceViewId]: wrap({
        space_id: VERIFY_IDS.spaceId,
        shared_page_ids: [VERIFY_IDS.scopeAlpha, VERIFY_IDS.scopeBeta],
        private_page_ids: [],
        bookmarked_pages: [],
      }),
    },
    block: {
      [VERIFY_IDS.scopeAlpha]: wrap(ws.blocks[VERIFY_IDS.scopeAlpha]),
      [VERIFY_IDS.scopeBeta]: wrap(ws.blocks[VERIFY_IDS.scopeBeta]),
    },
    notion_user: wrapMap(ws.users),
  },
});

const recordMainBlockFetches = (trace, requests) => {
  for (const reqItem of requests) {
    if (reqItem?.table === 'block' && typeof reqItem.id === 'string') trace.fetchOrder.push(reqItem.id);
  }
};

const handleNotionEndpoint = (ws, trace, endpoint, body) => {
  if (endpoint === 'loadUserContent') return buildUserContent(ws);
  if (endpoint === 'loadPageChunk') {
    const pageId = body?.pageId ?? '';
    trace.pageChunkOrder.push(pageId);
    trace.fetchOrder.push(pageId);
    return {
      recordMap: {
        block: collectChunkBlocks(ws, pageId),
        collection: wrapMap(ws.collections),
        collection_view: wrapMap(ws.collectionViews),
        notion_user: wrapMap(ws.users),
      },
      cursor: { stack: [] },
    };
  }
  if (endpoint === 'syncRecordValues' || endpoint === 'syncRecordValuesMain') {
    const requests = Array.isArray(body?.requests) ? body.requests : [];
    if (endpoint === 'syncRecordValuesMain') recordMainBlockFetches(trace, requests);
    return handleSyncRecordValues(ws, requests);
  }
  if (endpoint === 'queryCollection') return handleQueryCollection(ws, body, trace);
  if (endpoint === 'getSignedFileUrls') return { signedUrls: [] };
  if (endpoint === 'getActivityLog') return { activityIds: [], recordMap: {} };
  return { recordMap: {} };
};

const respondNotionRequest = async (ws, trace, endpoint, req, res) => {
  try {
    const body = await readJsonBody(req);
    sendJson(res, 200, handleNotionEndpoint(ws, trace, endpoint, body));
  } catch (err) {
    sendJson(res, 500, { error: String(err) });
  }
};

const startMockServer = async (largeDbRows) => {
  const ws = buildWorkspace(largeDbRows);
  const trace = { pageChunkOrder: [], fetchOrder: [], queryCollectionIds: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/__mock/health') {
      const addr = server.address();
      sendJson(res, 200, { ok: true, pid: process.pid, port: addr.port, largeDbRows });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/__mock/trace') {
      sendJson(res, 200, trace);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/__mock/shutdown') {
      sendJson(res, 200, { ok: true });
      setTimeout(() => server.close(), 25);
      return;
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/v3/')) {
      const endpoint = url.pathname.slice('/api/v3/'.length);
      void respondNotionRequest(ws, trace, endpoint, req, res);
      return;
    }
    sendJson(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  process.stdout.write(
    `${JSON.stringify({ ok: true, pid: process.pid, port: addr.port, url: `http://127.0.0.1:${addr.port}` })}\n`,
  );
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const rows = parseFlagInt(process.argv.slice(2), '--large-db-rows', 600);
  void startMockServer(rows);
}
