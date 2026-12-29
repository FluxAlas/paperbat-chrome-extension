import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { PDFDocument, PDFName } from 'pdf-lib';

import { AnnotationStore } from '../src/viewer/annotationStore.js';
import { savePdf, isWinAnsiSafe, mapPointToPdf } from '../src/viewer/pdfSaver.js';
import { splitJsonFrames, ChunkReassembler, bytesToBase64, base64ToBytes } from '../src/native/bridge.js';
import { STRINGS } from '../src/i18n/strings.js';
import {
  DEFAULT_PAGE_W,
  DEFAULT_PAGE_H,
  isStrokeDot,
  StrokeStabilizer,
  buildSvgPathD,
  eraseStrokes,
} from '../src/viewer/inkEngine.js';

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

  const viewerHtml = fs.readFileSync(path.join(distDir, 'viewer.html'), 'utf8');
  assert.match(viewerHtml, /data-tool="eraser"/i, 'viewer.html missing Eraser tool');
  assert.match(viewerHtml, /id="btn-stabilizer-toggle"/i, 'viewer.html missing Stylus Stabilizer toggle');
  assert.match(viewerHtml, /data-eraser-mode="partial"/i, 'viewer.html missing Partial/Pixel eraser mode');
  assert.match(viewerHtml, /data-eraser-mode="stroke"/i, 'viewer.html missing Whole-Stroke eraser mode');
});

function extractDecompressedPageStreams(pdfDoc, pageIndex = 0) {
  const page = pdfDoc.getPages()[pageIndex];
  const contents = page.node.get(PDFName.of('Contents'));
  const streams = [];
  const collect = (obj) => {
    const resolved = pdfDoc.context.lookup(obj);
    if (!resolved) return;
    if (Array.isArray(resolved.array)) {
      for (const item of resolved.array) collect(item);
    } else if (typeof resolved.getContents === 'function') {
      const raw = resolved.getContents();
      try {
        streams.push(zlib.inflateSync(Buffer.from(raw)).toString('latin1'));
      } catch {
        streams.push(Buffer.from(raw).toString('latin1'));
      }
    }
  };
  collect(contents);
  return streams.join('\n');
}

