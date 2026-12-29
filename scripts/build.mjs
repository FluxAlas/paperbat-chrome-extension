import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'src');
const distDir = path.join(root, 'dist');
const pdfjsDir = path.join(root, 'node_modules', 'pdfjs-dist');

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(path.join(distDir, 'icons'), { recursive: true });

// Bundle JS entry points with esbuild (100% standalone MV3 CSP-safe, zero eval, minified)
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

// Copy static HTML, CSS & manifest
for (const file of ['manifest.json', 'popup.html', 'popup.css', 'viewer.html', 'viewer.css']) {
  fs.copyFileSync(path.join(srcDir, file), path.join(distDir, file));
}

// Copy PDF.js worker, cmaps, and standard_fonts for 100% offline rendering
const workerSrc = path.join(pdfjsDir, 'build', 'pdf.worker.min.mjs');
if (!fs.existsSync(workerSrc)) {
  throw new Error(`Missing PDF.js worker at ${workerSrc}`);
}
fs.copyFileSync(workerSrc, path.join(distDir, 'pdf.worker.min.mjs'));
fs.cpSync(path.join(pdfjsDir, 'cmaps'), path.join(distDir, 'cmaps'), { recursive: true });
fs.cpSync(path.join(pdfjsDir, 'standard_fonts'), path.join(distDir, 'standard_fonts'), { recursive: true });

// Copy bundled icons from src/icons/ (completely self-contained)
for (const name of ['icon-32.png', 'icon-128.png', 'icon-256.png']) {
  const src = path.join(srcDir, 'icons', name);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing bundled icon: ${src}`);
  }
  fs.copyFileSync(src, path.join(distDir, 'icons', name));
}

console.log('Built standalone AlasPDF (based on Paperbat) extension -> dist/');
