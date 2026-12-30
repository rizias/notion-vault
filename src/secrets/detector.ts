import { createHash } from 'node:crypto';
import { collectSecretBlockRanges, findInlineSecretEnd } from '../markdown/index.js';

export interface DetectedSecret {
  kind: string;
  match: string;
  start: number;
  end: number;
  fingerprint: string;
  preview: string;
}

interface SecretRule {
  kind: string;
  pattern: RegExp;
  group?: number;
}

const RULES: readonly SecretRule[] = [
  {
    kind: 'pem_private_key',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/dg,
  },
  { kind: 'aws_access_key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/dg },
  { kind: 'github_token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/dg },
  { kind: 'github_pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/dg },
  { kind: 'gitlab_token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/dg },
  { kind: 'slack_token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/dg },
  { kind: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/dg },
  {
    kind: 'uri_credentials',
    pattern:
      /\b[a-z][a-z0-9+.-]*:\/\/[^:\s/?#]+:([^\s?#"']+)@(?=(?:\[[0-9a-fA-F:.%]+\]|[A-Za-z0-9._-]+)(?::\d+)?(?:[/?#\s"'`),.;:\]>*|!}]|$))/dgi,
    group: 1,
  },
  { kind: 'bearer_token', pattern: /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/dgi, group: 1 },
  {
    kind: 'basic_auth_flag',
    pattern: new RegExp(
      [
        '(?:--basic[-_]?auth[\\s=]+(?:"[^":\\r\\n]+:([^"\\r\\n]+)"|"[^":@\\r\\n]+@([^"\\r\\n]+)"|',
        "'[^':\\r\\n]+:([^'\\r\\n]+)'|'[^':@\\r\\n]+@([^'\\r\\n]+)'|[^\\s:@/'\"`]+[:@]([^\\s\"'`]+))|",
        '(?:--user|(?:^|\\s)-u)[\\s=]+(?:"[^":\\r\\n]+:([^"\\r\\n]{4,})"|',
        "'[^':\\r\\n]+:([^'\\r\\n]{4,})'|[^\\s:/'\"`]+:([^\\s\"'`]{4,})))",
      ].join(''),
      'dgi',
    ),
    group: 1,
  },
  {
    kind: 'kv_secret',
    pattern: new RegExp(
      [
        '(?:(?:\\*\\*|__|["\'`])?(?:password|passwd|pwd|secret|x-api-key|api[-_]?key|access[-_]?token|',
        'auth[-_]?token|client[-_]?secret|private[-_]?key|token_v2)(?:\\*\\*|__|["\'`])?)',
        '\\s*[:=]\\s*(?:"((?:\\\\.|[^"\\\\\\r\\n]){4,})"|\'((?:\\\\.|[^\'\\\\\\r\\n]){4,})\'|',
        '`([^`\\r\\n]{4,})`|([^\\s"\'` ,;}{\\]]{8,}))',
      ].join(''),
      'gid',
    ),
    group: 1,
  },
];

export const DETECTED_SECRET_KINDS: ReadonlySet<string> = new Set(RULES.map((rule) => rule.kind));

const EXACT_PLACEHOLDER_RE = new RegExp(
  [
    '^(?:<[^>]+>|\\$\\{[^}]+\\}|\\{\\{[^}]+\\}\\}|\\[[^\\]]+\\]|\\[REDACTED[^\\]]*\\]|',
    'example|changeme|placeholder|dummy|sample|test[_-]?token|xxx+|\\*+|\\.{3,})$',
  ].join(''),
  'i',
);

const TEMPLATE_PREFIX_RE =
  /^(?:ваш|тво[йяё]|сюда|вставь|замени|укажи|пример|заглушк|актуальн(?:ый|ая|ое|ые))(?:\s|[_-]|$)/i;

const NON_SECRET_IDENTIFIERS = new Set([
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'auth_token',
  'auth-token',
  'authtoken',
  'access_token',
  'access-token',
  'accesstoken',
  'refresh_token',
  'refresh-token',
  'refreshtoken',
  'api_key',
  'api-key',
  'apikey',
  'x_api_key',
  'x-api-key',
  'client_secret',
  'client-secret',
  'clientsecret',
  'private_key',
  'private-key',
  'privatekey',
  'token_v2',
  'personal_access_token',
  'your_token',
  'your_api_key',
  'your_password',
  'your_secret',
  'null',
  'undefined',
  'true',
  'false',
  'none',
  'string',
  'number',
  'boolean',
  'object',
  'response',
  'request',
]);

const CODE_OR_TEMPLATE_RE = new RegExp(
  [
    '^\\s*\\+\\s*[A-Za-z_$][\\w$.()]*\\s*\\+\\s*$|',
    '^(?:process\\.env|import\\.meta\\.env|this|self)\\.[A-Za-z_$][\\w$.]*$|',
    '^[A-Za-z_$][\\w$.]*\\.(?:password|passwd|pwd|secret|token|auth_?token|access_?token|',
    'refresh_?token|api_?key|client_?secret|private_?key|token_v2|login|user|username|value)$|',
    '^[A-Za-z_$][\\w$.]*\\([^)\\r\\n]*\\)$|',
    '^(?:\\*\\*[^*]+\\*\\*|(?:<[^>]+>|\\{[A-Za-z0-9_.-]+\\}|%[sd])',
    '(?:[:/_&-](?:<[^>]+>|\\{[A-Za-z0-9_.-]+\\}|%[sd]))*)$',
  ].join(''),
  'i',
);

const isPlaceholder = (value: string): boolean => EXACT_PLACEHOLDER_RE.test(value) || TEMPLATE_PREFIX_RE.test(value);

const isCodeOrIdentifier = (value: string): boolean => {
  const trimmed = value.trim();
  return NON_SECRET_IDENTIFIERS.has(trimmed.toLowerCase()) || CODE_OR_TEMPLATE_RE.test(trimmed);
};

const countUnescapedQuote = (segment: string, quote: string): number => {
  let count = 0;
  let escaped = false;
  for (const ch of segment) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === quote) count += 1;
  }
  return count;
};

const stripContractionApostrophes = (segment: string): string => segment.replace(/(?<=[A-Za-z])'(?=[A-Za-z])/g, '_');

const isClosingStringConcat = (text: string, hit: { captured: string; start: number }): boolean => {
  if (!/^\s*\+\s*[A-Za-z_$][\w$.()\s]*\+\s*$/.test(hit.captured) || hit.start <= 0) return false;
  const quote = text[hit.start - 1];
  if (quote !== '"' && quote !== "'" && quote !== '`') return false;
  const lineStart = text.lastIndexOf('\n', hit.start - 1) + 1;
  const prefix =
    quote === "'"
      ? stripContractionApostrophes(text.slice(lineStart, hit.start - 1))
      : text.slice(lineStart, hit.start - 1);
  return countUnescapedQuote(prefix, quote) % 2 === 1;
};

const truncateUrlQueryHit = (
  text: string,
  hit: { captured: string; start: number; end: number },
): { hit: { captured: string; start: number; end: number } | null; nextIndex?: number } => {
  const lineStart = text.lastIndexOf('\n', hit.start - 1) + 1;
  const linePrefix = text.slice(lineStart, hit.start);
  if (!/[?&][A-Za-z0-9_.-]+\s*=\s*$/.test(linePrefix)) return { hit };
  const inMdLink = linePrefix.includes('](');
  let cut = hit.captured.length;
  for (let i = 0; i < hit.captured.length; i += 1) {
    const ch = hit.captured[i];
    if (ch === '&' || ch === '>' || (inMdLink && ch === ')')) {
      cut = i;
      break;
    }
  }
  const nextIndex = cut < hit.captured.length ? hit.start + cut : undefined;
  if (cut < 8) return { hit: null, nextIndex };
  if (cut === hit.captured.length) return { hit };
  return {
    hit: { captured: hit.captured.slice(0, cut), start: hit.start, end: hit.start + cut },
    nextIndex,
  };
};

const isNumericUidGidFlag = (fullMatch: string): boolean =>
  /(?:--user|(?:^|\s)-u)[\s=]+["']?\d+:\d+["']?$/i.test(fullMatch.trim());

const isQuoteDelimiter = (ch: string): boolean => ch === '"' || ch === "'" || ch === '`';

const refineKvSecretHit = (
  text: string,
  isQuoted: boolean,
  hit: { captured: string; start: number; end: number },
): { captured: string; start: number; end: number } | null => {
  if (isQuoted) return isClosingStringConcat(text, hit) ? null : hit;
  return isCodeOrIdentifier(hit.captured) || hit.captured.startsWith('/') ? null : hit;
};

const refineRuleHit = (
  text: string,
  kind: string,
  fullMatch: string,
  rawHit: { captured: string; start: number; end: number },
): { hit: { captured: string; start: number; end: number } | null; nextIndex?: number } => {
  const isQuoted =
    kind === 'basic_auth_flag'
      ? isQuoteDelimiter(fullMatch.trim().at(-1) ?? '')
      : rawHit.start > 0 && isQuoteDelimiter(text[rawHit.start - 1] ?? '');
  const queryRes = kind === 'kv_secret' && !isQuoted ? truncateUrlQueryHit(text, rawHit) : { hit: rawHit };
  const { hit, nextIndex } = queryRes;
  if (!hit || isPlaceholder(hit.captured) || hit.captured.includes('{{secret:')) return { hit: null, nextIndex };
  if (kind === 'basic_auth_flag') {
    const skipBasic = isNumericUidGidFlag(fullMatch) || (!isQuoted && isCodeOrIdentifier(hit.captured));
    return { hit: skipBasic ? null : hit, nextIndex };
  }
  return { hit: kind === 'kv_secret' ? refineKvSecretHit(text, isQuoted, hit) : hit, nextIndex };
};

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

const maskPreview = (value: string): string =>
  value.length <= 6 ? '***' : `${value.slice(0, 3)}...${value.slice(-2)}`;

const readExecIndices = (exec: RegExpExecArray): ([number, number] | undefined)[] | undefined => {
  if (!('indices' in exec)) return undefined;
  const raw: unknown = exec.indices;
  if (!Array.isArray(raw)) return undefined;
  return raw.map((item) =>
    Array.isArray(item) && typeof item[0] === 'number' && typeof item[1] === 'number' ? [item[0], item[1]] : undefined,
  );
};

const pickCapture = (
  exec: RegExpExecArray,
  group: number | undefined,
): { captured: string; start: number; end: number } | null => {
  if (group === undefined) {
    const full = exec[0] ?? '';
    return full === '' ? null : { captured: full, start: exec.index, end: exec.index + full.length };
  }
  const indices = readExecIndices(exec);
  for (let g = group; g < exec.length; g += 1) {
    const val = exec[g];
    if (!val) continue;
    const span = indices?.[g];
    if (span) return { captured: val, start: span[0], end: span[1] };
    const off = (exec[0] ?? '').indexOf(val);
    if (off !== -1) return { captured: val, start: exec.index + off, end: exec.index + off + val.length };
  }
  return null;
};

const collectRuleMatches = (text: string, rule: SecretRule): DetectedSecret[] => {
  const results: DetectedSecret[] = [];
  const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
  let exec = regex.exec(text);
  while (exec !== null) {
    const rawHit = pickCapture(exec, rule.group);
    const refined = rawHit ? refineRuleHit(text, rule.kind, exec[0] ?? '', rawHit) : { hit: null };
    const { hit, nextIndex } = refined;
    if (hit) {
      results.push({
        kind: rule.kind,
        match: hit.captured,
        start: hit.start,
        end: hit.end,
        fingerprint: sha256(`${rule.kind}:${hit.captured}`),
        preview: maskPreview(hit.captured),
      });
    }
    if (nextIndex !== undefined) regex.lastIndex = Math.max(exec.index + 1, nextIndex);
    else if (regex.lastIndex === exec.index) regex.lastIndex += 1;
    exec = regex.exec(text);
  }
  return results;
};

const blankRange = (chars: string[], start: number, end: number): void => {
  for (let k = start; k < end; k += 1) chars[k] = ' ';
};

export const maskSecretMarkersForScan = (markdown: string): string => {
  const chars = markdown.split('');
  for (const range of collectSecretBlockRanges(markdown)) blankRange(chars, range.start, range.end);
  let i = 0;
  while (i < markdown.length) {
    if (!markdown.startsWith('{{secret:', i)) {
      i += 1;
      continue;
    }
    const end = findInlineSecretEnd(markdown, i);
    blankRange(chars, i, end);
    i = end;
  }
  return chars.join('');
};

const mergeDetectedSpan = (merged: DetectedSecret[], item: DetectedSecret, source?: string): void => {
  const prev = merged.at(-1);
  if (!prev || item.start >= prev.end) {
    merged.push({ ...item });
    return;
  }
  if (item.end <= prev.end) return;
  prev.end = item.end;
  if (source !== undefined) prev.match = source.slice(prev.start, prev.end);
};

const dedupeSpans = (raw: DetectedSecret[], source?: string): DetectedSecret[] => {
  raw.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: DetectedSecret[] = [];
  for (const item of raw) mergeDetectedSpan(merged, item, source);
  return merged;
};

export interface ConfirmedLiteralSecret {
  fingerprint: string;
  kind: string;
  value: string;
}

const pushLiteralHits = (scanTarget: string, item: ConfirmedLiteralSecret, raw: DetectedSecret[]): void => {
  let from = 0;
  while (from < scanTarget.length) {
    const idx = scanTarget.indexOf(item.value, from);
    if (idx === -1) break;
    raw.push({
      kind: item.kind,
      match: item.value,
      start: idx,
      end: idx + item.value.length,
      fingerprint: item.fingerprint,
      preview: maskPreview(item.value),
    });
    from = idx + 1;
  }
};

export function detectLiteralSecrets(text: string, confirmed: readonly ConfirmedLiteralSecret[]): DetectedSecret[] {
  const usable = confirmed.filter((item) => item.value.length > 0).sort((a, b) => b.value.length - a.value.length);
  if (usable.length === 0) return [];
  const scanTarget = maskSecretMarkersForScan(text);
  const raw: DetectedSecret[] = [];
  for (const item of usable) pushLiteralHits(scanTarget, item, raw);
  return dedupeSpans(raw, text);
}

export function detectSecrets(markdown: string): DetectedSecret[] {
  const scanTarget = maskSecretMarkersForScan(markdown);
  const raw: DetectedSecret[] = [];
  for (const rule of RULES) raw.push(...collectRuleMatches(scanTarget, rule));
  return dedupeSpans(raw, markdown);
}