test('Vector ink & Xournal++ zero-length dot bug fix: vector Bezier paths and real visible dots', async () => {
  // Single-point tap & micro-jitter tap must both be detected as dots
  assert.equal(isStrokeDot([{ x: 0.5, y: 0.5 }], DEFAULT_PAGE_W, DEFAULT_PAGE_H, 4), true);
  assert.equal(
    isStrokeDot([{ x: 0.25, y: 0.25 }, { x: 0.2501, y: 0.2501 }], DEFAULT_PAGE_W, DEFAULT_PAGE_H, 4),
    true
  );
  assert.equal(
    isStrokeDot([{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.1 }], DEFAULT_PAGE_W, DEFAULT_PAGE_H, 4),
    false
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paperbat-ink-test-'));
  try {
    const store = new AnnotationStore();
    store.loadDocument([{ isBlank: true, sourceDocIndex: -1, sourcePageIndex: -1, widthPt: 400, heightPt: 400 }]);
    const pid = store.pages[0].id;

    // 1) Single-tap dot right in the center (crimson #e11d48, 8pt diameter -> clearly visible at 150 DPI)
    store.addAnnotation(pid, {
      type: 'draw',
      color: '#e11d48',
      strokeWidth: 8,
      points: [{ x: 0.5, y: 0.5 }],
      isDot: true,
    });
    // 2) Micro-jitter tap (2 points < 0.1pt apart — would be a 0-length invisible bug in Xournal++)
    store.addAnnotation(pid, {
      type: 'draw',
      color: '#1473e6',
      strokeWidth: 6,
      points: [{ x: 0.25, y: 0.25 }, { x: 0.2501, y: 0.2501 }],
    });
    // 3) Smooth multi-point stabilized vector stroke
    store.addAnnotation(pid, {
      type: 'draw',
      color: '#111827',
      strokeWidth: 3,
      smoothed: true,
      points: [
        { x: 0.1, y: 0.75 },
        { x: 0.3, y: 0.65 },
        { x: 0.5, y: 0.80 },
        { x: 0.8, y: 0.70 },
      ],
    });

    const saved = await savePdf({ sourcePdfBuffers: [], store });
    const parsedDoc = await PDFDocument.load(saved);
    const streamText = extractDecompressedPageStreams(parsedDoc, 0);

    // Must contain Round Cap (1 J), Round Join (1 j), cubic Bezier (c), stroke (S), and filled circle (f)
    assert.match(streamText, /\b1 J\b/, 'Vector stroke must set Round LineCap (1 J)');
    assert.match(streamText, /\b1 j\b/, 'Vector stroke must set Round LineJoin (1 j)');
    assert.match(streamText, /\bc\b/, 'Vector curves and circle dots must use cubic Bezier operators');
    assert.match(streamText, /\bS\b/, 'Vector stroke must be stroked');
    assert.match(streamText, /\bf\b/, 'Dot must be emitted as filled vector circle (not 0-length stroke)');

    // Must NOT embed any raster XObject images for pure vector ink
    const resDict = parsedDoc.getPages()[0].node.Resources();
    const xobjs = resDict ? resDict.get(PDFName.of('XObject')) : null;
    assert.equal(!xobjs || xobjs.dict.size === 0, true, 'Pure vector draw strokes must not emit raster XObject images');

    // Render with real PDF rasterizer (paperbat-cli / hayro) and verify the center dot pixel is crimson!
    const pdfPath = path.join(tmp, 'dots.pdf');
    const imgDir = path.join(tmp, 'imgs');
    fs.mkdirSync(imgDir);
    fs.writeFileSync(pdfPath, saved);
    execFileSync(CLI, ['to-images', pdfPath, '-o', imgDir, '--dpi', '150']);
    const pngFile = fs.readdirSync(imgDir).find((f) => f.endsWith('.png'));
    assert.ok(pngFile, 'paperbat-cli to-images must produce a PNG');

    // Sample center pixel via Python stdlib (no extra deps) or zlib: confirm non-white crimson dot rendered!
    const pixelOut = execFileSync(
      'python3',
      [
        '-c',
        `import struct, zlib, sys
data = open(sys.argv[1], 'rb').read()
pos = 8; w = h = bit = col = 0; idat = bytearray()
while pos < len(data):
    ln = struct.unpack('>I', data[pos:pos+4])[0]
    t = data[pos+4:pos+8]
    chunk = data[pos+8:pos+8+ln]
    pos += 12 + ln
    if t == b'IHDR': w, h, bit, col = struct.unpack('>IIBB', chunk[:10])
    elif t == b'IDAT': idat.extend(chunk)
raw = zlib.decompress(bytes(idat))
bpp = 4 if col == 6 else 3
stride = w * bpp
prev = bytearray(stride)
rows = []
idx = 0
for y in range(h):
    flt = raw[idx]; idx += 1
    row = bytearray(raw[idx:idx+stride]); idx += stride
    for i in range(stride):
        a = row[i-bpp] if i >= bpp else 0
        b = prev[i]
        c = prev[i-bpp] if i >= bpp else 0
        if flt == 1: row[i] = (row[i] + a) & 255
        elif flt == 2: row[i] = (row[i] + b) & 255
        elif flt == 3: row[i] = (row[i] + ((a + b) >> 1)) & 255
        elif flt == 4:
            p = a + b - c
            pa, pb, pc = abs(p-a), abs(p-b), abs(p-c)
            pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
            row[i] = (row[i] + pr) & 255
    rows.append(row); prev = row
cx, cy = w // 2, h // 2
off = cx * bpp
print(f'{rows[cy][off]},{rows[cy][off+1]},{rows[cy][off+2]}')`,
        path.join(imgDir, pngFile),
      ],
      { encoding: 'utf8' }
    ).trim();
    const [r, g, b] = pixelOut.split(',').map(Number);
    assert.ok(r > 180 && g < 80 && b < 110, `Expected crimson dot at page center, got rgb(${r},${g},${b})`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stylus Stabilizer: reduces tremor when ON, preserves sharp corners & dots, raw when OFF', () => {
  // 1) Shaky horizontal line with high-frequency hand tremor
  const noisy = [];
  for (let i = 0; i <= 40; i++) {
    const t = i / 40;
    const jitter = (i % 2 === 0 ? 1 : -1) * 0.008; // ~6.7pt vertical tremor
    noisy.push({ x: 0.1 + t * 0.8, y: 0.5 + (i === 0 || i === 40 ? 0 : jitter) });
  }

  const stabOn = new StrokeStabilizer({ enabled: true, strength: 'strong', vw: 600, vh: 800, strokeWidth: 2.5 });
  stabOn.start(noisy[0]);
  for (let i = 1; i < noisy.length - 1; i++) stabOn.push(noisy[i]);
  const resOn = stabOn.finish(noisy[noisy.length - 1]);

  const stabOff = new StrokeStabilizer({ enabled: false, vw: 600, vh: 800, strokeWidth: 2.5 });
  stabOff.start(noisy[0]);
  for (let i = 1; i < noisy.length - 1; i++) stabOff.push(noisy[i]);
  const resOff = stabOff.finish(noisy[noisy.length - 1]);

  const rmsY = (pts) => Math.sqrt(pts.reduce((acc, p) => acc + Math.pow((p.y - 0.5) * 800, 2), 0) / pts.length);
  assert.equal(resOn.isDot, false);
  assert.equal(resOn.smoothed, true);
  assert.equal(resOff.smoothed, false);
  assert.ok(rmsY(resOn.points) < rmsY(resOff.points) * 0.5, `Stabilizer must cut jitter: on=${rmsY(resOn.points)} off=${rmsY(resOff.points)}`);

  // 2) Sharp 90-degree L-corner preservation (important for Persian letters د، ک، ر)
  const cornerPts = [
    { x: 0.2, y: 0.2 },
    { x: 0.2, y: 0.3 },
    { x: 0.2, y: 0.4 },
    { x: 0.2, y: 0.5 },
    { x: 0.3, y: 0.5 },
    { x: 0.4, y: 0.5 },
    { x: 0.5, y: 0.5 },
  ];
  const stabCorner = new StrokeStabilizer({ enabled: true, strength: 'medium', vw: 600, vh: 800, strokeWidth: 2.5 });
  stabCorner.start(cornerPts[0]);
  for (let i = 1; i < cornerPts.length - 1; i++) stabCorner.push(cornerPts[i]);
  const resCorner = stabCorner.finish(cornerPts[cornerPts.length - 1]);
  const minDistToCorner = Math.min(...resCorner.points.map((p) => Math.hypot((p.x - 0.2) * 600, (p.y - 0.5) * 800)));
  assert.ok(minDistToCorner < 16, `Sharp corner should stay close to (0.2, 0.5), dist=${minDistToCorner}`);

  // 3) Single tap with stabilizer ON must still emit a dot (never eaten!)
  const stabDot = new StrokeStabilizer({ enabled: true, strength: 'strong', vw: 600, vh: 800, strokeWidth: 3 });
  stabDot.start({ x: 0.42, y: 0.63 });
  const resDot = stabDot.finish({ x: 0.42, y: 0.63 });
  assert.equal(resDot.isDot, true);
  assert.equal(resDot.points.length, 1);

  // SVG path helper sanity: smoothed multi-point corner produces Q curves, straight 2-pt line stays compact M..L
  assert.match(buildSvgPathD(resCorner.points, 600, 800, true), /^M .* Q .* L /);
  assert.match(buildSvgPathD(resOn.points, 600, 800, true), /^M .* L /);
});

test('Two-mode Eraser: Partial (area vector split) and Whole-Stroke (Microsoft Edge style)', async () => {
  const vw = 600;
  const vh = 800;
  const baseAnns = [
    {
      id: 'stroke-a',
      type: 'draw',
      color: '#1473e6',
      strokeWidth: 3,
      smoothed: false,
      points: [{ x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 }],
    },
    {
      id: 'stroke-b',
      type: 'draw',
      color: '#16a34a',
      strokeWidth: 3,
      smoothed: false,
      points: [{ x: 0.1, y: 0.8 }, { x: 0.9, y: 0.8 }],
    },
    {
      id: 'dot-c',
      type: 'draw',
      color: '#e11d48',
      strokeWidth: 4,
      isDot: true,
      points: [{ x: 0.5, y: 0.5 }],
    },
  ];

  // Mode 1: Partial / Area Eraser cutting right through the middle of stroke-a and dot-c
  const partialRes = eraseStrokes(baseAnns, { x: 0.5, y: 0.45 }, { x: 0.5, y: 0.55 }, 20, 'partial', vw, vh);
  assert.equal(partialRes.changed, true);
  // dot-c removed, stroke-b untouched, stroke-a split cleanly into 2 vector pieces -> total 3 draw annotations
  assert.equal(partialRes.annotations.length, 3);
  const splitPieces = partialRes.annotations.filter((a) => a.color === '#1473e6');
  assert.equal(splitPieces.length, 2, 'Partial eraser must split horizontal stroke cleanly into 2 vector sub-strokes');
  for (const piece of splitPieces) {
    for (const pt of piece.points) {
      const distFromCutCenter = Math.hypot((pt.x - 0.5) * vw, (pt.y - 0.5) * vh);
      assert.ok(distFromCutCenter >= 19.5, `No surviving point may remain inside erased circle, dist=${distFromCutCenter}`);
    }
  }
  assert.ok(partialRes.annotations.some((a) => a.id === 'stroke-b'), 'Untouched stroke-b must remain intact');
  assert.ok(!partialRes.annotations.some((a) => a.id === 'dot-c'), 'dot-c inside eraser area must be deleted');

  // Verify partially erased vector strokes still save cleanly to a valid PDF
  const store = new AnnotationStore();
  store.loadDocument([{ isBlank: true, sourceDocIndex: -1, sourcePageIndex: -1, widthPt: vw, heightPt: vh }]);
  store.replacePageAnnotations(store.pages[0].id, partialRes.annotations);
  const pdfBytes = await savePdf({ sourcePdfBuffers: [], store });
  assert.ok(pdfBytes.length > 200);

  // Mode 2: Whole-Stroke Eraser (Microsoft Edge style) touching stroke-a + dot-c
  const strokeRes = eraseStrokes(baseAnns, { x: 0.5, y: 0.49 }, { x: 0.5, y: 0.51 }, 12, 'stroke', vw, vh);
  assert.equal(strokeRes.changed, true);
  assert.equal(strokeRes.annotations.length, 1);
  assert.equal(strokeRes.annotations[0].id, 'stroke-b');
});
