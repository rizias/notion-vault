import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction } from '@web/api/client.ts';
import type { AppStatePayload } from '@web/api/schemas.ts';
import { Button } from '@web/components/ui/button.tsx';
import { Card } from '@web/components/ui/card.tsx';
import { ImportPrivacySection } from '../settings/ImportPrivacySection.tsx';
import { GithubCreditLink } from '../shared/GithubCreditLink.tsx';

interface EmptyStateViewProps {
  appState: AppStatePayload | null;
  settingsOpen?: boolean;
  onOpenSettings: () => void;
  onStartSync: () => Promise<void>;
  onRefreshState: () => Promise<unknown>;
}

function ReadyEmptyState(props: {
  appVersion?: string;
  hasScopes: boolean;
  settingsOpen: boolean;
  onOpenSettings: () => void;
  onStartSync: () => Promise<void>;
}) {
  const { t } = useTranslation();
  return (
    <div id="empty-ready" className="mx-auto flex max-w-xl flex-col items-start gap-4 px-8 py-12">
      <div className="flex flex-col gap-1.5">
        <h1 className="m-0 text-2xl font-bold">{t('readyNoPagesTitle')}</h1>
        <p className="m-0 text-sm text-[var(--fg-muted)]">
          {props.hasScopes ? t('readySyncHint') : t('readyAddScopesHint')}
        </p>
      </div>
      <ImportPrivacySection active={!props.settingsOpen} idPrefix="onboarding" />
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          {props.hasScopes ? (
            <Button variant="primary" size="lg" onClick={() => void props.onStartSync()}>
              {t('syncNow')}
            </Button>
          ) : (
            <Button variant="primary" size="lg" onClick={props.onOpenSettings}>
              {t('configureScopesBtn')}
            </Button>
          )}
          {props.hasScopes && (
            <Button size="lg" onClick={props.onOpenSettings}>
              {t('settings')}
            </Button>
          )}
        </div>
        <GithubCreditLink id="ready-github-link" version={props.appVersion} />
      </div>
    </div>
  );
}

export function EmptyStateView({
  appState,
  settingsOpen = false,
  onOpenSettings,
  onStartSync,
  onRefreshState,
}: EmptyStateViewProps) {
  const { t } = useTranslation();
  const [loginBusy, setLoginBusy] = useState(false);
  const signedIn = Boolean(appState?.authConfigured);
  const hasScopes = (appState?.scopes.length ?? 0) > 0;

  const startLogin = async () => {
    if (loginBusy) return;
    setLoginBusy(true);
    try {
      await apiAction('/api/auth/browser-login', { method: 'POST' });
      onOpenSettings();
      await onRefreshState();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoginBusy(false);
    }
  };

  if (signedIn) {
    return (
      <ReadyEmptyState
        appVersion={appState?.version}
        hasScopes={hasScopes}
        settingsOpen={settingsOpen}
        onOpenSettings={onOpenSettings}
        onStartSync={onStartSync}
      />
    );
  }

  return (
    <div id="empty-onboarding" className="mx-auto flex max-w-2xl flex-col gap-5 px-8 py-12">
      <div className="flex flex-col gap-2">
        <h1 className="m-0 text-3xl font-bold tracking-tight">{t('welcomeTitle')}</h1>
        <p className="m-0 text-sm text-[var(--fg-muted)]">{t('welcomeBody')}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Card className="p-4">
          <strong className="mb-1 block text-xs">{t('step1Title')}</strong>
          <span className="text-xs text-[var(--fg-muted)]">{t('step1Body')}</span>
        </Card>
        <Card className="p-4">
          <strong className="mb-1 block text-xs">{t('step2Title')}</strong>
          <span className="text-xs text-[var(--fg-muted)]">{t('step2Body')}</span>
        </Card>
        <Card className="p-4">
          <strong className="mb-1 block text-xs">{t('step3Title')}</strong>
          <span className="text-xs text-[var(--fg-muted)]">{t('step3Body')}</span>
        </Card>
      </div>
      <ImportPrivacySection active={!settingsOpen} idPrefix="onboarding" />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          <Button
            id="empty-browser-login"
            variant="primary"
            size="lg"
            disabled={loginBusy}
            onClick={() => void startLogin()}
          >
            {loginBusy && <Loader2 className="h-4 w-4 animate-spin" />}
            {t('browserSignIn')}
          </Button>
          <Button id="empty-open-settings" size="lg" onClick={onOpenSettings}>
            {t('openSetup')}
          </Button>
        </div>
        <GithubCreditLink id="onboarding-github-link" version={appState?.version} />
      </div>
    </div>
  );
}
