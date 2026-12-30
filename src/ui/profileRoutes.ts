import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { z } from 'zod';
import {
  ConfigError,
  initProfileFiles,
  listProfiles,
  loadConfig,
  ProfileSyncBusyError,
  updateProfileLanguage,
} from '../config/loader.js';
import { PROFILE_NAME_RE } from '../config/schema.js';
import { VaultStore } from '../storage/vaultStore.js';
import { sendApiError } from './apiErrors.js';
import { readBody, type RouteContext, sendJson } from './httpUtils.js';

const readProfileSummary = (name: string, ctx: RouteContext) => {
  try {
    const cfg = loadConfig({ profile: name }, process.cwd(), { ignoreUndecryptableDpapi: true });
    const configured = cfg.servers.some(
      (s) => s.credentials.tokenV2.set || s.credentials.cookie.set || s.credentials.apiToken.set,
    );
    const loadedVault = ctx.getLoadedVault(name);
    if (loadedVault) {
      return { configured, pageCount: loadedVault.listPageSummaries(false).length };
    }
    if (!fs.existsSync(cfg.paths.vaultDbFile)) return { configured, pageCount: 0 };
    const tempVault = new VaultStore(cfg.paths.vaultDbFile);
    try {
      return { configured, pageCount: tempVault.listPageSummaries(false).length };
    } finally {
      tempVault.close();
    }
  } catch {
    return { configured: false, pageCount: 0 };
  }
};

const handleListProfiles = (ctx: RouteContext, res: http.ServerResponse): void => {
  const active = ctx.config.profileName;
  const activeLower = active.toLowerCase();
  const profiles = listProfiles().map((item) => ({
    ...item,
    active: item.name.toLowerCase() === activeLower,
    syncing: ctx.isProfileSyncing(item.name),
    ...readProfileSummary(item.name, ctx),
  }));
  sendJson(res, 200, { active, profiles });
};

const ProfileNameBodySchema = z.object({
  name: z.string().catch(''),
  description: z.string().optional().catch(undefined),
});

const resolveCanonicalProfile = (rawName: string): string | null => {
  if (!rawName || !PROFILE_NAME_RE.test(rawName)) return null;
  const profiles = listProfiles();
  const exact = profiles.find((p) => p.name === rawName);
  if (exact) return exact.name;
  const lower = rawName.toLowerCase();
  return profiles.find((p) => p.name.toLowerCase() === lower)?.name ?? null;
};

const handleCreateProfile = async (
  ctx: RouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  const { name, description } = ProfileNameBodySchema.parse(await readBody(req));
  const rawName = name.trim().toLowerCase();
  if (!PROFILE_NAME_RE.test(rawName)) {
    sendApiError(ctx, res, 400, 'invalid_profile_name');
    return;
  }
  const existingCanonical = resolveCanonicalProfile(rawName);
  const existingFile = path.join(ctx.config.paths.stateDir, 'profiles', existingCanonical ?? rawName, 'profile.json');
  if (existingCanonical || fs.existsSync(existingFile)) {
    sendApiError(ctx, res, 409, 'profile_exists', { name: existingCanonical ?? rawName });
    return;
  }
  const currentLang = ctx.getLanguage();
  initProfileFiles(rawName, description !== undefined ? { description } : undefined);
  updateProfileLanguage(loadConfig({ profile: rawName }, process.cwd(), { loadCredentials: false }), currentLang);
  await ctx.switchProfile(rawName);
  ctx.setLanguage(currentLang);
  sendJson(res, 201, { ok: true, profile: rawName });
};

const handleSwitchProfile = async (
  ctx: RouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  const { name } = ProfileNameBodySchema.parse(await readBody(req));
  const rawName = name.trim();
  const canonical = resolveCanonicalProfile(rawName);
  const targetFile = canonical ? path.join(ctx.config.paths.stateDir, 'profiles', canonical, 'profile.json') : '';
  if (!canonical || !fs.existsSync(targetFile)) {
    sendApiError(ctx, res, 404, 'profile_not_found', { name: rawName });
    return;
  }
  await ctx.switchProfile(canonical);
  sendJson(res, 200, { ok: true, profile: canonical });
};

