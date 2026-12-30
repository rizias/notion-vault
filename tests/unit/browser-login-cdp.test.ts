import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { isDpapiEncrypted, protectSecret, unprotectSecret } from '../../src/config/dpapi.js';
import { normalizeEnvServerName } from '../../src/config/paths.js';
import { formatHostForUrl, isLocalhostHost } from '../../src/config/schema.js';
import { findBrowserExecutable } from '../../src/ui/appBrowser.js';
import { BrowserLoginManager } from '../../src/ui/browserLogin.js';
import {
  cleanupDirSafe,
  pickFreePort,
  readNotionCookieViaCdp,
  waitForDebuggerUrl,
} from '../../src/ui/browserLoginHelpers.js';
import { cleanupTempDir, makeTempDir } from '../helpers/temp.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const VALID_TOKEN = 'v02:synthetic-notion-session-token-1234567890';
const SECOND_TOKEN = 'v02:secondary-notion-session-token-0987654321';
const SHORT_TOKEN_20 = '12345678901234567890';
const MIN_VALID_TOKEN_21 = '123456789012345678901';

const PortAddressSchema = z.object({ port: z.number() });
const CdpRequestSchema = z.object({ id: z.number(), method: z.string() });

const computeWsAccept = (key: string): string => createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');

const decodeClientTextFrame = (buf: Buffer): string => {
  const len = (buf[1] ?? 0) & 0x7f;
  const mask = buf.subarray(2, 6);
  const unmasked = Array.from(buf.subarray(6, 6 + len), (byte, idx) => byte ^ (mask[idx % 4] ?? 0));
  return Buffer.from(unmasked).toString('utf8');
};

const encodeServerTextFrame = (text: string): Buffer => {
  const payload = Buffer.from(text, 'utf8');
  const extHeader = Buffer.alloc(4);
  extHeader[0] = 0x81;
  extHeader[1] = 126;
  extHeader.writeUInt16BE(payload.length, 2);
  const headers = new Map<boolean, Buffer>([
    [true, Buffer.from([0x81, payload.length])],
    [false, extHeader],
  ]);
  return Buffer.concat([headers.get(payload.length < 126) ?? extHeader, payload]);
};

let cdpServer: http.Server;
let cdpWsUrl = '';
const activeSockets = new Set<Duplex>();
let nextFrameBuilder: (reqId: number) => readonly string[] = () => [];
let capturedMethods: string[] = [];

beforeAll(async () => {
  cdpServer = http.createServer();
  cdpServer.on('upgrade', (req, socket) => {
    activeSockets.add(socket);
    socket.once('close', () => {
      activeSockets.delete(socket);
    });
    const key = String(req.headers['sec-websocket-key'] ?? '');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${computeWsAccept(key)}`,
        '\r\n',
      ].join('\r\n'),
    );
    socket.once('data', (chunk: Buffer) => {
      const raw: unknown = JSON.parse(decodeClientTextFrame(chunk));
      const parsed = CdpRequestSchema.parse(raw);
      capturedMethods.push(parsed.method);
      nextFrameBuilder(parsed.id).forEach((frame) => {
        socket.write(encodeServerTextFrame(frame));
      });
    });
  });
  await new Promise<void>((resolve) => cdpServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = PortAddressSchema.parse(cdpServer.address());
  cdpWsUrl = `ws://127.0.0.1:${port}`;
});

afterAll(async () => {
  activeSockets.forEach((socket) => {
    socket.destroy();
  });
  await new Promise<void>((resolve) => cdpServer.close(() => resolve()));
});

const queryMockCdpCookies = async (
  buildFrames: (reqId: number) => readonly string[],
): Promise<{ token: string | null; methods: string[] }> => {
  capturedMethods = [];
  nextFrameBuilder = buildFrames;
  const ws = new WebSocket(cdpWsUrl);
  await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve(), { once: true }));
  const token = await readNotionCookieViaCdp(ws);
  ws.close();
  return { token, methods: [...capturedMethods] };
};

