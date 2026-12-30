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

  export interface UpdateNotifierInstance {
    notify(options?: NotifyOptions): UpdateNotifierInstance;
  }

  export default function updateNotifier(options: UpdateNotifierOptions): UpdateNotifierInstance;
}
