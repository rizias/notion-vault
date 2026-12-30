#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import sharp from 'sharp';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCREENSHOTS_DIR = path.join(ROOT_DIR, 'docs', 'screenshots');
const NOW = '2026-12-29T14:20:00.000Z';

const IDS = {
  archPage: '00000000-0000-4000-8000-00000000a101',
  boardPage: '00000000-0000-4000-8000-00000000a102',
  sprintHubPage: '00000000-0000-4000-8000-00000000a103',
  securityRunbookPage: '00000000-0000-4000-8000-00000000a104',
  apiContractsPage: '00000000-0000-4000-8000-00000000a105',
  incidentPlaybookPage: '00000000-0000-4000-8000-00000000a106',
  releaseChecklistPage: '00000000-0000-4000-8000-00000000a107',
  privateBillingPage: '00000000-0000-4000-8000-00000000a108',
  legacyArchivePage: '00000000-0000-4000-8000-00000000a109',
  inaccessibleDeckPage: '00000000-0000-4000-8000-00000000a110',
  divergedRfcPage: '00000000-0000-4000-8000-00000000a111',
  deliveryDb: '00000000-0000-4000-8000-00000000d201',
  boardView: '00000000-0000-4000-8000-00000000d211',
  tableView: '00000000-0000-4000-8000-00000000d212',
  listView: '00000000-0000-4000-8000-00000000d213',
  calendarView: '00000000-0000-4000-8000-00000000d214',
  galleryView: '00000000-0000-4000-8000-00000000d215',
  userElena: 'u-elena-1',
  userElenaContractor: 'u-elena-2',
  userMarcus: 'u-marcus-1',
  userPriya: 'u-priya-1',
  userLiam: 'u-liam-1',
};

const rowPageId = (idx) => `00000000-0000-4000-8000-00000000c3${String(idx).padStart(2, '0')}`;

const loadDist = async (rel) => import(pathToFileURL(path.join(ROOT_DIR, 'dist', rel)).href);

const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

const buildArchBlocks = () => [
  {
    blockId: 'blk-arch-callout',
    blockType: 'callout',
    markdown: [
      ':::callout 🛡️ | blue_background',
      '**Single-DB `AgentReadView` Isolation:** One `vault.sqlite` per company profile with `assets-public/` &',
      '`assets-private/` folders — AI agents query `{ readOnly: true }` with zero credential access.',
      ':::',
    ].join('\n'),
  },
  {
    blockId: 'blk-arch-columns',
    blockType: 'column_list',
    markdown: [
      ':::columns',
      ':::column',
      '**Human Reader:** Read-only sync & 3-way Markdown diff.',
      ':::',
      ':::column',
      '**Privacy Gate:** URI password boundaries & `PERSON_NN`.',
      ':::',
      ':::',
    ].join('\n'),
  },
  {
    blockId: 'blk-arch-code',
    blockType: 'code',
    markdown: [
      '```typescript',
      'const DSN = "DATABASE_URL=postgres://app:p9K4mX8vQ2rL7nW5@db.acme.example:5432/analytics";',
      'const view = openAgentReadView(paths.vaultDbFile, { uiHost: "127.0.0.1", uiPort: 4321 });',
      '```',
    ].join('\n'),
  },
  {
    blockId: 'blk-arch-note',
    blockType: 'paragraph',
    markdown:
      'Architecture lead Elena Vance (`E. Vance`) finalized the storage review under ' +
      'Project Nightingale acquisition cap $42M with Marcus Chen before opening Q1 platform access.',
  },
];

const DELIVERY_SCHEMA = {
  title: { name: 'Deliverable', type: 'title' },
  status: {
    name: 'Status',
    type: 'status',
    options: [
      { id: 'st-prog', name: 'In Progress', color: 'blue' },
      { id: 'st-rev', name: 'In Review', color: 'yellow' },
      { id: 'st-ready', name: 'Ready', color: 'purple' },
      { id: 'st-done', name: 'Shipped', color: 'green' },
      { id: 'st-arch', name: 'Archived', color: 'gray' },
    ],
  },
  area: {
    name: 'Area',
    type: 'select',
    options: [
      { id: 'ar-sec', name: 'Security', color: 'red' },
      { id: 'ar-sync', name: 'Sync Engine', color: 'teal' },
      { id: 'ar-ui', name: 'Web Reader', color: 'purple' },
      { id: 'ar-cli', name: 'Agent CLI', color: 'orange' },
    ],
  },
  tags: {
    name: 'Tags',
    type: 'multi_select',
    options: [
      { id: 'tg-iso', name: 'AgentReadView', color: 'blue' },
      { id: 'tg-perf', name: 'Scale 5k', color: 'green' },
      { id: 'tg-priv', name: 'Privacy', color: 'pink' },
      { id: 'tg-ux', name: 'Exact Views', color: 'yellow' },
    ],
  },
  owner: { name: 'Owner', type: 'person' },
  target: { name: 'Target Date', type: 'date' },
  contract: { name: 'Vendor Quote', type: 'text' },
};

