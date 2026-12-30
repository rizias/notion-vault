export interface RunIssue {
  runId: string;
  sequence: number;
  source: 'page' | 'database' | 'asset' | 'runtime';
  assetId?: string;
  pageId: string | null;
  databaseId: string | null;
  message: string;
  storedOutcome: 'error' | 'inaccessible' | boolean | null;
}

type IssueContext = Pick<RunIssue, 'source'> &
  Partial<Pick<RunIssue, 'pageId' | 'databaseId' | 'assetId' | 'storedOutcome'>>;

export interface SyncProgressSnapshot {
  running: boolean;
  runId: string | null;
  mode: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  totalQueued: number;
  completed: number;
  synced: number;
  skipped: number;
  diverged: number;
  errors: number;
  inaccessible: number;
  phase: 'pages' | 'db_rows';
  phaseStartedAt: string | null;
  phaseCompleted: number;
  currentPageId: string | null;
  currentPageTitle: string | null;
  currentPageExists: boolean | null;
  recentErrors: string[];
}

const emptySnapshot = (): SyncProgressSnapshot => ({
  running: false,
  runId: null,
  mode: null,
  startedAt: null,
  finishedAt: null,
  totalQueued: 0,
  completed: 0,
  synced: 0,
  skipped: 0,
  diverged: 0,
  errors: 0,
  inaccessible: 0,
  phase: 'pages',
  phaseStartedAt: null,
  phaseCompleted: 0,
  currentPageId: null,
  currentPageTitle: null,
  currentPageExists: null,
  recentErrors: [],
});

export class SyncProgressTracker {
  private state: SyncProgressSnapshot = emptySnapshot();

  private issues: RunIssue[] = [];
  private sequence = 0;

  getIssues(): RunIssue[] {
    return this.issues.map((issue) => ({ ...issue }));
  }

  recordIssue({ message, ...context }: IssueContext & { message: string }): void {
    this.issues.push({
      runId: this.state.runId ?? '',
      sequence: ++this.sequence,
      source: context.source,
      assetId: context.assetId,
      pageId: context.pageId ?? null,
      databaseId: context.databaseId ?? null,
      storedOutcome: context.storedOutcome ?? null,
      message,
    });
    if (this.issues.length > 5000) this.issues.shift();
  }

  getSnapshot(): SyncProgressSnapshot {
    return { ...this.state, recentErrors: this.issues.slice(-20).map((issue) => issue.message) };
  }

  isRunning(): boolean {
    return this.state.running;
  }

  start(runId: string, mode: string, initialQueued: number): void {
    const now = new Date().toISOString();
    this.issues = [];
    this.sequence = 0;
    this.state = {
      ...emptySnapshot(),
      running: true,
      runId,
      mode,
      startedAt: now,
      phaseStartedAt: now,
      totalQueued: initialQueued,
    };
  }

  addQueued(count: number): void {
    this.state.totalQueued += count;
  }

  setPhase(phase: 'pages' | 'db_rows'): void {
    if (this.state.phase === phase && this.state.phaseStartedAt !== null) return;
    this.state.phase = phase;
    this.state.phaseStartedAt = new Date().toISOString();
    this.state.phaseCompleted = 0;
  }

  setCurrent(pageId: string, title: string | null, exists: boolean | null = null): void {
    this.state.currentPageId = pageId;
    this.state.currentPageTitle = title;
    this.state.currentPageExists = exists;
  }

  markOutcome(
    outcome: 'synced' | 'skipped' | 'diverged' | 'error' | 'inaccessible',
    detail?: string,
    context?: IssueContext,
  ): void {
    this.state.completed += 1;
    this.state.phaseCompleted += 1;
    if (outcome === 'synced') this.state.synced += 1;
    else if (outcome === 'skipped') this.state.skipped += 1;
    else if (outcome === 'diverged') this.state.diverged += 1;
    else if (outcome === 'inaccessible') this.state.inaccessible += 1;
    else if (outcome === 'error') this.state.errors += 1;
    if (detail && (outcome === 'error' || outcome === 'inaccessible')) {
      this.recordIssue({ source: 'runtime', ...context, message: detail });
    }
  }

  addRecentError(detail: string): void {
    this.recordIssue({ source: 'runtime', message: detail });
  }

  recordDiagnosticError(detail: string, context?: IssueContext): void {
    this.state.errors += 1;
    this.recordIssue({ source: 'runtime', ...context, message: detail });
  }

  finish(): void {
    this.state.running = false;
    this.state.finishedAt = new Date().toISOString();
    this.state.currentPageId = null;
    this.state.currentPageTitle = null;
    this.state.currentPageExists = null;
  }

  fail(message: string): void {
    this.recordDiagnosticError(message);
    this.finish();
  }
}
