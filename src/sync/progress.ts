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
  currentPageId: string | null;
  currentPageTitle: string | null;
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
  currentPageId: null,
  currentPageTitle: null,
  recentErrors: [],
});

export class SyncProgressTracker {
  private state: SyncProgressSnapshot = emptySnapshot();

  getSnapshot(): SyncProgressSnapshot {
    return { ...this.state, recentErrors: [...this.state.recentErrors] };
  }

  isRunning(): boolean {
    return this.state.running;
  }

  start(runId: string, mode: string, initialQueued: number): void {
    this.state = {
      ...emptySnapshot(),
      running: true,
      runId,
      mode,
      startedAt: new Date().toISOString(),
      totalQueued: initialQueued,
    };
  }

  addQueued(count: number): void {
    this.state.totalQueued += count;
  }

  setPhase(phase: 'pages' | 'db_rows'): void {
    this.state.phase = phase;
  }

  setCurrent(pageId: string, title: string | null): void {
    this.state.currentPageId = pageId;
    this.state.currentPageTitle = title;
  }

  markOutcome(outcome: 'synced' | 'skipped' | 'diverged' | 'error' | 'inaccessible', detail?: string): void {
    this.state.completed += 1;
    if (outcome === 'synced') this.state.synced += 1;
    else if (outcome === 'skipped') this.state.skipped += 1;
    else if (outcome === 'diverged') this.state.diverged += 1;
    else if (outcome === 'inaccessible') this.state.inaccessible += 1;
    else if (outcome === 'error') this.state.errors += 1;
    if (detail && (outcome === 'error' || outcome === 'inaccessible')) {
      this.state.recentErrors.push(detail);
      if (this.state.recentErrors.length > 20) this.state.recentErrors.shift();
    }
  }

  recordDiagnosticError(detail: string): void {
    this.state.errors += 1;
    this.state.recentErrors.push(detail);
    if (this.state.recentErrors.length > 20) this.state.recentErrors.shift();
  }

  finish(): void {
    this.state.running = false;
    this.state.finishedAt = new Date().toISOString();
    this.state.currentPageId = null;
    this.state.currentPageTitle = null;
  }

  fail(message: string): void {
    this.state.errors += 1;
    this.state.recentErrors.push(message);
    if (this.state.recentErrors.length > 20) this.state.recentErrors.shift();
    this.finish();
  }
}
