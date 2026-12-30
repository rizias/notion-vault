export class SyncCoordinator {
  private activeMode: string | null = null;
  private activeController: AbortController | null = null;
  private activePromise: Promise<unknown> | null = null;
  private readonly activePages = new Map<string, { controller: AbortController; promise: Promise<unknown> }>();

  isBusy(): boolean {
    return this.activeMode !== null;
  }

  isAnyBusy(): boolean {
    return this.activeMode !== null || this.activePages.size > 0;
  }

  async abortAndWait(): Promise<void> {
    this.activeController?.abort();
    const pending: Promise<unknown>[] = [];
    if (this.activePromise) pending.push(this.activePromise.catch(() => void 0));
    for (const entry of this.activePages.values()) {
      entry.controller.abort();
      pending.push(entry.promise.catch(() => void 0));
    }
    await Promise.all(pending);
  }

  async runExclusive<T>(mode: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.activeMode !== null) {
      throw new SyncConflictError('sync_busy', `A ${this.activeMode} sync is already running.`, this.activeMode);
    }
    const controller = new AbortController();
    this.activeMode = mode;
    this.activeController = controller;
    try {
      const promise = fn(controller.signal);
      this.activePromise = promise;
      return await promise;
    } finally {
      this.activeMode = null;
      this.activeController = null;
      this.activePromise = null;
    }
  }

  async runPageSync<T>(pageId: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.activePages.has(pageId)) {
      throw new SyncConflictError('page_sync_busy', 'This page is already refreshing.');
    }
    const controller = new AbortController();
    const entry: { controller: AbortController; promise: Promise<unknown> } = {
      controller,
      promise: Promise.resolve(),
    };
    this.activePages.set(pageId, entry);
    try {
      const promise = fn(controller.signal);
      entry.promise = promise;
      return await promise;
    } finally {
      this.activePages.delete(pageId);
    }
  }
}

export class SyncConflictError extends Error {
  readonly code: 'sync_busy' | 'page_sync_busy';
  readonly mode?: string;

  constructor(code: 'sync_busy' | 'page_sync_busy', message: string, mode?: string) {
    super(message);
    this.name = 'SyncConflictError';
    this.code = code;
    this.mode = mode;
  }
}
