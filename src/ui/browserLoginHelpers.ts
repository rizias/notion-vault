import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { findBrowserExecutable, isSandboxedLinuxBrowser } from './appBrowser.js';

export interface BrowserLoginSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(
    type: 'open' | 'error' | 'message',
    listener: (ev: MessageEvent) => void,
    options?: { once?: boolean },
  ): void;
  removeEventListener(type: 'message', listener: (ev: MessageEvent) => void): void;
}

const DebuggerVersionSchema = z.object({ webSocketDebuggerUrl: z.string().optional() }).passthrough();

const CdpCookiesResponseSchema = z
  .object({
    id: z.number().optional(),
    result: z
      .object({
        cookies: z
          .array(
            z
              .object({
                name: z.string().optional(),
                domain: z.string().optional(),
                value: z.string().optional(),
              })
              .passthrough(),
          )
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const isNotionCookieDomain = (raw: string): boolean => {
  const host = raw.toLowerCase().replace(/^\.+/, '');
  return host === 'notion.so' || host.endsWith('.notion.so') || host === 'notion.com' || host.endsWith('.notion.com');
};

export const findChromiumBinary = (): string | null => findBrowserExecutable() ?? null;

export const pickFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

export const sleep = (ms: number): Promise<void> => delay(ms);

const fetchDebuggerWsUrl = async (port: number): Promise<string | null> => {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const raw: unknown = await res.json();
    const parsed = DebuggerVersionSchema.safeParse(raw);
    return parsed.success ? (parsed.data.webSocketDebuggerUrl ?? null) : null;
  } catch {
    return null;
  }
};

export const waitForDebuggerUrl = async (port: number, aborted: () => boolean): Promise<string | null> => {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !aborted()) {
    const wsUrl = await fetchDebuggerWsUrl(port);
    if (wsUrl) return wsUrl;
    await sleep(250);
  }
  return null;
};

export const openCdpWebSocket = async (wsUrl: string): Promise<BrowserLoginSocket> => {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('Failed to connect to login window')), { once: true });
  });
  return ws;
};

export const createLoginTempDir = (binary: string): string => {
  if (process.platform === 'linux' && isSandboxedLinuxBrowser(binary)) {
    try {
      const cacheRoot = path.join(os.homedir(), '.cache');
      fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
      return fs.mkdtempSync(path.join(cacheRoot, 'nvault-login-'));
    } catch {
      return fs.mkdtempSync(path.join(os.tmpdir(), 'nvault-login-'));
    }
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nvault-login-'));
};

export const readNotionCookieViaCdp = (ws: BrowserLoginSocket): Promise<string | null> =>
  new Promise((resolve) => {
    const reqId = Math.floor(Math.random() * 1_000_000);
    const timer = setTimeout(() => {
      ws.removeEventListener('message', onMsg);
      resolve(null);
    }, 2500);
    const onMsg = (ev: MessageEvent) => {
      try {
        const raw: unknown = JSON.parse(String(ev.data));
        const parsed = CdpCookiesResponseSchema.safeParse(raw);
        if (!parsed.success || parsed.data.id !== reqId) return;
        clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        const match = (parsed.data.result?.cookies ?? []).find(
          (cookie) =>
            cookie.name === 'token_v2' &&
            typeof cookie.domain === 'string' &&
            isNotionCookieDomain(cookie.domain) &&
            typeof cookie.value === 'string' &&
            cookie.value.length > 20,
        );
        resolve(match?.value ?? null);
      } catch {
        void 0;
      }
    };
    ws.addEventListener('message', onMsg);
    try {
      ws.send(JSON.stringify({ id: reqId, method: 'Storage.getCookies' }));
    } catch {
      clearTimeout(timer);
      ws.removeEventListener('message', onMsg);
      resolve(null);
    }
  });

export const cleanupDirSafe = (dir: string | null): void => {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  } catch {
    void 0;
  }
};