const DELIVERY_ITEMS = [
  [
    'Single-DB AgentReadView SQLite Gate',
    'In Progress',
    'Security',
    'AgentReadView, Privacy',
    IDS.userElena,
    '12-30',
    '$18,500 SOC2 audit',
  ],
  [
    'Two-Phase Smart Huge-DB Sync Budget',
    'In Progress',
    'Sync Engine',
    'Scale 5k',
    IDS.userMarcus,
    '01-06',
    'Internal Tier-1',
  ],
  [
    'Inline Block-Anchored Comment Threads',
    'In Progress',
    'Web Reader',
    'Exact Views, Privacy',
    IDS.userPriya,
    '01-08',
    'Design Partner A',
  ],
  [
    'Multi-Company Atomic Profile Rename',
    'In Review',
    'Agent CLI',
    'AgentReadView',
    IDS.userElena,
    '01-10',
    '$9,200 Enterprise',
  ],
  [
    'Password-Only DATABASE_URL Boundary',
    'In Review',
    'Security',
    'Privacy',
    IDS.userLiam,
    '01-12',
    'Vault Policy #14',
  ],
  [
    'Resizable Wide Tables & Column Persist',
    'Ready',
    'Web Reader',
    'Exact Views',
    IDS.userMarcus,
    '01-15',
    'Core Milestone',
  ],
  [
    'Permanent PERSON_NN Pseudonym Engine',
    'Ready',
    'Security',
    'Privacy, Scale 5k',
    IDS.userElena,
    '01-18',
    '$24,000 DPA Addendum',
  ],
  ['Zero-Console Win/Mac/Linux Launchers', 'Shipped', 'Agent CLI', 'Exact Views', IDS.userPriya, '12-27', 'MIT Public'],
  [
    'Disjoint Public & Private Asset Tiers',
    'Shipped',
    'Security',
    'AgentReadView, Privacy',
    IDS.userElena,
    '12-24',
    '$14,000 Storage Audit',
  ],
  ['Legacy Dual-DB Prototype Decommission', 'Archived', 'Sync Engine', 'Scale 5k', IDS.userLiam, '12-15', 'Retired'],
];

const USER_NAMES = {
  [IDS.userElena]: 'Elena Vance',
  [IDS.userElenaContractor]: 'Elena Vance',
  [IDS.userMarcus]: 'Marcus Chen',
  [IDS.userPriya]: 'Priya Patel',
  [IDS.userLiam]: 'Liam Brooks',
};

const buildDeliveryViews = () => [
  {
    id: IDS.boardView,
    position: 0,
    name: 'Kanban Board',
    type: 'board',
    wrapCells: true,
    cardSize: 'small',
    sorts: [],
    filter: null,
    groupBy: {
      property: 'status',
      statusGroupBy: 'option',
      colorColumns: true,
      visibleValues: ['In Progress', 'In Review', 'Ready', 'Shipped'],
      hiddenValues: ['Archived'],
    },
    properties: [
      { property: 'title', visible: true },
      { property: 'area', visible: true },
      { property: 'tags', visible: true },
      { property: 'owner', visible: true },
      { property: 'target', visible: true },
      { property: 'contract', visible: false },
    ],
  },
  {
    id: IDS.tableView,
    position: 1,
    name: 'All Deliverables',
    type: 'table',
    wrapCells: false,
    sorts: [],
    filter: null,
    groupBy: null,
    properties: [
      { property: 'title', visible: true, width: 228 },
      { property: 'status', visible: true, width: 112 },
      { property: 'area', visible: true, width: 112 },
      { property: 'tags', visible: true, width: 158 },
      { property: 'owner', visible: true, width: 214 },
      { property: 'target', visible: true, width: 108 },
      { property: 'contract', visible: true, width: 146 },
    ],
  },
  {
    id: IDS.listView,
    position: 2,
    name: 'Sprint List',
    type: 'list',
    wrapCells: false,
    sorts: [],
    filter: null,
    groupBy: null,
    properties: [
      { property: 'title', visible: true },
      { property: 'status', visible: true },
      { property: 'owner', visible: true },
    ],
  },
  {
    id: IDS.calendarView,
    position: 3,
    name: 'Release Calendar',
    type: 'calendar',
    wrapCells: false,
    sorts: [],
    filter: null,
    groupBy: null,
    properties: [{ property: 'title', visible: true }],
  },
  {
    id: IDS.galleryView,
    position: 4,
    name: 'Design Gallery',
    type: 'gallery',
    wrapCells: true,
    sorts: [],
    filter: null,
    groupBy: null,
    properties: [
      { property: 'title', visible: true },
      { property: 'area', visible: true },
      { property: 'owner', visible: true },
    ],
  },
];

