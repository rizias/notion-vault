import { z } from 'zod';
import { computeNamesakeNameSet } from '../secrets/personRedaction.js';
import type { UserRecord } from '../storage/vaultTypes.js';
import { sendApiError } from './apiErrors.js';
import { readBody, type RouteContext, sendJson } from './httpUtils.js';
import type { RouteRequest } from './routeRequest.js';
import { reconcileAssetsAfterSecretChange, syncSearchAfterSecretChange } from './secretPhraseRoutes.js';

const UserSecretBodySchema = z.object({ isSecret: z.boolean() });
const UserAliasesBodySchema = z.object({ aliases: z.array(z.string()) });

const serializeUser = (u: UserRecord, namesakes: ReadonlySet<string>) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  isSecret: u.isSecret,
  pseudonym: u.pseudonym ?? null,
  aliases: u.aliases ?? [],
  hasNamesake: namesakes.has(u.name.trim().toLowerCase()),
});

export async function handleUserRoutes(ctx: RouteContext, route: RouteRequest): Promise<boolean> {
  if (route.parts[1] !== 'users') return false;
  if (route.method === 'GET' && !route.parts[2]) {
    const all = ctx.vault.listUsers();
    const namesakes = computeNamesakeNameSet(all);
    sendJson(route.res, 200, { users: all.map((u) => serializeUser(u, namesakes)) });
    return true;
  }
  const userId = route.parts[2] ? decodeURIComponent(route.parts[2]) : '';
  if (route.method !== 'POST' || !userId) return false;
  if (route.parts[3] === 'aliases') {
    const parsed = UserAliasesBodySchema.safeParse(await readBody(route.req));
    if (!parsed.success) {
      sendApiError(ctx, route.res, 400, 'invalid_json');
      return true;
    }
    const existing = ctx.vault.getUser(userId);
    if (!existing) {
      sendApiError(ctx, route.res, 404, 'not_found');
      return true;
    }
    const aliases = ctx.vault.runInTransaction(() => {
      const prevAliases = existing.aliases ?? [];
      const next = ctx.vault.setUserAliases(userId, parsed.data.aliases);
      ctx.vault.appendPrivacyAudit({
        action: 'user_aliases',
        targetLabel: existing.name || existing.id,
        detail: next.join(', '),
        revertJson: JSON.stringify({ kind: 'user_aliases', userId, prevAliases }),
      });
      syncSearchAfterSecretChange(ctx, true, []);
      return next;
    });
    reconcileAssetsAfterSecretChange(ctx, true, []);
    sendJson(route.res, 200, { ok: true, aliases });
    return true;
  }
  if (route.parts[3] !== 'secret') return false;
  const parsed = UserSecretBodySchema.safeParse(await readBody(route.req));
  if (!parsed.success) {
    sendApiError(ctx, route.res, 400, 'invalid_json');
    return true;
  }
  const prev = ctx.vault.getUser(userId);
  const updated = ctx.vault.runInTransaction(() => {
    const next = ctx.vault.setUserSecret(userId, parsed.data.isSecret);
    if (next) {
      ctx.vault.appendPrivacyAudit({
        action: 'user_secret',
        targetLabel: next.name || next.id,
        detail: next.isSecret ? `hide (${next.pseudonym ?? 'PERSON'})` : 'show',
        revertJson: JSON.stringify({ kind: 'user_secret', userId, prevIsSecret: prev?.isSecret ?? false }),
      });
      syncSearchAfterSecretChange(ctx, true, []);
    }
    return next;
  });
  if (!updated) {
    sendApiError(ctx, route.res, 404, 'not_found');
    return true;
  }
  reconcileAssetsAfterSecretChange(ctx, true, []);
  const namesakes = computeNamesakeNameSet(ctx.vault.listUsers());
  sendJson(route.res, 200, { ok: true, user: serializeUser(updated, namesakes) });
  return true;
}
