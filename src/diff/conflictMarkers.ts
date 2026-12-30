import { collectCodeLineRanges } from '../markdown/codeRanges.js';

const CONFLICT_MARKER_RE = /^(?:<{7}|>{7}|\|{7})(?:\s|$)|^={7}$/;

const hasStructuredConflictHunk = (lines: readonly string[]): boolean => {
  let state: 'idle' | 'local' | 'base' | 'remote' = 'idle';
  for (const line of lines) {
    if (line === '<<<<<<< local') state = 'local';
    else if (state === 'local' && line === '||||||| base') state = 'base';
    else if (state === 'base' && line === '=======') state = 'remote';
    else if (state === 'remote' && line === '>>>>>>> remote') return true;
  }
  return false;
};

export function hasUnresolvedConflictMarkers(markdown: string, includeCodeBlocks = false): boolean {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (hasStructuredConflictHunk(lines)) return true;
  if (includeCodeBlocks) return lines.some((line) => CONFLICT_MARKER_RE.test(line));
  const codeRanges = collectCodeLineRanges(normalized);
  return lines.some((line, idx) => {
    const insideCode = codeRanges.some((r) => idx >= r.start && idx < r.end);
    return !insideCode && CONFLICT_MARKER_RE.test(line);
  });
}