const makePageRecord = (overrides) => ({
  scopeId: 'scope-eng',
  parentId: null,
  isDatabaseRow: false,
  databaseId: null,
  isFavorite: false,
  secretLock: 'none',
  isNotionLocked: false,
  agentHint: '',
  remoteVersion: 3,
  remoteCreatedAt: '2026-12-20T09:00:00.000Z',
  remoteEditedAt: NOW,
  createdBy: 'Elena Vance',
  lastEditedBy: 'Marcus Chen',
  syncedAt: NOW,
  syncStatus: 'synced',
  lastError: null,
  icon: '📄',
  cover: null,
  origin: 'https://www.notion.so',
  position: 0,
  viewedAt: NOW,
  ...overrides,
});

const seedUsers = (vault) => {
  vault.upsertUsers([
    { id: IDS.userElena, name: 'Elena Vance', email: 'elena.vance@acme-corp.example', avatarUrl: null, updatedAt: NOW },
    {
      id: IDS.userElenaContractor,
      name: 'Elena Vance',
      email: 'e.vance@external-audit.example',
      avatarUrl: null,
      updatedAt: NOW,
    },
    {
      id: IDS.userMarcus,
      name: 'Marcus Chen',
      email: 'marcus.chen@acme-corp.example',
      avatarUrl: null,
      updatedAt: NOW,
    },
    { id: IDS.userPriya, name: 'Priya Patel', email: 'priya.patel@acme-corp.example', avatarUrl: null, updatedAt: NOW },
    { id: IDS.userLiam, name: 'Liam Brooks', email: 'liam.brooks@acme-corp.example', avatarUrl: null, updatedAt: NOW },
  ]);
};

