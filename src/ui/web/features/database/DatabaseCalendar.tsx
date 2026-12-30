import { format, isValid, parseISO } from 'date-fns';
import { useState } from 'react';
import { enUS, ru } from 'react-day-picker/locale';
import { useTranslation } from 'react-i18next';
import type { DatabasePayload } from '@web/api/schemas.ts';
import { Calendar } from '@web/components/ui/calendar.tsx';

const parseIsoDate = (raw: string | undefined): Date | null => {
  if (!raw) return null;
  const parsed = parseISO(raw.trim());
  return isValid(parsed) ? parsed : null;
};

const dateKey = (d: Date): string => format(d, 'yyyy-MM-dd');

interface DatabaseCalendarProps {
  database: DatabasePayload['database'];
  rows: DatabasePayload['rows'];
  onOpenPage: (id: string) => void;
}

export function DatabaseCalendar({ database, rows, onOpenPage }: DatabaseCalendarProps) {
  const { t, i18n } = useTranslation();
  const dateCol = Object.keys(database.schema).find((c) => database.schema[c]?.type === 'date') ?? null;
  const eventsByDay = new Map<string, DatabasePayload['rows']>();
  const markedDates: Date[] = [];

  if (dateCol) {
    for (const row of rows) {
      const parsed = parseIsoDate(row.properties[dateCol]);
      if (!parsed) continue;
      const key = dateKey(parsed);
      const list = eventsByDay.get(key) ?? [];
      if (list.length === 0) markedDates.push(parsed);
      list.push(row);
      eventsByDay.set(key, list);
    }
  }

  const [selected, setSelected] = useState<Date | undefined>(() => markedDates[0] ?? new Date());

  if (!dateCol) {
    return <div className="py-6 text-center text-xs text-[var(--fg-muted)]">{t('calNoDate')}</div>;
  }

  const selectedItems = selected ? (eventsByDay.get(dateKey(selected)) ?? []) : [];

  return (
    <div className="grid gap-4 md:grid-cols-[auto_1fr] items-start">
      <Calendar
        mode="single"
        locale={i18n.language === 'ru' ? ru : enUS}
        selected={selected}
        onSelect={setSelected}
        defaultMonth={markedDates[0] ?? new Date()}
        modifiers={{ hasEvent: markedDates }}
        modifiersClassNames={{
          hasEvent: 'font-bold underline decoration-[var(--accent)] decoration-2 underline-offset-4',
        }}
      />
      <div className="flex flex-col gap-1.5">
        {selectedItems.length === 0 ? (
          <div className="text-xs text-[var(--fg-muted)]">{t('calNoEvents')}</div>
        ) : (
          selectedItems.map((row) => (
            <div
              key={row.id}
              className="rounded-md border border-[var(--border)] bg-[var(--bg-elev)] px-3 py-2 text-xs"
            >
              {row.pageId ? (
                <a
                  href={`/page/${encodeURIComponent(row.pageId)}`}
                  className="font-medium text-[var(--accent)] hover:underline"
                  onClick={(e) => {
                    e.preventDefault();
                    onOpenPage(row.pageId ?? '');
                  }}
                >
                  {row.title}
                </a>
              ) : (
                <span className="font-medium">{row.title}</span>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
