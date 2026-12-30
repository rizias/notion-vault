import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { ensurePrivateDir, ensurePrivateFileMode, writeFileAtomic } from '../config/lock.js';
import { BROWSER_USER_AGENT, type ProfilePaths } from '../config/paths.js';
import { assetStagingDir, assetThumbsDir } from './paths.js';

export interface StagedAssetFiles {
  sha256: string;
  ext: string;
  mime: string;
  sizeBytes: number;
  fileName: string;
  stagingPath: string;
}

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'image/tiff': '.tiff',
  'image/svg+xml': '.svg',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/json': '.json',
  'audio/mpeg': '.mp3',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
};

const RASTER_MEDIA_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/tiff',
  'image/heic',
]);

const LAZY_THUMB_MIN_BYTES = 150 * 1024;
const LAZY_THUMB_MIN_DIM = 1200;

const resolveExtension = (mime: string, originalName: string): string => {
  const fromMime = EXT_BY_MIME[mime.toLowerCase()];
  if (fromMime) return fromMime;
  const parsed = path.extname(originalName).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(parsed) ? parsed : '.bin';
};

export async function renderThumbnail(sourcePath: string): Promise<Buffer | null> {
  try {
    const stat = fs.statSync(sourcePath);
    const image = sharp(sourcePath, { limitInputPixels: 40_000_000 }).autoOrient();
    const meta = await image.metadata();
    if (!RASTER_MEDIA_TYPES.has(meta.mediaType ?? '')) return null;
    const maxDim = Math.max(meta.width ?? 0, meta.height ?? 0);
    if (stat.size <= LAZY_THUMB_MIN_BYTES && maxDim <= LAZY_THUMB_MIN_DIM) return null;
    const preview = await image
      .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
    return preview.byteLength < stat.size ? preview : null;
  } catch {
    return null;
  }
}

export async function generateLazyThumbnail(
  sourcePath: string,
  paths: Pick<ProfilePaths, 'privateAssetsDir'>,
  sha256: string,
): Promise<string | null> {
  const thumbName = `${sha256}.thumb.webp`;
  const thumbFile = path.join(assetThumbsDir(paths), thumbName);
  if (fs.existsSync(thumbFile)) return thumbName;
  const preview = await renderThumbnail(sourcePath);
  if (!preview) return null;
  try {
    ensurePrivateDir(paths.privateAssetsDir);
    ensurePrivateDir(assetThumbsDir(paths));
    writeFileAtomic(thumbFile, preview, 0o600);
    return thumbName;
  } catch {
    return null;
  }
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif|tiff?)$/i;
const INLINE_IMAGE_SNIFF_LIMIT = 16 * 1024 * 1024;
const IMAGE_HEADER_SNIFF_BYTES = 65_536;

const detectImageMime = async (bytes: Buffer, rawMime: string, originalName: string): Promise<string> => {
  if (!rawMime.startsWith('image/') && !IMAGE_EXT_RE.test(originalName)) return rawMime;
  try {
    const meta = await sharp(bytes, { limitInputPixels: 40_000_000 }).metadata();
    return meta.mediaType ?? rawMime;
  } catch {
    return rawMime;
  }
};

const readFilePrefix = (filePath: string, maxLen: number): Buffer => {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxLen);
    const read = fs.readSync(fd, buf, 0, maxLen, 0);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
};

const detectImageMimeFromStagedFile = async (
  stagingPath: string,
  sizeBytes: number,
  rawMime: string,
  originalName: string,
): Promise<string> => {
  if (sizeBytes === 0 || (!rawMime.startsWith('image/') && !IMAGE_EXT_RE.test(originalName))) return rawMime;
  const sample =
    sizeBytes <= INLINE_IMAGE_SNIFF_LIMIT
      ? fs.readFileSync(stagingPath)
      : readFilePrefix(stagingPath, IMAGE_HEADER_SNIFF_BYTES);
  return detectImageMime(sample, rawMime, originalName);
};

export async function stageAssetBytes(
  paths: Pick<ProfilePaths, 'privateAssetsDir'>,
  bytes: Buffer,
  contentTypeHeader: string | null,
  originalName: string,
): Promise<StagedAssetFiles> {
  const stagingDir = assetStagingDir(paths);
  ensurePrivateDir(paths.privateAssetsDir);
  ensurePrivateDir(stagingDir);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const rawMime = (contentTypeHeader ?? 'application/octet-stream').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const mime = await detectImageMime(bytes, rawMime, originalName);
  const ext = resolveExtension(mime, originalName);
  const fileName = `${sha256}${ext}`;
  const stagingPath = path.join(stagingDir, `${randomUUID()}.tmp`);
  writeFileAtomic(stagingPath, bytes, 0o600);
  return { sha256, ext, mime: mime || 'application/octet-stream', sizeBytes: bytes.byteLength, fileName, stagingPath };
}

const removeStagingQuietly = (stagingPath: string): void => {
  try {
    fs.rmSync(stagingPath, { force: true });
  } catch {
    void 0;
  }
};