const seedPages = (vault, detector) => {
  const archBlocks = buildArchBlocks();
  const archMd = archBlocks.map((b) => b.markdown).join('\n\n');
  vault.upsertPage(
    makePageRecord({
      id: IDS.archPage,
      title: 'Storage & Agent Isolation Architecture',
      icon: '🛡️',
      isFavorite: true,
      position: 0,
      baseMarkdown: archMd,
      localMarkdown: archMd,
      remoteMarkdown: archMd,
    }),
  );
  vault.replacePageBlocks(IDS.archPage, archBlocks);
  vault.setPageAuthors(IDS.archPage, IDS.userElena, IDS.userMarcus);
  vault.setNamesakeDecision(IDS.archPage, 'Elena Vance', IDS.userElena, 'hide');
  const detected = detector.detectSecrets(archMd);
  vault.replaceFindingsForPage(
    IDS.archPage,
    detected.map((d, idx) => ({
      id: `finding-arch-${idx + 1}`,
      pageId: IDS.archPage,
      kind: d.kind,
      fingerprint: d.fingerprint,
      preview: d.preview,
      startOffset: d.start,
      endOffset: d.end,
      createdAt: NOW,
    })),
  );
  vault.replacePageDiscussions(IDS.archPage, [
    {
      id: 'disc-arch-1',
      pageId: IDS.archPage,
      blockId: 'blk-arch-callout',
      context: 'Single-DB AgentReadView Isolation',
      resolved: false,
      position: 0,
      comments: [
        {
          id: 'comm-arch-1',
          discussionId: 'disc-arch-1',
          pageId: IDS.archPage,
          authorId: IDS.userPriya,
          authorName: 'Priya Patel',
          markdown: 'Confirmed with Elena Vance: zero duplicate SQLite blobs across all 5,000 benchmarked pages.',
          createdAt: '2026-12-29T11:15:00.000Z',
          editedAt: null,
          position: 0,
        },
      ],
    },
  ]);

  const boardMd = `:::database ${IDS.deliveryDb}`;
  vault.upsertPage(
    makePageRecord({
      id: IDS.boardPage,
      title: 'Q1 Platform Delivery',
      icon: '🚀',
      isFavorite: true,
      position: 1,
      baseMarkdown: boardMd,
      localMarkdown: boardMd,
      remoteMarkdown: boardMd,
    }),
  );
  vault.upsertPageLayout(IDS.boardPage, { pageType: 'collection_view_page', isFullWidth: true });
  vault.setPageAuthors(IDS.boardPage, IDS.userMarcus, IDS.userElena);

  const sprintHubMd = [
    'Live cross-team execution matrix maintained by Elena Vance (`E. Vance`) and Marcus Chen.',
    `:::database ${IDS.deliveryDb}`,
  ].join('\n\n');
  vault.upsertPage(
    makePageRecord({
      id: IDS.sprintHubPage,
      parentId: IDS.archPage,
      title: 'Engineering Sprint Matrix',
      icon: '📊',
      isFavorite: true,
      position: 2,
      baseMarkdown: sprintHubMd,
      localMarkdown: sprintHubMd,
      remoteMarkdown: sprintHubMd,
    }),
  );
  vault.setPageAuthors(IDS.sprintHubPage, IDS.userElena, IDS.userPriya);

  const extraPages = [
    [
      IDS.securityRunbookPage,
      'Zero-Trust Sync Runbook',
      '🔐',
      'Reviewed by @evance and Liam Brooks for SOC2 readiness.',
      'synced',
    ],
    [
      IDS.apiContractsPage,
      'Read-Only Driver Contracts',
      '🔌',
      'Session and Official API boundary specification by E. Vance.',
      'synced',
    ],
    [
      IDS.incidentPlaybookPage,
      'Incident Triage Playbook',
      '🧭',
      'Escalation contact: elena.vance@acme-corp.example.',
      'synced',
    ],
    [
      IDS.releaseChecklistPage,
      'Cross-Platform Release Gate',
      '📦',
      'Desktop launcher checklist owned by Priya Patel.',
      'synced',
    ],
  ];
  extraPages.forEach(([id, title, icon, body, syncStatus], idx) => {
    const tokenLine = id === IDS.securityRunbookPage ? '\n\n`api_key=demo_synthetic_token_9876543210abcdef`' : '';
    const full = `${body}${tokenLine}`;
    vault.upsertPage(
      makePageRecord({
        id,
        title,
        icon,
        position: idx + 3,
        syncStatus,
        baseMarkdown: full,
        localMarkdown: full,
        remoteMarkdown: full,
      }),
    );
    vault.setPageAuthors(id, IDS.userElena, IDS.userMarcus);
  });

  const pendingSecrets = detector.detectSecrets(vault.getPage(IDS.securityRunbookPage).localMarkdown);
  vault.replaceFindingsForPage(
    IDS.securityRunbookPage,
    pendingSecrets.map((d, idx) => ({
      id: `finding-sec-${idx + 1}`,
      pageId: IDS.securityRunbookPage,
      kind: d.kind,
      fingerprint: d.fingerprint,
      preview: d.preview,
      startOffset: d.start,
      endOffset: d.end,
      createdAt: NOW,
    })),
  );

  vault.upsertPage(
    makePageRecord({
      id: IDS.privateBillingPage,
      title: 'Executive Compensation & M&A',
      icon: '🔒',
      secretLock: 'branch',
      agentHint: 'Restricted M&A terms — ask human workspace owner',
      position: 8,
      baseMarkdown: 'Confidential board terms.',
      localMarkdown: 'Confidential board terms.',
      remoteMarkdown: 'Confidential board terms.',
    }),
  );
  vault.upsertPage(
    makePageRecord({
      id: IDS.divergedRfcPage,
      title: 'Offline 3-Way Merge RFC',
      icon: '📝',
      syncStatus: 'diverged',
      position: 9,
      baseMarkdown: 'Draft v1 specification.',
      localMarkdown: 'Draft v1 specification with local offline edits.',
      remoteMarkdown: 'Draft v2 upstream specification.',
    }),
  );
  vault.upsertPage(
    makePageRecord({
      id: IDS.legacyArchivePage,
      title: 'Legacy Archive (2024)',
      icon: '🗄️',
      position: 10,
      baseMarkdown: 'Excluded historical archive branch.',
      localMarkdown: 'Excluded historical archive branch.',
      remoteMarkdown: 'Excluded historical archive branch.',
    }),
  );
  vault.upsertPage(
    makePageRecord({
      id: IDS.inaccessibleDeckPage,
      title: 'Restricted Board Deck (External)',
      icon: '🚫',
      syncStatus: 'inaccessible',
      lastError: 'HTTP 403: Integration lacks read permission on target Notion block',
      position: 11,
      baseMarkdown: '',
      localMarkdown: '',
      remoteMarkdown: '',
    }),
  );
  vault.replacePageChildren(IDS.archPage, [IDS.sprintHubPage]);
  vault.setWorkspaceNav({
    favoriteIds: [IDS.archPage, IDS.boardPage, IDS.sprintHubPage],
    sharedRootIds: [
      IDS.archPage,
      IDS.boardPage,
      IDS.securityRunbookPage,
      IDS.apiContractsPage,
      IDS.incidentPlaybookPage,
      IDS.releaseChecklistPage,
      IDS.divergedRfcPage,
      IDS.legacyArchivePage,
      IDS.inaccessibleDeckPage,
    ],
    privateRootIds: [IDS.privateBillingPage],
  });
};

