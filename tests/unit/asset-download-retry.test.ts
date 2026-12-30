import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { downloadAndCachePageMedia } from '../../src/assets/pageMedia.js';
import type { ResolvedServer } from '../../src/config/loader.js';
import { parseRetryAfterMs, RateLimiter } from '../../src/drivers/rateLimiter.js';
import type { NotionDriver, RemoteAssetRef } from '../../src/drivers/types.js';
import { retryPendingAssets } from '../../src/sync/assetRetry.js';
import { syncPendingAssets } from '../../src/sync/assetSync.js';
import { createControlledFetch, getSharedDownloadLimiter, sanitizeDiagnosticError } from '../../src/sync/download.js';
import { SyncProgressTracker } from '../../src/sync/progress.js';
import { querySyncMap } from '../../src/ui/syncOverview.js';
import { makeSeedPage, makeTempHome, openTestVault, TINY_PNG_BASE64 } from '../helpers/seedFixtures.js';

const mkStubDriver = (signFn: NotionDriver['resolveAssetDownloads']): NotionDriver => ({
  kind: 'session',
  origin: 'https://www.notion.so',
  verifyAuth: async () => ({ ok: true }),
  listRootScopes: async () => [],
  checkVersions: async () => new Map(),
  fetchPage: async () => {
    throw new Error('unused');
  },
  fetchDatabase: async () => {
    throw new Error('unused');
  },
  resolveAssetDownloads: signFn,
});

const makeAssetRefs = (count: number): RemoteAssetRef[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `a-${i}`,
    blockId: `b-${i}`,
    sourceUrl: `https://files.example.test/${i}.bin`,
    originalName: `file-${i}.bin`,
    kind: 'file',
  }));

