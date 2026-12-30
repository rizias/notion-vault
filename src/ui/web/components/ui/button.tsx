import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import * as React from 'react';
import { cn } from '@web/lib/utils.ts';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-xs font-medium ' +
    'transition-colors cursor-pointer disabled:pointer-events-none disabled:opacity-50 ' +
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ' +
    '[&_svg]:pointer-events-none [&_svg]:size-3.5 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'border border-[var(--border-strong)] bg-[var(--bg)] text-[var(--fg)] hover:bg-[var(--bg-side)]',
        primary:
          'bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] border border-transparent',
        destructive: 'border border-[var(--c-red-fg)] bg-[var(--c-red-bg)] text-[var(--c-red-fg)] hover:opacity-90',
        ghost: 'text-[var(--fg-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg)]',
        link: 'text-[var(--accent)] underline-offset-4 hover:underline p-0 h-auto',
      },
      size: {
        default: 'h-7 px-2.5 text-xs',
        sm: 'h-6 px-2 text-[11px]',
        xs: 'h-5 px-1.5 text-[11px] gap-1 [&_svg]:size-3',
        md: 'h-8 px-2.5 text-xs',
        lg: 'h-9 px-4 text-sm',
        auto: 'h-auto px-2.5 py-2 text-xs',
        icon: 'h-7 w-7 p-0',
        'icon-xs': 'h-5 w-5 p-0 [&_svg]:size-3',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, type, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return (
      <Comp
        data-slot="button"
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        type={asChild ? type : (type ?? 'button')}
        {...props}
      />
    );
  },
);
Button.displayName = 'Button';
