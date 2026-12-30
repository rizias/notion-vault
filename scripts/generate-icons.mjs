#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Icns, IcnsImage } from '@fiahfy/icns';
import { Ico, IcoImage } from '@fiahfy/ico';
import prettier from 'prettier';
import sharp from 'sharp';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_SVG_PATH = path.join(ROOT_DIR, 'docs', 'assets', 'icon.svg');
const DESKTOP_ICONS_DIR = path.join(ROOT_DIR, 'assets', 'icons');
const WEB_ASSETS_DIR = path.join(ROOT_DIR, 'assets', 'web');
const BOOT_HTML_PATH = path.join(ROOT_DIR, 'assets', 'boot.html');

const RASTER_SIZES = [16, 32, 48, 64, 128, 180, 192, 256, 512, 1024];
const DESKTOP_ICO_SIZES = [16, 32, 48, 256];
const FAVICON_ICO_SIZES = [16, 32, 48];
const LINUX_PNG_SIZES = [48, 128, 256, 512];
const ICNS_ENTRIES = [
  ['icp4', 16],
  ['icp5', 32],
  ['icp6', 64],
  ['ic07', 128],
  ['ic08', 256],
  ['ic09', 512],
  ['ic10', 1024],
];

const rasterizePng = async (svgBuffer, size) => {
  const density = size > 512 ? Math.round((72 * size) / 512) : 144;
  return sharp(svgBuffer, { density }).resize(size, size).png({ compressionLevel: 9 }).toBuffer();
};

const buildIcoBuffer = (pngBySize, sizes) => {
  const ico = new Ico();
  for (const size of sizes) {
    ico.append(IcoImage.fromPNG(pngBySize.get(size)));
  }
  return ico.data;
};

const buildIcnsBuffer = (pngBySize) => {
  const icns = new Icns();
  for (const [osType, size] of ICNS_ENTRIES) {
    icns.append(IcnsImage.fromPNG(pngBySize.get(size), osType));
  }
  return icns.data;
};

const writeFormattedFile = async (filePath, rawContent) => {
  const config = (await prettier.resolveConfig(filePath)) ?? {};
  const formatted = await prettier.format(rawContent, { ...config, filepath: filePath });
  fs.writeFileSync(filePath, formatted, 'utf8');
};

const updateBootHtml = async (svgText) => {
  if (!fs.existsSync(BOOT_HTML_PATH)) return;
  const cleanSvg = svgText.trim();
  const dataUri = `data:image/svg+xml;base64,${Buffer.from(cleanSvg, 'utf8').toString('base64')}`;
  let html = fs.readFileSync(BOOT_HTML_PATH, 'utf8');
  html = html.replace(
    /<link\s+id="nv-boot-favicon"[^>]*\/?>/,
    `<link id="nv-boot-favicon" rel="icon" type="image/svg+xml" href="${dataUri}" />`,
  );
  html = html.replace(/<div class="badge">[\s\S]*?<\/div>/, `<div class="badge">${cleanSvg}</div>`);
  await writeFormattedFile(BOOT_HTML_PATH, html);
};

const main = async () => {
  if (!fs.existsSync(SOURCE_SVG_PATH)) {
    throw new Error(`Master SVG not found at ${SOURCE_SVG_PATH}`);
  }
  const svgText = fs.readFileSync(SOURCE_SVG_PATH, 'utf8');
  const svgBuffer = Buffer.from(svgText, 'utf8');
  fs.mkdirSync(DESKTOP_ICONS_DIR, { recursive: true });
  fs.mkdirSync(WEB_ASSETS_DIR, { recursive: true });

  const pngBySize = new Map();
  for (const size of RASTER_SIZES) {
    pngBySize.set(size, await rasterizePng(svgBuffer, size));
  }

  fs.writeFileSync(path.join(DESKTOP_ICONS_DIR, 'notion-vault.svg'), svgText, 'utf8');
  fs.writeFileSync(path.join(DESKTOP_ICONS_DIR, 'notion-vault.png'), pngBySize.get(512));
  fs.writeFileSync(path.join(DESKTOP_ICONS_DIR, 'notion-vault.ico'), buildIcoBuffer(pngBySize, DESKTOP_ICO_SIZES));
  fs.writeFileSync(path.join(DESKTOP_ICONS_DIR, 'notion-vault.icns'), buildIcnsBuffer(pngBySize));
  for (const size of LINUX_PNG_SIZES) {
    fs.writeFileSync(path.join(DESKTOP_ICONS_DIR, `notion-vault-${size}.png`), pngBySize.get(size));
  }

  fs.writeFileSync(path.join(WEB_ASSETS_DIR, 'favicon.svg'), svgText, 'utf8');
  fs.writeFileSync(path.join(WEB_ASSETS_DIR, 'favicon.ico'), buildIcoBuffer(pngBySize, FAVICON_ICO_SIZES));
  fs.writeFileSync(path.join(WEB_ASSETS_DIR, 'apple-touch-icon.png'), pngBySize.get(180));
  fs.writeFileSync(path.join(WEB_ASSETS_DIR, 'icon-192.png'), pngBySize.get(192));
  fs.writeFileSync(path.join(WEB_ASSETS_DIR, 'icon-512.png'), pngBySize.get(512));

  const manifest = {
    name: 'Notion Vault',
    short_name: 'Notion Vault',
    start_url: '/',
    display: 'standalone',
    background_color: '#191919',
    theme_color: '#1360be',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml' },
    ],
  };
  await writeFormattedFile(path.join(WEB_ASSETS_DIR, 'site.webmanifest'), JSON.stringify(manifest, null, 2));
  await updateBootHtml(svgText);
};

await main();
