import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SessionClient } from '../../src/drivers/session/client.js';

describe('SessionClient strict schema validation and error sanitization', () => {
  it('rejects unexpected JSON shapes in postSchema with HTTP 502', async () => {
    const client = new SessionClient({
      origin: 'https://www.notion.so',
      tokenV2: 'synthetic-token',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async () => new Response(JSON.stringify({ wrong: 123 }), { status: 200 }),
    });
    const schema = z.object({ signedUrls: z.array(z.string()) });
    await expect(client.postSchema('getSignedFileUrls', {}, schema)).rejects.toThrowError(/unexpected JSON shape/);
  });

  it('scrubs tokens from upstream error messages while keeping benign auth messages', async () => {
    const leakyClient = new SessionClient({
      origin: 'https://www.notion.so',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            message: 'Bad token_v2=abc123 Bearer xyz987 ntn_secretvalue12345',
          }),
          { status: 401 },
        ),
    });
    await expect(leakyClient.post('loadUserContent', {})).rejects.toThrowError(/token_v2=\[REDACTED\]/);
    await expect(leakyClient.post('loadUserContent', {})).rejects.not.toThrowError(
      /abc123|xyz987|ntn_secretvalue12345/,
    );

    const authClient = new SessionClient({
      origin: 'https://www.notion.so',
      rateLimitMs: 0,
      timeoutMs: 5000,
      fetchImpl: async () => new Response(JSON.stringify({ message: 'Must be authenticated.' }), { status: 401 }),
    });
    await expect(authClient.post('loadUserContent', {})).rejects.toThrowError(/Must be authenticated\./);
  });
});
