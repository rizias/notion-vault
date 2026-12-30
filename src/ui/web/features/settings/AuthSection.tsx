import { ChevronDown } from 'lucide-react';
import { type FormEvent, type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import { AuthResultSchema, BrowserLoginStatusSchema } from '@web/api/endpointSchemas.ts';
import { AuthKindSchema } from '@web/api/schemas.ts';
import { Badge } from '@web/components/ui/badge.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@web/components/ui/collapsible.tsx';
import { Input } from '@web/components/ui/input.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/components/ui/select.tsx';

interface AuthSectionProps {
  connected: boolean;
  serverName: string;
  onServerNameChange: (next: string) => void;
  onChanged: () => Promise<unknown>;
}

const isActiveLoginPollState = (status: string): boolean =>
  status === 'starting' || status === 'waiting' || status === 'verifying';

const resolveActiveLoginLabel = (status: string, t: (key: string) => string): string | null => {
  if (status === 'starting') return t('browserOpening');
  if (status === 'waiting') return t('browserWaiting');
  if (status === 'verifying') return t('browserVerifying');
  return null;
};

const usePollMountLifecycle = (
  mountedRef: RefObject<boolean>,
  pollOnce: () => Promise<string>,
  ensurePolling: () => void,
  stopPolling: () => void,
) => {
  useEffect(() => {
    mountedRef.current = true;
    void pollOnce().then((st) => {
      if (mountedRef.current && isActiveLoginPollState(st)) ensurePolling();
    });
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [ensurePolling, mountedRef, pollOnce, stopPolling]);
};

const useBrowserLoginPolling = (
  props: AuthSectionProps,
  setLoginStatus: (next: string | null) => void,
  setVerifiedUser: (next: string | null) => void,
) => {
  const { t } = useTranslation();
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const pollTimerRef = useRef<number | null>(null);
  const pollGenRef = useRef(0);
  const mountedRef = useRef(true);
  const consumedConnectedRef = useRef(false);
  const onChangedRef = useRef(props.onChanged);
  onChangedRef.current = props.onChanged;

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current);
    pollTimerRef.current = null;
  }, []);

  const applyPollStatus = useCallback(
    async (st: { status: string; userName?: string | null; error?: string | null }) => {
      const activeLabel = resolveActiveLoginLabel(st.status, t);
      if (activeLabel) {
        setIsLoggingIn(true);
        setLoginStatus(activeLabel);
        return;
      }
      stopPolling();
      setIsLoggingIn(false);
      if (st.status !== 'connected') {
        if (st.status === 'cancelled' || st.status === 'error') setLoginStatus(st.error || t('browserCancelled'));
        return;
      }
      setLoginStatus(t('browserConnected'));
      setVerifiedUser(st.userName ?? null);
      if (!consumedConnectedRef.current) {
        consumedConnectedRef.current = true;
        await onChangedRef.current();
      }
    },
    [setLoginStatus, setVerifiedUser, stopPolling, t],
  );

  const pollOnce = useCallback(async () => {
    const gen = pollGenRef.current;
    try {
      const st = await apiJson('/api/auth/browser-login/status', BrowserLoginStatusSchema);
      if (!mountedRef.current || gen !== pollGenRef.current) return 'stale';
      await applyPollStatus(st);
      return st.status;
    } catch (err) {
      if (gen === pollGenRef.current && mountedRef.current) {
        stopPolling();
        setIsLoggingIn(false);
        setLoginStatus(err instanceof Error ? err.message : t('privacyLoadError'));
      }
      return 'idle';
    }
  }, [applyPollStatus, setLoginStatus, stopPolling, t]);

  const schedulePoll = useCallback(() => {
    stopPolling();
    const gen = pollGenRef.current;
    pollTimerRef.current = window.setTimeout(() => {
      void pollOnce().then((st) => {
        if (mountedRef.current && gen === pollGenRef.current && isActiveLoginPollState(st)) schedulePoll();
      });
    }, 900);
  }, [pollOnce, stopPolling]);

  const ensurePolling = useCallback(() => {
    pollGenRef.current += 1;
    consumedConnectedRef.current = false;
    setIsLoggingIn(true);
    if (mountedRef.current) schedulePoll();
  }, [schedulePoll]);

  const cancelPolling = useCallback(() => {
    stopPolling();
    pollGenRef.current += 1;
    setIsLoggingIn(false);
  }, [stopPolling]);

  usePollMountLifecycle(mountedRef, pollOnce, ensurePolling, stopPolling);
  return { isLoggingIn, setIsLoggingIn, ensurePolling, cancelPolling };
};

