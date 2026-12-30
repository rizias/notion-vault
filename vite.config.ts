import fs from 'node:fs';
import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { z } from 'zod';

const PackageJsonVersionSchema = z.object({ version: z.string().min(1) });
const rawPackageJson: unknown = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
const appVersion = PackageJsonVersionSchema.parse(rawPackageJson).version;

export default defineConfig({
  root: path.resolve('src/ui/web'),
  plugins: [react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  resolve: {
    alias: {
      '@web': path.resolve('src/ui/web'),
    },
  },
  build: {
    outDir: path.resolve('dist/ui/web'),
    emptyOutDir: true,
    sourcemap: false,
  },
});
