import type { RemoteAssetRef, SignedAssetDownload } from '../types.js';
import { extractFileTokenCookie, SessionApiError, type SessionClient } from './client.js';
import { SignedUrlsResponseSchema } from './schemas.js';

export interface ResolveAssetOpts {
  workspaceId?: string;
  signal?: AbortSignal;
  origin?: string;
}

export const extractAttachmentFilename = (source: string): string => {
  const raw =
    /^attachment:[^:]+:(.+)$/s.exec(source)?.[1] ??
    (() => {
      try {
        return new URL(source).pathname.split('/').at(-1) ?? '';
      } catch {
        return '';
      }
    })();
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return raw.trim();
  }
};

const TRUSTED_NOTION_FILE_HOSTS = new Set(['file.notion.so', 'file.notion.com', 'secure.notion-static.com']);
const PROD_S3_HOST_RE = /^prod-files-secure\.s3([.-][a-z0-9-]+)?\.amazonaws\.com$/i;
const US_WEST_S3_HOST_RE = /^s3[.-]us-west-2\.amazonaws\.com$/i;

export const isTrustedNotionFileHost = (url: string, origin?: string): boolean => {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (TRUSTED_NOTION_FILE_HOSTS.has(host) || PROD_S3_HOST_RE.test(host)) return true;
    if (US_WEST_S3_HOST_RE.test(host) && parsed.pathname.startsWith('/secure.notion-static.com/')) return true;
    const allowedOriginHost = origin ? new URL(origin).hostname.toLowerCase() : 'www.notion.so';
    return (host === allowedOriginHost || host === 'www.notion.so') && parsed.pathname.startsWith('/signed/');
  } catch {
    return false;
  }
};

export const needsNotionSigning = (url: string, origin?: string): boolean =>
  url.startsWith('attachment:') || isTrustedNotionFileHost(url, origin);

export const normalizeCoverUrl = (raw: unknown, origin: string): string | null => {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith('attachment:') || /^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/')) {
    try {
      return new URL(trimmed, origin).href;
    } catch {
      return null;
    }
  }
  return null;
};

const signBatch = async (
  client: SessionClient,
  batch: readonly RemoteAssetRef[],
  opts: ResolveAssetOpts,
): Promise<{ urls: string[]; fileToken: string | null }> => {
  const response = await client.postSchema(
    'getSignedFileUrls',
    {
      urls: batch.map((asset) => ({ url: asset.sourceUrl, permissionRecord: { table: 'block', id: asset.blockId } })),
    },
    SignedUrlsResponseSchema,
    { workspaceId: opts.workspaceId, signal: opts.signal },
  );
  return {
    urls: Array.isArray(response.data.signedUrls) ? response.data.signedUrls : [],
    fileToken: extractFileTokenCookie(response.setCookies),
  };
};

const buildDownloadEntry = (url: string, fileToken: string | null, origin?: string): SignedAssetDownload => ({
  url,
  headers: fileToken && isTrustedNotionFileHost(url, origin) ? { Cookie: `file_token=${fileToken}` } : {},
});

const resolveSingleAsset = async (
  client: SessionClient,
  asset: RemoteAssetRef,
  getToken: (fromSign: string | null) => Promise<string | null>,
  opts: ResolveAssetOpts,
): Promise<SignedAssetDownload | undefined> => {
  try {
    const signed = await signBatch(client, [asset], opts);
    const url = signed.urls[0];
    if (!url) return undefined;
    return buildDownloadEntry(url, await getToken(signed.fileToken), opts.origin);
  } catch {
    return undefined;
  }
};

const resolveBatchFallback = async (
  client: SessionClient,
  batch: readonly RemoteAssetRef[],
  getToken: (fromSign: string | null) => Promise<string | null>,
  opts: ResolveAssetOpts & { result: Map<string, SignedAssetDownload> },
): Promise<void> => {
  for (const asset of batch) {
    const single = await resolveSingleAsset(client, asset, getToken, opts);
    if (single) opts.result.set(asset.id, single);
  }
};

const resolveBatch = async (
  client: SessionClient,
  batch: readonly RemoteAssetRef[],
  getToken: (fromSign: string | null) => Promise<string | null>,
  opts: ResolveAssetOpts & { result: Map<string, SignedAssetDownload> },
): Promise<void> => {
  try {
    const signed = await signBatch(client, batch, opts);
    const token = await getToken(signed.fileToken);
    batch.forEach((asset, index) => {
      const url = signed.urls[index];
      if (typeof url === 'string' && url !== '') opts.result.set(asset.id, buildDownloadEntry(url, token, opts.origin));
    });
  } catch (error) {
    if (!(error instanceof SessionApiError && error.status === 400)) throw error;
    await resolveBatchFallback(client, batch, getToken, opts);
  }
};

export async function resolveSessionAssetDownloads(
  client: SessionClient,
  assets: readonly RemoteAssetRef[],
  getToken: (fromSign: string | null) => Promise<string | null>,
  opts: ResolveAssetOpts = {},
): Promise<Map<string, SignedAssetDownload>> {
  const result = new Map<string, SignedAssetDownload>();
  const toSign: RemoteAssetRef[] = [];
  for (const asset of assets) {
    if (needsNotionSigning(asset.sourceUrl, opts.origin)) toSign.push(asset);
    else if (/^https?:\/\//i.test(asset.sourceUrl)) result.set(asset.id, { url: asset.sourceUrl, headers: {} });
  }
  for (let start = 0; start < toSign.length; start += 50) {
    await resolveBatch(client, toSign.slice(start, start + 50), getToken, { ...opts, result });
  }
  return result;
}
