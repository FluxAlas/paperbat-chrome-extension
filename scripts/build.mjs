import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'src');
const distDir = path.join(root, 'dist');
const pdfjsDir = path.join(root, 'node_modules', 'pdfjs-dist');
const ortDistDir = path.join(root, 'node_modules', 'onnxruntime-web', 'dist');

// IMPORTANT: Never delete `distDir` recursively!
// Deleting the directory inode causes Google Chrome to drop unpacked extensions on restart/reload.
// Instead, update files atomically in-place while keeping `dist/` and `manifest.json` continuously valid.
fs.mkdirSync(path.join(distDir, 'icons'), { recursive: true });
fs.mkdirSync(path.join(distDir, 'ort'), { recursive: true });

function atomicCopyFile(src, dest) {
  const tmp = `${dest}.tmp-${process.pid}`;
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dest);
}

async function atomicBundle(opts) {
  const finalOut = opts.outfile;
  const tmpOut = `${finalOut}.tmp-${process.pid}`;
  await esbuild.build({ ...opts, outfile: tmpOut });
  fs.renameSync(tmpOut, finalOut);
}

// Bundle JS entry points with esbuild (100% standalone MV3 CSP-safe, zero eval, minified)
// Note: `mathRenderer.js` and `ocr.worker.js` are separate bundles so viewer startup stays instant!
await Promise.all([
  atomicBundle({
    entryPoints: [path.join(srcDir, 'background.js')],
    bundle: true,
    format: 'esm',
    target: 'chrome120',
    minify: true,
    outfile: path.join(distDir, 'background.js'),
  }),
  atomicBundle({
    entryPoints: [path.join(srcDir, 'popup.js')],
    bundle: true,
    format: 'iife',
    target: 'chrome120',
    minify: true,
    outfile: path.join(distDir, 'popup.js'),
  }),
  atomicBundle({
    entryPoints: [path.join(srcDir, 'viewer', 'app.js')],
    bundle: true,
    format: 'esm',
    target: 'chrome120',
    minify: true,
    external: ['./mathRenderer.js'],
    outfile: path.join(distDir, 'viewer.js'),
  }),
  atomicBundle({
    entryPoints: [path.join(srcDir, 'viewer', 'mathRenderer.js')],
    bundle: true,
    format: 'esm',
    target: 'chrome120',
    minify: true,
    outfile: path.join(distDir, 'mathRenderer.js'),
  }),
  atomicBundle({
    entryPoints: [path.join(srcDir, 'viewer', 'ocr', 'ocr.worker.js')],
    bundle: true,
    format: 'esm',
    target: 'chrome120',
    minify: true,
    outfile: path.join(distDir, 'ocr.worker.js'),
  }),
]);

// Copy static HTML, CSS & manifest atomically
for (const file of ['manifest.json', 'popup.html', 'popup.css', 'viewer.html', 'viewer.css']) {
  atomicCopyFile(path.join(srcDir, file), path.join(distDir, file));
}

// Copy ONLY the tiny (~25 KB) ONNX Runtime WASM JS glue file.
// The 15 MB .wasm binary and all AI model weights download strictly ON-DEMAND after install!
const ortGlueSrc = path.join(ortDistDir, 'ort-wasm-simd-threaded.mjs');
if (!fs.existsSync(ortGlueSrc)) {
  throw new Error(`Missing ONNX Runtime glue at ${ortGlueSrc}`);
}
atomicCopyFile(ortGlueSrc, path.join(distDir, 'ort', 'ort-wasm-simd-threaded.mjs'));

// Copy PDF.js worker, cmaps, and standard_fonts for 100% offline rendering
const workerSrc = path.join(pdfjsDir, 'build', 'pdf.worker.min.mjs');
if (!fs.existsSync(workerSrc)) {
  throw new Error(`Missing PDF.js worker at ${workerSrc}`);
}
atomicCopyFile(workerSrc, path.join(distDir, 'pdf.worker.min.mjs'));
fs.cpSync(path.join(pdfjsDir, 'cmaps'), path.join(distDir, 'cmaps'), { recursive: true, force: true });
fs.cpSync(path.join(pdfjsDir, 'standard_fonts'), path.join(distDir, 'standard_fonts'), { recursive: true, force: true });

// Copy bundled icons from src/icons/ (completely self-contained)
for (const name of ['icon-16.png', 'icon-32.png', 'icon-48.png', 'icon-128.png', 'icon-256.png']) {
  const src = path.join(srcDir, 'icons', name);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing bundled icon: ${src}`);
  }
  atomicCopyFile(src, path.join(distDir, 'icons', name));
}

// Prune any leftover *.tmp-* files
for (const entry of fs.readdirSync(distDir)) {
  if (entry.includes('.tmp-')) {
    fs.rmSync(path.join(distDir, entry), { force: true });
  }
}

console.log('Built standalone AlasPDF (based on Paperbat) extension (in-place atomic, zero bundled AI models) -> dist/');
