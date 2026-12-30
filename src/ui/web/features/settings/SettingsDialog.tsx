import { Loader2, Power, Search, Shield } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import {
  BatchScopesPayloadSchema,
  type DiscoveredScope,
  DiscoverScopesPayloadSchema,
} from '@web/api/endpointSchemas.ts';
import { type AppStatePayload, DbDepthSchema, type PageSummary } from '@web/api/schemas.ts';
import { Button } from '@web/components/ui/button.tsx';
import { Checkbox } from '@web/components/ui/checkbox.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@web/components/ui/dialog.tsx';
import { Input } from '@web/components/ui/input.tsx';
import { Label } from '@web/components/ui/label.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/components/ui/select.tsx';
import { Separator } from '@web/components/ui/separator.tsx';
import { AuthSection } from './AuthSection.tsx';
import { ImportPrivacySection } from './ImportPrivacySection.tsx';
import { ScopesList } from './ScopesList.tsx';
import { GithubCreditLink } from '../shared/GithubCreditLink.tsx';

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  appState: AppStatePayload | null;
  pages: PageSummary[];
  onChanged: () => Promise<unknown>;
  onStartSync: () => Promise<void>;
  onOpenPrivacy: () => void;
}

function DiscoveredScopesList(props: {
  discovered: DiscoveredScope[];
  pickedIds: Set<string>;
  adding: boolean;
  onToggle: (id: string, checked: boolean) => void;
  onAddSelected: () => void;
}) {
  const { t } = useTranslation();
  if (props.discovered.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 rounded-md border border-[var(--border)] p-2.5">
      {props.discovered.map((item) => (
        <div key={item.id} className="flex items-center gap-2 text-xs">
          <Checkbox
            id={`scope-pick-${item.id}`}
            checked={props.pickedIds.has(item.id)}
            onCheckedChange={(checked) => props.onToggle(item.id, checked === true)}
          />
          <Label htmlFor={`scope-pick-${item.id}`} className="cursor-pointer font-normal">
            {item.title}
          </Label>
        </div>
      ))}
      <Button variant="primary" className="self-start" disabled={props.adding} onClick={props.onAddSelected}>
        {props.adding && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {t('addSelectedScopes')}
      </Button>
    </div>
  );
}

const postScopeUrl = async (url: string, label: string, dbDepth: string, serverName: string) =>
  apiAction('/api/scopes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: url.trim(),
      label: label.trim() || null,
      dbDepth,
      serverName: serverName.trim() || 'main',
    }),
  });

const usePickedIds = () => {
  const [pickedIds, setPickedIds] = useState<Set<string>>(new Set());
  const togglePicked = (id: string, checked: boolean) =>
    setPickedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  return { pickedIds, setPickedIds, togglePicked };
};

const useScopeUrlState = () => {
  const [scopeUrl, setScopeUrl] = useState('');
  const [scopeLabel, setScopeLabel] = useState('');
  const [dbDepth, setDbDepth] = useState<'all' | 'smart' | 'table_only' | 'recent_days'>('all');
  return { scopeUrl, setScopeUrl, scopeLabel, setScopeLabel, dbDepth, setDbDepth };
};

const formatAssetMaxBytes = (bytes = 2_147_483_648): string => {
  if (bytes >= 1_073_741_824) return `${Math.round((bytes / 1_073_741_824) * 10) / 10} GB`;
  return `${Math.max(1, Math.round(bytes / 1_048_576))} MB`;
};

const postBatchScopes = async (
  server: string,
  items: { id: string; label: string; dbDepth: string }[],
  onChanged: () => Promise<unknown>,
) => {
  const res = await apiJson('/api/scopes/batch', BatchScopesPayloadSchema, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ server, items }),
  });
  await onChanged();
  return res.added;
};

