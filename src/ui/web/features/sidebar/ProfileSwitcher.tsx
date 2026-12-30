import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, Pencil, Plus } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiAction, apiJson } from '@web/api/client.ts';
import { ProfileListPayloadSchema, ProfileRenameResultSchema } from '@web/api/endpointSchemas.ts';
import { QueryErrorBox } from '@web/components/QueryState.tsx';
import { Button } from '@web/components/ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@web/components/ui/dialog.tsx';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@web/components/ui/dropdown-menu.tsx';
import { Input } from '@web/components/ui/input.tsx';
import { Label } from '@web/components/ui/label.tsx';

interface ProfileRowItem {
  name: string;
  description: string;
  pageCount: number;
  syncing: boolean;
}

interface ProfileSwitcherProps {
  activeProfile: string;
  backgroundSyncCount?: number;
  onSwitched: () => Promise<void>;
}

const hasVisibleProfileDescription = (item: ProfileRowItem): boolean =>
  item.description.trim() !== '' && item.description !== item.name;

function ProfileMenuItems(props: {
  profiles: ProfileRowItem[];
  activeProfile: string;
  onSelect: (name: string) => void;
  onEdit: (item: ProfileRowItem) => void;
}) {
  const { t } = useTranslation();
  const activeLower = props.activeProfile.toLowerCase();
  return (
    <>
      {props.profiles.map((item) => (
        <div key={item.name} data-profile-row={item.name} className="flex items-center gap-1 pr-1">
          <DropdownMenuItem
            className="min-w-0 flex-1 flex-row items-center justify-between gap-2"
            onSelect={() => props.onSelect(item.name)}
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="flex items-center gap-1.5 truncate">
                {item.syncing && (
                  <span
                    data-profile-syncing={item.name}
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)] animate-pulse"
                  />
                )}
                <span className="truncate">{item.name}</span>
              </span>
              {hasVisibleProfileDescription(item) && (
                <span className="truncate text-[11px] text-[var(--fg-muted)]">{item.description}</span>
              )}
            </span>
            <span className="flex shrink-0 items-center gap-1 text-[11px] text-[var(--fg-faint)]">
              <span>{item.pageCount}</span>
              {item.name.toLowerCase() === activeLower && <Check className="h-3.5 w-3.5 text-[var(--accent)]" />}
            </span>
          </DropdownMenuItem>
          <Button
            variant="ghost"
            size="icon-xs"
            data-profile-edit={item.name}
            title={t('editProfileTooltip')}
            aria-label={t('editProfileTooltip')}
            onClick={() => props.onEdit(item)}
          >
            <Pencil />
          </Button>
        </div>
      ))}
    </>
  );
}

const submitProfileEdit = async (params: {
  item: ProfileRowItem;
  nextName: string;
  nextDesc: string;
  activeProfile: string;
  queryClient: ReturnType<typeof useQueryClient>;
  onClose: () => void;
  onSwitched: () => Promise<void>;
  formatToast: (key: string, opts: { name: string }) => string;
}): Promise<void> => {
  const { item, nextName, nextDesc, activeProfile, queryClient, onClose, onSwitched, formatToast } = params;
  if (nextName !== item.name) {
    const isActive = item.name.toLowerCase() === activeProfile.toLowerCase();
    if (isActive) await queryClient.cancelQueries();
    const res = await apiJson('/api/profiles/rename', ProfileRenameResultSchema, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldName: item.name, newName: nextName, description: nextDesc }),
    });
    onClose();
    if (isActive) {
      queryClient.clear();
      await onSwitched();
    } else {
      await queryClient.invalidateQueries({ queryKey: ['profiles'] });
    }
    toast.success(formatToast('profileRenamedToast', { name: res.profile }));
    return;
  }
  await apiAction('/api/profiles/description', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: item.name, description: nextDesc }),
  });
  onClose();
  await queryClient.invalidateQueries({ queryKey: ['profiles'] });
  toast.success(formatToast('profileUpdatedToast', { name: item.name }));
};