const startJsonVersionServer = async (
  body: Record<string, unknown>,
  status = 200,
): Promise<{ port: number; close: () => Promise<void> }> => {
  const server = http.createServer((_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = PortAddressSchema.parse(server.address());
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

describe('CDP cookie validation, browser login state, and cross-platform auth helpers', () => {
  it.each([
    ['notion.so', VALID_TOKEN],
    ['.notion.so', VALID_TOKEN],
    ['www.notion.so', VALID_TOKEN],
    ['api.notion.so', VALID_TOKEN],
    ['notion.com', VALID_TOKEN],
    ['.notion.com', VALID_TOKEN],
    ['www.notion.com', VALID_TOKEN],
    ['NOTION.SO', VALID_TOKEN],
    ['..www.notion.com', VALID_TOKEN],
    ['evil-notion.so', null],
    ['notion.so.attacker.test', null],
    ['notnotion.com', null],
    ['fake-notion.com', null],
    ['', null],
  ] as const)('filters CDP token_v2 cookie domain %j -> %j', async (domain, expected) => {
    const { token, methods } = await queryMockCdpCookies((id) => [
      JSON.stringify({
        id,
        result: { cookies: [{ name: 'token_v2', domain, value: VALID_TOKEN }] },
      }),
    ]);
    expect(methods).toEqual(['Storage.getCookies']);
    expect(token).toBe(expected);
  });

  it.each([
    [
      'rejects 20-char token_v2 at length boundary',
      [{ name: 'token_v2', domain: '.notion.so', value: SHORT_TOKEN_20 }],
      null,
    ],
    [
      'accepts 21-char token_v2 above length guard',
      [{ name: 'token_v2', domain: '.notion.so', value: MIN_VALID_TOKEN_21 }],
      MIN_VALID_TOKEN_21,
    ],
    ['rejects empty token_v2 value', [{ name: 'token_v2', domain: '.notion.so', value: '' }], null],
    [
      'ignores non-token_v2 Notion cookies',
      [{ name: 'notion_browser_id', domain: '.notion.so', value: VALID_TOKEN }],
      null,
    ],
    [
      'skips spoofed cookie and selects genuine Notion token_v2',
      [
        { name: 'token_v2', domain: 'evil-notion.so', value: VALID_TOKEN },
        { name: 'token_v2', domain: '.notion.so', value: SECOND_TOKEN },
      ],
      SECOND_TOKEN,
    ],
  ] as const)('enforces CDP cookie name and length guard (%s)', async (_label, cookies, expected) => {
    const { token } = await queryMockCdpCookies((id) => [JSON.stringify({ id, result: { cookies } })]);
    expect(token).toBe(expected);
  });

  it('ignores malformed frames, CDP events, and mismatched request IDs until matching response arrives', async () => {
    const { token } = await queryMockCdpCookies((id) => [
      '{malformed-json',
      JSON.stringify({ method: 'Network.requestWillBeSent', params: {} }),
      JSON.stringify({
        id: id + 77,
        result: { cookies: [{ name: 'token_v2', domain: '.notion.so', value: SECOND_TOKEN }] },
      }),
      JSON.stringify({
        id,
        result: { cookies: [{ name: 'token_v2', domain: '.notion.so', value: VALID_TOKEN }] },
      }),
    ]);
    expect(token).toBe(VALID_TOKEN);
  });

  it('returns null when CDP Storage.getCookies result omits cookies array', async () => {
    const { token } = await queryMockCdpCookies((id) => [JSON.stringify({ id, result: {} })]);
    expect(token).toBeNull();
  });

  it('discovers webSocketDebuggerUrl from /json/version and respects immediate abort callback', async () => {
    const wsTarget = 'ws://127.0.0.1:9222/devtools/browser/synthetic-id';
    const srv = await startJsonVersionServer({ webSocketDebuggerUrl: wsTarget });
    onTestFinished(() => srv.close());
    expect(await waitForDebuggerUrl(srv.port, () => false)).toBe(wsTarget);
    expect(await waitForDebuggerUrl(srv.port, () => true)).toBeNull();
  });

  it('allocates ephemeral loopback ports and cleans temporary directories safely', async () => {
    const port = await pickFreePort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThanOrEqual(65_535);
    cleanupDirSafe(null);
    const dir = makeTempDir('nv-cdp-clean-');
    const nested = path.join(dir, 'Default', 'Cookies');
    fs.mkdirSync(path.dirname(nested), { recursive: true });
    fs.writeFileSync(nested, 'cookie-db', 'utf8');
    cleanupDirSafe(dir);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('keeps BrowserLoginManager snapshot isolated and preserves idle state on cancel', async () => {
    const manager = new BrowserLoginManager();
    const first = manager.getSnapshot();
    expect(first).toEqual({ status: 'idle' });
    first.status = 'error';
    expect(manager.getSnapshot()).toEqual({ status: 'idle' });
    await manager.cancel();
    expect(manager.getSnapshot()).toEqual({ status: 'idle' });
  });

  it('honors PLAYWRIGHT_EXECUTABLE_PATH override in findBrowserExecutable across platforms', () => {
    const dir = makeTempDir('nv-browser-bin-');
    onTestFinished(() => cleanupTempDir(dir));
    const fakeBin = path.join(dir, 'chromium-custom-bin');
    fs.writeFileSync(fakeBin, 'binary-stub', 'utf8');
    vi.stubEnv('PLAYWRIGHT_EXECUTABLE_PATH', fakeBin);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    expect(findBrowserExecutable()).toBe(fakeBin);
  });

  it.each([
    ['dpapi:synthetic-encrypted-payload', true],
    ['dpapi:', true],
    ['DPAPI:uppercase', false],
    ['v02:plain-token', false],
    ['secret_ntn_api_token', false],
    ['', false],
  ] as const)('classifies isDpapiEncrypted(%j) -> %s and preserves fast passthroughs', (input, encrypted) => {
    expect(isDpapiEncrypted(input)).toBe(encrypted);
    expect(protectSecret('')).toBe('');
    expect(protectSecret('dpapi:already-protected')).toBe('dpapi:already-protected');
    expect(unprotectSecret('v02:plaintext-token')).toBe('v02:plaintext-token');
  });

  it.each([
    ['127.0.0.1', '127.0.0.1', true, 'corp-eu', 'CORP_EU'],
    ['localhost', 'localhost', true, 'main.prod-1', 'MAIN_PROD_1'],
    ['::1', '[::1]', true, 'team_a/west', 'TEAM_A_WEST'],
    ['0.0.0.0', '0.0.0.0', false, 'UPPER_09', 'UPPER_09'],
  ] as const)('formats host %j -> %j (localhost=%s) and env prefix %j -> %j', (host, urlHost, local, srv, envKey) => {
    expect(formatHostForUrl(host)).toBe(urlHost);
    expect(isLocalhostHost(host)).toBe(local);
    expect(normalizeEnvServerName(srv)).toBe(envKey);
  });
});
