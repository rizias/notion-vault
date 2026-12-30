import { getMessages } from '../i18n/index.js';
import type { ResolvedConfig } from './loader.js';

export function formatConfigHuman(config: ResolvedConfig): string {
  const m = getMessages(config.language.value);
  const flag = (exists: boolean): string => (exists ? m.configSet : m.configUnset);
  const cred = (item: { set: boolean; source: string }): string => `${flag(item.set)}(${item.source})`;
  const lines = [
    `${m.configHeaderProfile}: ${config.profileName} (${m.configHeaderSource}: ${config.profileSource})`,
    `${m.configHeaderGlobal}: ${config.paths.globalConfigFile} (${flag(config.globalConfigExists)})`,
    `${m.configHeaderProfileFile}: ${config.paths.profileFile} (${flag(config.profileFileExists)})`,
    `${m.configHeaderCredentials}: ${config.paths.credentialsFile} (${flag(config.credentialsFileExists)})`,
    `language: ${config.language.value} (${config.language.source})`,
    `ui.host: ${config.ui.host.value} (${config.ui.host.source})`,
    `ui.port: ${config.ui.port.value} (${config.ui.port.source})`,
  ];
  if (config.bindings.length > 0) {
    lines.push(`bindings: ${config.bindings.join(', ')}`);
  }
  for (const server of config.servers) {
    const creds =
      server.kind === 'session'
        ? `tokenV2=${cred(server.credentials.tokenV2)}, cookie=${cred(server.credentials.cookie)}`
        : `apiToken=${cred(server.credentials.apiToken)}`;
    lines.push(
      `server.${server.name}: kind=${server.kind}, origin=${server.origin.value}(${server.origin.source}), ${creds}`,
    );
  }
  return lines.join('\n');
}

export function formatConfigJson(config: ResolvedConfig): Record<string, unknown> {
  return {
    profile: config.profileName,
    profileSource: config.profileSource,
    description: config.description,
    bindings: config.bindings,
    paths: {
      globalConfig: config.paths.globalConfigFile,
      globalConfigExists: config.globalConfigExists,
      profileFile: config.paths.profileFile,
      profileFileExists: config.profileFileExists,
      credentialsFile: config.paths.credentialsFile,
      credentialsFileExists: config.credentialsFileExists,
      vaultDbFile: config.paths.vaultDbFile,
    },
    language: config.language,
    ui: config.ui,
    limits: config.limits,
    defaultServer: config.defaultServer ?? null,
    servers: config.servers,
  };
}
