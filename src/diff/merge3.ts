import { diffLines } from 'diff';

export type DiffMode = 'base-local' | 'base-remote' | 'local-remote';

export interface DiffLine {
  kind: 'context' | 'add' | 'remove';
  text: string;
}

export interface ConflictHunk {
  local: string[];
  base: string[];
  remote: string[];
}

export interface Merge3Result {
  merged: string;
  hasConflicts: boolean;
  conflicts: ConflictHunk[];
}

export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const changes = diffLines(oldText, newText, { stripTrailingCr: true, ignoreNewlineAtEof: true });
  const lines: DiffLine[] = [];
  for (const part of changes) {
    const kind: DiffLine['kind'] = part.added ? 'add' : part.removed ? 'remove' : 'context';
    const rawLines = part.value.split('\n');
    if (rawLines.at(-1) === '') rawLines.pop();
    for (const text of rawLines) {
      lines.push({ kind, text });
    }
  }
  return lines;
}

const splitLines = (text: string): string[] => {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
};

interface EditSpan {
  start: number;
  end: number;
  lines: string[];
}

const collectEdits = (baseText: string, targetText: string): EditSpan[] => {
  const changes = diffLines(baseText, targetText, { stripTrailingCr: true, ignoreNewlineAtEof: true });
  const edits: EditSpan[] = [];
  let basePos = 0;
  let pendingStart: number | null = null;
  let pendingEnd = 0;
  let pendingLines: string[] = [];

  const flush = (): void => {
    if (pendingStart !== null) {
      edits.push({ start: pendingStart, end: pendingEnd, lines: pendingLines });
      pendingStart = null;
      pendingLines = [];
    }
  };

  for (const part of changes) {
    const countLines = splitLines(part.value);
    if (!part.added && !part.removed) {
      flush();
      basePos += countLines.length;
      continue;
    }
    if (pendingStart === null) {
      pendingStart = basePos;
      pendingEnd = basePos;
    }
    if (part.removed) {
      basePos += countLines.length;
      pendingEnd = basePos;
    }
    if (part.added) {
      pendingLines.push(...countLines);
    }
  }
  flush();
  return edits;
};

const arraysEqual = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((val, idx) => val === b[idx]);

const applySingleSideEdit = (
  baseLines: readonly string[],
  start: number,
  end: number,
  edits: readonly EditSpan[],
): string[] => {
  const result: string[] = [];
  let cursor = start;
  for (const edit of edits) {
    result.push(...baseLines.slice(cursor, edit.start), ...edit.lines);
    cursor = edit.end;
  }
  result.push(...baseLines.slice(cursor, end));
  return result;
};

const mergeCluster = (
  baseLines: readonly string[],
  localCluster: readonly EditSpan[],
  remoteCluster: readonly EditSpan[],
  out: string[],
  conflicts: ConflictHunk[],
): number => {
  const firstL = localCluster[0];
  const firstR = remoteCluster[0];
  const lastL = localCluster.at(-1);
  const lastR = remoteCluster.at(-1);
  const start = Math.min(firstL?.start ?? Infinity, firstR?.start ?? Infinity);
  const end = Math.max(lastL?.end ?? -1, lastR?.end ?? -1);
  const baseSlice = baseLines.slice(start, end);
  const localSlice = applySingleSideEdit(baseLines, start, end, localCluster);
  const remoteSlice = applySingleSideEdit(baseLines, start, end, remoteCluster);
  if (arraysEqual(localSlice, remoteSlice)) {
    out.push(...localSlice);
  } else {
    conflicts.push({ local: localSlice, base: baseSlice, remote: remoteSlice });
    out.push('<<<<<<< local', ...localSlice, '||||||| base', ...baseSlice, '=======', ...remoteSlice, '>>>>>>> remote');
  }
  return end;
};

const canSkipBefore = (a: EditSpan, b: EditSpan): boolean =>
  a.end < b.start || (a.end === b.start && a.start < a.end && b.start < b.end);

const touchesCluster = (candidate: EditSpan, clusterEnd: number, endIsInsertion: boolean): boolean =>
  candidate.start < clusterEnd ||
  (candidate.start === clusterEnd && (endIsInsertion || candidate.start === candidate.end));