function useAddScopeActions(params: {
  serverName: string;
  discovered: { server: string; roots: DiscoveredScope[] };
  pickedIds: ReadonlySet<string>;
  urlState: ReturnType<typeof useScopeUrlState>;
  clearDiscovered: () => void;
  onChanged: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [adding, setAdding] = useState(false);

  const runAdd = async (work: () => Promise<void>) => {
    if (adding) return;
    setAdding(true);
    try {
      await work();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setAdding(false);
    }
  };

  const addSelectedScopes = () => {
    const items = params.discovered.roots
      .filter((d) => params.pickedIds.has(d.id))
      .map((d) => ({ id: d.id, label: d.title, dbDepth: params.urlState.dbDepth }));
    if (items.length === 0) return Promise.resolve();
    return runAdd(async () => {
      const added = await postBatchScopes(params.discovered.server, items, params.onChanged);
      toast.success(`${t('scopesAdded')} ${added}`);
      params.clearDiscovered();
    });
  };

  const addByUrl = (e: FormEvent) => {
    e.preventDefault();
    if (!params.urlState.scopeUrl.trim()) {
      toast.error(t('emptyScopeUrlError'));
      return Promise.resolve();
    }
    return runAdd(async () => {
      await postScopeUrl(
        params.urlState.scopeUrl,
        params.urlState.scopeLabel,
        params.urlState.dbDepth,
        params.serverName,
      );
      params.urlState.setScopeUrl('');
      params.urlState.setScopeLabel('');
      toast.success(t('scopeAddedOne'));
      await params.onChanged();
    });
  };

  return { adding, addSelectedScopes, addByUrl };
}

function useScopeDiscovery(serverName: string, onChanged: () => Promise<unknown>) {
  const { t } = useTranslation();
  const urlState = useScopeUrlState();
  const [discovering, setDiscovering] = useState(false);
  const [discovered, setDiscovered] = useState<{ server: string; roots: DiscoveredScope[] }>({
    server: serverName,
    roots: [],
  });
  const { pickedIds, setPickedIds, togglePicked } = usePickedIds();
  const discoverSeqRef = useRef(0);

  useEffect(() => {
    discoverSeqRef.current += 1;
    setDiscovering(false);
    setDiscovered({ server: serverName, roots: [] });
    setPickedIds(new Set());
  }, [serverName, setPickedIds]);

  const discoverScopes = async () => {
    if (discovering) return;
    setDiscovering(true);
    toast.info(t('discoverLoading'));
    const serverParam = serverName.trim() || 'main';
    const seq = ++discoverSeqRef.current;
    try {
      const res = await apiJson(
        `/api/scopes/discover?server=${encodeURIComponent(serverParam)}`,
        DiscoverScopesPayloadSchema,
      );
      if (seq !== discoverSeqRef.current) return;
      setDiscovered({ server: serverParam, roots: res.roots });
      setPickedIds(new Set(res.roots.map((r) => r.id)));
      toast[res.roots.length === 0 ? 'info' : 'success'](
        res.roots.length === 0 ? t('noRootsFound') : `${t('discoverDone')}: ${res.roots.length}`,
      );
    } catch (err) {
      if (seq === discoverSeqRef.current) toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === discoverSeqRef.current) setDiscovering(false);
    }
  };

  const addActions = useAddScopeActions({
    serverName,
    discovered,
    pickedIds,
    urlState,
    clearDiscovered: () => setDiscovered({ server: serverName, roots: [] }),
    onChanged,
  });

  return { ...urlState, ...addActions, discovering, discovered, pickedIds, discoverScopes, togglePicked };
}