const useAuthActions = (props: AuthSectionProps) => {
  const { t } = useTranslation();
  const [loginStatus, setLoginStatus] = useState<string | null>(null);
  const [verifiedUser, setVerifiedUser] = useState<string | null>(null);
  const { isLoggingIn, setIsLoggingIn, ensurePolling, cancelPolling } = useBrowserLoginPolling(
    props,
    setLoginStatus,
    setVerifiedUser,
  );

  const startBrowserLogin = async () => {
    setLoginStatus(t('browserOpening'));
    setIsLoggingIn(true);
    try {
      const snap = await apiJson('/api/auth/browser-login', BrowserLoginStatusSchema, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ server: props.serverName.trim() || 'main' }),
      });
      if (isActiveLoginPollState(snap.status)) ensurePolling();
      else {
        setIsLoggingIn(false);
        if (snap.error) setLoginStatus(snap.error);
      }
    } catch (err) {
      setIsLoggingIn(false);
      setLoginStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const cancelBrowserLogin = async () => {
    cancelPolling();
    try {
      await apiAction('/api/auth/browser-login/cancel', { method: 'POST' });
      setLoginStatus(t('browserCancelled'));
    } catch (err) {
      setLoginStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const testAuth = async () => {
    try {
      const res = await apiJson('/api/auth/verify', AuthResultSchema, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ server: props.serverName.trim() || 'main' }),
      });
      if (res.ok) {
        setVerifiedUser(res.userName ?? null);
        toast.success(`${t('connected')} ${res.userName ?? ''}`);
      } else toast.error(res.error || t('authFailed'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const saveManualAuth = async (kind: 'session' | 'official-api', secret: string) => {
    const res = await apiJson('/api/auth', AuthResultSchema, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        server: props.serverName.trim() || 'main',
        kind,
        ...(kind === 'session' ? { tokenV2: secret } : { apiToken: secret }),
      }),
    });
    if (res.ok) {
      setVerifiedUser(res.userName ?? null);
      toast.success(t('connected'));
      await props.onChanged();
    } else toast.error(res.error || t('authFailed'));
  };

  return { isLoggingIn, loginStatus, verifiedUser, startBrowserLogin, cancelBrowserLogin, testAuth, saveManualAuth };
};

function ManualAuthForm(props: {
  serverName: string;
  onServerNameChange: (next: string) => void;
  onSave: (kind: 'session' | 'official-api', secret: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [kind, setKind] = useState<'session' | 'official-api'>('session');
  const [secret, setSecret] = useState('');

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!secret.trim()) {
      toast.error(t('emptySecretError'));
      return;
    }
    try {
      await props.onSave(kind, secret.trim());
      setSecret('');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Collapsible className="rounded-md border border-[var(--border)] bg-[var(--bg-side)] p-2.5">
      <CollapsibleTrigger className="flex items-center gap-1.5 text-xs font-medium cursor-pointer">
        <ChevronDown className="h-3.5 w-3.5" />
        {t('manualAuthTitle')}
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2.5">
        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-2">
          <div className="grid gap-2 sm:grid-cols-2">
            <Input
              value={props.serverName}
              onChange={(e) => props.onServerNameChange(e.target.value)}
              placeholder={t('serverName')}
            />
            <Select
              value={kind}
              onValueChange={(v) => {
                const parsed = AuthKindSchema.safeParse(v);
                if (parsed.success) setKind(parsed.data);
              }}
            >
              <SelectTrigger size="md">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="session">{t('kindSession')}</SelectItem>
                <SelectItem value="official-api">{t('kindOfficial')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <p className="text-[11px] text-[var(--fg-muted)]">
            {kind === 'session' ? t('manualHintSession') : t('manualHintOfficial')}
          </p>
          <div className="flex gap-2">
            <Input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={kind === 'session' ? t('manualPlaceholderSession') : t('manualPlaceholderOfficial')}
            />
            <Button type="submit" variant="primary" size="md">
              {t('saveAuth')}
            </Button>
          </div>
        </form>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function AuthSection(props: AuthSectionProps) {
  const { t } = useTranslation();
  const auth = useAuthActions(props);
  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t('authTitle')}</h3>
        <Badge variant={props.connected ? 'success' : 'default'}>
          {props.connected
            ? auth.verifiedUser
              ? `${t('connectedAs')} ${auth.verifiedUser}`
              : t('connected')
            : t('notConnected')}
        </Badge>
      </div>
      <p className="text-xs text-[var(--fg-muted)]">{t('browserSignInHint')}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={auth.isLoggingIn} onClick={() => void auth.startBrowserLogin()}>
          {t('browserSignIn')}
        </Button>
        {auth.isLoggingIn && (
          <Button data-testid="cancel-browser-login" onClick={() => void auth.cancelBrowserLogin()}>
            {t('cancel')}
          </Button>
        )}
        {props.connected && <Button onClick={() => void auth.testAuth()}>{t('testConnection')}</Button>}
      </div>
      {auth.loginStatus && <div className="text-xs text-[var(--fg-muted)]">{auth.loginStatus}</div>}
      <ManualAuthForm
        serverName={props.serverName}
        onServerNameChange={props.onServerNameChange}
        onSave={auth.saveManualAuth}
      />
    </section>
  );
}