const collectOverlapCluster = (
  localEdits: readonly EditSpan[],
  remoteEdits: readonly EditSpan[],
  startLi: number,
  startRi: number,
): { localCluster: EditSpan[]; remoteCluster: EditSpan[]; nextLi: number; nextRi: number } => {
  const localCluster: EditSpan[] = [];
  const remoteCluster: EditSpan[] = [];
  let li = startLi;
  let ri = startRi;
  let end = -1;
  let endIsInsertion = false;

  const extend = (edit: EditSpan): void => {
    const isIns = edit.start === edit.end;
    if (edit.end > end) {
      end = edit.end;
      endIsInsertion = isIns;
    } else if (edit.end === end && isIns) {
      endIsInsertion = true;
    }
  };
  const firstL = localEdits[li];
  const firstR = remoteEdits[ri];
  if (firstL && (!firstR || firstL.start <= firstR.start)) {
    localCluster.push(firstL);
    extend(firstL);
    li += 1;
  } else if (firstR) {
    remoteCluster.push(firstR);
    extend(firstR);
    ri += 1;
  }
  let expanded = true;
  while (expanded) {
    expanded = false;
    const nextL = localEdits[li];
    if (nextL && touchesCluster(nextL, end, endIsInsertion)) {
      localCluster.push(nextL);
      extend(nextL);
      li += 1;
      expanded = true;
    }
    const nextR = remoteEdits[ri];
    if (nextR && touchesCluster(nextR, end, endIsInsertion)) {
      remoteCluster.push(nextR);
      extend(nextR);
      ri += 1;
      expanded = true;
    }
  }
  return { localCluster, remoteCluster, nextLi: li, nextRi: ri };
};

const mergeEditStreams = (
  baseLines: readonly string[],
  localEdits: readonly EditSpan[],
  remoteEdits: readonly EditSpan[],
): Merge3Result => {
  const out: string[] = [];
  const conflicts: ConflictHunk[] = [];
  let cursor = 0;
  let li = 0;
  let ri = 0;
  while (li < localEdits.length || ri < remoteEdits.length) {
    const l = localEdits[li];
    const r = remoteEdits[ri];
    if (l && (!r || canSkipBefore(l, r))) {
      out.push(...baseLines.slice(cursor, l.start), ...l.lines);
      cursor = l.end;
      li += 1;
    } else if (r && (!l || canSkipBefore(r, l))) {
      out.push(...baseLines.slice(cursor, r.start), ...r.lines);
      cursor = r.end;
      ri += 1;
    } else {
      const cluster = collectOverlapCluster(localEdits, remoteEdits, li, ri);
      const start = Math.min(cluster.localCluster[0]?.start ?? Infinity, cluster.remoteCluster[0]?.start ?? Infinity);
      out.push(...baseLines.slice(cursor, start));
      cursor = mergeCluster(baseLines, cluster.localCluster, cluster.remoteCluster, out, conflicts);
      li = cluster.nextLi;
      ri = cluster.nextRi;
    }
  }
  out.push(...baseLines.slice(cursor));
  return { merged: out.join('\n'), hasConflicts: conflicts.length > 0, conflicts };
};

export function merge3Way(baseText: string, localText: string, remoteText: string): Merge3Result {
  if (localText === remoteText) return { merged: localText, hasConflicts: false, conflicts: [] };
  if (localText === baseText) return { merged: remoteText, hasConflicts: false, conflicts: [] };
  if (remoteText === baseText) return { merged: localText, hasConflicts: false, conflicts: [] };

  const baseNorm = baseText.replace(/\r\n/g, '\n');
  const localNorm = localText.replace(/\r\n/g, '\n');
  const remoteNorm = remoteText.replace(/\r\n/g, '\n');
  const res = mergeEditStreams(
    splitLines(baseNorm),
    collectEdits(baseText, localText),
    collectEdits(baseText, remoteText),
  );
  const keepTrailing =
    localNorm.endsWith('\n') === remoteNorm.endsWith('\n') ? localNorm.endsWith('\n') : baseNorm.endsWith('\n');
  const merged = keepTrailing && res.merged !== '' && !res.merged.endsWith('\n') ? `${res.merged}\n` : res.merged;
  return { ...res, merged };
}

export function buildDiffBundle(
  base: string,
  local: string,
  remote: string,
): {
  baseLocal: DiffLine[];
  baseRemote: DiffLine[];
  localRemote: DiffLine[];
  merge: Merge3Result;
} {
  return {
    baseLocal: computeLineDiff(base, local),
    baseRemote: computeLineDiff(base, remote),
    localRemote: computeLineDiff(local, remote),
    merge: merge3Way(base, local, remote),
  };
}
