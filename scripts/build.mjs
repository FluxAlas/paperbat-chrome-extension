import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'src');
const distDir = path.join(root, 'dist');
const pdfjsDir = path.join(root, 'node_modules', 'pdfjs-dist');
const keyFile = path.join(srcDir, 'extension-key.json');

if (!fs.existsSync(keyFile)) {
  throw new Error('Missing src/extension-key.json — run `npm run generate-key` first.');
}
const { key, extensionId } = JSON.parse(fs.readFileSync(keyFile, 'utf8'));

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(path.join(distDir, 'icons'), { recursive: true });

// Bundle JS entry points with esbuild (MV3 CSP-safe, zero eval, minified for lean footprint)
await Promise.all([
  esbuild.build({
    entryPoints: [path.join(srcDir, 'background.js')],
    bundle: true,
    format: 'esm',
    target: 'chrome120',
    minify: true,
    outfile: path.join(distDir, 'background.js'),
  }),
  esbuild.build({
    entryPoints: [path.join(srcDir, 'popup.js')],
    bundle: true,
    format: 'iife',
    target: 'chrome120',
    minify: true,
    outfile: path.join(distDir, 'popup.js'),
  }),
  esbuild.build({
    entryPoints: [path.join(srcDir, 'viewer', 'app.js')],
    bundle: true,
    format: 'esm',
    target: 'chrome120',
    minify: true,
    outfile: path.join(distDir, 'viewer.js'),
  }),
]);

// Copy static HTML & CSS
for (const file of ['popup.html', 'popup.css', 'viewer.html', 'viewer.css']) {
  fs.copyFileSync(path.join(srcDir, file), path.join(distDir, file));
}

// Inject deterministic public key into dist/manifest.json
const manifest = JSON.parse(fs.readFileSync(path.join(srcDir, 'manifest.json'), 'utf8'));
manifest.key = key;
fs.writeFileSync(path.join(distDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

// Copy PDF.js worker, cmaps, and standard_fonts for 100% offline rendering
const workerSrc = path.join(pdfjsDir, 'build', 'pdf.worker.min.mjs');
if (!fs.existsSync(workerSrc)) {
  throw new Error(`Missing PDF.js worker at ${workerSrc}`);
}
fs.copyFileSync(workerSrc, path.join(distDir, 'pdf.worker.min.mjs'));
fs.cpSync(path.join(pdfjsDir, 'cmaps'), path.join(distDir, 'cmaps'), { recursive: true });
fs.cpSync(path.join(pdfjsDir, 'standard_fonts'), path.join(distDir, 'standard_fonts'), { recursive: true });

// Copy official Paperbat icons from bundled src/icons/ (fallback to system hicolor theme)
const iconMap = [
  ['icon-32.png', '/usr/share/icons/hicolor/32x32/apps/paperbat-desktop.png'],
  ['icon-128.png', '/usr/share/icons/hicolor/128x128/apps/paperbat-desktop.png'],
  ['icon-256.png', '/usr/share/icons/hicolor/256x256/apps/paperbat-desktop.png'],
];
for (const [name, fallbackSrc] of iconMap) {
  const bundled = path.join(srcDir, 'icons', name);
  const src = fs.existsSync(bundled) ? bundled : fallbackSrc;
  if (!fs.existsSync(src)) {
    throw new Error(`Missing Paperbat icon: ${bundled} (and fallback ${fallbackSrc})`);
  }
  fs.copyFileSync(src, path.join(distDir, 'icons', name));
}

console.log(`Built Paperbat Chrome Extension -> dist/ (Extension ID: ${extensionId})`);
