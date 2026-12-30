import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { apiJson } from '@web/api/client.ts';
import { type ImportPrivacyDefaults, ImportPrivacyDefaultsSchema } from '@web/api/privacySchemas.ts';
import { Button } from '@web/components/ui/button.tsx';
import { Checkbox } from '@web/components/ui/checkbox.tsx';
import { Label } from '@web/components/ui/label.tsx';

const QUERY_KEY = ['privacy', 'import-defaults'] as const;

export function ImportPrivacySection({ active, idPrefix = 'settings' }: { active: boolean; idPrefix?: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: ({ signal }) => apiJson('/api/privacy/import-defaults', ImportPrivacyDefaultsSchema, { signal }),
    enabled: active,
  });

  const mutation = useMutation({
    mutationFn: (next: ImportPrivacyDefaults) =>
      apiJson('/api/privacy/import-defaults', ImportPrivacyDefaultsSchema, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(QUERY_KEY, saved);
      toast.success(t('privacyImportSaved'));
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const rows: { key: keyof ImportPrivacyDefaults; label: string }[] = [
    { key: 'hideSecretsValueOnly', label: t('privacyImportSecrets') },
    { key: 'hideNewPeople', label: t('privacyImportPeople') },
    { key: 'hideSecretTextAssets', label: t('privacyImportAssets') },
    { key: 'hideExtraContacts', label: t('privacyImportContacts') },
  ];

  const prefs = query.data;
  const sectionId = idPrefix === 'settings' ? 'import-privacy-section' : `${idPrefix}-import-privacy-section`;
  const rowDomId = (key: string) => (idPrefix === 'settings' ? `import-privacy-${key}` : `${idPrefix}-privacy-${key}`);
  return (
    <section id={sectionId} className="flex w-full flex-col gap-2">
      <div className="flex flex-col gap-0.5">
        <h3 className="m-0 text-sm font-semibold">{t('privacyImportStepTitle')}</h3>
        <p className="m-0 text-xs text-[var(--fg-muted)]">{t('privacyImportDefaultNote')}</p>
      </div>
      <div className="flex flex-col gap-2 rounded-md border border-[var(--border)] p-3">
        {query.isPending && <div className="text-xs text-[var(--fg-muted)]">{t('privacyLoading')}</div>}
        {query.isError && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--fg-muted)]">
            <span>{t('privacyLoadError')}</span>
            <Button size="sm" variant="ghost" onClick={() => void query.refetch()}>
              {t('privacyRetry')}
            </Button>
          </div>
        )}
        {prefs &&
          rows.map((row) => (
            <div key={row.key} className="flex items-start gap-2.5 text-xs">
              <Checkbox
                id={rowDomId(row.key)}
                checked={prefs[row.key]}
                disabled={mutation.isPending}
                onCheckedChange={(checked) => mutation.mutate({ ...prefs, [row.key]: checked === true })}
              />
              <Label htmlFor={rowDomId(row.key)} className="cursor-pointer font-normal leading-snug">
                {row.label}
              </Label>
            </div>
          ))}
      </div>
    </section>
  );
}
