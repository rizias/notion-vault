import { readFileSync } from 'node:fs';
import isInCi from 'is-in-ci';
import gt from 'semver/functions/gt.js';
import valid from 'semver/functions/valid.js';
import type {
  NotifyOptions,
  PackageInfo,
  UpdateInfo,
  UpdateNotifierInstance,
  UpdateNotifierOptions,
} from 'update-notifier';
import { z } from 'zod';

const UPDATE_CHECK_INTERVAL_MS = 86_400_000;
const PackageMetaSchema = z.object({ name: z.string().min(1), version: z.string().min(1) });
const VersionSchema = z.string().refine((value) => valid(value) !== null);
const UpdateInfoSchema = z.strictObject({
  name: z.string().min(1),
  current: VersionSchema,
  latest: VersionSchema,
  type: z.string().min(1),
});

export function packageMeta(): PackageInfo {
  const raw: unknown = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  return PackageMetaSchema.parse(raw);
}

export type UpdateStatus =
  | { kind: 'none' }
  | { kind: 'local-build-newer' }
  | { kind: 'npm-release'; currentVersion: string; latestVersion: string; updateCommand: 'nvault update' };

export interface UpdateService {
  start(): Promise<void>;
  refresh(): void;
  status(localBuildNewer: boolean): UpdateStatus;
  notifyCli(tty: boolean): void;
}

interface Notifier extends Pick<UpdateNotifierInstance, 'check' | 'update'> {
  config?: Pick<NonNullable<UpdateNotifierInstance['config']>, 'get'>;
  notify(options: NotifyOptions): void;
}

interface UpdateDependencies {
  env: NodeJS.ProcessEnv;
  argv: readonly string[];
  isCi: boolean;
  now(): number;
  packageMeta(): PackageInfo;
  createNotifier(options: UpdateNotifierOptions): Notifier | Promise<Notifier>;
}

const suppressed = ({ env, argv, isCi }: UpdateDependencies): boolean =>
  isCi ||
  (env.CI !== undefined && env.CI !== '0' && env.CI !== 'false') ||
  (Object.hasOwn(env, 'NO_UPDATE_NOTIFIER') && env.NO_UPDATE_NOTIFIER !== undefined) ||
  env.NODE_ENV === 'test' ||
  argv.includes('--no-update-notifier');

const validatedRelease = (value: unknown, meta: PackageInfo): UpdateInfo | undefined => {
  const parsed = UpdateInfoSchema.safeParse(value);
  if (!parsed.success || parsed.data.name !== meta.name || !valid(meta.version)) return undefined;
  const { current, latest } = parsed.data;
  if (!gt(latest, current) || !gt(latest, meta.version)) return undefined;
  return { ...parsed.data, current: meta.version };
};

const checkDue = (lastCheck: unknown, now: number): boolean =>
  typeof lastCheck !== 'number' || now - lastCheck >= UPDATE_CHECK_INTERVAL_MS;

export function createUpdateService(deps: UpdateDependencies): UpdateService {
  let started: Promise<void> | undefined;
  let notifier: Notifier | undefined;
  let meta: PackageInfo;
  let release: UpdateInfo | undefined;
  let lastAttempt: number | undefined;

  const initialize = async (): Promise<void> => {
    if (suppressed(deps)) return;
    meta = deps.packageMeta();
    notifier = await deps.createNotifier({ pkg: meta, updateCheckInterval: UPDATE_CHECK_INTERVAL_MS });
    if (notifier.config?.get('optOut') === true) return;
    release = validatedRelease(notifier.update, meta);
    const now = deps.now();
    if (checkDue(notifier.config?.get('lastUpdateCheck'), now)) lastAttempt = now;
  };

  const refresh = (): void => {
    if (!notifier?.config || suppressed(deps)) return;
    try {
      const { config } = notifier;
      if (config.get('optOut') === true) {
        release = undefined;
        return;
      }
      const cached = config.get('update');
      if (cached !== undefined) release = validatedRelease(cached, meta);
      const now = deps.now();
      if (!checkDue(lastAttempt, now) || !checkDue(config.get('lastUpdateCheck'), now)) return;
      lastAttempt = now;
      notifier.check();
      if (notifier.update !== undefined) release = validatedRelease(notifier.update, meta);
    } catch {
      return;
    }
  };

  const status = (localBuildNewer: boolean): UpdateStatus => {
    if (localBuildNewer) return { kind: 'local-build-newer' };
    if (!release || suppressed(deps)) return { kind: 'none' };
    return {
      kind: 'npm-release',
      currentVersion: release.current,
      latestVersion: release.latest,
      updateCommand: 'nvault update',
    };
  };

  const notifyCli = (tty: boolean): void => {
    if (!tty || !release || !notifier || suppressed(deps)) return;
    try {
      notifier.update = release;
      notifier.notify({ message: 'Update available {currentVersion} → {latestVersion}\nRun nvault update to update' });
    } catch {
      return;
    }
  };

  return { start: () => (started ??= initialize().catch(() => undefined)), refresh, status, notifyCli };
}

export const updateService = createUpdateService({
  env: process.env,
  argv: process.argv,
  isCi: isInCi,
  now: Date.now,
  packageMeta,
  createNotifier: async (options) => {
    const { default: updateNotifier } = await import('update-notifier');
    return updateNotifier(options);
  },
});
