import { cva, type VariantProps } from 'class-variance-authority';
import type * as React from 'react';
import { cn } from '@web/lib/utils.ts';

const badgeVariants = cva('inline-flex items-center rounded-full whitespace-nowrap', {
  variants: {
    variant: {
      default: 'bg-[var(--c-gray-bg)] text-[var(--c-gray-fg)]',
      success: 'bg-[var(--c-green-bg)] text-[var(--c-green-fg)]',
      warning: 'bg-[var(--c-orange-bg)] text-[var(--c-orange-fg)]',
      destructive: 'bg-[var(--c-red-bg)] text-[var(--c-red-fg)]',
      outline: 'border border-[var(--border)] bg-[var(--bg-hover)] text-[var(--fg-muted)]',
      neutral: 'border border-[var(--border)] bg-[var(--bg-side)] text-[var(--fg)]',
      secret: 'border border-[var(--secret-fg)] bg-[var(--secret-bg)] text-[var(--secret-fg)]',
    },
    size: {
      default: 'gap-1 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider leading-none',
      sm: 'gap-1 rounded-sm px-1.5 py-0.5 text-[11px] font-medium normal-case tracking-normal leading-4',
      chip: 'h-6 gap-1.5 px-1.5 py-0 text-xs font-normal normal-case tracking-normal leading-none',
      micro: 'h-4 gap-1 px-1.5 py-0 text-[10px] font-medium normal-case tracking-normal leading-none',
    },
  },
  defaultVariants: {
    variant: 'default',
    size: 'default',
  },
});

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, size, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant, size }), className)} {...props} />;
}
