import type http from 'node:http';
import { z } from 'zod';
import { initProfileFiles, saveServerAuth } from '../config/loader.js';
import { OfficialApiDriver } from '../drivers/official/driver.js';
import { normalizeTokenV2 } from '../drivers/session/client.js';
import { SessionDriver } from '../drivers/session/driver.js';
import type { NotionDriver } from '../drivers/types.js';
import { normalizeNotionId } from '../storage/links.js';
import { createDriverForServer } from '../sync/engine.js';
import { readBody, type RouteContext, sendJson } from './httpUtils.js';

const pickDriver = (ctx: RouteContext, serverName?: string) =>
  ctx.driverOverride ?? createDriverForServer(ctx.config, serverName);

const buildCandidateDriver = (
  ctx: RouteContext,
  kind: 'session' | 'official-api',
  origin: string,
  creds: { tokenV2?: string; cookie?: string; apiToken?: string },
): NotionDriver => {
  if (ctx.driverOverride) return ctx.driverOverride;
  if (kind === 'official-api') {
    return new OfficialApiDriver({
      apiToken: creds.apiToken ?? '',
      origin,
      rateLimitMs: 350,
      timeoutMs: ctx.config.limits.requestTimeoutMs.value,
    });
  }
  return new SessionDriver({
    origin,
    tokenV2: creds.tokenV2,
    cookie: creds.cookie,
    rateLimitMs: 350,
    timeoutMs: ctx.config.limits.requestTimeoutMs.value,
  });
};

const OptionalTrimmedStringSchema = z
  .string()
  .transform((v) => v.trim())
  .transform((v) => (v !== '' ? v : undefined))
  .catch(undefined);

