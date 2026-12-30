export function formatLocalDateTime(iso: string | null | undefined, lang: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const locale = lang === 'ru' ? 'ru-RU' : 'en-US';
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export function formatRelativeDate(iso: string | null | undefined, lang: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const diffSec = Math.round((date.getTime() - Date.now()) / 1000);
  const abs = Math.abs(diffSec);
  const locale = lang === 'ru' ? 'ru-RU' : 'en-US';
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (abs < 3600) return rtf.format(Math.trunc(diffSec / 60) || -1, 'minute');
  if (abs < 86_400) return rtf.format(Math.trunc(diffSec / 3600), 'hour');
  if (abs < 14 * 86_400) return rtf.format(Math.trunc(diffSec / 86_400), 'day');
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', year: 'numeric' }).format(date);
}

export function formatElapsed(startedAt: string | null | undefined, lang: string): string {
  const locale = lang === 'ru' ? 'ru-RU' : 'en-US';
  const fmtUnit = (value: number, unit: 'minute' | 'second') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'narrow' }).format(value);
  if (!startedAt) return fmtUnit(0, 'second');
  const ts = Date.parse(startedAt);
  if (!Number.isFinite(ts)) return fmtUnit(0, 'second');
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return mins > 0 ? `${fmtUnit(mins, 'minute')} ${fmtUnit(rem, 'second')}` : fmtUnit(sec, 'second');
}

export function formatDuration(
  startedAt: string | null | undefined,
  finishedAt: string | null | undefined,
  lang: string,
): string {
  if (!startedAt || !finishedAt) return '—';
  const start = Date.parse(startedAt);
  const end = Date.parse(finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '—';
  const totalSec = Math.floor((end - start) / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const locale = lang === 'ru' ? 'ru-RU' : 'en-US';
  const fmt = (value: number, unit: 'hour' | 'minute' | 'second') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'narrow' }).format(value);
  if (hours > 0) return `${fmt(hours, 'hour')} ${fmt(mins, 'minute')}`;
  if (mins > 0) return `${fmt(mins, 'minute')} ${fmt(secs, 'second')}`;
  return fmt(secs, 'second');
}

export function formatClockTime(iso: string | null | undefined, lang: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const locale = lang === 'ru' ? 'ru-RU' : 'en-US';
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}

export function formatSyncRateAndEta(
  completed: number,
  total: number,
  startedAt: string | null | undefined,
  lang: string,
  nowMs = Date.now(),
): { remaining: number; ratePerMin: number | null; etaLabel: string | null } {
  const remaining = Math.max(0, total - completed);
  if (!startedAt || completed < 3) return { remaining, ratePerMin: null, etaLabel: null };
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return { remaining, ratePerMin: null, etaLabel: null };
  const elapsedSec = (nowMs - startMs) / 1000;
  if (elapsedSec < 3) return { remaining, ratePerMin: null, etaLabel: null };
  const ratePerSec = completed / elapsedSec;
  const ratePerMin = Math.round(ratePerSec * 60);
  if (remaining === 0 || ratePerSec <= 0) return { remaining, ratePerMin, etaLabel: null };
  const etaSec = Math.ceil(remaining / ratePerSec);
  const locale = lang === 'ru' ? 'ru-RU' : 'en-US';
  const fmt = (value: number, unit: 'hour' | 'minute' | 'second') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'narrow' }).format(value);
  if (etaSec >= 3600) {
    const h = Math.floor(etaSec / 3600);
    const m = Math.ceil((etaSec % 3600) / 60);
    return { remaining, ratePerMin, etaLabel: `${fmt(h, 'hour')} ${fmt(m, 'minute')}` };
  }
  if (etaSec >= 60) {
    return { remaining, ratePerMin, etaLabel: fmt(Math.ceil(etaSec / 60), 'minute') };
  }
  return { remaining, ratePerMin, etaLabel: fmt(etaSec, 'second') };
}
