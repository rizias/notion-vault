import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createUpdateService, updateService } from '../../src/config/updateNotifier.js';
import { keepInstalledSkillsFresh } from '../../src/skills/setup.js';

const DAY = 86_400_000;
const meta = { name: '@example/vault', version: '0.1.0' };
const release = { name: meta.name, current: meta.version, latest: '0.2.0', type: 'minor' };
const expected = {
  kind: 'npm-release',
  currentVersion: meta.version,
  latestVersion: release.latest,
  updateCommand: 'nvault update',
};

const setup = (initial?: typeof release) => {
  const cache = new Map<string, unknown>([
    ['lastUpdateCheck', 0],
    ['update', initial],
  ]);
  const now = vi.fn<() => number>(() => DAY);
  const get = vi.fn<(key: string) => unknown>((key) => cache.get(key));
  let pending = initial;
  const notifier = {
    config: { get },
    update: initial,
    notify: vi.fn<(options: { message: string }) => void>(),
    check: vi.fn<() => void>(() => {
      notifier.update = pending;
      pending = undefined;
      cache.delete('update');
    }),
  };
  const createNotifier = vi.fn<() => typeof notifier>(() => {
    notifier.check();
    return notifier;
  });
  const deps = {
    env: {},
    argv: [],
    isCi: false,
    now,
    packageMeta: () => ({ ...meta, version: initial?.current ?? meta.version }),
    createNotifier,
  };
  return { cache, now, get, notifier, createNotifier, deps, service: createUpdateService(deps) };
};

const suppressed = {
  factoryCalls: 0,
  notifications: 0,
  status: { kind: 'none' },
  localStatus: { kind: 'local-build-newer' },
};

const probe = async (overrides: Partial<Parameters<typeof createUpdateService>[0]>) => {
  const { deps, createNotifier, notifier } = setup(release);
  const service = createUpdateService({ ...deps, ...overrides });
  await service.start();
  service.refresh();
  service.notifyCli(true);
  return {
    factoryCalls: createNotifier.mock.calls.length,
    notifications: notifier.notify.mock.calls.length,
    status: service.status(false),
    localStatus: service.status(true),
  };
};

