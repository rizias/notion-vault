import { Check, Copy, Download, FolderDown, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { z } from 'zod';
import { apiJson, getActiveApiProfile } from '@web/api/client.ts';
import {
  type ExportHtmlFolderResult,
  ExportHtmlFolderResultSchema,
  type HtmlExportMode,
  HtmlExportModeSchema,
} from '@web/api/endpointSchemas.ts';
import type { PageDetail } from '@web/api/schemas.ts';
import { Button } from '@web/components/ui/button.tsx';
import { Checkbox } from '@web/components/ui/checkbox.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@web/components/ui/dialog.tsx';
import { Input } from '@web/components/ui/input.tsx';
import { Label } from '@web/components/ui/label.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/components/ui/select.tsx';

interface ExportHtmlDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  page: PageDetail | null;
  pageProfile?: string;
}

const ApiErrSchema = z.object({ error: z.string() });

const decodeDispositionName = (raw: string): string => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

const extractDownloadFileName = (disposition: string | null, fallbackTitle: string): string => {
  const utf8Match = disposition ? /filename\*=UTF-8''([^;\s]+)/i.exec(disposition) : null;
  if (utf8Match?.[1]) return decodeDispositionName(utf8Match[1]);
  const asciiMatch = disposition ? /filename="([^"]+)"/i.exec(disposition) : null;
  if (asciiMatch?.[1]) return asciiMatch[1];
  const slug =
    fallbackTitle
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'page';
  return `${slug}.html`;
};

const parseDownloadErrorMessage = (text: string, status: number): string => {
  if (!text) return `HTTP ${status}`;
  try {
    const raw: unknown = JSON.parse(text);
    const parsed = ApiErrSchema.safeParse(raw);
    return parsed.success ? parsed.data.error : `HTTP ${status}`;
  } catch {
    return `HTTP ${status}`;
  }
};

const downloadSingleHtmlFile = async (page: PageDetail, mode: HtmlExportMode, profile?: string): Promise<void> => {
  const activeProfile = profile ?? getActiveApiProfile() ?? undefined;
  const url = `/api/pages/${encodeURIComponent(page.id)}/export-html?mode=${encodeURIComponent(mode)}`;
  const headers: Record<string, string> = {};
  if (activeProfile) headers['X-Vault-Profile'] = activeProfile;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(parseDownloadErrorMessage(await res.text(), res.status));
  const blob = await res.blob();
  const fileName = extractDownloadFileName(res.headers.get('content-disposition'), page.title);
  const blobUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
  }
};