const seedDeliveryDatabase = (vault) => {
  const rows = [];
  const peopleEntries = [];
  DELIVERY_ITEMS.forEach(([title, status, area, tags, ownerId, mmdd, contract], idx) => {
    const rowId = `row-deliv-${idx + 1}`;
    const pid = rowPageId(idx + 1);
    const year = mmdd.startsWith('12-') ? '2026' : '2027';
    const rowMd = `Deliverable specification for **${title}** owned by ${USER_NAMES[ownerId]}.`;
    vault.upsertPage(
      makePageRecord({
        id: pid,
        parentId: IDS.boardPage,
        title,
        isDatabaseRow: true,
        databaseId: IDS.deliveryDb,
        icon: null,
        position: idx,
        baseMarkdown: rowMd,
        localMarkdown: rowMd,
        remoteMarkdown: rowMd,
      }),
    );
    vault.setPageAuthors(pid, ownerId, IDS.userMarcus);
    rows.push({
      id: rowId,
      databaseId: IDS.deliveryDb,
      pageId: pid,
      title,
      properties: {
        title,
        status,
        area,
        tags,
        owner: USER_NAMES[ownerId],
        target: `${year}-${mmdd}`,
        contract,
      },
      remoteEditedAt: NOW,
      syncedAt: NOW,
    });
    peopleEntries.push({ rowId, personIds: { owner: [ownerId] } });
  });

  for (let extra = 11; extra <= 28; extra += 1) {
    const pid = rowPageId(extra);
    vault.upsertPage(
      makePageRecord({
        id: pid,
        parentId: IDS.boardPage,
        title: `Platform Backlog Card #${extra}`,
        isDatabaseRow: true,
        databaseId: IDS.deliveryDb,
        icon: null,
        position: extra,
        baseMarkdown: 'Synced database card.',
        localMarkdown: 'Synced database card.',
        remoteMarkdown: 'Synced database card.',
      }),
    );
  }

  vault.refreshDatabaseSnapshot({
    id: IDS.deliveryDb,
    pageId: IDS.boardPage,
    title: 'Q1 Platform Delivery',
    schema: DELIVERY_SCHEMA,
    viewIds: [IDS.boardView, IDS.tableView, IDS.listView, IDS.calendarView, IDS.galleryView],
    syncedAt: NOW,
    rows,
  });
  vault.replaceDatabaseViews(IDS.deliveryDb, buildDeliveryViews());
  vault.replaceDatabaseRowPeople(IDS.deliveryDb, peopleEntries);
  vault.setDatabaseSecretColumns(IDS.deliveryDb, ['contract']);
  vault.syncPageDatabaseMarkers(IDS.sprintHubPage, [IDS.deliveryDb]);

  const commentSpecs = [
    [rowPageId(1), 2],
    [rowPageId(2), 1],
    [rowPageId(4), 3],
    [rowPageId(6), 1],
    [rowPageId(8), 2],
  ];
  for (const [pid, count] of commentSpecs) {
    const comments = Array.from({ length: count }, (_, cIdx) => ({
      id: `c-${pid}-${cIdx}`,
      discussionId: `d-${pid}`,
      pageId: pid,
      authorId: cIdx % 2 === 0 ? IDS.userMarcus : IDS.userElena,
      authorName: cIdx % 2 === 0 ? 'Marcus Chen' : 'Elena Vance',
      markdown: `Review check #${cIdx + 1} passed.`,
      createdAt: NOW,
      editedAt: null,
      position: cIdx,
    }));
    vault.replacePageDiscussions(pid, [
      { id: `d-${pid}`, pageId: pid, blockId: null, context: null, resolved: false, position: 0, comments },
    ]);
  }
};

