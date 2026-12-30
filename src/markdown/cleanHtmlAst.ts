import { defaultTreeAdapter, type DefaultTreeAdapterTypes, html, parseFragment, serialize } from 'parse5';
import { safeDecode } from './media.js';

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

export type ResolvedCleanPageLink =
  | { kind: 'href'; href: string; external?: boolean; labelOverride?: string }
  | { kind: 'plain'; labelOverride?: string };

export interface CleanHtmlAssetReplacement {
  src: string;
  fileName?: string;
}

export interface CleanHtmlAstOptions {
  resolvePageLink: (rawPageId: string, hash: string) => ResolvedCleanPageLink;
  resolveAsset: (rawAssetId: string) => CleanHtmlAssetReplacement | null;
  isOmittedAsset?: (rawAssetId: string) => boolean;
  resolvePageIconSrc?: (rawPageId: string) => string | null;
  databaseHtmlById?: ReadonlyMap<string, string>;
}

const CHROME_CLASSES = new Set([
  'nv-media-toolbar',
  'nv-slot-asset-controls',
  'nv-slot-code-actions',
  'nv-slot-mermaid-diagram',
  'nv-slot-secret-actions',
  'nv-slot-secret-inline',
  'nv-slot-block-ai',
  'nv-slot-block-comments',
  'nv-secret-badge',
  'nv-link-pill',
  'nv-breadcrumb',
]);

const STRIP_CLASSES = new Set(['is-secret', 'is-ai-hidden', 'is-synced', 'is-unsynced', 'is-inaccessible', 'is-error']);

const STRIP_ATTRS = new Set([
  'data-asset-id',
  'data-full-src',
  'data-page-id',
  'data-page-hash',
  'data-link-status',
  'data-ref-shortcut',
  'data-block-id',
  'data-nested-block-ids',
  'data-mermaid-mode',
  'data-secret-masked',
  'data-secret-phrase-id',
  'data-secret-phrase-ids',
  'data-secret-scope',
  'data-secret-scopes',
  'data-reason',
]);

const getAttr = (el: Element, name: string): string | undefined => el.attrs.find((attr) => attr.name === name)?.value;

const setAttr = (el: Element, name: string, value: string): void => {
  const hit = el.attrs.find((attr) => attr.name === name);
  if (hit) hit.value = value;
  else el.attrs.push({ name, value });
};

const removeAttrs = (el: Element, names: ReadonlySet<string>): void => {
  el.attrs = el.attrs.filter((attr) => !names.has(attr.name) && !attr.name.startsWith('data-slot-'));
};

const getClassList = (el: Element): string[] => (getAttr(el, 'class') ?? '').split(/\s+/).filter(Boolean);

const setCleanedClasses = (el: Element, extraRemove?: ReadonlySet<string>): void => {
  const raw = getAttr(el, 'class');
  if (raw === undefined) return;
  const kept = raw.split(/\s+/).filter((cls) => cls !== '' && !STRIP_CLASSES.has(cls) && !extraRemove?.has(cls));
  if (kept.length > 0) setAttr(el, 'class', kept.join(' '));
  else el.attrs = el.attrs.filter((attr) => attr.name !== 'class');
};

const unwrapElement = (el: Element): void => {
  const parent = el.parentNode;
  if (!parent) return;
  for (const child of [...el.childNodes]) {
    defaultTreeAdapter.detachNode(child);
    defaultTreeAdapter.insertBefore(parent, child, el);
  }
  defaultTreeAdapter.detachNode(el);
};

const replaceWithSpan = (el: Element, className: string, children: readonly ChildNode[]): void => {
  const parent = el.parentNode;
  if (!parent) return;
  const span = defaultTreeAdapter.createElement('span', html.NS.HTML, [{ name: 'class', value: className }]);
  for (const child of children) {
    defaultTreeAdapter.detachNode(child);
    defaultTreeAdapter.appendChild(span, child);
  }
  defaultTreeAdapter.insertBefore(parent, span, el);
  defaultTreeAdapter.detachNode(el);
};

const extractTextContent = (node: ChildNode): string => {
  if (defaultTreeAdapter.isTextNode(node)) return node.value;
  if (!defaultTreeAdapter.isElementNode(node)) return '';
  if (getClassList(node).includes('nv-page-link-icon')) return '';
  return node.childNodes.map(extractTextContent).join('');
};