const HttpOriginSchema = z
  .string()
  .transform((v) => v.trim())
  .refine((v) => /^https?:\/\//i.test(v))
  .catch('https://www.notion.so');

const SaveAuthBodySchema = z.object({
  server: OptionalTrimmedStringSchema.optional(),
  kind: z.enum(['session', 'official-api']).catch('session'),
  origin: HttpOriginSchema.optional(),
  tokenV2: z.string().catch(''),
  cookie: OptionalTrimmedStringSchema.optional(),
  apiToken: OptionalTrimmedStringSchema.optional(),
});

const parseSaveAuthBody = (body: Record<string, unknown>) => {
  const parsed = SaveAuthBodySchema.parse(body);
  const rawToken = normalizeTokenV2(parsed.tokenV2);
  return {
    serverName: parsed.server ?? 'main',
    kind: parsed.kind,
    origin: parsed.origin ?? 'https://www.notion.so',
    creds: {
      tokenV2: rawToken !== '' ? rawToken : undefined,
      cookie: parsed.cookie,
      apiToken: parsed.apiToken,
    },
  };
};

const handleSaveAndVerifyAuth = async (
  ctx: RouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  const { serverName, kind, origin, creds } = parseSaveAuthBody(await readBody(req));
  let check: { ok: boolean; userName?: string; workspaceId?: string; error?: string };
  try {
    check = await buildCandidateDriver(ctx, kind, origin, creds).verifyAuth();
  } catch (error) {
    check = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!check.ok) {
    sendJson(res, 200, { ok: false, server: serverName, kind, verified: false, error: check.error });
    return;
  }
  if (!ctx.config.explicitConfigFile) initProfileFiles(ctx.config.profileName);
  saveServerAuth(ctx.config, { serverName, kind, creds, origin });
  ctx.reloadConfig();
  sendJson(res, 200, {
    ok: true,
    server: serverName,
    kind,
    verified: true,
    userName: check.userName,
    workspaceId: check.workspaceId,
  });
};

const BatchScopeItemSchema = z.object({
  id: z.string().catch(''),
  label: OptionalTrimmedStringSchema.optional(),
  dbDepth: z.enum(['all', 'smart', 'table_only', 'recent_days']).catch('all'),
  dbDays: z.number().positive().catch(30),
});

const BatchScopeBodySchema = z.object({
  server: OptionalTrimmedStringSchema.optional(),
  items: z.array(z.unknown()).catch([]),
});

const handleBatchScopes = async (
  ctx: RouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  const { server, items } = BatchScopeBodySchema.parse(await readBody(req));
  const targetServer = server ?? ctx.config.defaultServer ?? 'main';
  const existingRoots = new Set(ctx.vault.listScopes().map((s) => s.rootPageId));
  let added = 0;
  for (const raw of items) {
    const parsed = BatchScopeItemSchema.safeParse(raw);
    if (!parsed.success) continue;
    const item = parsed.data;
    const rootPageId = normalizeNotionId(item.id);
    if (!rootPageId || existingRoots.has(rootPageId)) continue;
    ctx.vault.upsertScope({
      id: Math.random().toString(16).slice(2, 10),
      serverName: targetServer,
      rootPageId,
      label: item.label ?? rootPageId,
      dbDepth: item.dbDepth,
      dbDays: Math.floor(item.dbDays),
      createdAt: new Date().toISOString(),
    });
    existingRoots.add(rootPageId);
    added += 1;
  }
  sendJson(res, 201, { ok: true, added, scopes: ctx.vault.listScopes() });
};

const BrowserLoginBodySchema = z.object({
  server: OptionalTrimmedStringSchema.optional(),
  origin: HttpOriginSchema.optional(),
});

const VerifyAuthBodySchema = z.object({
  server: OptionalTrimmedStringSchema.optional(),
});

const handleBrowserLoginRoute = async (
  ctx: RouteContext,
  method: string,
  pathname: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<boolean> => {
  if (method === 'GET' && pathname === '/api/auth/browser-login/status') {
    sendJson(res, 200, ctx.browserLogin.getSnapshot());
    return true;
  }
  if (method === 'POST' && pathname === '/api/auth/browser-login/cancel') {
    await ctx.browserLogin.cancel();
    sendJson(res, 200, { status: 'idle' });
    return true;
  }
  if (method === 'POST' && pathname === '/api/auth/browser-login') {
    const body = BrowserLoginBodySchema.parse(await readBody(req));
    const snapshot = ctx.browserLogin.start({
      getConfig: () => ctx.config,
      reloadConfig: () => ctx.reloadConfig(),
      getLanguage: () => ctx.getLanguage(),
      serverName: body.server ?? 'main',
      origin: body.origin ?? 'https://www.notion.so',
    });
    sendJson(res, 202, snapshot);
    return true;
  }
  return false;
};

const handleVerifyAuth = async (
  ctx: RouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  const { server } = VerifyAuthBodySchema.parse(await readBody(req));
  try {
    sendJson(res, 200, await pickDriver(ctx, server).verifyAuth());
  } catch (error) {
    sendJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
};

const handleDiscoverScopes = async (ctx: RouteContext, url: URL, res: http.ServerResponse): Promise<void> => {
  const serverName = url.searchParams.get('server')?.trim() || undefined;
  try {
    sendJson(res, 200, { roots: await pickDriver(ctx, serverName).listRootScopes() });
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error), roots: [] });
  }
};

export async function handleAuthRoutes(
  ctx: RouteContext,
  method: string,
  url: URL,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<boolean> {
  if (method === 'POST' && url.pathname === '/api/auth') {
    await handleSaveAndVerifyAuth(ctx, req, res);
    return true;
  }
  if (method === 'POST' && url.pathname === '/api/auth/verify') {
    await handleVerifyAuth(ctx, req, res);
    return true;
  }
  if (await handleBrowserLoginRoute(ctx, method, url.pathname, req, res)) return true;
  if (method === 'GET' && url.pathname === '/api/scopes/discover') {
    await handleDiscoverScopes(ctx, url, res);
    return true;
  }
  if (method === 'POST' && url.pathname === '/api/scopes/batch') {
    await handleBatchScopes(ctx, req, res);
    return true;
  }
  return false;
}
