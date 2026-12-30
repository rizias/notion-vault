type ClientErrorSource = 'client-error' | 'client-rejection' | 'react-boundary';

interface ClientErrorReport {
  source: ClientErrorSource;
  message: string;
  stack?: string;
  componentStack?: string;
  route?: string;
}

const DEDUPE_MS = 3_000;
const WINDOW_MS = 60_000;
const MAX_REPORTS_PER_WINDOW = 20;

const lastSentByKey = new Map<string, number>();
let windowStart = 0;
let windowCount = 0;
let handlersInstalled = false;

const clip = (val: string | undefined, max: number): string | undefined =>
  val && val.length > 0 ? val.slice(0, max) : undefined;

const shouldSend = (key: string, now: number): boolean => {
  if (now - windowStart > WINDOW_MS) {
    windowStart = now;
    windowCount = 0;
  }
  if (windowCount >= MAX_REPORTS_PER_WINDOW) return false;
  const prev = lastSentByKey.get(key);
  if (prev !== undefined && now - prev < DEDUPE_MS) return false;
  lastSentByKey.set(key, now);
  windowCount += 1;
  return true;
};

export function reportClientError(report: ClientErrorReport): void {
  const message = report.message.trim().slice(0, 2000);
  if (!message) return;
  const key = `${report.source}:${message}`;
  if (!shouldSend(key, Date.now())) return;
  const payload = {
    source: report.source,
    message,
    stack: clip(report.stack, 8000),
    componentStack: clip(report.componentStack, 4000),
    route: clip(report.route ?? window.location.pathname, 500),
  };
  try {
    void fetch('/api/client-errors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    return;
  }
}

const formatRejection = (reason: unknown): { message: string; stack?: string } => {
  if (reason instanceof Error) return { message: reason.message || reason.name, stack: reason.stack };
  return { message: typeof reason === 'string' ? reason : String(reason) };
};

export function installGlobalErrorHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  window.addEventListener('error', (event: ErrorEvent) => {
    const err = event.error instanceof Error ? event.error : undefined;
    const message = err?.message || event.message || 'Unknown window error';
    reportClientError({ source: 'client-error', message, stack: err?.stack });
  });
  window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    const formatted = formatRejection(event.reason);
    reportClientError({ source: 'client-rejection', message: formatted.message, stack: formatted.stack });
  });
}
