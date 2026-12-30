import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { walkFiles } from './lib/walkFiles.mjs';

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;
const PackageVersionSchema = z.object({ version: z.string().regex(SEMVER_RE) });

const BANNED_FILE_RE = /(?:migrate|migration|legacy|(?<![a-z0-9_])v[12](?![a-z0-9_]))/i;
const BANNED_CODE_RE = /\b(?:migrate\w*|runMigration\w*|legacy\w*|v1ToV2|fromV1|SCHEMA_V[12]|vaultV[12])\b/i;
const ALTER_TABLE_RE = /\bALTER\s+TABLE\b/i;
const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/;

const parseRootArg = (argv) => {
  const idx = argv.indexOf('--root');
  return idx !== -1 && argv[idx + 1] ? path.resolve(argv[idx + 1]) : process.cwd();
};

const isPrerelease = (rootDir) => {
  const pkgPath = path.join(rootDir, 'package.json');
  if (!fs.existsSync(pkgPath)) throw new Error(`package.json not found in ${rootDir}`);
  const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const parsed = PackageVersionSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid or missing version in ${pkgPath}`);
  const match = SEMVER_RE.exec(parsed.data.version);
  return match !== null && Number(match[1]) === 0;
};

const checkLine = (rel, line, lineNo) => {
  const sanitized = line.replace(/\btoken_v2\b|\btokenV2\b/gi, '');
  if (BANNED_CODE_RE.test(sanitized)) return `${rel}:${lineNo}: banned prerelease migration/compat identifier`;
  if (rel.startsWith('src/storage/') && ALTER_TABLE_RE.test(sanitized)) {
    return `${rel}:${lineNo}: ALTER TABLE is forbidden in prerelease 0.x storage`;
  }
  return null;
};

const scanFile = (rootDir, fullPath) => {
  const rel = path.relative(rootDir, fullPath).replaceAll('\\', '/');
  if (rel.includes('src/ui/web/components/ui/') || !SOURCE_FILE_RE.test(rel)) return [];
  const findings = BANNED_FILE_RE.test(path.basename(rel))
    ? [`${rel}: banned prerelease migration/compat filename`]
    : [];
  const lines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
  const codeFindings = lines.map((line, idx) => checkLine(rel, line, idx + 1)).filter(Boolean);
  return [...findings, ...codeFindings];
};

const main = () => {
  const rootDir = parseRootArg(process.argv.slice(2));
  if (!isPrerelease(rootDir)) {
    console.log('prerelease-migrations: skipped (non-0.x version)');
    return;
  }
  const findings = walkFiles(path.join(rootDir, 'src')).flatMap((full) => scanFile(rootDir, full));
  if (findings.length === 0) {
    console.log('prerelease-migrations: OK (0 violations)');
    return;
  }
  for (const item of findings) console.error(`migration-violation: ${item}`);
  process.exitCode = 1;
};

main();