describe('update checks and terminal notifications', () => {
  it('starts once without a terminal and retains the release consumed at startup', async () => {
    const { cache, createNotifier, notifier, service } = setup(release);
    const first = service.start();
    expect(service.start()).toBe(first);
    await first;
    expect(createNotifier).toHaveBeenCalledExactlyOnceWith({ pkg: meta, updateCheckInterval: DAY });
    expect(notifier.check).toHaveBeenCalledOnce();
    expect(cache.has('update')).toBe(false);
    expect(service.status(false)).toEqual(expected);
    service.refresh();
    expect(service.status(true)).toEqual({ kind: 'local-build-newer' });
    expect(service.status(false)).toEqual(expected);
    service.notifyCli(false);
    expect(notifier.notify).not.toHaveBeenCalled();
    service.notifyCli(true);
    expect(notifier.notify).toHaveBeenCalledExactlyOnceWith({
      message: 'Update available {currentVersion} → {latestVersion}\nRun nvault update to update',
    });
  });

  it('orders numeric version components correctly', async () => {
    const { service } = setup({ ...release, current: '0.9.0', latest: '0.10.0' });
    await service.start();
    expect(service.status(false)).toEqual({ ...expected, currentVersion: '0.9.0', latestVersion: '0.10.0' });
  });

  it.each([
    ['0.2.0', '0.2.0'],
    ['0.3.0', '0.2.0'],
    ['0.2.0', '0.2.0-rc.1'],
  ])('does not suggest changing %s to %s', async (current, latest) => {
    const { service, notifier } = setup({ ...release, current, latest });
    await service.start();
    expect(service.status(false)).toEqual({ kind: 'none' });
    service.notifyCli(true);
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('ignores missing, malformed, foreign, or invalid cache entries', async () => {
    const { cache, service } = setup();
    await service.start();
    const read = (entry: unknown) => {
      cache.set('update', entry);
      service.refresh();
      return service.status(false);
    };
    expect(service.status(false)).toEqual({ kind: 'none' });
    expect(read('{')).toEqual({ kind: 'none' });
    expect(read({ latest: release.latest })).toEqual({ kind: 'none' });
    expect(read({ ...release, extra: true })).toEqual({ kind: 'none' });
    expect(read({ ...release, name: 'other' })).toEqual({ kind: 'none' });
    expect(read({ ...release, latest: 'bad' })).toEqual({ kind: 'none' });
    expect(read({ ...release, current: 'invalid' })).toEqual({ kind: 'none' });
  });

  it('disables checks for CI markers including an empty value and detected CI providers', async () => {
    expect(await probe({ env: { CI: '1' } })).toEqual(suppressed);
    expect(await probe({ env: { CI: 'true' } })).toEqual(suppressed);
    expect(await probe({ env: { CI: '' } })).toEqual(suppressed);
    expect(await probe({ isCi: true })).toEqual(suppressed);
  });

  it('honors NO_UPDATE_NOTIFIER regardless of its value', async () => {
    expect(await probe({ env: { NO_UPDATE_NOTIFIER: '1' } })).toEqual(suppressed);
    expect(await probe({ env: { NO_UPDATE_NOTIFIER: '0' } })).toEqual(suppressed);
    expect(await probe({ env: { NO_UPDATE_NOTIFIER: '' } })).toEqual(suppressed);
  });

  it.each([{ env: { NODE_ENV: 'test' } }, { argv: ['--no-update-notifier'] }])(
    'suppresses all notifier work for %j',
    async (overrides) => {
      expect(await probe(overrides)).toEqual(suppressed);
    },
  );

  it.each(['0', 'false'])('enables checks for CI=%s', async (CI) => {
    expect(await probe({ env: { CI } })).toEqual({
      factoryCalls: 1,
      notifications: 1,
      status: expected,
      localStatus: { kind: 'local-build-newer' },
    });
  });

  it('reads delayed writes without consuming them and clears the release once current', async () => {
    const { cache, notifier, service } = setup();
    await service.start();
    cache.set('update', release);
    service.refresh();
    expect(cache.get('update')).toEqual(release);
    expect(service.status(false)).toEqual(expected);
    service.notifyCli(true);
    expect(notifier.update).toEqual(release);
    cache.set('update', { ...release, latest: meta.version });
    service.refresh();
    expect(service.status(false)).toEqual({ kind: 'none' });
  });

  it('limits offline attempts to once per day including startup, and latches each check', async () => {
    const { now, notifier, service } = setup();
    await service.start();
    service.refresh();
    now.mockReturnValue(2 * DAY - 1);
    service.refresh();
    expect(notifier.check).toHaveBeenCalledOnce();
    notifier.check.mockImplementationOnce(() => {
      notifier.update = release;
    });
    now.mockReturnValue(2 * DAY);
    service.refresh();
    service.refresh();
    expect(notifier.check).toHaveBeenCalledTimes(2);
    expect(service.status(false)).toEqual(expected);
    now.mockReturnValue(3 * DAY);
    service.refresh();
    expect(notifier.check).toHaveBeenCalledTimes(3);
    expect(service.status(false)).toEqual(expected);
  });

  it('honors newer persisted checks and a later opt-out', async () => {
    const { cache, now, service, notifier } = setup(release);
    await service.start();
    cache.set('lastUpdateCheck', 2 * DAY);
    now.mockReturnValue(2 * DAY);
    service.refresh();
    expect(service.status(false)).toEqual(expected);
    cache.set('optOut', true);
    now.mockReturnValue(3 * DAY);
    service.refresh();
    service.notifyCli(true);
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(notifier.check).toHaveBeenCalledOnce();
    expect(service.status(false)).toEqual({ kind: 'none' });
  });

  it('tolerates import, cache and notification failures', async () => {
    const unavailable = setup();
    unavailable.createNotifier.mockImplementation(() => {
      throw new Error('offline');
    });
    await expect(unavailable.service.start()).resolves.toBeUndefined();
    expect(unavailable.service.status(false)).toEqual({ kind: 'none' });
    const unreadable = setup(release);
    unreadable.get.mockImplementation(() => {
      throw new Error('EACCES');
    });
    await expect(unreadable.service.start()).resolves.toBeUndefined();
    expect(() => unreadable.service.refresh()).not.toThrow();
    expect(unreadable.service.status(false)).toEqual({ kind: 'none' });
    const { service, notifier } = setup(release);
    notifier.notify.mockImplementation(() => {
      throw new Error('EPERM');
    });
    await service.start();
    expect(() => service.notifyCli(true)).not.toThrow();
    expect(service.status(false)).toEqual(expected);
  });

  it('skips update checks during piped CLI calls and when ui owns startup', async () => {
    const startSpy = vi.spyOn(updateService, 'start').mockResolvedValue(undefined);
    const notifySpy = vi.spyOn(updateService, 'notifyCli').mockImplementation(() => undefined);
    const prevTty = process.stdout.isTTY;
    onTestFinished(() => {
      startSpy.mockRestore();
      notifySpy.mockRestore();
      Object.defineProperty(process.stdout, 'isTTY', { value: prevTty, configurable: true });
    });
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    await keepInstalledSkillsFresh();
    expect(startSpy).not.toHaveBeenCalled();
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    await keepInstalledSkillsFresh({ checkUpdates: false });
    expect(startSpy).not.toHaveBeenCalled();
    await keepInstalledSkillsFresh({ checkUpdates: true });
    expect(startSpy).toHaveBeenCalledOnce();
    expect(notifySpy).toHaveBeenCalledExactlyOnceWith(true);
  });
});
