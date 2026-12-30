import { createPortal } from 'react-dom';
import type { AssetItem, BreadcrumbItem, PageDiscussionItem } from '@web/api/schemas.ts';
import { MermaidDiagramWidget } from './MermaidDiagram.tsx';
import { BlockCommentsWidget } from './PageComments.tsx';
import {
  AssetControlsWidget,
  BlockAiWidget,
  CodeActionsWidget,
  SecretBlockActionsWidget,
  SecretInlineToggleWidget,
  TaskCheckboxWidget,
  type WidgetSlot,
} from './PageContentSlots.tsx';

export type { WidgetSlot };

const pushSimpleSlots = (root: Element, slots: WidgetSlot[]): void => {
  for (const el of root.querySelectorAll('.nv-slot-code-actions')) slots.push({ kind: 'code', el });
  for (const el of root.querySelectorAll('.nv-slot-mermaid-diagram')) slots.push({ kind: 'mermaid', el });
  for (const el of root.querySelectorAll('.nv-slot-secret-actions')) slots.push({ kind: 'secret-block', el });
  for (const el of root.querySelectorAll('.nv-slot-secret-inline')) slots.push({ kind: 'secret-inline', el });
  for (const el of root.querySelectorAll('.nv-slot-task-checkbox[data-checked]')) {
    slots.push({ kind: 'task-checkbox', el, checked: el.getAttribute('data-checked') === '1' });
  }
  for (const el of root.querySelectorAll('nav.nv-breadcrumb[data-widget="breadcrumb"]')) {
    slots.push({ kind: 'breadcrumb', el });
  }
};

const pushAssetSlots = (root: Element, slots: WidgetSlot[]): void => {
  for (const el of root.querySelectorAll('.nv-slot-asset-controls[data-asset-id]')) {
    const assetId = el.getAttribute('data-asset-id');
    if (!assetId) continue;
    slots.push({
      kind: 'asset',
      el,
      assetId,
      isSecret: el.getAttribute('data-is-secret') === '1',
      mode: el.getAttribute('data-mode') === 'image' ? 'image' : 'file',
      reason: el.getAttribute('data-reason'),
    });
  }
};

export function collectWidgetSlots(root: Element): WidgetSlot[] {
  const slots: WidgetSlot[] = [];
  pushSimpleSlots(root, slots);
  pushAssetSlots(root, slots);
  for (const el of root.querySelectorAll('.nv-slot-block-ai[data-slot-block-id]')) {
    const blockId = el.getAttribute('data-slot-block-id');
    if (!blockId) continue;
    slots.push({ kind: 'block-ai', el, blockId, hidden: el.getAttribute('data-hidden') === '1' });
  }
  for (const el of root.querySelectorAll('.nv-slot-block-comments[data-slot-comments-block-id]')) {
    const blockId = el.getAttribute('data-slot-comments-block-id');
    if (!blockId) continue;
    const rawNested = el.closest('.nv-block-wrap')?.getAttribute('data-nested-block-ids') ?? '';
    const nestedBlockIds = rawNested
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    slots.push({ kind: 'block-comments', el, blockId, nestedBlockIds });
  }
  return slots;
}

function BreadcrumbInlineWidget({
  breadcrumbs,
  onOpenPage,
}: {
  breadcrumbs: BreadcrumbItem[];
  onOpenPage: (id: string) => Promise<unknown>;
}) {
  if (breadcrumbs.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1 text-xs text-[var(--fg-muted)]">
      {breadcrumbs.map((crumb, idx) => (
        <span key={crumb.id} className="inline-flex items-center gap-1">
          {idx > 0 && <span aria-hidden="true">/</span>}
          <a
            href={`/page/${encodeURIComponent(crumb.id)}`}
            className="hover:underline"
            onClick={(e) => {
              e.preventDefault();
              void onOpenPage(crumb.id);
            }}
          >
            {crumb.title}
          </a>
        </span>
      ))}
    </span>
  );
}

export function PageContentWidgets({
  pageId,
  slots,
  assetsById,
  aiView,
  breadcrumbs,
  discussionsByBlock,
  onOpenPage,
  onRefreshPage,
}: {
  pageId: string;
  slots: WidgetSlot[];
  assetsById: ReadonlyMap<string, AssetItem>;
  aiView?: boolean;
  breadcrumbs: BreadcrumbItem[];
  discussionsByBlock?: ReadonlyMap<string, readonly PageDiscussionItem[]>;
  onOpenPage: (id: string) => Promise<unknown>;
  onRefreshPage: () => Promise<unknown>;
}) {
  return (
    <>
      {slots.map((slot, idx) => {
        if (slot.kind === 'code') return createPortal(<CodeActionsWidget key={`c-${idx}`} host={slot.el} />, slot.el);
        if (slot.kind === 'mermaid') {
          return createPortal(<MermaidDiagramWidget key={`m-${idx}`} host={slot.el} aiView={aiView} />, slot.el);
        }
        if (slot.kind === 'secret-block') {
          return createPortal(<SecretBlockActionsWidget key={`sb-${idx}`} host={slot.el} />, slot.el);
        }
        if (slot.kind === 'secret-inline') {
          return createPortal(<SecretInlineToggleWidget key={`si-${idx}`} host={slot.el} />, slot.el);
        }
        if (slot.kind === 'task-checkbox') {
          return createPortal(<TaskCheckboxWidget key={`tc-${idx}`} checked={slot.checked} />, slot.el);
        }
        if (slot.kind === 'breadcrumb') {
          return createPortal(
            <BreadcrumbInlineWidget key={`bc-${idx}`} breadcrumbs={breadcrumbs} onOpenPage={onOpenPage} />,
            slot.el,
          );
        }
        if (slot.kind === 'asset') {
          return createPortal(
            <AssetControlsWidget
              key={`a-${slot.assetId}-${idx}`}
              slot={slot}
              asset={assetsById.get(slot.assetId)}
              aiView={aiView}
              onRefreshPage={async () => {
                await onRefreshPage();
              }}
            />,
            slot.el,
          );
        }
        if (slot.kind === 'block-comments') {
          const threads = discussionsByBlock?.get(slot.blockId);
          if (!threads || threads.length === 0) return null;
          return createPortal(
            <BlockCommentsWidget key={`bcm-${slot.blockId}`} blockId={slot.blockId} discussions={threads} />,
            slot.el,
          );
        }
        return createPortal(
          <BlockAiWidget
            key={`b-${idx}-${slot.blockId}`}
            pageId={pageId}
            slot={slot}
            onRefreshPage={async () => {
              await onRefreshPage();
            }}
          />,
          slot.el,
        );
      })}
    </>
  );
}