function ProfileEditFields(props: {
  nameVal: string;
  descVal: string;
  syncing: boolean;
  saving: boolean;
  onNameChange: (next: string) => void;
  onDescChange: (next: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="profile-edit-name">{t('profileNameLabel')}</Label>
        <Input
          id="profile-edit-name"
          value={props.nameVal}
          onChange={(e) => props.onNameChange(e.target.value)}
          disabled={props.syncing || props.saving}
        />
        {props.syncing && <p className="text-[11px] text-[var(--fg-muted)]">{t('profileRenameSyncGuard')}</p>}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="profile-edit-desc">{t('profileDescLabel')}</Label>
        <Input
          id="profile-edit-desc"
          value={props.descVal}
          onChange={(e) => props.onDescChange(e.target.value)}
          disabled={props.saving}
          maxLength={200}
          placeholder={t('profileDescPlaceholder')}
        />
      </div>
    </>
  );
}

function ProfileEditDialog(props: {
  item: ProfileRowItem | null;
  activeProfile: string;
  onClose: () => void;
  onSwitched: () => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const [nameVal, setNameVal] = useState('');
  const [descVal, setDescVal] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!props.item) return;
    setNameVal(props.item.name);
    setDescVal(props.item.description);
    setSaving(false);
  }, [props.item]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    const item = props.item;
    if (!item) return;
    const nextName = item.syncing ? item.name : nameVal.trim();
    const nextDesc = descVal.trim();
    if (!nextName) return;
    if (nextName === item.name && nextDesc === item.description) return props.onClose();
    setSaving(true);
    try {
      await submitProfileEdit({
        item,
        nextName,
        nextDesc,
        activeProfile: props.activeProfile,
        queryClient,
        onClose: props.onClose,
        onSwitched: props.onSwitched,
        formatToast: (key, opts) => i18n.t(key, opts),
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const syncing = Boolean(props.item?.syncing);
  return (
    <Dialog open={props.item !== null} onOpenChange={(next) => !next && props.onClose()}>
      <DialogContent className="w-[min(420px,92vw)]">
        <div>
          <DialogTitle>{t('editProfileTitle')}</DialogTitle>
          <DialogDescription className="mt-1">{t('editProfileSubtitle')}</DialogDescription>
        </div>
        <form onSubmit={(e) => void handleSave(e)} className="flex flex-col gap-3">
          <ProfileEditFields
            nameVal={nameVal}
            descVal={descVal}
            syncing={syncing}
            saving={saving}
            onNameChange={setNameVal}
            onDescChange={setDescVal}
          />
          <div className="flex justify-end gap-2 pt-1">
            <Button onClick={props.onClose} disabled={saving}>
              {t('cancel')}
            </Button>
            <Button type="submit" variant="primary" disabled={saving || (!syncing && !nameVal.trim())}>
              {t('save')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function NewProfileForm(props: { value: string; onChange: (next: string) => void; onSubmit: (e: FormEvent) => void }) {
  const { t } = useTranslation();
  return (
    <form onSubmit={props.onSubmit} className="flex gap-1.5 p-1.5">
      <Input
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        onKeyDown={(e) => e.stopPropagation()}
        placeholder={t('newProfilePlaceholder')}
      />
      <Button type="submit" variant="primary" size="md" className="px-2 shrink-0">
        <Plus />
        {t('addProfileBtn')}
      </Button>
    </form>
  );
}

function ProfileTriggerButton(props: { activeProfile: string; backgroundSyncCount: number }) {
  const { t } = useTranslation();
  return (
    <DropdownMenuTrigger asChild>
      <Button
        id="profile-switcher-btn"
        variant="ghost"
        className="gap-1.5 px-1.5 font-semibold text-[var(--fg)]"
        title={t('switchProfileTooltip')}
      >
        <img src="/favicon.svg" alt="" className="size-5 shrink-0 rounded-[5px]" />
        <span id="active-profile-label" className="max-w-[110px] truncate text-xs">
          {props.activeProfile}
        </span>
        {props.backgroundSyncCount > 0 && (
          <span
            id="profile-bg-sync-dot"
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)] animate-pulse"
          />
        )}
        <ChevronDown className="h-3 w-3 opacity-60" />
      </Button>
    </DropdownMenuTrigger>
  );
}

export function ProfileSwitcher({ activeProfile, backgroundSyncCount = 0, onSwitched }: ProfileSwitcherProps) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [editingProfile, setEditingProfile] = useState<ProfileRowItem | null>(null);

  const profilesQuery = useQuery({
    queryKey: ['profiles'],
    queryFn: ({ signal }) => apiJson('/api/profiles', ProfileListPayloadSchema, { signal }),
    enabled: open,
  });

  const profiles: ProfileRowItem[] =
    profilesQuery.data?.profiles.map((item) => ({
      name: item.name,
      description: item.description ?? '',
      pageCount: item.pageCount,
      syncing: Boolean(item.syncing),
    })) ?? [];

  const runProfilePost = async (url: string, body: unknown, toastKey: string, name: string) => {
    try {
      await queryClient.cancelQueries();
      await apiAction(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      queryClient.clear();
      setNewName('');
      setOpen(false);
      await onSwitched();
      toast.success(i18n.t(toastKey, { name }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const switchTo = (name: string) => {
    if (name.toLowerCase() === activeProfile.toLowerCase()) setOpen(false);
    else void runProfilePost('/api/profiles/switch', { name }, 'profileSwitchedToast', name);
  };

  const createProfile = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (trimmed) void runProfilePost('/api/profiles', { name: trimmed }, 'profileCreatedToast', trimmed);
  };

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <ProfileTriggerButton activeProfile={activeProfile} backgroundSyncCount={backgroundSyncCount} />
        <DropdownMenuContent id="profile-menu" align="start" className="w-64">
          {profilesQuery.isPending && (
            <div className="px-2 py-2 text-xs text-[var(--fg-muted)]">{t('privacyLoading')}</div>
          )}
          {profilesQuery.isError && <QueryErrorBox className="p-2" onRetry={() => void profilesQuery.refetch()} />}
          {!profilesQuery.isPending && !profilesQuery.isError && (
            <ProfileMenuItems
              profiles={profiles}
              activeProfile={activeProfile}
              onSelect={(name) => switchTo(name)}
              onEdit={(item) => {
                setOpen(false);
                setEditingProfile(item);
              }}
            />
          )}
          <DropdownMenuSeparator />
          <NewProfileForm value={newName} onChange={setNewName} onSubmit={(e) => createProfile(e)} />
        </DropdownMenuContent>
      </DropdownMenu>
      <ProfileEditDialog
        item={editingProfile}
        activeProfile={activeProfile}
        onClose={() => setEditingProfile(null)}
        onSwitched={onSwitched}
      />
    </>
  );
}
