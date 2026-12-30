import { describe, expect, it } from 'vitest';
import { SyncProgressTracker } from '../../src/sync/progress.js';
import { formatDuration, formatSyncRateAndEta } from '../../src/ui/web/lib/formatDate.ts';

describe('sync progress tracking and rate formatting', () => {
  it('tracks synced, skipped, and phase transitions from pages to db_rows', () => {
    const tracker = new SyncProgressTracker();
    tracker.start('run-1', 'scope', 2);
    tracker.setPhase('pages');
    tracker.markOutcome('synced');
    tracker.markOutcome('skipped');
    const first = tracker.getSnapshot();
    expect(first.phaseStartedAt).toEqual(first.startedAt);
    expect(first.phaseCompleted).toBe(2);
    tracker.addQueued(3);
    tracker.setPhase('db_rows');
    tracker.markOutcome('synced');
    const second = tracker.getSnapshot();
    expect(second.phaseStartedAt).toEqual(expect.any(String));
    tracker.setPhase('db_rows');
    tracker.addRecentError('retry');
    const snap = tracker.getSnapshot();
    expect(snap.phaseStartedAt).toBe(second.phaseStartedAt);
    expect(snap.phaseCompleted).toBe(1);
    expect(snap.recentErrors).toEqual(['retry']);
    expect(snap.errors).toBe(0);
    expect(snap.phase).toBe('db_rows');
    expect(snap.totalQueued).toBe(5);
    expect(snap.completed).toBe(3);
    expect(snap.synced).toBe(2);
    expect(snap.skipped).toBe(1);
    tracker.finish();
    expect(tracker.getSnapshot().running).toBe(false);
  });

  it('keeps structured issues for the run and only the last twenty messages for progress', () => {
    const tracker = new SyncProgressTracker();
    tracker.start('scope-1', 'scope', 1);
    tracker.setPhase('db_rows');
    tracker.setCurrent('card', 'Card', true);
    expect(tracker.getSnapshot()).toMatchObject({ currentPageExists: true, currentPageId: 'card' });
    tracker.markOutcome('inaccessible', 'HTTP 403', {
      source: 'page',
      pageId: 'card',
      databaseId: 'db',
      storedOutcome: 'inaccessible',
    });
    tracker.recordDiagnosticError('HTTP 503', {
      source: 'database',
      pageId: 'root',
      databaseId: 'db',
      storedOutcome: null,
    });
    Array.from({ length: 24 }, (_, i) => tracker.recordDiagnosticError('issue-' + i));
    tracker.fail('stopped');
    expect(tracker.getIssues()).toHaveLength(27);
    expect(tracker.getIssues()[0]).toEqual({
      runId: 'scope-1',
      sequence: 1,
      source: 'page',
      pageId: 'card',
      databaseId: 'db',
      message: 'HTTP 403',
      storedOutcome: 'inaccessible',
    });
    expect(tracker.getIssues()[1]).toMatchObject({ source: 'database', sequence: 2, databaseId: 'db' });
    expect(tracker.getIssues().at(-1)).toMatchObject({ source: 'runtime', sequence: 27, message: 'stopped' });
    expect(tracker.getSnapshot()).toMatchObject({ currentPageExists: null, completed: 1, errors: 26, inaccessible: 1 });
    expect(tracker.getSnapshot().recentErrors).toHaveLength(20);
    expect(tracker.getSnapshot().recentErrors[0]).toBe('issue-5');
    expect(tracker.getSnapshot().recentErrors.at(-1)).toBe('stopped');
    tracker.start('next', 'branch', 1);
    expect(tracker.getIssues()).toEqual([]);
    tracker.setCurrent('new', null, false);
    expect(tracker.getSnapshot().currentPageExists).toBe(false);
    tracker.setCurrent('unknown', null);
    expect(tracker.getSnapshot().currentPageExists).toBeNull();
  });

  it('retains the newest five thousand diagnostics with stable sequence numbers', () => {
    const tracker = new SyncProgressTracker();
    tracker.start('scope-1', 'scope', 0);
    Array.from({ length: 5001 }, (_, i) => tracker.recordDiagnosticError('issue-' + i));
    expect(tracker.getIssues()).toHaveLength(5000);
    expect(tracker.getIssues()[0]?.sequence).toBe(2);
    expect(tracker.getIssues().at(-1)?.sequence).toBe(5001);
    expect(tracker.getSnapshot().errors).toBe(5001);
  });

  it('formats run durations and computes rate and ETA after warm-up', () => {
    const start = '2026-01-01T10:00:00.000Z';
    const end = '2026-01-01T10:02:30.000Z';
    expect(formatDuration(start, end, 'en')).toBe('2m 30s');
    const early = formatSyncRateAndEta(2, 10, start, 'en', Date.parse('2026-01-01T10:00:05.000Z'));
    expect(early.remaining).toBe(8);
    expect(early.ratePerMin).toBeNull();
    const steady = formatSyncRateAndEta(30, 90, start, 'en', Date.parse('2026-01-01T10:01:00.000Z'));
    expect(steady.remaining).toBe(60);
    expect(steady.ratePerMin).toBe(30);
    expect(steady.etaLabel).toBe('2m');
  });
});
