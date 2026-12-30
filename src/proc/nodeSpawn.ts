import {
  type ChildProcess,
  type ExecFileSyncOptions,
  type ExecFileSyncOptionsWithBufferEncoding,
  type ExecFileSyncOptionsWithStringEncoding,
  execFileSync,
  spawn,
  type SpawnOptions,
  spawnSync,
  type SpawnSyncOptions,
  type SpawnSyncOptionsWithBufferEncoding,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from 'node:child_process';
import fs from 'node:fs';

type SubprocessOp = 'spawn' | 'spawnSync' | 'execFileSync';

const assertSubprocessAllowed = (op: SubprocessOp, command: string, args: readonly string[]): void => {
  if (process.env.NOTION_VAULT_FORBID_SUBPROCESS !== '1') return;
  const line = JSON.stringify({ at: new Date().toISOString(), op, command, args });
  const message = `subprocess forbidden in fast tests: ${op} ${command}`;
  const logFile = process.env.NOTION_VAULT_SUBPROCESS_LOG;
  if (logFile) {
    try {
      fs.appendFileSync(logFile, `${line}\n`, 'utf8');
    } catch (cause) {
      throw new Error(`${message} (failed to append to ${logFile})`, { cause });
    }
  }
  throw new Error(message);
};

export function spawnChild(command: string, args: readonly string[] = [], options?: SpawnOptions): ChildProcess {
  assertSubprocessAllowed('spawn', command, args);
  return options ? spawn(command, args, options) : spawn(command, args);
}

export function spawnChildSync(
  command: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string>;
export function spawnChildSync(
  command: string,
  args: readonly string[],
  options?: SpawnSyncOptionsWithBufferEncoding,
): SpawnSyncReturns<NonSharedBuffer>;
export function spawnChildSync(
  command: string,
  args?: readonly string[],
  options?: SpawnSyncOptions,
): SpawnSyncReturns<string | NonSharedBuffer>;
export function spawnChildSync(
  command: string,
  args: readonly string[] = [],
  options?: SpawnSyncOptions,
): SpawnSyncReturns<string | NonSharedBuffer> {
  assertSubprocessAllowed('spawnSync', command, args);
  return spawnSync(command, args, options);
}

export function execFileChildSync(
  file: string,
  args: readonly string[],
  options: ExecFileSyncOptionsWithStringEncoding,
): string;
export function execFileChildSync(
  file: string,
  args: readonly string[],
  options?: ExecFileSyncOptionsWithBufferEncoding,
): NonSharedBuffer;
export function execFileChildSync(
  file: string,
  args?: readonly string[],
  options?: ExecFileSyncOptions,
): string | NonSharedBuffer;
export function execFileChildSync(
  file: string,
  args: readonly string[] = [],
  options?: ExecFileSyncOptions,
): string | NonSharedBuffer {
  assertSubprocessAllowed('execFileSync', file, args);
  return execFileSync(file, args, options);
}
