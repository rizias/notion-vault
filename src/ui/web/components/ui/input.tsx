import * as React from 'react';
import { cn } from '@web/lib/utils.ts';

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, type = 'text', ...props }, ref) => (
    <input
      type={type}
      className={cn(
        'flex h-8 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg)] px-2.5 py-1 ' +
          'text-xs text-[var(--fg)] placeholder:text-[var(--fg-faint)] ' +
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:opacity-50',
        className,
      )}
      ref={ref}
      {...props}
    />
  ),
);
Input.displayName = 'Input';
