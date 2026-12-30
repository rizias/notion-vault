import type { ResolvedConfig } from '../config/loader.js';
import { getMessages } from '../i18n/index.js';
import { type AgentPageView, AgentReadView } from '../secrets/agentReadView.js';
import { buildDualLinks, normalizeNotionId } from '../storage/links.js';
import { getBoolFlag, getStringFlag, type ParsedArgs } from './args.js';
import { EXIT_NOT_FOUND, EXIT_OK, EXIT_USAGE, writeJson, writeOut } from './output.js';
export { handleAsset, handleDb } from './readResourceHandlers.js';

interface TreeNode {
  id: string;
  title: string;
  isSecretLocked: boolean;
  syncStatus: string;
  children: TreeNode[];
}

const buildTree = (pages: readonly AgentPageView[], rootId: string | null): TreeNode[] => {
  const byParent = new Map<string | null, AgentPageView[]>();
  for (const page of pages) {
    const list = byParent.get(page.parentId) ?? [];
    list.push(page);
    byParent.set(page.parentId, list);
  }
  const toNode = (page: AgentPageView): TreeNode => ({
    id: page.id,
    title: page.isSecretLocked ? '[SECRET PAGE]' : page.title,
    isSecretLocked: page.isSecretLocked,
    syncStatus: page.syncStatus,
    children: (byParent.get(page.id) ?? []).map(toNode),
  });
  if (rootId) {
    const root = pages.find((p) => p.id === rootId);
    return root ? [toNode(root)] : [];
  }
  const ids = new Set(pages.map((p) => p.id));
  return pages.filter((p) => !p.parentId || !ids.has(p.parentId)).map(toNode);
};

const printNodes = (nodes: readonly TreeNode[], depth: number): void => {
  for (const node of nodes) {
    writeOut(`${'  '.repeat(depth)}- ${node.title}${node.isSecretLocked ? ' [LOCKED]' : ''} (${node.id})`);
    printNodes(node.children, depth + 1);
  }
};

const pruneTreeDepth = (nodes: readonly TreeNode[], maxDepth: number, level = 1): TreeNode[] =>
  nodes.map((node) => ({
    ...node,
    children: level >= maxDepth ? [] : pruneTreeDepth(node.children, maxDepth, level + 1),
  }));

export function handleTree(args: ParsedArgs, config: ResolvedConfig): number {
  const depthRaw = getStringFlag(args, 'depth');
  if (depthRaw !== undefined && !/^[1-9]\d*$/.test(depthRaw)) {
    process.stderr.write('Invalid --depth. Use a positive integer.\n');
    return EXIT_USAGE;
  }
  const maxDepth = depthRaw !== undefined ? Number(depthRaw) : undefined;
  const view = AgentReadView.open(config);
  try {
    const root = getStringFlag(args, 'root');
    const fullTree = buildTree(view.listPages(false), root ? (normalizeNotionId(root) ?? root) : null);
    const tree = maxDepth !== undefined ? pruneTreeDepth(fullTree, maxDepth) : fullTree;
    if (getBoolFlag(args, 'json')) writeJson({ tree });
    else printNodes(tree, 0);
    return EXIT_OK;
  } finally {
    view.close();
  }
}

export function handleSearch(args: ParsedArgs, config: ResolvedConfig): number {
  const query = args.positionals.slice(1).join(' ').trim();
  if (query === '') {
    process.stderr.write('Usage: search <query> [--limit <n>] [--json]\n');
    return EXIT_USAGE;
  }
  const limitRaw = getStringFlag(args, 'limit');
  if (limitRaw !== undefined && !/^[1-9]\d*$/.test(limitRaw)) {
    process.stderr.write('Invalid --limit. Use a positive integer.\n');
    return EXIT_USAGE;
  }
  const limit = limitRaw !== undefined ? Number(limitRaw) : config.limits.searchLimitDefault.value;
  const view = AgentReadView.open(config);
  try {
    const lockedTitle = getMessages(config.language.value).lockedPageTitle;
    const hits = view.search(query, limit);
    const results = hits.map((hit) => {
      const links = buildDualLinks(hit.page.id, config.ui.host.value, config.ui.port.value, hit.page.origin);
      return {
        id: hit.page.id,
        title: hit.page.isSecretLocked ? lockedTitle : hit.page.title,
        isSecretLocked: hit.page.isSecretLocked,
        agentHint: hit.page.agentHint || undefined,
        snippet: hit.page.isSecretLocked ? hit.page.agentHint || '[HIDDEN FROM AI]' : hit.snippet,
        localUrl: links.localUrl,
        notionUrl: links.notionUrl,
        syncedAt: hit.page.syncedAt,
        remoteEditedAt: hit.page.remoteEditedAt,
      };
    });
    if (getBoolFlag(args, 'json')) writeJson({ query, results });
    else if (results.length === 0) writeOut(getMessages(config.language.value).noResults);
    else {
      for (const r of results) {
        const tag = r.isSecretLocked ? ' [HIDDEN FROM AI]' : '';
        const meta = r.isSecretLocked
          ? `\n  Synced: ${r.syncedAt ?? 'never'} | Notion edited: ${r.remoteEditedAt ?? 'unknown'}`
          : '';
        writeOut(`${r.title}${tag} (${r.id})\n  ${r.snippet}${meta}\n  Local: ${r.localUrl} | Notion: ${r.notionUrl}`);
      }
    }
    return EXIT_OK;
  } finally {
    view.close();
  }
}