const copyAtomicIfMissing = (src: string, targetPath: string): void => {
  if (fs.existsSync(targetPath)) return;
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    fs.copyFileSync(src, tmpPath);
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    removeStagingQuietly(tmpPath);
    throw error;
  }
};

export function commitStagedBlob(
  staged: StagedAssetFiles,
  zone: 'public' | 'private',
  paths: Pick<ProfilePaths, 'publicAssetsDir' | 'privateAssetsDir'>,
): void {
  const targetDir = zone === 'public' ? paths.publicAssetsDir : paths.privateAssetsDir;
  if (zone === 'private') ensurePrivateDir(targetDir);
  else fs.mkdirSync(targetDir, { recursive: true });
  const targetPath = path.join(targetDir, staged.fileName);
  try {
    if (!fs.existsSync(targetPath)) fs.renameSync(staged.stagingPath, targetPath);
    else fs.rmSync(staged.stagingPath, { force: true });
  } catch {
    copyAtomicIfMissing(staged.stagingPath, targetPath);
    removeStagingQuietly(staged.stagingPath);
  }
  if (zone === 'private') ensurePrivateFileMode(targetPath);
}

const streamReaderToFile = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  fd: number,
  maxBytes: number,
): Promise<{ sha256: string; sizeBytes: number }> => {
  const hash = createHash('sha256');
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => void 0);
      throw new Error(`Asset exceeds limit of ${maxBytes} bytes`);
    }
    hash.update(value);
    let written = 0;
    while (written < value.byteLength) {
      written += fs.writeSync(fd, value, written, value.byteLength - written);
    }
  }
  return { sha256: hash.digest('hex'), sizeBytes: total };
};

const streamBodyToStagingFile = async (
  response: Response,
  stagingPath: string,
  maxBytes: number,
): Promise<{ sha256: string; sizeBytes: number }> => {
  const lengthHeader = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
    await response.body?.cancel().catch(() => void 0);
    throw new Error(`Asset exceeds limit of ${maxBytes} bytes`);
  }
  const fd = fs.openSync(stagingPath, 'w', 0o600);
  let closed = false;
  try {
    if (!response.body) {
      const sha256 = createHash('sha256').digest('hex');
      return { sha256, sizeBytes: 0 };
    }
    const reader = response.body.getReader();
    try {
      return await streamReaderToFile(reader, fd, maxBytes);
    } finally {
      reader.releaseLock();
    }
  } catch (error) {
    fs.closeSync(fd);
    closed = true;
    removeStagingQuietly(stagingPath);
    throw error;
  } finally {
    if (!closed) fs.closeSync(fd);
  }
};

export interface DownloadAssetInput {
  url: string;
  headers: Record<string, string>;
  originalName: string;
  maxBytes: number;
  timeoutMs: number;
  applyTimeout?: boolean;
  signal?: AbortSignal;
  fetchImpl: typeof fetch;
}

const buildAssetRequestHeaders = (headers: Record<string, string>): Record<string, string> =>
  Object.keys(headers).some((key) => key.toLowerCase() === 'user-agent')
    ? headers
    : { 'User-Agent': BROWSER_USER_AGENT, ...headers };

const assertValidAssetResponse = async (response: Response): Promise<string | null> => {
  if (!response.ok) {
    await response.body?.cancel().catch(() => void 0);
    throw new Error(`Asset download returned HTTP ${response.status}`);
  }
  const contentType = response.headers.get('content-type');
  const rawMime = (contentType ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (rawMime === 'text/html' || rawMime === 'application/xhtml+xml') {
    await response.body?.cancel().catch(() => void 0);
    throw new Error('Asset download returned HTML instead of a file');
  }
  return contentType;
};

export async function downloadAndStageAsset(
  paths: Pick<ProfilePaths, 'privateAssetsDir'>,
  input: DownloadAssetInput,
): Promise<StagedAssetFiles> {
  const signal =
    input.applyTimeout === false
      ? input.signal
      : input.signal
        ? AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs)])
        : AbortSignal.timeout(input.timeoutMs);
  const response = await input.fetchImpl(input.url, {
    headers: buildAssetRequestHeaders(input.headers),
    redirect: 'follow',
    signal,
  });
  const contentType = await assertValidAssetResponse(response);
  const stagingDir = assetStagingDir(paths);
  ensurePrivateDir(paths.privateAssetsDir);
  ensurePrivateDir(stagingDir);
  const stagingPath = path.join(stagingDir, `${randomUUID()}.tmp`);
  const { sha256, sizeBytes } = await streamBodyToStagingFile(response, stagingPath, input.maxBytes);
  try {
    const rawMime = (contentType ?? 'application/octet-stream').split(';', 1)[0]?.trim().toLowerCase() ?? '';
    const mime = await detectImageMimeFromStagedFile(stagingPath, sizeBytes, rawMime, input.originalName);
    const ext = resolveExtension(mime, input.originalName);
    return {
      sha256,
      ext,
      mime: mime || 'application/octet-stream',
      sizeBytes,
      fileName: `${sha256}${ext}`,
      stagingPath,
    };
  } catch (error) {
    removeStagingQuietly(stagingPath);
    throw error;
  }
}