const parseAssetIdFromHref = (raw: string): string | null => {
  if (raw.startsWith('nvault-asset://')) {
    return safeDecode(raw.slice('nvault-asset://'.length).split(/[?#]/, 1)[0] ?? '');
  }
  const apiMatch = /^\/api\/assets\/([^/?#]+)/.exec(raw);
  return apiMatch?.[1] ? safeDecode(apiMatch[1]) : null;
};

const parsePageTargetFromEl = (el: Element): { pageId: string; hash: string } | null => {
  const dataId = getAttr(el, 'data-page-id');
  const dataHash = getAttr(el, 'data-page-hash') ?? '';
  const href = getAttr(el, 'href') ?? '';
  const hrefHashIdx = href.indexOf('#');
  const hrefHash = hrefHashIdx === -1 ? '' : href.slice(hrefHashIdx);
  if (dataId) return { pageId: dataId, hash: dataHash || hrefHash };
  if (href.startsWith('notion-page:')) {
    const rest = href.slice('notion-page:'.length);
    const idPart = rest.split(/[?#]/, 1)[0] ?? '';
    return idPart ? { pageId: safeDecode(idPart), hash: hrefHash } : null;
  }
  const pageMatch = /^\/page\/([^/?#]+)/.exec(href);
  return pageMatch?.[1] ? { pageId: safeDecode(pageMatch[1]), hash: hrefHash } : null;
};

const detachPageLinkArrows = (parent: ParentNode): void => {
  for (const child of [...parent.childNodes]) {
    if (!defaultTreeAdapter.isElementNode(child)) continue;
    if (getClassList(child).includes('nv-page-link-arrow')) defaultTreeAdapter.detachNode(child);
    else detachPageLinkArrows(child);
  }
};

const transformTaskCheckbox = (el: Element): void => {
  const checked = getAttr(el, 'data-checked') === '1';
  el.attrs = [
    { name: 'class', value: checked ? 'nv-export-checkbox is-checked' : 'nv-export-checkbox' },
    { name: 'aria-hidden', value: 'true' },
  ];
  el.childNodes = [];
  if (checked) defaultTreeAdapter.appendChild(el, defaultTreeAdapter.createTextNode('✓'));
};

const transformDatabaseEmbed = (el: Element, opts: CleanHtmlAstOptions): void => {
  const dbId = getAttr(el, 'data-db-id') ?? '';
  const dbMarkup = dbId ? opts.databaseHtmlById?.get(dbId) : undefined;
  if (!dbMarkup) {
    defaultTreeAdapter.detachNode(el);
    return;
  }
  const frag = parseFragment(dbMarkup);
  walkCleanAst(frag, opts);
  el.attrs = [{ name: 'class', value: 'nv-export-db' }];
  el.childNodes = [];
  for (const child of [...frag.childNodes]) {
    defaultTreeAdapter.detachNode(child);
    defaultTreeAdapter.appendChild(el, child);
  }
};

const transformPageIconImg = (el: Element, opts: CleanHtmlAstOptions): void => {
  const src = getAttr(el, 'src') ?? '';
  const match = /^\/api\/pages\/([^/?#]+)\/icon/.exec(src);
  const pageId = match?.[1] ? safeDecode(match[1]) : '';
  const resolved = pageId ? opts.resolvePageIconSrc?.(pageId) : null;
  if (resolved) {
    setAttr(el, 'src', resolved);
    removeAttrs(el, STRIP_ATTRS);
    return;
  }
  const fallback = defaultTreeAdapter.createTextNode('📄');
  replaceWithSpan(el, 'nv-page-link-emoji', [fallback]);
};

const transformMediaFigure = (el: Element, assetId: string, opts: CleanHtmlAstOptions): void => {
  if (opts.isOmittedAsset?.(assetId)) {
    defaultTreeAdapter.detachNode(el);
    return;
  }
  walkCleanAst(el, opts);
  const resolved = opts.resolveAsset(assetId);
  const img = el.childNodes.find(
    (node): node is Element => defaultTreeAdapter.isElementNode(node) && node.tagName === 'img',
  );
  if (img && resolved) {
    setAttr(img, 'src', resolved.src);
    el.attrs = el.attrs.filter((a) => a.name !== 'loading');
    img.attrs = img.attrs.filter((a) => a.name !== 'loading' && !STRIP_ATTRS.has(a.name));
  } else if (img) {
    defaultTreeAdapter.detachNode(img);
  }
  removeAttrs(el, STRIP_ATTRS);
  setCleanedClasses(el);
  const hasVisibleChild = el.childNodes.some(
    (node) => defaultTreeAdapter.isElementNode(node) || (defaultTreeAdapter.isTextNode(node) && node.value.trim()),
  );
  if (!hasVisibleChild) defaultTreeAdapter.detachNode(el);
};

const transformStandaloneImg = (el: Element, opts: CleanHtmlAstOptions): void => {
  if (getClassList(el).includes('nv-page-link-img')) {
    transformPageIconImg(el, opts);
    return;
  }
  const src = getAttr(el, 'src') ?? '';
  const assetId = getAttr(el, 'data-asset-id') ?? parseAssetIdFromHref(src);
  if (!assetId) {
    removeAttrs(el, STRIP_ATTRS);
    return;
  }
  if (opts.isOmittedAsset?.(assetId)) {
    defaultTreeAdapter.detachNode(el);
    return;
  }
  const resolved = opts.resolveAsset(assetId);
  if (!resolved) {
    defaultTreeAdapter.detachNode(el);
    return;
  }
  setAttr(el, 'src', resolved.src);
  el.attrs = el.attrs.filter((a) => a.name !== 'loading');
  removeAttrs(el, STRIP_ATTRS);
};

const transformAssetAnchor = (el: Element, assetId: string, opts: CleanHtmlAstOptions): boolean => {
  if (opts.isOmittedAsset?.(assetId)) {
    defaultTreeAdapter.detachNode(el);
    return true;
  }
  walkCleanAst(el, opts);
  const resolved = opts.resolveAsset(assetId);
  if (!resolved) {
    replaceWithSpan(el, 'nv-file-link', [...el.childNodes]);
    return true;
  }
  setAttr(el, 'href', resolved.src);
  if (resolved.fileName) setAttr(el, 'download', resolved.fileName);
  removeAttrs(el, new Set([...STRIP_ATTRS, 'target', 'rel']));
  setCleanedClasses(el);
  return true;
};

const replaceAnchorLabelText = (el: Element, replacement: string): void => {
  const icons = el.childNodes.filter(
    (child): child is Element =>
      defaultTreeAdapter.isElementNode(child) && getClassList(child).includes('nv-page-link-icon'),
  );
  el.childNodes = [];
  for (const icon of icons) defaultTreeAdapter.appendChild(el, icon);
  defaultTreeAdapter.appendChild(el, defaultTreeAdapter.createTextNode(replacement));
};

const isMaskedContactHref = (href: string): boolean => {
  const decoded = safeDecode(href);
  if (/^mailto:/i.test(decoded)) {
    if (decoded.includes('••••••••') || decoded.toLowerCase().includes('xn--5g8h')) return true;
    return !/^mailto:[^?#\s@]+@[^?#\s@]+/i.test(decoded);
  }
  if (/^tel:/i.test(decoded)) {
    if (decoded.includes('••••••••')) return true;
    return !/\d/.test(decoded.slice(4));
  }
  return false;
};

const transformAnchor = (el: Element, opts: CleanHtmlAstOptions): boolean => {
  const href = getAttr(el, 'href') ?? '';
  const assetId = getAttr(el, 'data-asset-id') ?? parseAssetIdFromHref(href);
  if (assetId) return transformAssetAnchor(el, assetId, opts);
  if (isMaskedContactHref(href)) {
    walkCleanAst(el, opts);
    replaceWithSpan(el, 'nv-page-link-plain', [...el.childNodes]);
    return false;
  }
  const pageTarget = parsePageTargetFromEl(el);
  if (!pageTarget) {
    walkCleanAst(el, opts);
    removeAttrs(el, STRIP_ATTRS);
    setCleanedClasses(el);
    return false;
  }
  walkCleanAst(el, opts);
  const resolved = opts.resolvePageLink(pageTarget.pageId, pageTarget.hash);
  if (resolved.kind === 'plain') {
    const label = (resolved.labelOverride ?? extractTextContent(el)).trim();
    const nodes = label ? [defaultTreeAdapter.createTextNode(label)] : [];
    replaceWithSpan(el, 'nv-page-link-plain', nodes);
    return false;
  }
  if (resolved.labelOverride) replaceAnchorLabelText(el, resolved.labelOverride);
  setAttr(el, 'href', resolved.href);
  removeAttrs(el, new Set([...STRIP_ATTRS, 'title']));
  setCleanedClasses(el);
  if (resolved.external) {
    setAttr(el, 'target', '_blank');
    setAttr(el, 'rel', 'noopener noreferrer');
  } else {
    removeAttrs(el, new Set(['target', 'rel']));
    detachPageLinkArrows(el);
  }
  return false;
};

const isWhitespaceOnlyBlock = (el: Element): boolean =>
  el.childNodes.every((child) => defaultTreeAdapter.isTextNode(child) && child.value.trim() === '');

const tryTransformSpecialClass = (
  el: Element,
  classes: readonly string[],
  opts: CleanHtmlAstOptions,
): boolean | null => {
  if (classes.some((cls) => CHROME_CLASSES.has(cls))) {
    defaultTreeAdapter.detachNode(el);
    return true;
  }
  if (classes.includes('nv-slot-task-checkbox')) {
    transformTaskCheckbox(el);
    return false;
  }
  if (classes.includes('nv-db-embed')) {
    transformDatabaseEmbed(el, opts);
    return false;
  }
  const isUnwrapWrapper =
    classes.includes('nv-block-wrap') ||
    classes.includes('nv-secret-inline') ||
    classes.includes('nv-secret-block') ||
    classes.includes('nv-secret-value');
  if (isUnwrapWrapper) {
    walkCleanAst(el, opts);
    unwrapElement(el);
    return false;
  }
  const isSecretMark =
    el.tagName === 'mark' && (classes.includes('nv-secret-phrase') || classes.includes('nv-secret-person'));
  if (!isSecretMark) return null;
  walkCleanAst(el, opts);
  unwrapElement(el);
  return false;
};

const tryTransformAssetContainer = (
  el: Element,
  classes: readonly string[],
  opts: CleanHtmlAstOptions,
): boolean | null => {
  const assetId = getAttr(el, 'data-asset-id');
  if (!assetId) return null;
  if (el.tagName === 'figure') {
    transformMediaFigure(el, assetId, opts);
    return true;
  }
  if (classes.includes('nv-file-card') && opts.isOmittedAsset?.(assetId)) {
    defaultTreeAdapter.detachNode(el);
    return true;
  }
  return null;
};

const shouldPruneEmptyContainer = (el: Element, hadChildren: boolean, childDetached: boolean): boolean =>
  hadChildren && childDetached && (el.tagName === 'p' || el.tagName === 'li') && isWhitespaceOnlyBlock(el);

const transformElement = (el: Element, opts: CleanHtmlAstOptions): boolean => {
  const classes = getClassList(el);
  const special = tryTransformSpecialClass(el, classes, opts);
  if (special !== null) return special;
  const assetResult = tryTransformAssetContainer(el, classes, opts);
  if (assetResult !== null) return assetResult;
  if (el.tagName === 'img') {
    transformStandaloneImg(el, opts);
    return true;
  }
  if (el.tagName === 'a') return transformAnchor(el, opts);
  const hadChildren = el.childNodes.length > 0;
  const childDetached = walkCleanAst(el, opts);
  removeAttrs(el, STRIP_ATTRS);
  setCleanedClasses(el);
  if (shouldPruneEmptyContainer(el, hadChildren, childDetached)) {
    defaultTreeAdapter.detachNode(el);
    return true;
  }
  return false;
};

const walkCleanAst = (parent: ParentNode, opts: CleanHtmlAstOptions): boolean => {
  let anyDetached = false;
  for (const child of [...parent.childNodes]) {
    if (!defaultTreeAdapter.isElementNode(child)) continue;
    if (transformElement(child, opts)) anyDetached = true;
  }
  return anyDetached;
};

export function transformCleanExportHtmlFragment(markup: string, opts: CleanHtmlAstOptions): string {
  if (markup.trim() === '') return '';
  const fragment = parseFragment(markup);
  walkCleanAst(fragment, opts);
  return serialize(fragment);
}
