import path from 'node:path';
import { execFileChildSync } from '../proc/nodeSpawn.js';

const DPAPI_PREFIX = 'dpapi:';

const systemRootDir = (): string => process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows';

const powerShellPath = (): string =>
  path.join(systemRootDir(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const powerShellEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^psmodulepath$/i.test(key))),
  PSModulePath: path.join(systemRootDir(), 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
});

export function isDpapiEncrypted(value: string): boolean {
  return value.startsWith(DPAPI_PREFIX);
}

export function protectSecret(plaintext: string): string {
  if (
    process.platform !== 'win32' ||
    process.env.NOTION_VAULT_DISABLE_DPAPI === '1' ||
    plaintext === '' ||
    isDpapiEncrypted(plaintext)
  ) {
    return plaintext;
  }
  const script =
    '$text=[Console]::In.ReadToEnd();' +
    '$s=ConvertTo-SecureString $text -AsPlainText -Force;' +
    '[Console]::Out.Write((ConvertFrom-SecureString $s))';
  const output = execFileChildSync(
    powerShellPath(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    {
      input: plaintext,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      env: powerShellEnv(),
    },
  );
  return `${DPAPI_PREFIX}${output.trim()}`;
}

export function unprotectSecret(stored: string): string {
  if (!isDpapiEncrypted(stored)) return stored;
  if (process.platform !== 'win32') {
    throw new Error('Cannot decrypt Windows DPAPI secret on a non-Windows platform.');
  }
  const payload = stored.slice(DPAPI_PREFIX.length);
  const script =
    '$raw=[Console]::In.ReadToEnd().Trim();' +
    '$s=ConvertTo-SecureString $raw;' +
    "[Console]::Out.Write([Net.NetworkCredential]::new('', $s).Password)";
  return execFileChildSync(
    powerShellPath(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    {
      input: payload,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      env: powerShellEnv(),
    },
  );
}