function FolderResultReadout(props: { result: ExportHtmlFolderResult }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const copyPath = async () => {
    if (!navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(props.result.outPath);
      setCopied(true);
      toast.success(t('exportHtmlPathCopied'));
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <div
      id="export-html-result"
      className="flex flex-col gap-2 rounded-md border border-[var(--border)] bg-[var(--bg-side)] p-3 text-xs"
    >
      <div className="font-medium text-[var(--fg)]">
        {t('exportHtmlResultLabel', { count: props.result.pageCount })}
      </div>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded bg-[var(--bg)] px-2 py-1 text-[11px]">
          {props.result.outPath}
        </code>
        <Button id="export-html-copy-path" size="sm" onClick={() => void copyPath()}>
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {t('exportHtmlCopyPath')}
        </Button>
      </div>
    </div>
  );
}

function ExportHtmlFormFields(props: {
  mode: HtmlExportMode;
  onModeChange: (next: HtmlExportMode) => void;
  includeSubpages: boolean;
  onIncludeSubpagesChange: (next: boolean) => void;
  outDir: string;
  onOutDirChange: (next: string) => void;
  folderResult: ExportHtmlFolderResult | null;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-4 py-1">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="export-html-mode">{t('exportHtmlModeLabel')}</Label>
        <Select
          value={props.mode}
          onValueChange={(val) => {
            const parsed = HtmlExportModeSchema.safeParse(val);
            if (parsed.success) props.onModeChange(parsed.data);
          }}
        >
          <SelectTrigger id="export-html-mode" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="original">{t('exportHtmlModeOriginal')}</SelectItem>
            <SelectItem value="clean">{t('exportHtmlModeClean')}</SelectItem>
          </SelectContent>
        </Select>
        <p className="m-0 text-[11px] leading-relaxed text-[var(--fg-muted)]">
          {props.mode === 'clean' ? t('exportHtmlModeCleanHint') : t('exportHtmlModeOriginalHint')}
        </p>
      </div>

      <div className="flex items-center gap-2">
        <Checkbox
          id="export-html-subpages"
          checked={props.includeSubpages}
          onCheckedChange={(checked) => props.onIncludeSubpagesChange(checked === true)}
        />
        <Label htmlFor="export-html-subpages" className="cursor-pointer">
          {t('exportHtmlSubpagesLabel')}
        </Label>
      </div>

      {props.includeSubpages && (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="export-html-outdir">{t('exportHtmlOutDirLabel')}</Label>
          <Input
            id="export-html-outdir"
            value={props.outDir}
            onChange={(e) => props.onOutDirChange(e.target.value)}
            placeholder={t('exportHtmlOutDirPlaceholder')}
          />
        </div>
      )}

      {props.folderResult && <FolderResultReadout result={props.folderResult} />}
    </div>
  );
}

function SubmitBtnIcon({ busy, includeSubpages }: { busy: boolean; includeSubpages: boolean }) {
  if (busy) return <Loader2 className="h-3.5 w-3.5 animate-spin" />;
  return includeSubpages ? <FolderDown className="h-3.5 w-3.5" /> : <Download className="h-3.5 w-3.5" />;
}

export function ExportHtmlDialog({ open, onOpenChange, page, pageProfile }: ExportHtmlDialogProps) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<HtmlExportMode>('original');
  const [includeSubpages, setIncludeSubpages] = useState(false);
  const [outDir, setOutDir] = useState('');
  const [busy, setBusy] = useState(false);
  const [folderResult, setFolderResult] = useState<ExportHtmlFolderResult | null>(null);

  useEffect(() => {
    if (open) setFolderResult(null);
  }, [open, page?.id]);

  const handleSubmit = async () => {
    if (!page || busy) return;
    setBusy(true);
    setFolderResult(null);
    try {
      if (!includeSubpages) {
        await downloadSingleHtmlFile(page, mode, pageProfile);
        toast.success(t('exportHtmlDownloadedToast'));
        onOpenChange(false);
        return;
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (pageProfile) headers['X-Vault-Profile'] = pageProfile;
      const trimmedOut = outDir.trim();
      const res = await apiJson(`/api/pages/${encodeURIComponent(page.id)}/export-html`, ExportHtmlFolderResultSchema, {
        method: 'POST',
        headers,
        body: JSON.stringify({ mode, includeSubpages: true, ...(trimmedOut ? { outDir: trimmedOut } : {}) }),
      });
      setFolderResult(res);
      toast.success(t('exportHtmlFolderDoneToast', { count: res.pageCount }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitLabel = busy
    ? t('exportHtmlWorking')
    : includeSubpages
      ? t('exportHtmlExportFolderBtn')
      : t('exportHtmlDownloadBtn');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent id="export-html-modal" className="w-[min(500px,95vw)]">
        <div className="flex flex-col gap-1 pr-6">
          <DialogTitle>{t('exportHtmlTitle')}</DialogTitle>
          <DialogDescription>{t('exportHtmlDesc')}</DialogDescription>
        </div>
        <ExportHtmlFormFields
          mode={mode}
          onModeChange={setMode}
          includeSubpages={includeSubpages}
          onIncludeSubpagesChange={(next) => {
            setIncludeSubpages(next);
            setFolderResult(null);
          }}
          outDir={outDir}
          onOutDirChange={setOutDir}
          folderResult={folderResult}
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('close')}
          </Button>
          <Button
            id="export-html-submit"
            variant="primary"
            disabled={!page || busy}
            onClick={() => void handleSubmit()}
          >
            <SubmitBtnIcon busy={busy} includeSubpages={includeSubpages} />
            {submitLabel}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
