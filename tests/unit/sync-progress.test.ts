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
    tracker.addQueued(3);
    tracker.setPhase('db_rows');
    tracker.markOutcome('synced');
    const snap = tracker.getSnapshot();
    expect(snap.phase).toBe('db_rows');
    expect(snap.totalQueued).toBe(5);
    expect(snap.completed).toBe(3);
    expect(snap.synced).toBe(2);
    expect(snap.skipped).toBe(1);
    tracker.finish();
    expect(tracker.getSnapshot().running).toBe(false);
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
