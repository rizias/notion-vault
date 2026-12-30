import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { SecretRuleRecord } from '../storage/vaultTypes.js';
import { type ConfirmedLiteralSecret, detectLiteralSecrets, detectSecrets } from './detector.js';

const CONTIGUOUS_LIMIT_BYTES = 2_621_440;
const CHUNK_BYTES = 2 * 1024 * 1024;
const CHUNK_OVERLAP_BYTES = 4096;
const MAX_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_PEM_BUFFER = 65_536;

export interface AssetScanOptions {
  contiguousLimitBytes?: number;
  chunkBytes?: number;
  hiddenUserTerms?: readonly string[];
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const compileHiddenUserRegexes = (terms: readonly string[] | undefined): RegExp[] =>
  (terms ?? [])
    .map((t) => normalizeNewlines(t))
    .filter((t) => t.length > 0)
    .map((t) => new RegExp(escapeRegExp(t), 'iu'));

const SECRET_FILENAME_RE = new RegExp(
  [
    '(?:^|\\.)env(?:\\..+)?$',
    '\\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$',
    '^id_(?:rsa|ed25519|ecdsa)$',
    '^credentials\\.json$',
    '^secrets?\\.(?:json|ya?ml|env|toml|ini)$',
  ].join('|'),
  'i',
);

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.env',
  '.json',
  '.yml',
  '.yaml',
  '.xml',
  '.svg',
  '.properties',
  '.ini',
  '.conf',
  '.cfg',
  '.toml',
  '.java',
  '.kt',
  '.ts',
  '.js',
  '.mjs',
  '.cjs',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.sh',
  '.bash',
  '.ps1',
  '.sql',
  '.csv',
  '.log',
  '.http',
  '.gradle',
  '.tf',
]);

const HIGH_RISK_TEXT_EXTENSIONS = new Set(['.env', '.json', '.yml', '.yaml', '.toml', '.ini', '.conf', '.cfg']);

const SCANNABLE_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/x-yaml',
  'application/yaml',
  'application/javascript',
  'application/x-sh',
  'image/svg+xml',
]);

const HIGH_RISK_MIMES = new Set(['application/json', 'application/x-yaml', 'application/yaml']);