const seedAssetsAndRuns = (vault, publicAssetsDir) => {
  fs.mkdirSync(publicAssetsDir, { recursive: true });
  for (let i = 1; i <= 6; i += 1) {
    const id = `asset-demo-${i}`;
    const sha = `${String(i).repeat(64)}`.slice(0, 64);
    const fileName = `diagram-${i}.svg`;
    const sourceUrl = `https://www.notion.so/signed/${fileName}`;
    fs.writeFileSync(path.join(publicAssetsDir, fileName), '<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8');
    vault.seedPendingAsset({
      id,
      pageId: IDS.archPage,
      blockId: null,
      sourceUrl,
      originalName: fileName,
      isSecret: false,
      secretOverride: null,
      autoSecretReason: null,
      updatedAt: NOW,
    });
    vault.commitAssetDownload({
      assetId: id,
      expected: { sourceUrl, originalName: fileName, pageId: IDS.archPage, updatedAt: NOW, status: 'pending' },
      staged: { mime: 'image/svg+xml', ext: '.svg', sha256: sha, sizeBytes: 42, fileName },
      classify: () => ({ autoSecretReason: null, secretOverride: null, storageZone: 'public' }),
      commitBlob: () => undefined,
      now: NOW,
    });
  }
  vault.upsertScope({
    id: 'scope-eng',
    serverName: 'main',
    rootPageId: IDS.archPage,
    label: 'Acme Engineering Wiki',
    dbDepth: 'all',
    dbDays: 30,
    createdAt: '2026-12-20T09:00:00.000Z',
  });
  vault.recordSyncRun({
    id: 'run-prev-2',
    startedAt: '2026-12-29T14:00:00.000Z',
    finishedAt: '2026-12-29T14:00:11.000Z',
    mode: 'scope',
    syncedCount: 39,
    skippedCount: 4,
    divergedCount: 1,
    errorCount: 0,
  });
  vault.recordSyncRun({
    id: 'run-prev-1',
    startedAt: '2026-12-29T12:30:00.000Z',
    finishedAt: '2026-12-29T12:30:03.000Z',
    mode: 'page',
    syncedCount: 1,
    skippedCount: 0,
    divergedCount: 0,
    errorCount: 0,
  });
};

const createControllableSyncDriver = () => {
  let holdBarrier = false;
  let releaseFn = () => undefined;
  let reachedEightResolve = () => undefined;
  const reachedEight = new Promise((resolve) => {
    reachedEightResolve = resolve;
  });
  const barrier = new Promise((resolve) => {
    releaseFn = resolve;
  });
  const regularChildIds = [
    IDS.sprintHubPage,
    IDS.securityRunbookPage,
    IDS.apiContractsPage,
    IDS.incidentPlaybookPage,
    IDS.releaseChecklistPage,
  ];
  const syncDbRows = Array.from({ length: 8 }, (_, idx) => ({
    id: `row-deliv-${idx + 1}`,
    pageId: rowPageId(idx + 1),
    title: DELIVERY_ITEMS[idx][0],
    properties: { title: DELIVERY_ITEMS[idx][0], status: DELIVERY_ITEMS[idx][1] },
    remoteEditedAt: NOW,
  }));
  let fetchedCount = 0;
  return {
    armLiveProgress() {
      holdBarrier = true;
    },
    waitUntilMidSync: () => reachedEight,
    release() {
      releaseFn();
    },
    driver: {
      kind: 'session',
      origin: 'https://www.notion.so',
      verifyAuth: async () => ({ ok: true, userName: 'Elena Vance', workspaceId: 'ws-acme' }),
      listRootScopes: async () => [],
      checkVersions: async (ids) =>
        new Map(ids.map((id) => [id, { id, version: 99, lastEditedTime: NOW, alive: true }])),
      fetchPage: async (id, signal) => {
        if (!holdBarrier) throw new Error('offline');
        fetchedCount += 1;
        if (fetchedCount >= 9) {
          reachedEightResolve();
          await Promise.race([
            barrier,
            new Promise((_, rej) => signal?.addEventListener('abort', () => rej(new Error('Aborted')), { once: true })),
          ]);
        }
        return {
          id,
          parentId: id === IDS.archPage ? null : IDS.archPage,
          title: id === IDS.archPage ? 'Storage & Agent Isolation Architecture' : `Q1 Deliverable #${fetchedCount}`,
          version: 99,
          remoteEditedAt: NOW,
          markdown: 'Synced body.',
          childPageIds: id === IDS.archPage ? regularChildIds : [],
          databases:
            id === IDS.archPage
              ? [
                  {
                    id: IDS.deliveryDb,
                    title: 'Q1 Platform Delivery',
                    schema: DELIVERY_SCHEMA,
                    viewIds: [IDS.boardView],
                    blockId: 'blk-sync-db',
                  },
                ]
              : [],
          assets: [],
          linkedPageIds: [],
          discussions: [],
          deleted: false,
          icon: '📄',
          cover: null,
          origin: 'https://www.notion.so',
        };
      },
      fetchDatabase: async () => ({
        id: IDS.deliveryDb,
        pageId: IDS.boardPage,
        title: 'Q1 Platform Delivery',
        schema: DELIVERY_SCHEMA,
        views: buildDeliveryViews(),
        rows: syncDbRows,
      }),
      resolveAssetDownloads: async () => new Map(),
      fetchPageHistory: async () => [],
    },
  };
};

