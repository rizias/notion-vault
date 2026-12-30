import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';

const webDist = path.resolve('dist/ui/web');
const vendor = path.join(webDist, 'vendor');
const webAssets = path.resolve('assets/web');

mkdirSync(vendor, { recursive: true });
cpSync(path.resolve('node_modules/highlight.js/styles/atom-one-light.min.css'), path.join(vendor, 'hljs-light.css'));
cpSync(path.resolve('node_modules/highlight.js/styles/atom-one-dark.min.css'), path.join(vendor, 'hljs-dark.css'));
cpSync(path.resolve('node_modules/katex/dist/katex.min.css'), path.join(vendor, 'katex.min.css'));
cpSync(path.resolve('node_modules/katex/dist/fonts'), path.join(vendor, 'fonts'), { recursive: true });

if (existsSync(webAssets)) {
  for (const file of readdirSync(webAssets)) {
    cpSync(path.join(webAssets, file), path.join(webDist, file));
  }
}
