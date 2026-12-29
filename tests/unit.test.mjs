import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AnnotationStore } from '../src/viewer/annotationStore.js';
import { savePdf, isWinAnsiSafe, mapPointToPdf } from '../src/viewer/pdfSaver.js';
import { splitJsonFrames, ChunkReassembler, bytesToBase64, base64ToBytes } from '../src/native/bridge.js';
import { STRINGS } from '../src/i18n/strings.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(os.homedir(), '.local', 'bin', 'paperbat-cli');
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function computeExtensionId(publicKeyDer) {
  const hash = crypto.createHash('sha256').update(publicKeyDer).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    const byte = hash[i];
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

test('AnnotationStore: CRUD, page ops, and undo/redo integrity', () => {
  const store = new AnnotationStore();
  store.loadDocument([
    { sourceDocIndex: 0, sourcePageIndex: 0, widthPt: 595, heightPt: 842 },
    { sourceDocIndex: 0, sourcePageIndex: 1, widthPt: 595, heightPt: 842 },
    { sourceDocIndex: 0, sourcePageIndex: 2, widthPt: 595, heightPt: 842 },
  ], { title: 'Initial' });

  const p0 = store.pages[0].id;
  const ann = store.addAnnotation(p0, { type: 'text', x: 0.1, y: 0.2, text: 'Hello', fontSize: 14 });
  assert.equal(store.getAnnotations(p0).length, 1);
  assert.equal(store.isDirty, true);

  store.updateAnnotation(p0, ann.id, { text: 'Updated', color: '#1473e6' });
  assert.equal(store.getAnnotations(p0)[0].text, 'Updated');

  store.rotatePages([p0], 90);
  assert.equal(store.getPage(p0).rotation, 90);
  assert.deepEqual(store.getEffectiveDimensions(store.getPage(p0)), { widthPt: 842, heightPt: 595 });

  store.reorderPage(0, 2);
  assert.equal(store.pages[2].id, p0);

  const blank = store.insertBlankAfter(p0);
  assert.equal(store.pages.length, 4);
  assert.equal(blank.isBlank, true);

  store.duplicatePages([blank.id]);
  assert.equal(store.pages.length, 5);

  assert.equal(store.deletePages([blank.id]), true);
  assert.equal(store.pages.length, 4);

  // Undo deletes -> back to 5 pages
  assert.equal(store.undo(), true);
  assert.equal(store.pages.length, 5);
  assert.equal(store.canRedo(), true);
  assert.equal(store.redo(), true);
  assert.equal(store.pages.length, 4);
});

test('pdfSaver helpers: WinAnsi detection and coordinate rotation mapping', () => {
  assert.equal(isWinAnsiSafe('Hello Paperbat 123!'), true);
  assert.equal(isWinAnsiSafe('سلام پیپربت'), false);

  const p0 = mapPointToPdf(0.25, 0.2, 600, 800, 0);
  assert.equal(p0.x, 150);
  assert.equal(p0.y, 640);

  const p90 = mapPointToPdf(0.25, 0.2, 600, 800, 90);
  assert.equal(p90.x, 120);
  assert.equal(p90.y, 200);
});

test('pdfSaver round-trip verified by paperbat-cli inspect & text', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paperbat-saver-test-'));
  try {
    const samplePath = path.join(tmp, 'sample.pdf');
    const outPath = path.join(tmp, 'edited.pdf');
    execFileSync(CLI, ['sample', '-o', samplePath, '--pages', '3']);
    const srcBytes = new Uint8Array(fs.readFileSync(samplePath));

    const store = new AnnotationStore();
    store.loadDocument([
      { sourceDocIndex: 0, sourcePageIndex: 0, widthPt: 595, heightPt: 842 },
      { sourceDocIndex: 0, sourcePageIndex: 1, widthPt: 595, heightPt: 842 },
      { sourceDocIndex: 0, sourcePageIndex: 2, widthPt: 595, heightPt: 842 },
    ]);

    const p0 = store.pages[0].id;
    store.addAnnotation(p0, { type: 'highlight', rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.05 }], color: '#f59e0b' });
    store.addAnnotation(p0, { type: 'underline', rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.02 }], color: '#1473e6' });
    store.addAnnotation(p0, { type: 'draw', color: '#e11d48', strokeWidth: 2, points: [{ x: 0.2, y: 0.3 }, { x: 0.4, y: 0.35 }] });
    store.addAnnotation(p0, { type: 'shape', shape: 'rect', x: 0.5, y: 0.2, w: 0.2, h: 0.1, color: '#1473e6', strokeWidth: 2 });
    store.addAnnotation(p0, { type: 'redact', x: 0.1, y: 0.7, w: 0.2, h: 0.05 });
    store.addAnnotation(p0, { type: 'text', x: 0.1, y: 0.4, text: 'PAPERBAT_UNIQUE_MARKER', fontSize: 14, color: '#111111' });
    store.addAnnotation(p0, { type: 'text', x: 0.1, y: 0.5, text: 'متن فارسی آزمایشی', fontSize: 14, color: '#111111', rtl: true });
    store.addAnnotation(p0, { type: 'stamp', x: 0.55, y: 0.1, w: 0.22, h: 0.06, text: 'APPROVED', color: '#16a34a' });
    store.addAnnotation(p0, { type: 'signature', x: 0.6, y: 0.8, w: 0.2, h: 0.08, dataUrl: TINY_PNG_DATA_URL });

    store.rotatePages([p0], 90);
    store.reorderPage(0, 1);
    store.insertBlankAfter(store.pages[2].id);
    store.updateMetadata({
      title: 'Paperbat Edited Title',
      author: 'Paperbat Chrome',
      subject: 'Roundtrip Test',
      keywords: 'pdf,chrome,paperbat',
    });

    let rtlCallbackCalled = false;
    const saved = await savePdf({
      sourcePdfBuffers: [srcBytes],
      store,
      renderTextToPng: () => {
        rtlCallbackCalled = true;
        return { dataUrl: TINY_PNG_DATA_URL, widthPt: 100, heightPt: 24 };
      },
    });

    assert.equal(rtlCallbackCalled, true);
    fs.writeFileSync(outPath, saved);

    const inspectJson = execFileSync(CLI, ['inspect', outPath, '--json'], { encoding: 'utf8' });
    const info = JSON.parse(inspectJson);
    assert.equal(info.page_count, 4);
    assert.equal(info.title, 'Paperbat Edited Title');
    assert.equal(info.author, 'Paperbat Chrome');

    const extractedText = execFileSync(CLI, ['text', outPath], { encoding: 'utf8' });
    assert.match(extractedText, /PAPERBAT_UNIQUE_MARKER/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('NativeBridge chunking splits >1.2 MiB payload cleanly and reassembles identically', () => {
  const raw = crypto.randomBytes(960 * 1024); // ~1.28 MiB base64
  const b64 = bytesToBase64(raw);
  assert.ok(b64.length > 1_200_000);

  const payload = { id: 'req-big', action: 'compress', dataBase64: b64 };
  const frames = splitJsonFrames(payload, 'req-big');
  assert.ok(frames.length >= 3);
  for (const f of frames) {
    assert.equal(f.type, 'chunk');
    assert.ok(JSON.stringify(f).length <= 700 * 1024);
  }

  const reassembler = new ChunkReassembler();
  let assembled = null;
  for (const f of frames) {
    assembled = reassembler.push(f);
  }
  assert.ok(assembled);
  assert.equal(assembled.id, 'req-big');
  assert.deepEqual(base64ToBytes(assembled.dataBase64), new Uint8Array(raw));
});

test('Built dist/ bundle & Chrome NativeMessagingHosts registration are valid', () => {
  const distDir = path.join(ROOT, 'dist');
  const manifestPath = path.join(distDir, 'manifest.json');
  assert.equal(fs.existsSync(manifestPath), true, 'dist/manifest.json missing');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(typeof manifest.key === 'string' && manifest.key.length > 100);

  for (const rel of [
    'background.js',
    'popup.html',
    'popup.js',
    'popup.css',
    'viewer.html',
    'viewer.js',
    'viewer.css',
    'pdf.worker.min.mjs',
    'icons/icon-32.png',
    'icons/icon-128.png',
    'icons/icon-256.png',
  ]) {
    assert.equal(fs.existsSync(path.join(distDir, rel)), true, `Missing dist/${rel}`);
  }
  assert.equal(fs.existsSync(path.join(distDir, 'cmaps')), true, 'Missing dist/cmaps');
  assert.equal(fs.existsSync(path.join(distDir, 'standard_fonts')), true, 'Missing dist/standard_fonts');

  // Strict MV3 CSP check: zero inline <script> bodies and zero inline on*= event attributes
  for (const htmlFile of ['popup.html', 'viewer.html']) {
    const html = fs.readFileSync(path.join(distDir, htmlFile), 'utf8');
    const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    for (const [, attrs, body] of inlineScripts) {
      assert.match(attrs, /\bsrc=/i, `${htmlFile} contains inline <script> without src`);
      assert.equal(body.trim(), '', `${htmlFile} contains non-empty inline <script> body`);
    }
    assert.doesNotMatch(html, /\bon[a-z]+\s*=/i, `${htmlFile} contains inline event handler attribute`);
  }

  // NativeMessagingHosts registration matches exact extension ID derived from dist/manifest.json key
  const expectedId = computeExtensionId(Buffer.from(manifest.key, 'base64'));
  const hostManifestPath = path.join(
    os.homedir(),
    '.config',
    'google-chrome',
    'NativeMessagingHosts',
    'com.paperbat.host.json'
  );
  assert.equal(fs.existsSync(hostManifestPath), true, 'NativeMessagingHosts JSON missing');
  const hostManifest = JSON.parse(fs.readFileSync(hostManifestPath, 'utf8'));
  assert.equal(hostManifest.name, 'com.paperbat.host');
  assert.ok(hostManifest.allowed_origins.includes(`chrome-extension://${expectedId}/`));
  fs.accessSync(hostManifest.path, fs.constants.X_OK);
});

test('RTL Persian rendering regression: PDF viewport and canvas strictly enforce LTR', () => {
  const distDir = path.join(ROOT, 'dist');
  const viewerHtml = fs.readFileSync(path.join(distDir, 'viewer.html'), 'utf8');
  assert.match(viewerHtml, /id="pdf-scroll-container"[^>]*\bdir="ltr"/i);
  assert.match(viewerHtml, /id="pdf-pages"[^>]*\bdir="ltr"/i);

  const viewerCss = fs.readFileSync(path.join(distDir, 'viewer.css'), 'utf8');
  for (const selector of ['.pdf-page-slot', '.pdf-canvas', '.textLayer']) {
    const escaped = selector.replace('.', '\\.');
    const blockMatch = viewerCss.match(new RegExp(`${escaped}\\s*\\{[^}]*direction\\s*:\\s*ltr`, 's'));
    assert.ok(blockMatch, `dist/viewer.css must enforce direction: ltr on ${selector}`);
  }

  const rendererSrc = fs.readFileSync(path.join(ROOT, 'src', 'viewer', 'virtualRenderer.js'), 'utf8');
  const dirAssignments = rendererSrc.match(/ctx\.direction\s*=\s*'ltr'/g) || [];
  assert.ok(dirAssignments.length >= 2, 'virtualRenderer.js must set ctx.direction = \'ltr\' in _renderPage and renderThumbnailToCanvas');
});

test('Bilingual FA/EN mode: symmetric locale keys and segmented switcher in viewer & popup', () => {
  function collectKeys(obj, prefix = '') {
    const out = [];
    for (const [k, v] of Object.entries(obj)) {
      const full = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        out.push(...collectKeys(v, full));
      } else {
        out.push(full);
      }
    }
    return out.sort();
  }

  assert.deepEqual(collectKeys(STRINGS.fa), collectKeys(STRINGS.en));

  const distDir = path.join(ROOT, 'dist');
  for (const htmlFile of ['viewer.html', 'popup.html']) {
    const html = fs.readFileSync(path.join(distDir, htmlFile), 'utf8');
    assert.match(html, /data-lang="fa"/i, `${htmlFile} missing Persian switcher button`);
    assert.match(html, /data-lang="en"/i, `${htmlFile} missing English switcher button`);
  }
});