const postJson = async (baseUrl, route, body) => {
  const res = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST ${route} failed with HTTP ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
};

const applyLivePrivacyPolicies = async (baseUrl) => {
  await postJson(baseUrl, '/api/findings/finding-arch-1', { action: 'confirm', scope: 'global' });
  await postJson(baseUrl, `/api/users/${IDS.userElena}/secret`, { isSecret: true });
  await postJson(baseUrl, `/api/users/${IDS.userElena}/aliases`, { aliases: ['E. Vance', '@evance'] });
  await postJson(baseUrl, `/api/pages/${IDS.archPage}/secret-phrases`, {
    phrase: 'Project Nightingale acquisition cap $42M',
    scope: 'page',
  });
  await postJson(baseUrl, '/api/exclusions', { pageId: IDS.legacyArchivePage });
};

const saveOptimizedScreenshot = async (page, fileName) => {
  const rawBuffer = await page.screenshot({ type: 'png', fullPage: false });
  const dest = path.join(SCREENSHOTS_DIR, fileName);
  await sharp(rawBuffer).png({ compressionLevel: 9, adaptiveFiltering: true }).toFile(dest);
  return dest;
};

const attachPageGuards = (page) => {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });
  page.on('response', (res) => {
    if (res.status() >= 400) errors.push(`HTTP ${res.status()}: ${res.url()}`);
  });
  return () => assert(errors.length === 0, `Screenshot capture encountered errors:\n${errors.join('\n')}`);
};

const captureAllSix = async (page, baseUrl, syncCtrl) => {
  await page.goto(`${baseUrl}/page/${IDS.archPage}`, { waitUntil: 'networkidle' });
  await page.locator('#active-profile-label', { hasText: 'acme-corp' }).waitFor({ state: 'visible' });
  await page.locator('#reviewed-findings').waitFor({ state: 'visible' });
  await page.locator('.nv-callout').first().waitFor({ state: 'visible' });
  await page.locator('.nv-code-block code.hljs').first().waitFor({ state: 'visible' });
  await page.locator('[data-slot-comments-block-id="blk-arch-callout"]').waitFor({ state: 'visible' });
  await page.waitForTimeout(250);
  await saveOptimizedScreenshot(page, 'ui-reader-light.png');

  await page.locator('#ai-view-toggle').click();
  await page.locator('#ai-view-bar').waitFor({ state: 'visible' });
  await page.locator('#page-content', { hasText: '[REDACTED:secret#1]' }).waitFor({ state: 'visible' });
  await page.locator('#page-content', { hasText: 'PERSON_01' }).waitFor({ state: 'visible' });
  await page.waitForTimeout(250);
  await saveOptimizedScreenshot(page, 'ui-ai-view.png');
  await page.locator('#ai-view-toggle').click();

  await page.locator('#theme-toggle').click();
  await page.goto(`${baseUrl}/page/${IDS.boardPage}?v=${IDS.boardView}`, { waitUntil: 'networkidle' });
  await page.locator('[data-board-column="In Progress"]').waitFor({ state: 'visible' });
  await page.locator('[data-board-hidden-columns]').waitFor({ state: 'visible' });
  await page.waitForTimeout(250);
  await saveOptimizedScreenshot(page, 'ui-board-dark.png');

  await page.locator('#theme-toggle').click();
  await page.evaluate(
    ([dbId, viewId]) => {
      localStorage.setItem(
        `nv-db-col-sizing:${dbId}:${viewId}`,
        JSON.stringify({ title: 232, 'prop:owner': 216, 'prop:contract': 148 }),
      );
      localStorage.setItem(`nv-db-wrap:${dbId}:${viewId}`, '1');
    },
    [IDS.deliveryDb, IDS.tableView],
  );
  await page.goto(`${baseUrl}/page/${IDS.sprintHubPage}`, { waitUntil: 'networkidle' });
  await page.locator(`[data-view-id="${IDS.tableView}"]`).click();
  await page.locator('[data-db-expand-width="1"]').click();
  await page.locator('[data-table-reset-widths="1"]').waitFor({ state: 'visible' });
  await page.waitForTimeout(250);
  await saveOptimizedScreenshot(page, 'ui-database-table.png');

  await page.locator('#open-privacy').click();
  await page.locator('#privacy-view').waitFor({ state: 'visible' });
  await page.getByRole('tab', { name: 'People' }).click();
  await page.locator(`[data-person-row="${IDS.userElena}"]`).waitFor({ state: 'visible' });
  await page.locator(`[data-person-row="${IDS.userElena}"]`).click();
  await page.locator('#privacy-person-detail').waitFor({ state: 'visible' });
  await page.locator('#privacy-person-mentions').waitFor({ state: 'visible' });
  await page.waitForTimeout(300);
  await saveOptimizedScreenshot(page, 'ui-privacy-hub.png');

  syncCtrl.armLiveProgress();
  await postJson(baseUrl, '/api/sync?async=1', { force: true, async: true });
  await syncCtrl.waitUntilMidSync();
  await new Promise((r) => setTimeout(r, 3200));
  await page.locator('#open-sync-map').click();
  await page.locator('#sync-map-view').waitFor({ state: 'visible' });
  await page.locator('[data-progress-meta]', { hasText: 'ETA' }).waitFor({ state: 'visible' });
  await page.waitForTimeout(200);
  await saveOptimizedScreenshot(page, 'ui-sync-map.png');
  syncCtrl.release();
  await postJson(baseUrl, '/api/sync/cancel', {});
};

