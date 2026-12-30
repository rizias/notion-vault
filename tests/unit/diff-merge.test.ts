import { describe, expect, it } from 'vitest';
import { hasUnresolvedConflictMarkers } from '../../src/diff/conflictMarkers.js';
import { buildDiffBundle, merge3Way } from '../../src/diff/merge3.js';

describe('3-way diff, merge, and conflict markers', () => {
  it('auto-merges non-overlapping local and remote edits', () => {
    const base = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\n';
    const local = 'LOCAL 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\n';
    const remote = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nREMOTE 10\n';
    const result = merge3Way(base, local, remote);
    expect(result.hasConflicts).toBe(false);
    expect(result.merged).toContain('LOCAL 1');
    expect(result.merged).toContain('REMOTE 10');
  });

  it('reports conflicts on overlapping edits with standard diff3 markers', () => {
    const base = 'alpha\nbeta\ngamma\n';
    const local = 'alpha\nLOCAL beta\ngamma\n';
    const remote = 'alpha\nREMOTE beta\ngamma\n';
    const result = merge3Way(base, local, remote);
    expect(result.hasConflicts).toBe(true);
    expect(result.conflicts.length).toBe(1);
    expect(result.merged).toContain(
      '<<<<<<< local\nLOCAL beta\n||||||| base\nbeta\n=======\nREMOTE beta\n>>>>>>> remote',
    );
    expect(hasUnresolvedConflictMarkers(result.merged)).toBe(true);
  });

  it('merges multi-edit overlap clusters without duplicating base lines', () => {
    const base = ['l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9'].join('\n') + '\n';
    const local = ['l0', 'L1-9', 'l9'].join('\n') + '\n';
    const remote = ['l0', 'l1', 'R2', 'l3', 'l4', 'l5', 'l6', 'R7', 'l8', 'l9'].join('\n') + '\n';
    const result = merge3Way(base, local, remote);
    expect(result.hasConflicts).toBe(true);
    expect(result.conflicts.length).toBe(1);
    expect(result.conflicts[0]?.local).toEqual(['L1-9']);
    expect(result.conflicts[0]?.base).toEqual(['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8']);
    expect(result.conflicts[0]?.remote).toEqual(['l1', 'R2', 'l3', 'l4', 'l5', 'l6', 'R7', 'l8']);
    expect(result.merged.match(/^l8$/gm)?.length).toBe(2);
    expect(result.merged.match(/^l9$/gm)?.length).toBe(1);
  });

  it('reports conflicts on empty base inserts and concurrent prepends or appends', () => {
    const empty = merge3Way('', 'L\n', 'R\n');
    expect(empty.hasConflicts).toBe(true);
    expect(empty.conflicts).toEqual([{ local: ['L'], base: [], remote: ['R'] }]);
    const prepend = merge3Way('l1\nl2\n', 'LOCAL\nl1\nl2\n', 'REMOTE\nl1\nl2\n');
    expect(prepend.hasConflicts).toBe(true);
    expect(prepend.conflicts).toEqual([{ local: ['LOCAL'], base: [], remote: ['REMOTE'] }]);
    const append = merge3Way('l1\nl2\n', 'l1\nl2\nLOCAL\n', 'l1\nl2\nREMOTE\n');
    expect(append.hasConflicts).toBe(true);
    expect(append.conflicts).toEqual([{ local: ['LOCAL'], base: [], remote: ['REMOTE'] }]);
  });

  it('builds base-local, base-remote, and local-remote diffs', () => {
    const bundle = buildDiffBundle('a\nb\n', 'a\nb-local\n', 'a\nb-remote\n');
    expect(bundle.baseLocal).toContainEqual({ kind: 'add', text: 'b-local' });
    expect(bundle.baseRemote).toContainEqual({ kind: 'add', text: 'b-remote' });
    expect(bundle.localRemote).toContainEqual({ kind: 'remove', text: 'b-local' });
  });

  it('ignores conflict marker syntax inside fenced code blocks', () => {
    const fenced = '```txt\n<<<<<<< local\n||||||| base\n>>>>>>> remote\n```\nNormal line\n';
    expect(hasUnresolvedConflictMarkers(fenced)).toBe(false);
    expect(hasUnresolvedConflictMarkers('<<<<<<< local\nours\n>>>>>>> remote')).toBe(true);
  });

  it('auto-merges adjacent non-empty replacements without conflict', () => {
    const result = merge3Way('one\ntwo\nthree\n', 'ONE\ntwo\nthree\n', 'one\nTWO\nthree\n');
    expect(result.hasConflicts).toBe(false);
    expect(result.merged).toBe('ONE\nTWO\nthree\n');
    const trailing = merge3Way('A\n', 'A\nB\n', 'A\n');
    expect(trailing.hasConflicts).toBe(false);
    expect(trailing.merged).toBe('A\nB\n');
  });

  it('detects structured merge3Way conflict hunks even inside fenced code blocks', () => {
    const conflicted = [
      '```md',
      '<<<<<<< local',
      'ours',
      '||||||| base',
      'base',
      '=======',
      'theirs',
      '>>>>>>> remote',
      '```',
    ].join('\n');
    expect(hasUnresolvedConflictMarkers(conflicted)).toBe(true);
    expect(hasUnresolvedConflictMarkers('```md\n<<<<<<< local\nours\n>>>>>>> remote\n```', true)).toBe(true);
  });
});
