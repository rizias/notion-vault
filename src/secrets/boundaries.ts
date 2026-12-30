import { createHash } from 'node:crypto';
import type { FindingBoundaryMode } from '../storage/vaultTypes.js';
import type { DetectedSecret } from './detector.js';

export interface BoundaryOption {
  mode: FindingBoundaryMode;
  start: number;
  end: number;
  value: string;
}

const findLineBounds = (text: string, start: number, end: number): { lineStart: number; lineEnd: number } => {
  const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const nextNl = text.indexOf('\n', end);
  return { lineStart, lineEnd: nextNl === -1 ? text.length : nextNl };
};

const findKvPrefixStart = (text: string, lineStart: number, valueStart: number): number => {
  const before = text.slice(lineStart, valueStart);
  const match = /(?:^|[\s,;({[])([A-Za-z_][A-Za-z0-9_.-]*\s*[:=]\s*["'`]?)$/.exec(before);
  if (!match || !match[1]) return valueStart;
  return lineStart + before.length - match[1].length;
};

const expandUriOptions = (text: string, start: number, end: number): BoundaryOption[] => {
  const { lineStart, lineEnd } = findLineBounds(text, start, end);
  const line = text.slice(lineStart, lineEnd);
  const relStart = start - lineStart;
  const relEnd = end - lineStart;
  const before = line.slice(0, relStart);
  const after = line.slice(relEnd);
  const schemeMatch = /[a-z][a-z0-9+.-]*:\/\/[^:\s/?#]+:$/i.exec(before);
  const userStart = schemeMatch ? before.lastIndexOf('://') + 3 : relStart;
  const uriStart = schemeMatch ? before.length - schemeMatch[0].length : relStart;
  const hostTail = /^@(?:\[[0-9a-fA-F:.%]+\]|[A-Za-z0-9._-]+)(?::\d+)?(?:\/[^\s"'`),;>]*)?/.exec(after);
  const uriEnd = hostTail ? relEnd + hostTail[0].length : relEnd;
  const kvStart = findKvPrefixStart(text, lineStart, lineStart + uriStart);
  const rawOpts: BoundaryOption[] = [
    { mode: 'secret_only', start, end, value: text.slice(start, end) },
    { mode: 'credentials', start: lineStart + userStart, end, value: text.slice(lineStart + userStart, end) },
    {
      mode: 'full_url',
      start: lineStart + uriStart,
      end: lineStart + uriEnd,
      value: text.slice(lineStart + uriStart, lineStart + uriEnd),
    },
    { mode: 'full_value', start: kvStart, end: lineStart + uriEnd, value: text.slice(kvStart, lineStart + uriEnd) },
  ];
  return dedupeBoundaryOptions(rawOpts);
};

const expandKvOptions = (text: string, start: number, end: number): BoundaryOption[] => {
  const { lineStart, lineEnd } = findLineBounds(text, start, end);
  const kvStart = findKvPrefixStart(text, lineStart, start);
  const afterChar = text[end] ?? '';
  const hasQuote = (afterChar === '"' || afterChar === "'" || afterChar === '`') && kvStart < start;
  const fullEnd = hasQuote && end + 1 <= lineEnd ? end + 1 : end;
  return dedupeBoundaryOptions([
    { mode: 'secret_only', start, end, value: text.slice(start, end) },
    { mode: 'full_value', start: kvStart, end: fullEnd, value: text.slice(kvStart, fullEnd) },
  ]);
};

const dedupeBoundaryOptions = (opts: readonly BoundaryOption[]): BoundaryOption[] => {
  const seen = new Set<string>();
  const out: BoundaryOption[] = [];
  for (const opt of opts) {
    if (opt.end <= opt.start || opt.value === '') continue;
    const key = `${opt.start}:${opt.end}`;
    if (seen.has(key) && opt.mode !== 'secret_only') continue;
    seen.add(key);
    out.push(opt);
  }
  return out;
};

export const computeFindingBoundaries = (
  markdown: string,
  finding: { kind: string; startOffset: number; endOffset: number },
): BoundaryOption[] => {
  const text = markdown.replace(/\r\n/g, '\n');
  const start = Math.max(0, Math.min(finding.startOffset, text.length));
  const end = Math.max(start, Math.min(finding.endOffset, text.length));
  if (finding.kind === 'uri_credentials') return expandUriOptions(text, start, end);
  if (finding.kind === 'kv_secret') return expandKvOptions(text, start, end);
  return dedupeBoundaryOptions([{ mode: 'secret_only', start, end, value: text.slice(start, end) }]);
};

export const resolveBoundarySpan = (
  markdown: string,
  finding: { kind: string; startOffset: number; endOffset: number },
  boundary: FindingBoundaryMode | undefined,
): BoundaryOption => {
  const options = computeFindingBoundaries(markdown, finding);
  const picked = boundary ? options.find((o) => o.mode === boundary) : undefined;
  return (
    picked ??
    options[0] ?? {
      mode: 'secret_only',
      start: finding.startOffset,
      end: finding.endOffset,
      value: markdown.slice(finding.startOffset, finding.endOffset),
    }
  );
};

export const extractLineContext = (
  markdown: string,
  startOffset: number,
  endOffset: number,
): { lineContext: string; lineMatchStart: number; lineMatchEnd: number; lineNumber: number } => {
  const text = markdown.replace(/\r\n/g, '\n');
  const { lineStart, lineEnd } = findLineBounds(text, startOffset, endOffset);
  const line = text.slice(lineStart, lineEnd);
  let lineNumber = 1;
  for (let i = 0; i < lineStart; i += 1) {
    if (text[i] === '\n') lineNumber += 1;
  }
  return {
    lineContext: line,
    lineMatchStart: Math.max(0, startOffset - lineStart),
    lineMatchEnd: Math.max(0, Math.min(line.length, endOffset - lineStart)),
    lineNumber,
  };
};

const EXTRA_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/dg;
const EXTRA_PHONE_RE = /(?<!\w)\+?\d[\d\s().-]{7,18}\d(?!\w)/dg;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

const maskPreview = (value: string): string =>
  value.length <= 6 ? '***' : `${value.slice(0, 3)}...${value.slice(-2)}`;

const scanContactRegex = (text: string, re: RegExp, kind: string, out: DetectedSecret[]): void => {
  const regex = new RegExp(re.source, re.flags);
  let match = regex.exec(text);
  while (match !== null) {
    const val = match[0];
    if (kind === 'contact_email' || val.replace(/\D/g, '').length >= 9) {
      out.push({
        kind,
        match: val,
        start: match.index,
        end: match.index + val.length,
        fingerprint: sha256(`${kind}:${val.toLowerCase()}`),
        preview: maskPreview(val),
      });
    }
    if (regex.lastIndex === match.index) regex.lastIndex += 1;
    match = regex.exec(text);
  }
};

export const detectExtraContacts = (text: string): DetectedSecret[] => {
  const out: DetectedSecret[] = [];
  scanContactRegex(text, EXTRA_EMAIL_RE, 'contact_email', out);
  scanContactRegex(text, EXTRA_PHONE_RE, 'contact_phone', out);
  return out;
};
