import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@web/components/ui/badge.tsx';
import { cn } from '@web/lib/utils.ts';
import { openExternalUrl } from './openExternal.ts';

export const GITHUB_REPO_URL = 'https://github.com/rizias/notion-vault';

function GithubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={cn('h-3.5 w-3.5 shrink-0 fill-current', className)}>
      <path
        d={
          'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 ' +
          '0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53 ' +
          '.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 ' +
          '0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27 ' +
          'c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95 ' +
          '.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z'
        }
      />
    </svg>
  );
}

export function GithubCreditLink(props: { id?: string; compact?: boolean; version?: string; className?: string }) {
  const { t } = useTranslation();
  const version = (props.version?.trim() || __APP_VERSION__).replace(/^v/i, '');
  return (
    <div className="inline-flex min-w-0 items-center gap-1">
      <a
        id={props.id}
        href={GITHUB_REPO_URL}
        target="_blank"
        rel="noreferrer"
        title={t('githubRepoTooltip')}
        onClick={(e) => {
          e.preventDefault();
          void openExternalUrl(GITHUB_REPO_URL);
        }}
        className={cn(
          'inline-flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-[var(--fg-muted)] ' +
            'no-underline transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--fg)]',
          props.className,
        )}
      >
        <GithubMark />
        <span className="truncate font-medium">{props.compact ? t('githubCreditCompact') : t('githubCreditFull')}</span>
        <ExternalLink className="h-3 w-3 shrink-0 opacity-60" />
      </a>
      <Badge
        id={props.id ? `${props.id}-version` : undefined}
        variant="outline"
        size="micro"
        className="shrink-0 font-mono text-[var(--fg-faint)]"
        title={`Notion Vault v${version}`}
      >
        v{version}
      </Badge>
    </div>
  );
}