const cleanMimeType = (mime: string | null): string => (mime ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';

export const isScannableAssetMeta = (mime: string | null, originalName: string, filePath?: string): boolean => {
  const baseName = path.basename(originalName || '');
  if (SECRET_FILENAME_RE.test(baseName)) return true;
  const cleanMime = cleanMimeType(mime);
  if (cleanMime.startsWith('text/') || SCANNABLE_MIMES.has(cleanMime)) return true;
  const ext = path.extname(originalName).toLowerCase() || (filePath ? path.extname(filePath).toLowerCase() : '');
  return TEXT_EXTENSIONS.has(ext);
};

const isConfirmedRuleWithValue = (rule: SecretRuleRecord): rule is SecretRuleRecord & { secretValue: string } =>
  rule.status === 'confirmed' && typeof rule.secretValue === 'string' && rule.secretValue !== '';

export const extractConfirmedLiterals = (rules: readonly SecretRuleRecord[]): ConfirmedLiteralSecret[] =>
  rules.filter(isConfirmedRuleWithValue).map((rule) => ({
    fingerprint: rule.fingerprint,
    kind: rule.kind,
    value: rule.secretValue.replace(/\r\n/g, '\n').replace(/\r/g, '\n'),
  }));

const bufferHasNul = (buffer: Buffer): boolean => buffer.includes(0);

const isHighRiskAsset = (mime: string | null, originalName: string, filePath: string): boolean => {
  if (HIGH_RISK_MIMES.has(cleanMimeType(mime))) return true;
  const base = path.basename(originalName || '').toLowerCase();
  if (/(?:^|\.)env(?:\.|$)/.test(base)) return true;
  const ext = path.extname(originalName).toLowerCase() || path.extname(filePath).toLowerCase();
  return HIGH_RISK_TEXT_EXTENSIONS.has(ext);
};

const normalizeNewlines = (text: string): string => text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

const classifyTextContent = (
  text: string,
  confirmed: readonly ConfirmedLiteralSecret[],
  allowed: ReadonlySet<string>,
  manualPhrases: readonly string[],
  hiddenUserRegexes: readonly RegExp[] = [],
): string | null => {
  const normText = normalizeNewlines(text);
  if (detectLiteralSecrets(normText, confirmed).length > 0) return 'confirmed_secret';
  if (manualPhrases.some((p) => p.length > 0 && normText.includes(p))) return 'manual_phrase';
  if (hiddenUserRegexes.some((re) => re.test(normText))) return 'hidden_person';
  const hit = detectSecrets(normText).find((item) => !allowed.has(item.fingerprint));
  if (hit) return `detected:${hit.kind}`;
  return /:::secret\b|\{\{secret:/.test(normText) ? 'secret_marker' : null;
};

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;

const findLastPemBegin = (text: string): number => {
  PEM_BEGIN_RE.lastIndex = 0;
  let last = -1;
  let m = PEM_BEGIN_RE.exec(text);
  while (m !== null) {
    last = m.index;
    m = PEM_BEGIN_RE.exec(text);
  }
  return last;
};

const advancePemBuffer = (
  state: { pemBuffer: string | null },
  newTailText: string,
  allowed: ReadonlySet<string>,
): { hit: string | null; searchFromText: string } => {
  const tailNorm = normalizeNewlines(newTailText);
  if (state.pemBuffer === null) return { hit: null, searchFromText: tailNorm };
  const combined = `${state.pemBuffer}${tailNorm}`;
  const endMatch = PEM_END_RE.exec(combined);
  if (!endMatch) {
    state.pemBuffer = combined;
    return { hit: combined.length > MAX_PEM_BUFFER ? 'detected:pem_private_key' : null, searchFromText: '' };
  }
  const pemBlock = combined.slice(0, endMatch.index + endMatch[0].length);
  const pemHit = detectSecrets(pemBlock).find(
    (item) => item.kind === 'pem_private_key' && !allowed.has(item.fingerprint),
  );
  state.pemBuffer = null;
  if (pemHit) return { hit: 'detected:pem_private_key', searchFromText: '' };
  return { hit: null, searchFromText: combined.slice(endMatch.index + endMatch[0].length) };
};

const trackOpenPemTail = (state: { pemBuffer: string | null }, text: string): void => {
  if (state.pemBuffer !== null) return;
  const lastBegin = findLastPemBegin(text);
  if (lastBegin !== -1 && !PEM_END_RE.test(text.slice(lastBegin))) {
    state.pemBuffer = text.slice(lastBegin);
  }
};

const computeChunkOverlap = (
  chunkBytes: number,
  confirmed: readonly ConfirmedLiteralSecret[],
  manualPhrases: readonly string[],
  hiddenUserTerms: readonly string[],
): number => {
  const maxLiteral = Math.max(
    0,
    ...confirmed.map((c) => Buffer.byteLength(c.value, 'utf8')),
    ...manualPhrases.map((p) => Buffer.byteLength(p, 'utf8')),
    ...hiddenUserTerms.map((t) => Buffer.byteLength(t, 'utf8')),
  );
  return Math.min(Math.floor(chunkBytes / 2), Math.max(CHUNK_OVERLAP_BYTES, maxLiteral + 256));
};

const PEM_BEGIN_CARRY_CHARS = 64;

const processPemTailChunk = (
  state: { pemBuffer: string | null; tailCarry: string },
  newTailText: string,
  allowed: ReadonlySet<string>,
): string | null => {
  const input = state.pemBuffer === null ? `${state.tailCarry}${newTailText}` : newTailText;
  const pem = advancePemBuffer(state, input, allowed);
  if (pem.hit) return pem.hit;
  trackOpenPemTail(state, pem.searchFromText);
  state.tailCarry = state.pemBuffer === null ? pem.searchFromText.slice(-PEM_BEGIN_CARRY_CHARS) : '';
  return null;
};

const scanLargeFileChunks = (
  filePath: string,
  size: number,
  context: {
    confirmed: readonly ConfirmedLiteralSecret[];
    allowed: ReadonlySet<string>;
    manualPhrases: readonly string[];
    hiddenUserTerms: readonly string[];
    hiddenUserRegexes: readonly RegExp[];
    chunkBytes: number;
  },
): string | null => {
  const { confirmed, allowed, manualPhrases, hiddenUserTerms, hiddenUserRegexes, chunkBytes } = context;
  const limit = Math.min(size, MAX_SCAN_BYTES);
  const overlap = computeChunkOverlap(chunkBytes, confirmed, manualPhrases, hiddenUserTerms);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(chunkBytes);
    const tailDecoder = new StringDecoder('utf8');
    const pemState: { pemBuffer: string | null; tailCarry: string } = { pemBuffer: null, tailCarry: '' };
    let offset = 0;
    let prevEnd = 0;
    while (offset < limit) {
      const read = fs.readSync(fd, buf, 0, Math.min(chunkBytes, limit - offset), offset);
      if (read === 0) break;
      const slice = buf.subarray(0, read);
      if (bufferHasNul(slice)) return 'binary_in_text_asset';
      const chunkReason = classifyTextContent(
        slice.toString('utf8'),
        confirmed,
        allowed,
        manualPhrases,
        hiddenUserRegexes,
      );
      if (chunkReason) return chunkReason;
      const prevOverlapBytes = Math.max(0, prevEnd - offset);
      const pemHit = processPemTailChunk(pemState, tailDecoder.write(slice.subarray(prevOverlapBytes)), allowed);
      if (pemHit) return pemHit;
      prevEnd = offset + read;
      if (prevEnd >= limit) break;
      offset += Math.max(1, read - overlap);
    }
    const flushed = tailDecoder.end();
    return flushed ? processPemTailChunk(pemState, flushed, allowed) : null;
  } finally {
    fs.closeSync(fd);
  }
};

const readFileStatOrNull = (filePath: string): fs.Stats | null => {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
};

const inspectContiguousFile = (
  filePath: string,
  confirmed: readonly ConfirmedLiteralSecret[],
  allowed: ReadonlySet<string>,
  normPhrases: readonly string[],
  hiddenUserRegexes: readonly RegExp[],
): string | null => {
  const buf = fs.readFileSync(filePath);
  if (bufferHasNul(buf)) return 'binary_in_text_asset';
  return classifyTextContent(buf.toString('utf8'), confirmed, allowed, normPhrases, hiddenUserRegexes);
};

const scanByFileSize = (
  filePath: string,
  meta: { size: number; mime: string | null; originalName: string },
  ctx: {
    confirmed: readonly ConfirmedLiteralSecret[];
    allowed: ReadonlySet<string>;
    manualPhrases: readonly string[];
    hiddenUserTerms: readonly string[];
    hiddenUserRegexes: readonly RegExp[];
    scanOptions?: AssetScanOptions;
  },
): string | null => {
  const contiguousLimit = ctx.scanOptions?.contiguousLimitBytes ?? CONTIGUOUS_LIMIT_BYTES;
  const chunkBytes = ctx.scanOptions?.chunkBytes ?? CHUNK_BYTES;
  if (meta.size <= contiguousLimit) {
    return inspectContiguousFile(filePath, ctx.confirmed, ctx.allowed, ctx.manualPhrases, ctx.hiddenUserRegexes);
  }
  if (meta.size > MAX_SCAN_BYTES) {
    return isHighRiskAsset(meta.mime, meta.originalName, filePath)
      ? 'oversize_high_risk_asset'
      : 'oversize_unscanned_asset';
  }
  return scanLargeFileChunks(filePath, meta.size, {
    confirmed: ctx.confirmed,
    allowed: ctx.allowed,
    manualPhrases: ctx.manualPhrases,
    hiddenUserTerms: ctx.hiddenUserTerms,
    hiddenUserRegexes: ctx.hiddenUserRegexes,
    chunkBytes,
  });
};

export function inspectAssetForSecrets(
  filePath: string | null,
  mime: string | null,
  originalName: string,
  rules: readonly SecretRuleRecord[],
  manualPhrases: readonly string[] = [],
  scanOptions?: AssetScanOptions,
): string | null {
  if (SECRET_FILENAME_RE.test(path.basename(originalName || ''))) return 'secret_filename';
  if (!filePath || !isScannableAssetMeta(mime, originalName, filePath)) return null;
  const stat = readFileStatOrNull(filePath);
  if (!stat) return 'unreadable_text_asset';
  if (stat.size === 0) return null;
  const confirmed = extractConfirmedLiterals(rules);
  const allowed = new Set(rules.filter((rule) => rule.status === 'allowed').map((rule) => rule.fingerprint));
  const normPhrases = manualPhrases.map(normalizeNewlines);
  const hiddenUserTerms = (scanOptions?.hiddenUserTerms ?? []).map(normalizeNewlines).filter((t) => t.length > 0);
  const hiddenUserRegexes = compileHiddenUserRegexes(hiddenUserTerms);
  try {
    const meta = { size: stat.size, mime, originalName };
    return scanByFileSize(filePath, meta, {
      confirmed,
      allowed,
      manualPhrases: normPhrases,
      hiddenUserTerms,
      hiddenUserRegexes,
      scanOptions,
    });
  } catch {
    return 'unreadable_text_asset';
  }
}
