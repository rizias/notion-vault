import type { ResolvedConfig } from '../config/loader.js';
import { OfficialApiDriver } from '../drivers/official/driver.js';
import { SessionDriver } from '../drivers/session/driver.js';
import type { NotionDriver } from '../drivers/types.js';
import type { VaultStore } from '../storage/vaultStore.js';

export function resolveServerNameForPage(vault: VaultStore, pageId: string): string | undefined {
  const scopes = vault.listScopes();
  const visited = new Set<string>();
  let currentId: string | null = pageId;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const page = vault.getPage(currentId);
    if (page?.scopeId) {
      const fromScope = scopes.find((scope) => scope.id === page.scopeId)?.serverName;
      if (fromScope) return fromScope;
    }
    const byRoot = scopes.find((scope) => scope.rootPageId === currentId)?.serverName;
    if (byRoot) return byRoot;
    currentId = page?.parentId ?? null;
  }
  return undefined;
}

export function createDriverForServer(config: ResolvedConfig, serverName?: string): NotionDriver {
  const chosenName = serverName ?? config.defaultServer;
  if (!chosenName) throw new Error('No Notion server configured. Run "nvault auth set <server> ..." first.');
  const server = config.servers.find((item) => item.name === chosenName);
  if (!server) throw new Error(`Configured server "${chosenName}" not found in profile.`);
  const creds = config.rawCredentials[chosenName] ?? {};
  if (server.kind === 'official-api') {
    if (!creds.apiToken) throw new Error(`Missing apiToken for server "${chosenName}".`);
    return new OfficialApiDriver({
      apiToken: creds.apiToken,
      origin: server.origin.value,
      rateLimitMs: server.rateLimitMs.value,
      timeoutMs: config.limits.requestTimeoutMs.value,
    });
  }
  if (!creds.tokenV2 && !creds.cookie) throw new Error(`Missing tokenV2 or cookie for session server "${chosenName}".`);
  return new SessionDriver({
    origin: server.origin.value,
    tokenV2: creds.tokenV2,
    cookie: creds.cookie,
    rateLimitMs: server.rateLimitMs.value,
    timeoutMs: config.limits.requestTimeoutMs.value,
  });
}