describe('rate-limited asset and media downloads', () => {
  it('shares cooldowns only for the same resolved server at the same rate', () => {
    makeTempHome();
    const { config } = openTestVault();
    const server = (name: string): ResolvedServer => ({
      name,
      kind: 'session',
      origin: { value: 'https://example.test', source: 'default' },
      rateLimitMs: { value: 350, source: 'default' },
      credentials: {
        tokenV2: { set: false, source: 'default' },
        cookie: { set: false, source: 'default' },
        apiToken: { set: false, source: 'default' },
      },
    });
    const cfg = { ...config, defaultServer: 'second', servers: [server('first'), server('second')] };
    const first = getSharedDownloadLimiter(cfg, 'first');
    expect(getSharedDownloadLimiter(cfg, 'second')).not.toBe(first);
    expect(getSharedDownloadLimiter(cfg)).toBe(getSharedDownloadLimiter(cfg, 'second'));
    expect(getSharedDownloadLimiter(cfg, 'unknown')).toBe(first);
  });

  it.each([
    [
      'HTTP 404',
      mkStubDriver(async (refs) => new Map(refs.map((ref) => [ref.id, { url: ref.sourceUrl, headers: {} }]))),
    ],
    ['Missing URL', mkStubDriver(async () => new Map())],
    [
      'Sync failed',
      mkStubDriver(async () => {
        throw new Error('Signing failed');
      }),
    ],
  ] satisfies [string, NotionDriver][])('counts a stored retry error once for %s', async (lastError, driver) => {
    makeTempHome();
    const { config, vault } = openTestVault();
    const progress = new SyncProgressTracker();
    vault.upsertPage(makeSeedPage({ id: 'root', title: 'Root' }));
    vault.seedPendingAsset({
      id: 'file',
      blockId: 'block',
      pageId: 'root',
      originalName: 'file.bin',
      sourceUrl: 'https://files.example.test/file.bin',
      isSecret: false,
      secretOverride: null,
      autoSecretReason: null,
      updatedAt: new Date().toISOString(),
    });
    const fetchImpl = async () => new Response('missing', { status: 404 });
    const result = await retryPendingAssets(vault, config, driver, { progress, fetchImpl });
    expect(result).toEqual({ attempted: 1, saved: 0, errors: 1 });
    expect(progress.getIssues()).toMatchObject([{ source: 'asset', assetId: 'file', storedOutcome: true }]);
    expect(progress.getSnapshot().errors).toBe(1);
    const map = querySyncMap({ vault, config, progress }, new URLSearchParams('tab=errors'));
    expect(map.tabCounts.errors).toBe(1);
    expect(map.result).toMatchObject({ total: 1, items: [{ kind: 'asset', id: 'file', lastError }] });
  });

  it('parses Retry-After beyond 60s and retries 429/502/503/504 with shared cooldown', async () => {
    expect(parseRetryAfterMs('90', 500)).toBe(90_000);
    const extended: number[] = [];
    const waited: number[] = [];
    const sleeps: number[] = [];
    let fakeNow = Date.parse('2026-12-30T10:00:00.000Z');
    const spyNow = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    onTestFinished(() => spyNow.mockRestore());
    const limiter = new RateLimiter(0, async (ms) => {
      waited.push(ms);
      fakeNow += ms;
    });
    const origExtend = limiter.extendCooldown.bind(limiter);
    limiter.extendCooldown = (ms: number) => {
      extended.push(ms);
      origExtend(ms);
    };
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('slow', { status: 429, headers: { 'retry-after': '12' } }))
      .mockResolvedValueOnce(new Response('bad gw', { status: 502 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }));
    const controlled = createControlledFetch({
      limiter,
      timeoutMs: 5000,
      maxAttempts: 4,
      baseBackoffMs: 10,
      fetchImpl: mockFetch,
      waitImpl: async (ms) => {
        sleeps.push(ms);
        fakeNow += ms;
      },
    });
    const res = await controlled('https://files.example.test/doc.txt');
    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(extended).toEqual([12_000]);
    expect(sleeps[0]).toBe(12_000);
    expect(waited).toEqual([]);
  });

  it('retries page cover/icon media downloads after HTTP 429 via controlled fetch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-media-retry-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const png = Buffer.from(TINY_PNG_BASE64, 'base64');
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('rate', { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(new Response(png, { status: 200, headers: { 'content-type': 'image/png' } }));
    const controlled = createControlledFetch({
      limiter: new RateLimiter(0, async () => undefined),
      timeoutMs: 5000,
      fetchImpl: mockFetch,
      waitImpl: async () => undefined,
    });
    const res = await downloadAndCachePageMedia({
      url: 'https://img.example.test/cover.png',
      headers: {},
      paths: { privateAssetsDir: dir },
      kind: 'covers',
      cacheKey: 'k-cover',
      maxBytes: 1024 * 1024,
      timeoutMs: 5000,
      fetchImpl: controlled,
    });
    expect(res.status).toBe(200);
    expect(res.path).toBeTruthy();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('filters saved assets before signing, signs in chunks of 50, and sanitizes errors', async () => {
    makeTempHome('nv-asset-chunk-');
    const { config, vault } = openTestVault();
    vault.upsertPage(makeSeedPage({ id: 'p-assets', title: 'Assets' }));
    const refs = makeAssetRefs(52);
    refs.forEach((ref) =>
      vault.seedPendingAsset({
        id: ref.id,
        pageId: 'p-assets',
        blockId: ref.blockId,
        sourceUrl: ref.sourceUrl,
        originalName: ref.originalName,
        isSecret: false,
        secretOverride: null,
        autoSecretReason: null,
        updatedAt: '2026-12-30T00:00:00.000Z',
      }),
    );
    const savedFile = path.join(config.paths.publicAssetsDir, `${'c'.repeat(64)}.txt`);
    fs.mkdirSync(config.paths.publicAssetsDir, { recursive: true });
    fs.writeFileSync(savedFile, 'ok');
    vault.db
      .prepare("UPDATE assets SET status='saved', storage_zone='public', sha256=?, file_name=? WHERE id='a-0'")
      .run('c'.repeat(64), `${'c'.repeat(64)}.txt`);
    const signChunks: number[] = [];
    const driver = mkStubDriver(async (batch) => {
      signChunks.push(batch.length);
      return new Map(batch.map((r) => [r.id, { url: r.sourceUrl, headers: {} }]));
    });
    const mockFetch = vi.fn<typeof fetch>(
      async () => new Response('hello', { status: 200, headers: { 'content-type': 'text/plain' } }),
    );
    await syncPendingAssets(driver, vault, config, {
      pendingRefs: refs,
      limiter: new RateLimiter(0),
      fetchImpl: mockFetch,
    });
    expect(signChunks).toEqual([50, 1]);
    expect(sanitizeDiagnosticError('Failed https://s3.example.test/p?X-Amz-Signature=SECRET token_v2=abc')).toBe(
      'Failed [URL] token_v2=[REDACTED]',
    );
    expect(sanitizeDiagnosticError('Cookie: session=abc; auth=xyz')).toBe('Cookie: [REDACTED]');
    expect(sanitizeDiagnosticError('token_v2="quoted secret val"')).toBe('token_v2=[REDACTED]');
    expect(sanitizeDiagnosticError('getaddrinfo ENOTFOUND internal.corp.example')).toBe('getaddrinfo ENOTFOUND [HOST]');
    expect(sanitizeDiagnosticError('HTTP 429 spec.pdf')).toBe('HTTP 429 spec.pdf');
    expect(sanitizeDiagnosticError('Failed https://s3.example.test/report(1).pdf?X-Amz-Signature=SECRET')).toBe(
      'Failed [URL]',
    );
    expect(sanitizeDiagnosticError('{"token_v2":"json-secret-val"}')).toBe('{token_v2=[REDACTED]}');
  });

  it('retries 503 and 504 up to 4 attempts and does not abort cooldown waits on attempt timeout', async () => {
    const mock5xx = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('gateway', { status: 504 }))
      .mockResolvedValueOnce(new Response('gateway', { status: 504 }))
      .mockResolvedValueOnce(new Response('gateway', { status: 504 }));
    const ctrl = createControlledFetch({
      limiter: new RateLimiter(0, async () => undefined),
      timeoutMs: 25,
      maxAttempts: 4,
      baseBackoffMs: 0,
      fetchImpl: mock5xx,
      waitImpl: async () => undefined,
    });
    const exhausted = await ctrl('https://files.example.test/retry.bin');
    expect(exhausted.status).toBe(504);
    expect(mock5xx).toHaveBeenCalledTimes(4);
    const mockCooldown = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('slow', { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const coolCtrl = createControlledFetch({
      limiter: new RateLimiter(0, async () => undefined),
      timeoutMs: 20,
      maxAttempts: 2,
      fetchImpl: mockCooldown,
      waitImpl: async () => undefined,
    });
    const recovered = await coolCtrl('https://files.example.test/cool.bin');
    expect(recovered.status).toBe(200);
    expect(mockCooldown).toHaveBeenCalledTimes(2);
  });

  it('re-signs once on HTTP 403 and recovers cleanly', async () => {
    makeTempHome('nv-asset-resign-');
    const { config, vault } = openTestVault();
    vault.upsertPage(makeSeedPage({ id: 'p-resign', title: 'Resign' }));
    const ref: RemoteAssetRef = {
      id: 'a-exp',
      blockId: 'b-exp',
      sourceUrl: 'https://files.example.test/secret.bin',
      originalName: 'doc.txt',
      kind: 'file',
    };
    vault.seedPendingAsset({
      id: ref.id,
      pageId: 'p-resign',
      blockId: ref.blockId,
      sourceUrl: ref.sourceUrl,
      originalName: ref.originalName,
      isSecret: false,
      secretOverride: null,
      autoSecretReason: null,
      updatedAt: '2026-12-30T00:00:00.000Z',
    });
    const signCalls: number[] = [];
    const driver = mkStubDriver(async (batch) => {
      signCalls.push(batch.length);
      return new Map(batch.map((r) => [r.id, { url: `${r.sourceUrl}?v=${signCalls.length}`, headers: {} }]));
    });
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('expired', { status: 403 }))
      .mockResolvedValueOnce(new Response('fresh-bytes', { status: 200, headers: { 'content-type': 'text/plain' } }));
    await syncPendingAssets(driver, vault, config, {
      pendingRefs: [ref],
      limiter: new RateLimiter(0),
      fetchImpl: mockFetch,
    });
    expect(signCalls).toEqual([1, 1]);
    expect(vault.getAsset('a-exp')?.status).toBe('saved');
  });

  it('serializes concurrent RateLimiter callers FIFO and aborts queued waiters immediately', async () => {
    let releaseFirst = () => {};
    const firstSleep = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const sleeps: number[] = [];
    const limiter = new RateLimiter(10, async (ms) => {
      sleeps.push(ms);
      await firstSleep;
    });
    const order: number[] = [];
    const ac = new AbortController();
    const p1 = limiter.wait().then(() => order.push(1));
    limiter.extendCooldown(20);
    const p2 = limiter.wait().then(() => order.push(2));
    const pAborted = limiter.wait(ac.signal);
    const p3 = limiter.wait().then(() => order.push(3));
    ac.abort(new Error('cancelled-waiter'));
    await expect(pAborted).rejects.toThrow('cancelled-waiter');
    releaseFirst();
    await Promise.all([p1, p2, p3]);
    expect(order).toEqual([1, 2, 3]);
    expect(sleeps.length).toBeGreaterThanOrEqual(1);
  });
});
