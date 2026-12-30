import * as React from 'react';
import { cn } from '@web/lib/utils.ts';

export const Card = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn(
        'rounded-lg border border-[var(--border)] bg-[var(--bg-elev)] text-[var(--fg)] shadow-xs',
        className,
      )}
      {...props}
    />
  ),
);
Card.displayName = 'Card';
