import {
  loadConfig,
  ProfileSyncBusyError,
  renameProfile,
  type RenameProfileResult,
  type ResolvedConfig,
  setActiveProfile,
} from '../config/loader.js';
import { VaultStore } from '../storage/vaultStore.js';
import { type SyncProgressSnapshot, SyncProgressTracker } from '../sync/progress.js';
import type { SecretUndoStore } from './httpUtils.js';
import { createSecretUndoStore } from './secretRoutes.js';
import { SyncCoordinator } from './syncCoordinator.js';

export interface ProfileRuntime {
  profileName: string;
  config: ResolvedConfig;
  vault: VaultStore;
  progress: SyncProgressTracker;
  syncCoordinator: SyncCoordinator;
  secretUndo: SecretUndoStore;
}

export interface BackgroundSyncStatus {
  profile: string;
  progress: SyncProgressSnapshot;
}

const profileKey = (name: string): string => name.toLowerCase();

export class ProfileRuntimeRegistry {
  private readonly runtimes = new Map<string, ProfileRuntime>();
  private activeProfileKey: string;
  private closing = false;
  private readonly host: string;
  private readonly getPort: () => number;

  constructor(initialConfig: ResolvedConfig, host: string, getPort: () => number) {
    this.host = host;
    this.getPort = getPort;
    this.activeProfileKey = profileKey(initialConfig.profileName);
    this.runtimes.set(this.activeProfileKey, this.createRuntime(initialConfig));
  }

  private loadRuntimeConfig(selector: { profile?: string; config?: string }): ResolvedConfig {
    return loadConfig({ ...selector, host: this.host, port: String(this.getPort()) }, process.cwd(), {
      ignoreUndecryptableDpapi: true,
    });
  }

  private createRuntime(config: ResolvedConfig): ProfileRuntime {
    return {
      profileName: config.profileName,
      config,
      vault: new VaultStore(config.paths.vaultDbFile),
      progress: new SyncProgressTracker(),
      syncCoordinator: new SyncCoordinator(),
      secretUndo: createSecretUndoStore(),
    };
  }

  getActive = (): ProfileRuntime => {
    const active = this.runtimes.get(this.activeProfileKey);
    if (!active) throw new Error(`Active profile runtime missing: ${this.activeProfileKey}`);
    return active;
  };

  get = (profileName: string): ProfileRuntime | undefined => this.runtimes.get(profileKey(profileName));

  getLoadedVault = (profileName: string): VaultStore | undefined => this.runtimes.get(profileKey(profileName))?.vault;

  isProfileSyncing = (profileName: string): boolean => {
    const rt = this.runtimes.get(profileKey(profileName));
    return rt ? rt.syncCoordinator.isAnyBusy() || rt.progress.isRunning() : false;
  };

  listBackgroundSyncs = (): BackgroundSyncStatus[] => {
    const result: BackgroundSyncStatus[] = [];
    for (const [key, rt] of this.runtimes) {
      if (key === this.activeProfileKey) continue;
      if (rt.syncCoordinator.isAnyBusy() || rt.progress.isRunning()) {
        result.push({ profile: rt.profileName, progress: rt.progress.getSnapshot() });
      }
    }
    return result;
  };

  reloadConfig = (profileName?: string): void => {
    const key = profileName ? profileKey(profileName) : this.activeProfileKey;
    const rt = this.runtimes.get(key);
    if (!rt) return;
    const selector = rt.config.explicitConfigFile
      ? { config: rt.config.explicitConfigFile }
      : { profile: rt.profileName };
    rt.config = this.loadRuntimeConfig(selector);
  };

  switchActive = (profileName: string): ProfileRuntime => {
    if (this.closing) throw new Error('Server is shutting down');
    const prev = this.getActive();
    const key = profileKey(profileName);
    let target = this.runtimes.get(key);
    let created = false;
    if (!target) {
      const nextConfig = this.loadRuntimeConfig({ profile: profileName });
      target = this.createRuntime(nextConfig);
      this.runtimes.set(key, target);
      created = true;
    } else if (!target.config.explicitConfigFile) {
      target.config = this.loadRuntimeConfig({ profile: target.profileName });
    }
    try {
      setActiveProfile(target.profileName);
    } catch (error) {
      if (created) {
        this.runtimes.delete(key);
        target.vault.close();
      }
      throw error;
    }
    if (prev.profileName !== target.profileName) prev.secretUndo.clear();
    this.activeProfileKey = key;
    return target;
  };

  rename = (oldName: string, newName: string, description?: string): RenameProfileResult => {
    if (this.closing) throw new Error('Server is shutting down');
    if (this.isProfileSyncing(oldName)) {
      const busyName = this.runtimes.get(profileKey(oldName))?.profileName ?? oldName;
      throw new ProfileSyncBusyError(busyName);
    }
    const oldKey = profileKey(oldName);
    const wasActive = oldKey === this.activeProfileKey;
    const existingRt = this.runtimes.get(oldKey);
    if (existingRt) {
      existingRt.secretUndo.clear();
      existingRt.vault.close();
      this.runtimes.delete(oldKey);
    }
    let result: RenameProfileResult;
    try {
      result = renameProfile(oldName, newName, description !== undefined ? { description } : undefined);
    } catch (error) {
      if (existingRt) {
        const selector = existingRt.config.explicitConfigFile
          ? { config: existingRt.config.explicitConfigFile }
          : { profile: existingRt.profileName };
        let restoredCfg = existingRt.config;
        try {
          restoredCfg = this.loadRuntimeConfig(selector);
        } catch {
          restoredCfg = existingRt.config;
        }
        const restored = this.createRuntime(restoredCfg);
        this.runtimes.set(oldKey, restored);
        if (wasActive) this.activeProfileKey = oldKey;
      }
      throw error;
    }
    if (wasActive) {
      const nextCfg = this.loadRuntimeConfig({ profile: result.profile });
      const nextRt = this.createRuntime(nextCfg);
      const nextKey = profileKey(result.profile);
      this.runtimes.set(nextKey, nextRt);
      this.activeProfileKey = nextKey;
    }
    return result;
  };

  cancelSync = async (profileName: string): Promise<SyncProgressSnapshot | null> => {
    const rt = this.runtimes.get(profileKey(profileName));
    if (!rt) return null;
    await rt.syncCoordinator.abortAndWait();
    return rt.progress.getSnapshot();
  };

  closeAll = async (): Promise<void> => {
    this.closing = true;
    while (this.runtimes.size > 0) {
      const batch = [...this.runtimes.values()];
      this.runtimes.clear();
      await Promise.allSettled(batch.map((rt) => rt.syncCoordinator.abortAndWait()));
      for (const rt of batch) {
        rt.secretUndo.clear();
        rt.vault.close();
      }
    }
  };
}
