import { DayPicker, type DayPickerProps } from 'react-day-picker';
import { cn } from '@web/lib/utils.ts';

export function Calendar({ className, ...props }: DayPickerProps) {
  return (
    <DayPicker
      className={cn('rounded-md border border-[var(--border)] bg-[var(--bg)] p-3 text-[var(--fg)]', className)}
      {...props}
    />
  );
}
