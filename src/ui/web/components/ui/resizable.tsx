import { Group, Panel, Separator } from 'react-resizable-panels';
import type * as React from 'react';
import { cn } from '@web/lib/utils.ts';

export function ResizablePanelGroup({ className, ...props }: React.ComponentProps<typeof Group>) {
  return <Group className={cn('flex h-full w-full', className)} {...props} />;
}

export const ResizablePanel = Panel;

export function ResizableHandle({ className, ...props }: React.ComponentProps<typeof Separator>) {
  return (
    <Separator
      className={cn(
        'relative flex w-1 shrink-0 items-center justify-center bg-[var(--border)] ' +
          'transition-colors hover:bg-[var(--accent)] focus-visible:outline-none ' +
          'focus-visible:ring-1 focus-visible:ring-[var(--accent)] cursor-col-resize',
        className,
      )}
      {...props}
    />
  );
}