const handleGetLockedPage = (
  args: ParsedArgs,
  config: ResolvedConfig,
  page: AgentPageView,
  links: { localUrl: string; notionUrl: string },
): number => {
  const m = getMessages(config.language.value);
  const hint = page.agentHint.trim();
  const baseNotice = m.lockedPageNotice(
    links.localUrl,
    links.notionUrl,
    page.syncedAt ?? '',
    page.remoteEditedAt ?? '',
  );
  const notice = hint !== '' ? `${baseNotice}\nHint: ${hint}` : baseNotice;
  if (getBoolFlag(args, 'json')) {
    writeJson({
      id: page.id,
      parentId: page.parentId,
      title: m.lockedPageTitle,
      isSecretLocked: true,
      agentHint: hint !== '' ? hint : null,
      notice,
      localUrl: links.localUrl,
      notionUrl: links.notionUrl,
      syncedAt: page.syncedAt,
      remoteEditedAt: page.remoteEditedAt,
      markdown: null,
      redactions: [],
    });
  } else writeOut(notice);
  return EXIT_OK;
};

const handleGetUnlockedPage = (
  args: ParsedArgs,
  config: ResolvedConfig,
  view: AgentReadView,
  page: AgentPageView,
  links: { localUrl: string; notionUrl: string },
): number => {
  const m = getMessages(config.language.value);
  const assets = view.listAssetsForPage(page.id).map((asset) =>
    asset.isSecret
      ? {
          id: asset.id,
          originalName: '[REDACTED FILE]',
          isSecret: true,
          localUrl: links.localUrl,
          notionUrl: links.notionUrl,
          publicPath: null,
        }
      : {
          id: asset.id,
          originalName: asset.originalName,
          mime: asset.mime,
          sizeBytes: asset.sizeBytes,
          isSecret: false,
          publicPath: asset.publicPath,
        },
  );
  if (getBoolFlag(args, 'json')) {
    writeJson({
      id: page.id,
      parentId: page.parentId,
      title: page.title,
      isSecretLocked: false,
      syncStatus: page.syncStatus,
      localUrl: links.localUrl,
      notionUrl: links.notionUrl,
      syncedAt: page.syncedAt,
      remoteEditedAt: page.remoteEditedAt,
      redactions: page.redactions,
      assets,
      markdown: page.redactedMarkdown,
    });
    return EXIT_OK;
  }
  if (page.redactions.length > 0) {
    const syncPart = page.syncedAt || 'never';
    const editPart = page.remoteEditedAt || 'unknown';
    process.stderr.write(
      `${m.redactionNotice(page.redactions.length, links.localUrl, links.notionUrl)} ` +
        `| Synced: ${syncPart} | Notion edited: ${editPart}\n`,
    );
  }
  const assetLines =
    assets.length > 0
      ? `\n\nAssets:\n${assets
          .map((a) =>
            a.isSecret
              ? `- [REDACTED FILE] (${a.id}) — human-only: ${links.localUrl}`
              : `- ${a.originalName} (${a.id}): ${a.publicPath ?? 'pending (run nvault sync)'}`,
          )
          .join('\n')}`
      : '';
  const body = `# ${page.title}\n\n${page.redactedMarkdown}${assetLines}`;
  writeOut(`${body}\n\n---\nLocal: ${links.localUrl}\nNotion: ${links.notionUrl}`);
  return EXIT_OK;
};

export function handleGet(args: ParsedArgs, config: ResolvedConfig): number {
  const raw = args.positionals[1];
  if (!raw) {
    process.stderr.write('Usage: get <url-or-id> [--json]\n');
    return EXIT_USAGE;
  }
  const id = normalizeNotionId(raw) ?? raw;
  const view = AgentReadView.open(config);
  const m = getMessages(config.language.value);
  try {
    const page = view.getPage(id);
    if (!page) {
      process.stderr.write(`${m.notFound('page', id)}\n`);
      return EXIT_NOT_FOUND;
    }
    const links = buildDualLinks(page.id, config.ui.host.value, config.ui.port.value, page.origin);
    if (page.isSecretLocked) return handleGetLockedPage(args, config, page, links);
    return handleGetUnlockedPage(args, config, view, page, links);
  } finally {
    view.close();
  }
}
