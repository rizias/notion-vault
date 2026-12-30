import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { inspectAssetForSecrets, isScannableAssetMeta } from '../../src/secrets/assetScanner.js';
import { detectLiteralSecrets, detectSecrets } from '../../src/secrets/detector.js';
import { filterActivePageFindings } from '../../src/secrets/redactionCore.js';

const writeTempAsset = (name: string, content: string | Buffer): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nv-scan-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
};

describe('secret detection and streaming asset scanner', () => {
  it.each([
    ['export OPENAI_API_KEY="sk-proj-abcdefghijklmnopqrstuvwxyz123456"', 'kv_secret'],
    ['const tok = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890";', 'github_token'],
    ['Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abcdef1234567890', 'jwt'],
    ['const aws = "AKIAIOSFODNN7EXAMPLE";', 'aws_access_key'],
  ])('detects structured credential pattern %s', (sample, expectedKind) => {
    const hits = detectSecrets(sample);
    expect(hits.map((h) => h.kind)).toContain(expectedKind);
  });

  it('detects confirmed literal secrets verbatim across text', () => {
    const hits = detectLiteralSecrets('Deploy with custom-prod-secret-999 now.', [
      { value: 'custom-prod-secret-999', kind: 'manual', fingerprint: 'fp-1' },
    ]);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.match).toBe('custom-prod-secret-999');
  });

  it('ignores normal documentation prose without secrets', () => {
    expect(detectSecrets('Architecture overview for local-first mirror with SQLite and Markdown.')).toEqual([]);
  });

  it('detects multi-line PEM block split across multiple stream chunks', () => {
    const begin = ['-----BEGIN', ' PRIVATE KEY-----'].join('');
    const end = ['-----END', ' PRIVATE KEY-----'].join('');
    const pem = [begin, 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7', end].join('\r\n');
    const content = `${'a'.repeat(5_000)}\r\n${pem}\r\n${'b'.repeat(5_000)}`;
    const file = writeTempAsset('bundle.txt', content);
    const reason = inspectAssetForSecrets(file, 'text/plain', 'bundle.txt', [], [], {
      contiguousLimitBytes: 100,
      chunkBytes: 1024,
    });
    expect(reason).toBe('detected:pem_private_key');
  });

  it('detects PEM header split across chunk boundary and second PEM after allowlisted first', () => {
    const begin = ['-----BEGIN', ' PRIVATE KEY-----'].join('');
    const end = ['-----END', ' PRIVATE KEY-----'].join('');
    const pem1 = `${begin}\nAAAA1111\n${end}`;
    const pem2 = `${begin}\nBBBB2222\n${end}`;
    const fp1 = detectSecrets(pem1)[0]?.fingerprint ?? '';
    const allowedRules = [
      {
        fingerprint: fp1,
        kind: 'pem_private_key',
        preview: 'pem1',
        secretValue: null,
        status: 'allowed' as const,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ];
    const body = `${pem1}\n${'x'.repeat(2_000)}\n${pem2}\n${'y'.repeat(1_000)}`;
    const file = writeTempAsset('two-pems.txt', body);
    const hit = inspectAssetForSecrets(file, 'text/plain', 'two-pems.txt', allowedRules, [], {
      contiguousLimitBytes: 100,
      chunkBytes: 1024,
    });
    expect(hit).toBe('detected:pem_private_key');
  });

  it('detects confirmed literals and manual phrases crossing chunk boundaries and rejects NUL bytes', () => {
    const literal = 'VERY_LONG_CONFIRMED_SECRET_LITERAL_XYZ_987654321';
    const literalFile = writeTempAsset('log.txt', `${'a'.repeat(980)}${literal}${'b'.repeat(980)}`);
    const fp = createHash('sha256').update(literal).digest('hex');
    const rule = {
      fingerprint: fp,
      kind: 'manual',
      preview: 'lit',
      secretValue: literal,
      status: 'confirmed' as const,
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    };
    expect(
      inspectAssetForSecrets(literalFile, 'text/plain', 'log.txt', [rule], [], {
        contiguousLimitBytes: 100,
        chunkBytes: 1024,
      }),
    ).toBe('confirmed_secret');
    expect(
      inspectAssetForSecrets(literalFile, 'text/plain', 'log.txt', [], [literal], {
        contiguousLimitBytes: 100,
        chunkBytes: 1024,
      }),
    ).toBe('manual_phrase');
    const nulFile = writeTempAsset('nul.txt', Buffer.from([65, 66, 0, 67]));
    expect(inspectAssetForSecrets(nulFile, 'text/plain', 'nul.txt', [])).toBe('binary_in_text_asset');
  });

  it('classifies secret filenames and scannable MIME types accurately', () => {
    expect(isScannableAssetMeta(null, '.env.production')).toBe(true);
    expect(isScannableAssetMeta(null, 'id_ed25519')).toBe(true);
    expect(isScannableAssetMeta(null, 'credentials.json')).toBe(true);
    expect(isScannableAssetMeta('image/svg+xml', 'diagram.bin')).toBe(true);
    expect(isScannableAssetMeta('image/png', 'photo.png')).toBe(false);
  });

  it('matches hidden user terms case-insensitively while keeping manual phrases case-sensitive', () => {
    const file = writeTempAsset('notes.txt', 'Ref 00000000000040008000000000000AAA and ANN@EXAMPLE.TEST.');
    const hit = inspectAssetForSecrets(file, 'text/plain', 'notes.txt', [], [], {
      hiddenUserTerms: ['00000000000040008000000000000aaa', 'ann@example.test'],
    });
    expect(hit).toBe('hidden_person');
    const miss = inspectAssetForSecrets(file, 'text/plain', 'notes.txt', [], ['ann@example.test']);
    expect(miss).toBeNull();
  });

  it('stops unquoted kv_secret at URL query delimiters and detects curl -u secrets', () => {
    const urlHits = detectSecrets(
      '[API](https://api.example.test/v1/items?auth_token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abcdef1234567890&city=10&lang=ru)',
    );
    expect(urlHits.map((h) => h.match)).toEqual(['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abcdef1234567890']);
    const curlHits = detectSecrets(
      ['curl -X POST -u', ' "client99:Synth3ticOAuthSecr3tValu3abc1234" https://oauth.example.test/token'].join(''),
    );
    expect(curlHits.map((h) => h.match)).toEqual(['Synth3ticOAuthSecr3tValu3abc1234']);
    const userFlagHits = detectSecrets(['curl --us', 'er deploy:S3cr3tDeployPass99 https://api.example.test'].join(''));
    expect(userFlagHits.map((h) => h.match)).toEqual(['S3cr3tDeployPass99']);
  });

  it('ignores URL placeholders, string concatenation quotes, code identifiers, and paths', () => {
    const codeSamples = [
      'String u1 = "https://api.example.test/?auth_token=TOKEN&city=58c665588b6aa52311afa01b&lang=ru";',
      'String u2 = "%s/%s/?auth_token=%s&lang=ru".formatted(endpoint, id, token);',
      'return "https://api.example.test/?auth_token=" + token + "&city=10&lang=ru";',
      'public UserPojo(String password) { this.password = password; }',
      'interface AuthResult { token: Response; secret: string; }',
      'new BasicAuth(GetCreds.login, GetCreds.password);',
      'cat /etc/passwd',
      ['curl -s -u', ' login:personal_access_token "https://api.example.test/repos"'].join(''),
      'docker run -u 100000:100000 alpine',
    ].join('\n');
    expect(detectSecrets(codeSamples)).toEqual([]);
  });

  it('drops stale pending rule findings while preserving confirmed and active findings', () => {
    const text = ['this.password = password;\nexport OPENAI_API_KEY="sk-proj-', 'aaaaaabbbbbbccccccdddddd"'].join('');
    const active = detectSecrets(text)[0];
    const findings = [
      {
        id: 'f-stale',
        pageId: 'p1',
        kind: 'kv_secret',
        fingerprint: 'stale-fp',
        preview: 'pas...rd',
        secretValue: 'password',
        startOffset: 16,
        endOffset: 24,
        status: 'pending' as const,
        createdAt: '2026-12-26T00:00:00.000Z',
      },
      {
        id: 'f-confirmed',
        pageId: 'p1',
        kind: 'kv_secret',
        fingerprint: 'confirmed-fp',
        preview: 'cus...99',
        secretValue: 'custom99',
        startOffset: 0,
        endOffset: 4,
        status: 'confirmed' as const,
        createdAt: '2026-12-26T00:00:00.000Z',
      },
      {
        id: 'f-active',
        pageId: 'p1',
        kind: active?.kind ?? 'kv_secret',
        fingerprint: active?.fingerprint ?? '',
        preview: active?.preview ?? '',
        secretValue: active?.match ?? '',
        startOffset: active?.start ?? 0,
        endOffset: active?.end ?? 0,
        status: 'pending' as const,
        createdAt: '2026-12-26T00:00:00.000Z',
      },
    ];
    const kept = filterActivePageFindings(text, findings, new Map());
    expect(kept.map((f) => f.id)).toEqual(['f-confirmed', 'f-active']);
  });

  it.each([
    ['password = "corp.secret.2026"', 'corp.secret.2026'],
    ['API_SECRET=alpha.bravo.charlie99', 'alpha.bravo.charlie99'],
    ['postgres://svc:corp.secret.2026@db.example.test:5432/app', 'corp.secret.2026'],
    ["It's configured: password = 'MyRealSecret99'", 'MyRealSecret99'],
    ['password=abc&def123', 'abc&def123'],
    ['secret=abc)def123', 'abc)def123'],
    ['api_key=abc>def123', 'abc>def123'],
    [['curl -u', ' admin:12345678 https://api.example.test'].join(''), '12345678'],
    [['curl -u', ' "admin@corp.test:S3cr3tPass" https://api.example.test'].join(''), 'S3cr3tPass'],
    ['cli --basicAuth "user@S3cr3tAtPass"', 'S3cr3tAtPass'],
    ['cli --basicAuth "admin@corp.test:S3cr3tColonPass"', 'S3cr3tColonPass'],
    ['cli --basic-auth user:s3cr3', 's3cr3'],
    [['curl -u', ' "admin:password" https://api.example.test'].join(''), 'password'],
    ['cli --basicAuth "admin@secret"', 'secret'],
    [['https://api.example.test/v1?auth_tok', 'en=TOKEN&api_', 'key=cccc2222dddd&lang=ru'].join(''), 'cccc2222dddd'],
  ])('detects credential edge case %s without false suppression', (sample, expectedValue) => {
    const hits = detectSecrets(sample);
    expect(hits.map((h) => h.match)).toContain(expectedValue);
  });

  it('detects multiple URL query credentials on the same line', () => {
    const url = ['https://api.example.test/v1?auth_tok', 'en=aaaa1111bbbb&api_', 'key=cccc2222dddd&lang=ru'].join('');
    expect(detectSecrets(url).map((h) => h.match)).toEqual(['aaaa1111bbbb', 'cccc2222dddd']);
  });

  it('retains pending dotted-password findings through filterActivePageFindings', () => {
    const text = 'password = "corp.secret.2026"';
    const hit = detectSecrets(text)[0];
    const kept = filterActivePageFindings(
      text,
      [
        {
          id: 'f-dotted',
          pageId: 'p1',
          kind: hit?.kind ?? 'kv_secret',
          fingerprint: hit?.fingerprint ?? 'fp',
          preview: hit?.preview ?? '***',
          secretValue: hit?.match ?? 'corp.secret.2026',
          startOffset: hit?.start ?? 12,
          endOffset: hit?.end ?? 28,
          status: 'pending',
          createdAt: '2026-12-28T00:00:00.000Z',
        },
      ],
      new Map(),
    );
    expect(kept.map((f) => f.secretValue)).toEqual(['corp.secret.2026']);
  });
});