function ScopeDiscoveryPanel(props: { serverName: string; onChanged: () => Promise<unknown> }) {
  const { t } = useTranslation();
  const s = useScopeDiscovery(props.serverName, props.onChanged);
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <Button size="md" disabled={s.discovering} onClick={() => void s.discoverScopes()}>
          {s.discovering ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
          {t('discoverPages')}
        </Button>
        <Select
          value={s.dbDepth}
          onValueChange={(v) => {
            const parsed = DbDepthSchema.safeParse(v);
            if (parsed.success) s.setDbDepth(parsed.data);
          }}
        >
          <SelectTrigger size="md" className="w-[250px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t('depthAll')}</SelectItem>
            <SelectItem value="smart">{t('depthSmart')}</SelectItem>
            <SelectItem value="recent_days">{t('depthRecent')}</SelectItem>
            <SelectItem value="table_only">{t('depthTable')}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <DiscoveredScopesList
        discovered={s.discovered.roots}
        pickedIds={s.pickedIds}
        adding={s.adding}
        onToggle={s.togglePicked}
        onAddSelected={() => void s.addSelectedScopes()}
      />
      <form onSubmit={(e) => void s.addByUrl(e)} className="grid gap-2 sm:grid-cols-[1fr_160px_auto]">
        <Input
          value={s.scopeUrl}
          onChange={(e) => s.setScopeUrl(e.target.value)}
          placeholder="https://www.notion.so/..."
        />
        <Input
          value={s.scopeLabel}
          onChange={(e) => s.setScopeLabel(e.target.value)}
          placeholder={t('labelOptional')}
        />
        <Button type="submit" size="md" disabled={s.adding}>
          {s.adding && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {t('addScope')}
        </Button>
      </form>
    </>
  );
}

function SettingsFooterActions(props: {
  appVersion?: string;
  hasScopes: boolean;
  onShutdown: () => void;
  onStartSync: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="destructive" onClick={props.onShutdown}>
          <Power className="h-3.5 w-3.5" />
          {t('stopServer')}
        </Button>
        <GithubCreditLink id="settings-github-link" compact version={props.appVersion} />
      </div>
      <div className="flex gap-2">
        {props.hasScopes && (
          <Button variant="primary" onClick={props.onStartSync}>
            {t('syncNow')}
          </Button>
        )}
        <Button id="settings-close" variant="ghost" onClick={props.onClose}>
          {t('close')}
        </Button>
      </div>
    </div>
  );
}

export function SettingsDialog(props: SettingsDialogProps) {
  const { t } = useTranslation();
  const [serverName, setServerName] = useState('main');

  const shutdown = async () => {
    try {
      await apiAction('/api/shutdown', { method: 'POST' });
      props.onOpenChange(false);
      toast.info(t('serverStopped'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent id="settings-modal" className="w-[min(720px,95vw)] gap-4">
        <DialogTitle>{t('settingsTitle')}</DialogTitle>
        <DialogDescription className="sr-only">{t('settingsTitle')}</DialogDescription>
        <AuthSection
          connected={Boolean(props.appState?.authConfigured)}
          serverName={serverName}
          onServerNameChange={setServerName}
          onChanged={props.onChanged}
        />
        <Separator />
        <section className="flex flex-col gap-2.5">
          <h3 className="text-sm font-semibold">{t('addScopeTitle')}</h3>
          <p className="text-xs text-[var(--fg-muted)]">
            {t('scopeHint')}{' '}
            {t('scopeArchiveLimitNote', { maxSize: formatAssetMaxBytes(props.appState?.assetMaxBytes) })}
          </p>
          <ScopeDiscoveryPanel serverName={serverName} onChanged={props.onChanged} />
          <ScopesList scopes={props.appState?.scopes ?? []} pages={props.pages} onChanged={props.onChanged} />
        </section>
        <Separator />
        <ImportPrivacySection active={props.open} />
        <div
          className={
            'flex flex-wrap items-center justify-between gap-2 rounded-md border ' +
            'border-[var(--border)] px-3 py-2 text-xs'
          }
        >
          <span className="text-[var(--fg-muted)]">{t('privacyManageInHub')}</span>
          <Button
            id="settings-open-privacy"
            size="sm"
            onClick={() => {
              props.onOpenChange(false);
              props.onOpenPrivacy();
            }}
          >
            <Shield className="h-3.5 w-3.5" />
            {t('privacyOpenHubBtn')}
          </Button>
        </div>
        <Separator />
        <SettingsFooterActions
          appVersion={props.appState?.version}
          hasScopes={(props.appState?.scopes.length ?? 0) > 0}
          onShutdown={() => void shutdown()}
          onStartSync={() => {
            props.onOpenChange(false);
            void props.onStartSync();
          }}
          onClose={() => props.onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}
