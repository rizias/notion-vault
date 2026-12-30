import * as DialogPrimitive from '@radix-ui/react-dialog';
import i18next from 'i18next';
import { X } from 'lucide-react';
import * as React from 'react';
import { cn } from '@web/lib/utils.ts';

export const Dialog = DialogPrimitive.Root;
export const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title ref={ref} className={cn('text-base font-semibold text-[var(--fg)]', className)} {...props} />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

export const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description ref={ref} className={cn('text-xs text-[var(--fg-muted)]', className)} {...props} />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & { hideClose?: boolean }
>(({ className, children, hideClose = false, ...props }, ref) => (
  <DialogPrimitive.Portal>
    <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/45" />
    <DialogPrimitive.Content
      ref={ref}
      className={cn(
        'fixed left-1/2 top-[8vh] z-50 grid w-[min(600px,94vw)] max-h-[84vh] -translate-x-1/2 gap-3 ' +
          'overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--bg)] p-4 shadow-xl ' +
          'focus:outline-none',
        className,
      )}
      {...props}
    >
      {children}
      {!hideClose && (
        <DialogPrimitive.Close
          className={
            'absolute right-3 top-3 rounded-sm p-1 text-[var(--fg-muted)] ' +
            'hover:bg-[var(--bg-hover)] hover:text-[var(--fg)] cursor-pointer'
          }
          aria-label={i18next.t('close')}
        >
          <X className="h-4 w-4" />
        </DialogPrimitive.Close>
      )}
    </DialogPrimitive.Content>
  </DialogPrimitive.Portal>
));
DialogContent.displayName = DialogPrimitive.Content.displayName;
