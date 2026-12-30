import { FileText } from 'lucide-react';
import { cn } from '@web/lib/utils.ts';

interface PageIconProps {
  icon: string | null | undefined;
  iconUrl?: string | null | undefined;
  className?: string;
  size?: 'sm' | 'lg';
}

export function PageIcon({ icon, iconUrl, className, size = 'sm' }: PageIconProps) {
  const imgClass = size === 'lg' ? 'h-14 w-14 rounded-lg object-cover' : 'h-4 w-4 rounded-xs object-contain shrink-0';
  if (iconUrl) {
    return <img src={iconUrl} alt="" className={cn(imgClass, className)} />;
  }
  if (icon && !/^(https?:\/\/|\/)/.test(icon)) {
    return (
      <span
        className={cn(
          size === 'lg' ? 'text-5xl leading-none' : 'w-4 text-center text-[13px] leading-none shrink-0',
          className,
        )}
      >
        {icon}
      </span>
    );
  }
  if (size === 'lg') return null;
  return <FileText className={cn('h-3.5 w-3.5 shrink-0 text-[var(--fg-faint)]', className)} />;
}
