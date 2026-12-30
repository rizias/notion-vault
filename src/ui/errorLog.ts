import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export const ClientErrorPayloadSchema = z.object({
  source: z.enum(['client-error', 'client-rejection', 'react-boundary']),
  message: z.string().min(1).max(2000),
  stack: z.string().max(8000).optional(),
  componentStack: z.string().max(4000).optional(),
  route: z.string().max(500).optional(),
});

export const UiErrorLogEntrySchema = z.object({
  ts: z.string(),
  source: z.enum(['server', 'client-error', 'client-rejection', 'react-boundary']),
  profile: z.string(),
  method: z.string().optional(),
  route: z.string().optional(),
  message: z.string(),
  stack: z.string().optional(),
  componentStack: z.string().optional(),
});

export type UiErrorLogEntry = z.infer<typeof UiErrorLogEntrySchema>;

export const resolveUiErrorLogPath = (stateDir: string): string => path.join(stateDir, 'logs', 'ui-errors.jsonl');

const rotateIfNeeded = (logPath: string): void => {
  try {
    if (!fs.existsSync(logPath)) return;
    const size = fs.statSync(logPath).size;
    if (size < MAX_LOG_BYTES) return;
    const rotated = path.join(path.dirname(logPath), 'ui-errors.1.jsonl');
    if (fs.existsSync(rotated)) fs.unlinkSync(rotated);
    fs.renameSync(logPath, rotated);
  } catch {
    return;
  }
};

export function appendUiErrorLog(stateDir: string, entry: UiErrorLogEntry): void {
  const logPath = resolveUiErrorLogPath(stateDir);
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    rotateIfNeeded(logPath);
    fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    return;
  }
}

const parseLogLine = (line: string): UiErrorLogEntry | null => {
  try {
    const decoded: unknown = JSON.parse(line);
    const parsed = UiErrorLogEntrySchema.safeParse(decoded);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

export function readUiErrorLog(stateDir: string, limit = DEFAULT_LIMIT): UiErrorLogEntry[] {
  const clamped = Math.max(1, Math.min(MAX_LIMIT, Math.floor(Number.isFinite(limit) ? limit : DEFAULT_LIMIT)));
  const logPath = resolveUiErrorLogPath(stateDir);
  if (!fs.existsSync(logPath)) return [];
  try {
    const lines = fs
      .readFileSync(logPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '');
    const entries: UiErrorLogEntry[] = [];
    for (let i = lines.length - 1; i >= 0 && entries.length < clamped; i -= 1) {
      const entry = lines[i] ? parseLogLine(lines[i] ?? '') : null;
      if (entry) entries.push(entry);
    }
    return entries;
  } catch {
    return [];
  }
}