const main = async () => {
  const loader = await loadDist('config/loader.js');
  const store = await loadDist('storage/vaultStore.js');
  const detector = await loadDist('secrets/detector.js');
  const searchIndex = await loadDist('secrets/searchIndex.js');
  const srvMod = await loadDist('ui/server.js');
  const browserMod = await loadDist('ui/appBrowser.js');

  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nvault-readme-shots-'));
  const prevHome = process.env.NOTION_VAULT_HOME;
  const prevDisableDpapi = process.env.NOTION_VAULT_DISABLE_DPAPI;
  process.env.NOTION_VAULT_HOME = tempHome;
  process.env.NOTION_VAULT_DISABLE_DPAPI = '1';

  let vault = null;
  let server;
  let browser;
  let primaryError = null;
  let cleanupError = null;
  const syncCtrl = createControllableSyncDriver();
  try {
    loader.initProfileFiles('acme-corp', 'Acme Corp Engineering');
    loader.initProfileFiles('globex-labs', 'Globex Labs R&D');
    loader.setActiveProfile('acme-corp');
    const initCfg = loader.loadConfig({ profile: 'acme-corp' });
    loader.updateProfileLanguage(initCfg, 'en');
    loader.saveServerAuth(initCfg, {
      serverName: 'main',
      kind: 'session',
      creds: { tokenV2: 'v02:synthetic-readme-showcase-token-0123456789' },
      origin: 'https://www.notion.so',
    });

    const config = loader.loadConfig({ profile: 'acme-corp' });
    vault = new store.VaultStore(config.paths.vaultDbFile);
    seedUsers(vault);
    seedPages(vault, detector);
    seedDeliveryDatabase(vault);
    seedAssetsAndRuns(vault, config.paths.publicAssetsDir);
    searchIndex.syncSearchIndexForAll(vault.db, { uiHost: '127.0.0.1', uiPort: 4321 });
    vault.close();
    vault = null;

    server = await srvMod.startUiServer({
      config,
      host: '127.0.0.1',
      port: 0,
      openApp: false,
      autoSyncIntervalMs: 15 * 60_000,
      driverOverride: syncCtrl.driver,
    });
    await applyLivePrivacyPolicies(server.url);

    const executablePath = browserMod.findBrowserExecutable();
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      locale: 'en-US',
    });
    const page = await context.newPage();
    const assertNoErrors = attachPageGuards(page);
    await captureAllSix(page, server.url, syncCtrl);
    assertNoErrors();
    await context.close();
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    syncCtrl.release();
    await browser?.close();
    await server?.close();
    vault?.close();
    if (prevHome === undefined) delete process.env.NOTION_VAULT_HOME;
    else process.env.NOTION_VAULT_HOME = prevHome;
    if (prevDisableDpapi === undefined) delete process.env.NOTION_VAULT_DISABLE_DPAPI;
    else process.env.NOTION_VAULT_DISABLE_DPAPI = prevDisableDpapi;
    try {
      fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (cleanupErr) {
      cleanupError = cleanupErr;
    }
  }
  if (!primaryError && cleanupError) throw cleanupError;
};

await main();
