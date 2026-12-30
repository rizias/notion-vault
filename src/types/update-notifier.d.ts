declare module 'update-notifier' {
  export interface PackageInfo {
    name: string;
    version: string;
  }

  export interface UpdateNotifierOptions {
    pkg: PackageInfo;
    updateCheckInterval?: number;
    shouldNotifyInNpmScript?: boolean;
    distTag?: string;
  }

  export interface NotifyOptions {
    defer?: boolean;
    isGlobal?: boolean;
    message?: string;
  }

  export interface UpdateInfo {
    name: string;
    current: string;
    latest: string;
    type: string;
  }

  export interface UpdateNotifierInstance {
    update?: UpdateInfo;
    config?: {
      readonly path: string;
      get(key: string): unknown;
      set(key: string, value: unknown): void;
      delete(key: string): void;
    };
    check(): void;
    fetchInfo(): Promise<UpdateInfo>;
    notify(options?: NotifyOptions): UpdateNotifierInstance;
  }

  export default function updateNotifier(options: UpdateNotifierOptions): UpdateNotifierInstance;
}