const RenameProfileBodySchema = z.object({
  oldName: z.string().catch(''),
  newName: z.string().catch(''),
  description: z.string().optional().catch(undefined),
});

const sendProfileConfigError = (
  ctx: RouteContext,
  res: http.ServerResponse,
  error: ConfigError,
  names: { oldName: string; newName: string },
): void => {
  if (error.code === 'invalid_profile_name') sendApiError(ctx, res, 400, 'invalid_profile_name');
  else if (error.code === 'profile_not_found') {
    sendApiError(ctx, res, 404, 'profile_not_found', { name: names.oldName });
  } else if (error.code === 'profile_exists') sendApiError(ctx, res, 409, 'profile_exists', { name: names.newName });
  else if (error.code === 'profile_in_use') sendApiError(ctx, res, 409, 'profile_in_use', { name: names.oldName });
  else sendJson(res, 400, { error: error.message, code: 'invalid_profile_name' });
};

const ensureActiveImplicitProfileInitialized = (ctx: RouteContext, targetName: string): void => {
  if (ctx.config.explicitConfigFile) return;
  if (targetName.toLowerCase() !== ctx.config.profileName.toLowerCase()) return;
  if (!fs.existsSync(ctx.config.paths.profileFile)) {
    initProfileFiles(ctx.config.profileName);
    ctx.reloadConfig();
  }
};

const handleRenameProfile = async (
  ctx: RouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  const parsed = RenameProfileBodySchema.parse(await readBody(req));
  const oldName = parsed.oldName.trim();
  const newName = parsed.newName.trim();
  if (!PROFILE_NAME_RE.test(oldName) || !PROFILE_NAME_RE.test(newName)) {
    sendApiError(ctx, res, 400, 'invalid_profile_name');
    return;
  }
  ensureActiveImplicitProfileInitialized(ctx, oldName);
  try {
    const result = await ctx.renameProfile(oldName, newName, parsed.description);
    sendJson(res, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof ProfileSyncBusyError) {
      sendApiError(ctx, res, 409, 'profile_sync_busy', { name: error.profileName });
      return;
    }
    if (error instanceof ConfigError) {
      sendProfileConfigError(ctx, res, error, { oldName, newName });
      return;
    }
    throw error;
  }
};

const DescriptionBodySchema = z.object({
  name: z.string().catch(''),
  description: z.string().catch(''),
});

const handleUpdateDescription = async (
  ctx: RouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  nameFromPath?: string,
): Promise<void> => {
  const body = DescriptionBodySchema.parse(await readBody(req));
  const target = (nameFromPath ?? body.name).trim();
  if (!PROFILE_NAME_RE.test(target)) {
    sendApiError(ctx, res, 400, 'invalid_profile_name');
    return;
  }
  ensureActiveImplicitProfileInitialized(ctx, target);
  try {
    const result = ctx.updateProfileDescription(target, body.description);
    sendJson(res, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof ConfigError) {
      sendProfileConfigError(ctx, res, error, { oldName: target, newName: target });
      return;
    }
    throw error;
  }
};

export async function handleProfileRoutes(
  ctx: RouteContext,
  method: string,
  url: URL,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<boolean> {
  if (method === 'GET' && url.pathname === '/api/profiles') {
    handleListProfiles(ctx, res);
    return true;
  }
  if (method === 'POST' && url.pathname === '/api/profiles') {
    await handleCreateProfile(ctx, req, res);
    return true;
  }
  if (method === 'POST' && url.pathname === '/api/profiles/switch') {
    await handleSwitchProfile(ctx, req, res);
    return true;
  }
  if (method === 'POST' && url.pathname === '/api/profiles/rename') {
    await handleRenameProfile(ctx, req, res);
    return true;
  }
  if (method === 'POST' && url.pathname === '/api/profiles/description') {
    await handleUpdateDescription(ctx, req, res);
    return true;
  }
  if (method === 'PATCH' && url.pathname.startsWith('/api/profiles/')) {
    const rawSeg = decodeURIComponent(url.pathname.slice('/api/profiles/'.length));
    await handleUpdateDescription(ctx, req, res, rawSeg);
    return true;
  }
  return false;
}
