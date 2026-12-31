import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { PDFDocument, PDFName, PDFArray, PDFDict, PDFHexString, PDFBool } from 'pdf-lib';

import { AnnotationStore } from '../src/viewer/annotationStore.js';
import { savePdf, extractEditableStateFromPdf, isWinAnsiSafe, mapPointToPdf } from '../src/viewer/pdfSaver.js';
import {
  PAPER_TEMPLATES,
  buildTemplatePdfBytes,
  drawTemplateToPdfPage,
} from '../src/viewer/paperTemplates.js';
import {
  canonicalizeLocalFileUrl,
  sanitizeSuggestedFilename,
  computeBufferFingerprint,
  fingerprintsMatch,
  verifyFileHandleExists,
  resolveFileInTrustedDirs,
} from '../src/viewer/fileHandleStore.js';
import { STRINGS, t as getStrings } from '../src/i18n/strings.js';
import { compareVersions } from '../src/versionUtils.js';
import {
  normalizePdfUrl,
  isLocalPdfUrl,
  isPdfHttpResponse,
  TabBypassTracker,
} from '../src/bypassManager.js';
import {
  DEFAULT_PAGE_W,
  DEFAULT_PAGE_H,
  STABILIZER_PRESETS,
  PRESSURE_PRESETS,
  computePressureWidth,
  isStrokeDot,
  buildHorizontalHighlightStroke,
  StrokeStabilizer,
  buildSvgPathD,
  eraseStrokes,
  findAnnotationsInRect,
  translateAnnotation,
  scaleAnnotationInGroup,
  computeGroupBounds,
  PageSpatialGrid,
  hitTestVectorAnnotationAt,
} from '../src/viewer/inkEngine.js';
import {
  buildDocxBytes,
  buildMarkdownBytes,
  buildHtmlBytes,
  buildPlainTextBytes,
  convertLatexToWordOmml,
  generateExtractiveSummary,
  applyWatermarkPdf,
  applyBatesPdf,
  sanitizePdfBytes,
  compressPdfBytes,
  runPreflightAudit,
} from '../src/viewer/localProTools.js';
import {
  TOOLBAR_PRESETS,
  ACCENT_PRESETS,
  createDefaultToolbarConfig,
  normalizeToolbarConfig,
  applyPresetToConfig,
  applyToolbarConfigToDom,
} from '../src/viewer/toolbarConfig.js';
import {
  normalizePersianText,
  detectDirection,
  sortBlocksReadingOrder,
  looksLikeMathExpression,
  createOcrBlock,
  createOcrDocument,
  ocrDocToStructuredPages,
} from '../src/viewer/ocr/ocrSchema.js';
import { detectHardwareProfile } from '../src/viewer/ocr/hardwareProfile.js';
import {
  MODEL_PACKS,
  ORT_WASM_SHA256,
  ORT_WASM_EXACT_BYTES,
  validateModelFileBytes,
} from '../src/viewer/ocr/modelStore.js';
import {
  preparePpocrDetTensor,
  extractBoxesFromDbMap,
  preparePpocrRecTensor,
  prepareTexoMathTensor,
  prepareMathVisionTensor,
} from '../src/viewer/ocr/preprocess.js';
import { parsePaddleDict, parsePaddleRecHeightFromYaml, decodeCtcGreedy } from '../src/viewer/ocr/engines/ppocrEngine.js';
import { parseFormulaNetTokenizer, decodeFormulaNetTokens } from '../src/viewer/ocr/engines/texoEngine.js';
import { isLocalhostEndpoint } from '../src/viewer/ocr/engines/localBridgeEngine.js';
import { buildSearchablePdf, extractOcrStateFromPdf, encodePdfUtf16BeHex } from '../src/viewer/ocr/searchablePdfBuilder.js';
import { latexToSvgString, renderLatexToPng, latexToOmml } from '../src/viewer/mathRenderer.js';
import { EditorOverlayManager } from '../src/viewer/editorOverlay.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function makeSamplePdfBytes(pageCount = 3) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    const p = doc.addPage([595.28, 841.89]);
    p.drawText(`Sample page ${i + 1} content for AlasPDF testing.`, { x: 50, y: 760, size: 14 });
  }
  return await doc.save();
}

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

test('AnnotationStore: CRUD, page ops, batch transforms, and undo/redo integrity', () => {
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

  assert.equal(store.undo(), true);
  assert.equal(store.pages.length, 5);
  assert.equal(store.canRedo(), true);
  assert.equal(store.redo(), true);
  assert.equal(store.pages.length, 4);
});

test('pdfSaver helpers & full standalone PDF round-trip', async () => {
  assert.equal(isWinAnsiSafe('Hello AlasPDF 123!'), true);
  assert.equal(isWinAnsiSafe('سلام پیپربت'), false);

  const p0Coord = mapPointToPdf(0.25, 0.2, 600, 800, 0);
  assert.equal(p0Coord.x, 150);
  assert.equal(p0Coord.y, 640);

  const srcBytes = await makeSamplePdfBytes(3);
  const store = new AnnotationStore();
  store.loadDocument([
    { sourceDocIndex: 0, sourcePageIndex: 0, widthPt: 595.28, heightPt: 841.89 },
    { sourceDocIndex: 0, sourcePageIndex: 1, widthPt: 595.28, heightPt: 841.89 },
    { sourceDocIndex: 0, sourcePageIndex: 2, widthPt: 595.28, heightPt: 841.89 },
  ]);

  const p0 = store.pages[0].id;
  store.addAnnotation(p0, { type: 'highlight', rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.05 }], color: '#f59e0b' });
  store.addAnnotation(p0, { type: 'underline', rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.02 }], color: '#1473e6' });
  store.addAnnotation(p0, { type: 'draw', color: '#e11d48', strokeWidth: 2, points: [{ x: 0.2, y: 0.3 }, { x: 0.4, y: 0.35 }] });
  store.addAnnotation(p0, { type: 'shape', shape: 'ellipse', x: 0.5, y: 0.2, w: 0.2, h: 0.15, color: '#1473e6', strokeWidth: 2 });
  store.addAnnotation(p0, { type: 'redact', x: 0.1, y: 0.7, w: 0.2, h: 0.05 });
  store.addAnnotation(p0, { type: 'text', x: 0.1, y: 0.4, text: 'ALASPDF_UNIQUE_MARKER', fontSize: 14, color: '#111111' });
  store.addAnnotation(p0, { type: 'text', x: 0.1, y: 0.5, text: 'متن فارسی آزمایشی', fontSize: 14, color: '#111111', rtl: true });
  store.addAnnotation(p0, { type: 'stamp', x: 0.55, y: 0.1, w: 0.22, h: 0.06, text: 'APPROVED', color: '#16a34a' });
  store.addAnnotation(p0, { type: 'signature', x: 0.6, y: 0.8, w: 0.2, h: 0.08, dataUrl: TINY_PNG_DATA_URL });

  store.rotatePages([p0], 90);
  store.reorderPage(0, 1);
  store.insertBlankAfter(store.pages[2].id);
  store.updateMetadata({
    title: 'AlasPDF Edited Title',
    author: 'Alas',
    subject: 'Roundtrip Test',
    keywords: 'pdf,chrome,alaspdf',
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
  const loaded = await PDFDocument.load(saved, { updateMetadata: false });
  assert.equal(loaded.getPageCount(), 4);
  assert.equal(loaded.getTitle(), 'AlasPDF Edited Title');
  assert.equal(loaded.getAuthor(), 'Alas');
  assert.equal(loaded.getCreator(), 'AlasPDF (based on Paperbat)');
  assert.equal(loaded.getProducer(), 'AlasPDF (based on Paperbat)');
  assert.equal(loaded.getPages()[1].getRotation().angle, 90);
  const stream = extractDecompressedPageStreams(loaded, 1);
  const expectedHex = Buffer.from('ALASPDF_UNIQUE_MARKER').toString('hex').toUpperCase();
  assert.match(stream, new RegExp(`<${expectedHex}>\\s*Tj`));
});

test('Built dist/ bundle is 100% standalone, rebranded to AlasPDF, and CSP-compliant', () => {
  const distDir = path.join(ROOT, 'dist');
  const manifestPath = path.join(distDir, 'manifest.json');
  assert.equal(fs.existsSync(manifestPath), true, 'dist/manifest.json missing');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'AlasPDF (based on Paperbat)');
  assert.equal(manifest.short_name, 'AlasPDF');
  assert.equal(manifest.permissions.includes('nativeMessaging'), false, 'Must NOT require nativeMessaging');
  assert.equal(typeof manifest.key, 'string', 'Manifest must include permanent public key for stable Extension ID');
  const pubDer = Buffer.from(manifest.key, 'base64');
  const hex = crypto.createHash('sha256').update(pubDer).digest('hex').slice(0, 32);
  const extId = [...hex].map((c) => String.fromCharCode('a'.charCodeAt(0) + parseInt(c, 16))).join('');
  assert.equal(extId, 'afolfnaahenmljpglmaobbagpopjdded', 'Manifest public key must map to permanent Extension ID');

  // Verify build script updates dist/ in-place (never deletes distDir out from under Chrome)
  const buildSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'build.mjs'), 'utf8');
  assert.doesNotMatch(buildSrc, /fs\.rmSync\(\s*distDir/, 'build.mjs must not delete dist/ recursively');

  for (const rel of [
    'background.js',
    'popup.html',
    'popup.js',
    'popup.css',
    'viewer.html',
    'viewer.js',
    'viewer.css',
    'pdf.worker.min.mjs',
    'icons/icon-16.png',
    'icons/icon-32.png',
    'icons/icon-48.png',
    'icons/icon-128.png',
    'icons/icon-256.png',
  ]) {
    assert.equal(fs.existsSync(path.join(distDir, rel)), true, `Missing dist/${rel}`);
  }
  assert.equal(fs.existsSync(path.join(distDir, 'cmaps')), true, 'Missing dist/cmaps');
  assert.equal(fs.existsSync(path.join(distDir, 'standard_fonts')), true, 'Missing dist/standard_fonts');

  // Strict MV3 CSP check
  for (const htmlFile of ['popup.html', 'viewer.html']) {
    const html = fs.readFileSync(path.join(distDir, htmlFile), 'utf8');
    const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    for (const [, attrs, body] of inlineScripts) {
      assert.match(attrs, /\bsrc=/i, `${htmlFile} contains inline <script> without src`);
      assert.equal(body.trim(), '', `${htmlFile} contains non-empty inline <script> body`);
    }
    assert.doesNotMatch(html, /\bon[a-z]+\s*=/i, `${htmlFile} contains inline event handler attribute`);
  }

  // Verify cute eraser SVG, 5-level stabilizer with very_low default, and Xournal++ select-region tool
  const viewerHtml = fs.readFileSync(path.join(distDir, 'viewer.html'), 'utf8');
  assert.match(viewerHtml, /class="tool-svg eraser-svg"/i, 'Eraser must use cute minimal SVG icon');
  assert.doesNotMatch(viewerHtml, /⌫/, 'Must not use Backspace glyph for Eraser');
  assert.match(viewerHtml, /data-tool="select-region"/i, 'Missing Xournal++ select-region tool');
  assert.match(viewerHtml, /<option value="very_low" selected/i, 'very_low must be default stabilizer level');
  for (const level of ['very_low', 'low', 'medium', 'high', 'very_high']) {
    assert.match(viewerHtml, new RegExp(`value="${level}"`), `Missing stabilizer level ${level}`);
  }

  // Verify live SVG ellipse preview (not a rectangle div!) and NO inline pointer cursor hijacking after drawing
  const overlaySrc = fs.readFileSync(path.join(ROOT, 'src', 'viewer', 'editorOverlay.js'), 'utf8');
  assert.match(overlaySrc, /svgEl\('ellipse'/, 'Ellipse tool must render live SVG <ellipse> preview while dragging');
  assert.doesNotMatch(overlaySrc, /\.style\.cursor\s*=\s*'pointer'/, 'Must not set inline pointer cursor on SVG hits (breaks draw cursor on stroke end)');

  // Verify pencil SVG cursor, highlighter SVG cursor, and child pointer-events isolation during Draw/Highlight/Eraser
  const viewerCss = fs.readFileSync(path.join(distDir, 'viewer.css'), 'utf8');
  assert.match(viewerCss, /\[data-tool="draw"\][^}]*cursor:\s*url\("data:image\/svg\+xml/s, 'Draw tool must use custom pencil SVG cursor');
  assert.match(viewerCss, /\[data-tool="highlight"\][^}]*cursor:\s*url\("data:image\/svg\+xml/s, 'Highlight tool must use custom highlighter SVG cursor');
  assert.match(viewerCss, /:not\(\[data-tool="select"\]\):not\(\[data-tool="select-region"\]\)[^{]*\{[^}]*pointer-events:\s*none\s*!important/s, 'Non-select tools must isolate child pointer-events & cursor');
  // Regression check: generic non-select rule MUST NOT declare high-specificity `cursor: crosshair` that overrides Draw/Highlight/Eraser
  const genericOverlayRule = viewerCss.match(/\.pdf-annot-overlay\[data-tool\]:not\(\[data-tool="select"\]\):not\(\[data-tool="hand"\]\)\s*\{[^}]*\}/s)?.[0] || '';
  assert.doesNotMatch(genericOverlayRule, /cursor\s*:\s*crosshair/i, 'High-specificity generic overlay rule must NOT set cursor: crosshair (overrides Draw/Highlight/Eraser cursors!)');
  assert.match(viewerCss, /:where\(\.pdf-annot-overlay\[data-tool\]:not\(\[data-tool="select"\]\):not\(\[data-tool="hand"\]\)\)\s*\{[^}]*cursor:\s*crosshair/s, 'Generic crosshair fallback must use zero-specificity :where()');

  // Verify dual Save buttons (Editable Save + Save Copy) exist in viewer.html
  assert.match(viewerHtml, /id="btn-save"/i, 'Missing default Save button');
  assert.match(viewerHtml, /id="btn-save-copy"/i, 'Missing Save Copy button');

  // Verify English is default UI language & update checker exists in popup
  assert.match(viewerHtml, /<html\s+lang="en"\s+dir="ltr">/i, 'viewer.html must default to English (en/ltr)');
  const popupHtml = fs.readFileSync(path.join(distDir, 'popup.html'), 'utf8');
  assert.match(popupHtml, /<html\s+lang="en"\s+dir="ltr">/i, 'popup.html must default to English (en/ltr)');
  assert.match(popupHtml, /id="check-update-btn"/i, 'popup.html must include update check button');
  assert.equal(getStrings().dir, 'ltr', 'Default i18n fallback must be English (ltr)');
  assert.equal(getStrings('fa').dir, 'rtl', 'Persian i18n must remain rtl');

  // Verify updater scripts exist for all platforms
  for (const relScript of [
    'scripts/install-linux.sh',
    'scripts/update-linux.sh',
    'scripts/uninstall-linux.sh',
    'scripts/install-macos.sh',
    'scripts/update-macos.sh',
    'scripts/install-windows.ps1',
    'scripts/update-windows.ps1',
    'scripts/package-release.mjs',
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, relScript)), true, `Missing ${relScript}`);
  }

  // Verify SemVer ordering for alpha & stable releases
  assert.ok(compareVersions('v0.1.0-alpha.2', 'v0.1.0-alpha.1') > 0);
  assert.ok(compareVersions('v0.1.0-alpha.10', 'v0.1.0-alpha.2') > 0);
  assert.ok(compareVersions('v0.1.0', 'v0.1.0-alpha.2') > 0);
  assert.ok(compareVersions('v0.1.1-alpha', 'v0.1.0-alpha.5') > 0);
  assert.ok(compareVersions('v0.1.1', 'v0.1.1-alpha') > 0);
  assert.ok(compareVersions('v0.2.0', 'v0.1.0') > 0);
  assert.equal(compareVersions('v0.1.0-alpha.2', '0.1.0-alpha.2'), 0);

  // Verify expanded fine-grained pen thickness options (>= 15 presets) + precision slider + freehand highlighter controls
  const strokeOptCount = (viewerHtml.match(/<select id="tool-stroke"[\s\S]*?<\/select>/i)?.[0].match(/<option\b/g) || []).length;
  assert.ok(strokeOptCount >= 15, `Expected >= 15 fine-grained pen sizes, got ${strokeOptCount}`);
  assert.match(viewerHtml, /id="draw-width-slider"/i, 'Missing fine-grained pen width slider');
  assert.match(viewerHtml, /id="highlight-subcontrols"/i, 'Missing freehand highlighter controls');
  assert.match(viewerHtml, /id="hl-opacity"/i, 'Missing highlighter opacity slider');
  assert.match(viewerHtml, /id="hl-width"/i, 'Missing highlighter width selector');

  // Verify fine-grained Eraser slider (down to 1pt), hardware OS eraser cursor CSS, and Low-End Mode toggle
  assert.match(viewerHtml, /id="eraser-size-slider"[^>]*min="1"/i, 'Missing fine-grained eraser slider starting at 1pt');
  assert.match(viewerHtml, /id="eraser-size-val"/i, 'Missing eraser size numeric readout');
  const eraserOptCount = (viewerHtml.match(/<select id="eraser-size"[\s\S]*?<\/select>/i)?.[0].match(/<option\b/g) || []).length;
  assert.ok(eraserOptCount >= 10, `Expected >= 10 fine-grained eraser presets, got ${eraserOptCount}`);
  assert.match(viewerHtml, /id="btn-low-end"/i, 'Missing Low-End Mode toggle in viewer topbar');
  assert.match(popupHtml, /id="low-end-toggle"/i, 'Missing Low-End Mode toggle in popup');
  assert.match(viewerHtml, /id="btn-pressure-toggle"/i, 'Missing Pen Pressure toggle button');
  assert.match(viewerHtml, /id="pressure-sensitivity-slider"/i, 'Missing Pen Pressure sensitivity slider');
  for (const spot of [25, 50, 72, 92]) {
    assert.match(viewerHtml, new RegExp(`data-pressure-val="${spot}"`), `Missing recommended pressure sweet-spot ${spot}%`);
  }
  assert.doesNotMatch(viewerHtml, /id="standalone-pill"/i, '100% Standalone pill should be removed from topbar');
  assert.match(viewerHtml, /id="btn-focus-mode"/i, 'Missing Fullscreen Writing Mode button');
  assert.match(viewerHtml, /id="focus-hover-zone"/i, 'Missing hover reveal zone for Fullscreen Writing Mode');
  assert.match(viewerHtml, /id="btn-exit-focus"/i, 'Missing Show Toolbar restore button inside hover bar');
  assert.match(viewerCss, /\.studio-root\.focus-mode(?:\[data-focus-toolbar="hide"\])?\s+\.focus-hover-zone:hover/, 'Missing CSS hover reveal rule for Fullscreen Writing Mode');
  assert.match(viewerCss, /cursor:\s*var\(--eraser-cursor/, 'Eraser must use zero-latency hardware SVG cursor CSS variable');
  assert.match(viewerCss, /\[data-perf="low"\]/, 'viewer.css must define [data-perf="low"] Low-End Mode overrides');
});

test('Freehand vector Highlighter: saves with custom opacity & Multiply blend mode and supports Eraser', async () => {
  const store = new AnnotationStore();
  store.loadDocument([{ isBlank: true, sourceDocIndex: -1, sourcePageIndex: -1, widthPt: 600, heightPt: 800 }]);
  const pid = store.pages[0].id;

  store.addAnnotation(pid, {
    type: 'draw',
    isHighlighter: true,
    color: '#fde047',
    opacity: 0.45,
    strokeWidth: 16,
    smoothed: true,
    points: [
      { x: 0.15, y: 0.3 },
      { x: 0.45, y: 0.31 },
      { x: 0.75, y: 0.3 },
    ],
  });

  // Single-tap highlighter dot must also keep Multiply + custom opacity without pdf-lib emitting an overriding /GS
  store.addAnnotation(pid, {
    type: 'draw',
    isHighlighter: true,
    isDot: true,
    color: '#fde047',
    opacity: 0.45,
    strokeWidth: 16,
    points: [{ x: 0.25, y: 0.6 }],
  });

  const saved = await savePdf({ sourcePdfBuffers: [], store });
  const loaded = await PDFDocument.load(saved, { updateMetadata: false });
  const stream = extractDecompressedPageStreams(loaded, 0);
  assert.match(stream, /\/GS_PB_A45_M gs/, 'Highlighter stroke must apply Multiply ExtGState with 45% opacity');
  assert.match(stream, /\b16 w\b/, 'Highlighter stroke must preserve its custom 16pt width');
  assert.match(stream, /\bc\b/, 'Smoothed freehand highlighter must save as cubic Bezier vector');
  assert.doesNotMatch(stream, /\/GS-\d+ gs/, 'Highlighter dot must not emit an overriding opaque pdf-lib ExtGState');

  // Verify the ExtGState dict actually sets CA=0.45, ca=0.45 and BM=/Multiply
  const extGs = loaded.getPages()[0].node.Resources().get(PDFName.of('ExtGState'));
  const gsRef = extGs.get(PDFName.of('GS_PB_A45_M'));
  const gsDict = loaded.context.lookup(gsRef);
  assert.equal(gsDict.get(PDFName.of('BM')).toString(), '/Multiply');
  assert.ok(Math.abs(gsDict.get(PDFName.of('CA')).asNumber() - 0.45) < 1e-6);
  assert.ok(Math.abs(gsDict.get(PDFName.of('ca')).asNumber() - 0.45) < 1e-6);

  // Verify partial eraser cleanly splits freehand highlighter strokes too
  const erased = eraseStrokes(store.getAnnotations(pid), { x: 0.45, y: 0.25 }, { x: 0.45, y: 0.35 }, 18, 'partial', 600, 800);
  assert.equal(erased.changed, true);
  assert.equal(erased.annotations.length, 3);
  assert.equal(erased.annotations[0].isHighlighter, true);
  assert.equal(erased.annotations[0].opacity, 0.45);
});

test('RTL Persian rendering regression & symmetric FA/EN bilingual dictionaries', () => {
  const distDir = path.join(ROOT, 'dist');
  const viewerHtml = fs.readFileSync(path.join(distDir, 'viewer.html'), 'utf8');
  assert.match(viewerHtml, /id="pdf-scroll-container"[^>]*\bdir="ltr"/i);
  assert.match(viewerHtml, /id="pdf-pages"[^>]*\bdir="ltr"/i);

  const viewerCss = fs.readFileSync(path.join(distDir, 'viewer.css'), 'utf8');
  for (const selector of ['.pdf-page-slot', '.pdf-canvas', '.textLayer']) {
    const escaped = selector.replace('.', '\\.');
    assert.ok(viewerCss.match(new RegExp(`${escaped}\\s*\\{[^}]*direction\\s*:\\s*ltr`, 's')), `Missing LTR on ${selector}`);
  }

  const rendererSrc = fs.readFileSync(path.join(ROOT, 'src', 'viewer', 'virtualRenderer.js'), 'utf8');
  assert.ok((rendererSrc.match(/ctx\.direction\s*=\s*'ltr'/g) || []).length >= 2);

  function collectKeys(obj, prefix = '') {
    const out = [];
    for (const [k, v] of Object.entries(obj)) {
      const full = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) out.push(...collectKeys(v, full));
      else out.push(full);
    }
    return out.sort();
  }
  assert.deepEqual(collectKeys(STRINGS.fa), collectKeys(STRINGS.en));
  assert.match(STRINGS.fa.ink.stabVeryHigh, /خطوط صاف|اشکال هندسی/);
  assert.match(STRINGS.en.ink.stabVeryHigh, /Straight Lines|Geometric Shapes/i);
});

test('Vector ink & Xournal++ zero-length dot bug fix: vector Bezier paths and real visible dots', async () => {
  assert.equal(isStrokeDot([{ x: 0.5, y: 0.5 }], DEFAULT_PAGE_W, DEFAULT_PAGE_H, 4), true);
  assert.equal(isStrokeDot([{ x: 0.25, y: 0.25 }, { x: 0.2501, y: 0.2501 }], DEFAULT_PAGE_W, DEFAULT_PAGE_H, 4), true);
  assert.equal(isStrokeDot([{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.1 }], DEFAULT_PAGE_W, DEFAULT_PAGE_H, 4), false);

  const store = new AnnotationStore();
  store.loadDocument([{ isBlank: true, sourceDocIndex: -1, sourcePageIndex: -1, widthPt: 400, heightPt: 400 }]);
  const pid = store.pages[0].id;

  store.addAnnotation(pid, { type: 'draw', color: '#e11d48', strokeWidth: 8, points: [{ x: 0.5, y: 0.5 }], isDot: true });
  store.addAnnotation(pid, { type: 'draw', color: '#1473e6', strokeWidth: 6, points: [{ x: 0.25, y: 0.25 }, { x: 0.2501, y: 0.2501 }] });
  store.addAnnotation(pid, {
    type: 'draw',
    color: '#111827',
    strokeWidth: 3,
    smoothed: true,
    points: [{ x: 0.1, y: 0.75 }, { x: 0.3, y: 0.65 }, { x: 0.5, y: 0.80 }, { x: 0.8, y: 0.70 }],
  });

  const saved = await savePdf({ sourcePdfBuffers: [], store });
  const parsedDoc = await PDFDocument.load(saved);
  const streamText = extractDecompressedPageStreams(parsedDoc, 0);

  assert.match(streamText, /\b1 J\b/);
  assert.match(streamText, /\b1 j\b/);
  assert.match(streamText, /\bc\b/);
  assert.match(streamText, /\bS\b/);
  assert.match(streamText, /\bf\b/);

  const resDict = parsedDoc.getPages()[0].node.Resources();
  const xobjs = resDict ? resDict.get(PDFName.of('XObject')) : null;
  assert.equal(!xobjs || xobjs.dict.size === 0, true, 'Vector draw strokes must not emit raster XObjects');

  // Optional visual pixel check when paperbat-cli happens to be present locally
  const localCli = path.join(os.homedir(), '.local', 'bin', 'paperbat-cli');
  if (fs.existsSync(localCli)) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alaspdf-dot-'));
    try {
      const pdfPath = path.join(tmp, 'dots.pdf');
      const imgDir = path.join(tmp, 'imgs');
      fs.mkdirSync(imgDir);
      fs.writeFileSync(pdfPath, saved);
      execFileSync(localCli, ['to-images', pdfPath, '-o', imgDir, '--dpi', '150']);
      const pngFile = fs.readdirSync(imgDir).find((f) => f.endsWith('.png'));
      assert.ok(pngFile);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('5-level Stylus Stabilizer: very_low preserves Persian س teeth, very_high snaps lines & circles', () => {
  assert.deepEqual(Object.keys(STABILIZER_PRESETS), ['very_low', 'low', 'medium', 'high', 'very_high']);

  // 1) Persian letter 'س' (3 small teeth: ~5pt wide, ~4pt tall) in `very_low` (default) MUST preserve all teeth!
  const vw = 600;
  const vh = 800;
  const seenTeethPt = [
    { x: 300, y: 200 }, { x: 298, y: 204 }, { x: 295, y: 204 }, { x: 293, y: 200 },
    { x: 291, y: 204 }, { x: 288, y: 204 }, { x: 286, y: 200 },
    { x: 284, y: 204 }, { x: 281, y: 204 }, { x: 279, y: 200 },
    { x: 276, y: 208 }, { x: 270, y: 211 }, { x: 263, y: 207 }, { x: 261, y: 201 },
  ].map((p) => ({ x: p.x / vw, y: p.y / vh }));

  const stabVLow = new StrokeStabilizer({ enabled: true, strength: 'very_low', vw, vh, strokeWidth: 2 });
  stabVLow.start(seenTeethPt[0]);
  for (let i = 1; i < seenTeethPt.length - 1; i++) stabVLow.push(seenTeethPt[i]);
  const resSeen = stabVLow.finish(seenTeethPt[seenTeethPt.length - 1]);
  assert.equal(resSeen.isDot, false);
  assert.ok(resSeen.points.length >= 10, `very_low must preserve Persian س teeth detail, got ${resSeen.points.length} pts`);
  const ys = resSeen.points.slice(0, 10).map((p) => p.y * vh);
  const ySpan = Math.max(...ys) - Math.min(...ys);
  assert.ok(ySpan >= 2.2, `very_low must keep س teeth vertical amplitude intact, got ${ySpan}pt`);

  // 2) `very_high` snaps a slightly wobbly hand-drawn straight line to a clean 2-point straight vector line
  const wobblyLine = [];
  for (let i = 0; i <= 30; i++) {
    const t = i / 30;
    wobblyLine.push({ x: (100 + t * 220) / vw, y: (300 + Math.sin(i * 0.8) * 3) / vh });
  }
  const stabLine = new StrokeStabilizer({ enabled: true, strength: 'very_high', vw, vh, strokeWidth: 2.5 });
  stabLine.start(wobblyLine[0]);
  for (let i = 1; i < wobblyLine.length - 1; i++) stabLine.push(wobblyLine[i]);
  const resLine = stabLine.finish(wobblyLine[wobblyLine.length - 1]);
  assert.equal(resLine.snappedShape, 'line');
  assert.equal(resLine.points.length, 2);

  // 3) `very_high` snaps a hand-drawn circle into a crisp geometric circle
  const handCircle = [];
  for (let i = 0; i <= 36; i++) {
    const a = (i / 36) * Math.PI * 2;
    const r = 60 + Math.sin(i * 2) * 3.5;
    handCircle.push({ x: (300 + Math.cos(a) * r) / vw, y: (400 + Math.sin(a) * r) / vh });
  }
  const stabCirc = new StrokeStabilizer({ enabled: true, strength: 'very_high', vw, vh, strokeWidth: 2.5 });
  stabCirc.start(handCircle[0]);
  for (let i = 1; i < handCircle.length - 1; i++) stabCirc.push(handCircle[i]);
  const resCirc = stabCirc.finish(handCircle[handCircle.length - 1]);
  assert.equal(resCirc.snappedShape, 'ellipse');
  assert.ok(resCirc.points.length >= 40);

  // 4) Single tap never eaten even in very_high
  const stabTap = new StrokeStabilizer({ enabled: true, strength: 'very_high', vw, vh, strokeWidth: 3 });
  stabTap.start({ x: 0.4, y: 0.6 });
  assert.equal(stabTap.finish({ x: 0.4, y: 0.6 }).isDot, true);

  assert.match(buildSvgPathD(resSeen.points, vw, vh, true), /^M .* Q .* L /);
});

test('Xournal++-style Region Selection: box hit-testing, multi-move, resize & single Undo', () => {
  const vw = 600;
  const vh = 800;
  const store = new AnnotationStore();
  store.loadDocument([{ isBlank: true, sourceDocIndex: -1, sourcePageIndex: -1, widthPt: vw, heightPt: vh }]);
  const pid = store.pages[0].id;

  const s1 = store.addAnnotation(pid, { type: 'draw', color: '#1473e6', strokeWidth: 2, points: [{ x: 0.2, y: 0.2 }, { x: 0.3, y: 0.25 }] });
  const d1 = store.addAnnotation(pid, { type: 'draw', color: '#1473e6', strokeWidth: 3, isDot: true, points: [{ x: 0.25, y: 0.18 }] });
  const far = store.addAnnotation(pid, { type: 'draw', color: '#e11d48', strokeWidth: 2, points: [{ x: 0.75, y: 0.75 }, { x: 0.85, y: 0.85 }] });

  const selectedIds = findAnnotationsInRect(store.getAnnotations(pid), { x: 0.15, y: 0.15, w: 0.2, h: 0.15 }, vw, vh);
  assert.deepEqual(selectedIds.sort(), [s1.id, d1.id].sort());
  assert.equal(selectedIds.includes(far.id), false);

  // Move selected group by (+0.2, +0.3) in one batch
  store.updateAnnotationsBatch(pid, selectedIds, (a) => translateAnnotation(a, 0.2, 0.3));
  const movedS1 = store.getAnnotations(pid).find((a) => a.id === s1.id);
  const movedD1 = store.getAnnotations(pid).find((a) => a.id === d1.id);
  const untouchedFar = store.getAnnotations(pid).find((a) => a.id === far.id);
  assert.ok(Math.abs(movedS1.points[0].x - 0.4) < 1e-6);
  assert.ok(Math.abs(movedD1.points[0].y - 0.48) < 1e-6);
  assert.ok(Math.abs(untouchedFar.points[0].x - 0.75) < 1e-6);

  // Scale group proportionally
  const oldBox = computeGroupBounds([movedS1, movedD1], vw, vh);
  const newBox = { minX: oldBox.minX, minY: oldBox.minY, maxX: oldBox.maxX + 0.1, maxY: oldBox.maxY + 0.1 };
  const scaled = scaleAnnotationInGroup(movedS1, oldBox, newBox);
  assert.ok(scaled.points[1].x > movedS1.points[1].x);

  // Single Undo restores original coordinates of both strokes
  assert.equal(store.undo(), true);
  const restoredS1 = store.getAnnotations(pid).find((a) => a.id === s1.id);
  assert.ok(Math.abs(restoredS1.points[0].x - 0.2) < 1e-6);
});

test('Two-mode Eraser: Partial (area vector split) and Whole-Stroke (Microsoft Edge style)', async () => {
  const vw = 600;
  const vh = 800;
  const baseAnns = [
    { id: 'stroke-a', type: 'draw', color: '#1473e6', strokeWidth: 3, smoothed: false, points: [{ x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 }] },
    { id: 'stroke-b', type: 'draw', color: '#16a34a', strokeWidth: 3, smoothed: false, points: [{ x: 0.1, y: 0.8 }, { x: 0.9, y: 0.8 }] },
    { id: 'dot-c', type: 'draw', color: '#e11d48', strokeWidth: 4, isDot: true, points: [{ x: 0.5, y: 0.5 }] },
  ];

  const partialRes = eraseStrokes(baseAnns, { x: 0.5, y: 0.45 }, { x: 0.5, y: 0.55 }, 20, 'partial', vw, vh);
  assert.equal(partialRes.changed, true);
  assert.equal(partialRes.annotations.length, 3);
  const splitPieces = partialRes.annotations.filter((a) => a.color === '#1473e6');
  assert.equal(splitPieces.length, 2);
  for (const piece of splitPieces) {
    for (const pt of piece.points) {
      assert.ok(Math.hypot((pt.x - 0.5) * vw, (pt.y - 0.5) * vh) >= 19.5);
    }
  }

  const strokeRes = eraseStrokes(baseAnns, { x: 0.5, y: 0.49 }, { x: 0.5, y: 0.51 }, 12, 'stroke', vw, vh);
  assert.equal(strokeRes.changed, true);
  assert.equal(strokeRes.annotations.length, 1);
  assert.equal(strokeRes.annotations[0].id, 'stroke-b');
});

test('Universal Eraser: erases Underline, Strikeout, Box Highlight, Circle/Rect/Line/Arrow, Text, Note, Stamp, Redact & Image', () => {
  const vw = 600;
  const vh = 800;

  // 1) Underline & Strikeout: partial split into 2 rects, whole-stroke deletes completely
  const underline = { id: 'u1', type: 'underline', color: '#1473e6', strokeWidth: 2, rects: [{ x: 0.1, y: 0.2, w: 0.8, h: 0.03 }] };
  const strikeout = { id: 's1', type: 'strikeout', color: '#e11d48', strokeWidth: 2, rects: [{ x: 0.1, y: 0.35, w: 0.8, h: 0.04 }] };
  const boxHl = { id: 'h1', type: 'highlight', color: '#fde047', opacity: 0.35, rects: [{ x: 0.1, y: 0.5, w: 0.8, h: 0.04 }] };

  const uPartial = eraseStrokes([underline], { x: 0.5, y: 0.21 }, { x: 0.5, y: 0.25 }, 16, 'partial', vw, vh);
  assert.equal(uPartial.changed, true);
  assert.equal(uPartial.annotations.length, 1);
  assert.equal(uPartial.annotations[0].type, 'underline');
  assert.equal(uPartial.annotations[0].rects.length, 2);

  const uWhole = eraseStrokes([underline], { x: 0.5, y: 0.21 }, { x: 0.5, y: 0.25 }, 16, 'stroke', vw, vh);
  assert.equal(uWhole.changed, true);
  assert.equal(uWhole.annotations.length, 0);

  const sPartial = eraseStrokes([strikeout], { x: 0.5, y: 0.36 }, { x: 0.5, y: 0.38 }, 16, 'partial', vw, vh);
  assert.equal(sPartial.changed, true);
  assert.equal(sPartial.annotations[0].rects.length, 2);

  const sWhole = eraseStrokes([strikeout], { x: 0.5, y: 0.37 }, { x: 0.5, y: 0.37 }, 16, 'stroke', vw, vh);
  assert.equal(sWhole.changed, true);
  assert.equal(sWhole.annotations.length, 0);

  const hPartial = eraseStrokes([boxHl], { x: 0.5, y: 0.52 }, { x: 0.5, y: 0.52 }, 16, 'partial', vw, vh);
  assert.equal(hPartial.changed, true);
  assert.equal(hPartial.annotations[0].rects.length, 2);

  const hWhole = eraseStrokes([boxHl], { x: 0.5, y: 0.52 }, { x: 0.5, y: 0.52 }, 16, 'stroke', vw, vh);
  assert.equal(hWhole.changed, true);
  assert.equal(hWhole.annotations.length, 0);

  // 2) Circle (ellipse): hollow center is NOT erased, touching ring carves 1 stitched open arc in partial mode or deletes whole circle in stroke mode
  const circle = { id: 'c1', type: 'shape', shape: 'ellipse', x: 0.2, y: 0.2, w: 0.4, h: 0.3, color: '#1473e6', strokeWidth: 2.5 };
  const missCenter = eraseStrokes([circle], { x: 0.4, y: 0.35 }, { x: 0.4, y: 0.35 }, 16, 'partial', vw, vh);
  assert.equal(missCenter.changed, false);

  const carveTop = eraseStrokes([circle], { x: 0.4, y: 0.19 }, { x: 0.4, y: 0.21 }, 16, 'partial', vw, vh);
  assert.equal(carveTop.changed, true);
  assert.equal(carveTop.annotations.length, 1, 'Carving one bite out of a circle must stitch into 1 continuous arc');
  assert.equal(carveTop.annotations[0].type, 'draw');

  const delCircle = eraseStrokes([circle], { x: 0.4, y: 0.2 }, { x: 0.4, y: 0.2 }, 16, 'stroke', vw, vh);
  assert.equal(delCircle.changed, true);
  assert.equal(delCircle.annotations.length, 0);

  // 3) Rect, Line & Arrow shapes
  const rect = { id: 'r1', type: 'shape', shape: 'rect', x: 0.1, y: 0.1, w: 0.3, h: 0.2, color: '#16a34a', strokeWidth: 2 };
  const line = { id: 'l1', type: 'shape', shape: 'line', x: 0.1, y: 0.6, w: 0.6, h: 0, x1: 0.1, y1: 0.6, x2: 0.7, y2: 0.6, color: '#e11d48', strokeWidth: 2 };
  const arrow = { id: 'a1', type: 'shape', shape: 'arrow', x: 0.1, y: 0.7, w: 0.5, h: 0, x1: 0.1, y1: 0.7, x2: 0.6, y2: 0.7, color: '#1473e6', strokeWidth: 2 };

  assert.equal(eraseStrokes([rect], { x: 0.25, y: 0.1 }, { x: 0.25, y: 0.1 }, 14, 'stroke', vw, vh).annotations.length, 0);
  const lineSplit = eraseStrokes([line], { x: 0.4, y: 0.59 }, { x: 0.4, y: 0.61 }, 14, 'partial', vw, vh);
  assert.equal(lineSplit.changed, true);
  assert.equal(lineSplit.annotations.length, 2);
  assert.equal(eraseStrokes([arrow], { x: 0.6, y: 0.7 }, { x: 0.6, y: 0.7 }, 14, 'stroke', vw, vh).annotations.length, 0);

  // 4) Text, Note, Stamp, Redact, Image & Signature
  const objs = [
    { id: 't1', type: 'text', x: 0.1, y: 0.1, w: 0.3, h: 0.05, text: 'Hello World', fontSize: 16 },
    { id: 'n1', type: 'note', x: 0.8, y: 0.15, text: 'Sticky' },
    { id: 'st1', type: 'stamp', x: 0.1, y: 0.3, w: 0.22, h: 0.065, text: 'APPROVED' },
    { id: 'rd1', type: 'redact', x: 0.5, y: 0.3, w: 0.2, h: 0.05 },
    { id: 'im1', type: 'image', x: 0.1, y: 0.5, w: 0.2, h: 0.15, dataUrl: 'data:image/png;base64,AA==' },
    { id: 'sg1', type: 'signature', x: 0.5, y: 0.5, w: 0.24, h: 0.08, dataUrl: 'data:image/png;base64,AA==' },
  ];
  assert.equal(eraseStrokes(objs, { x: 0.95, y: 0.95 }, { x: 0.95, y: 0.95 }, 10, 'partial', vw, vh).changed, false);
  assert.equal(eraseStrokes([objs[0]], { x: 0.14, y: 0.11 }, { x: 0.14, y: 0.11 }, 12, 'partial', vw, vh).annotations.length, 0);
  assert.equal(eraseStrokes([objs[1]], { x: 0.8, y: 0.15 }, { x: 0.8, y: 0.15 }, 12, 'partial', vw, vh).annotations.length, 0);
  assert.equal(eraseStrokes([objs[2]], { x: 0.2, y: 0.33 }, { x: 0.2, y: 0.33 }, 12, 'partial', vw, vh).annotations.length, 0);
  assert.equal(eraseStrokes([objs[3]], { x: 0.6, y: 0.32 }, { x: 0.6, y: 0.32 }, 12, 'partial', vw, vh).annotations.length, 0);
  assert.equal(eraseStrokes([objs[4]], { x: 0.2, y: 0.57 }, { x: 0.2, y: 0.57 }, 12, 'partial', vw, vh).annotations.length, 0);
  assert.equal(eraseStrokes([objs[5]], { x: 0.6, y: 0.54 }, { x: 0.6, y: 0.54 }, 12, 'partial', vw, vh).annotations.length, 0);
});

test('Editable Save (Ctrl+S) vs Save Copy (Ctrl+Shift+S): reopen, erase old ink, re-save cleanly without ghost ink or stream bloat', async () => {
  // 1) Create a clean base PDF with original text
  const baseDoc = await PDFDocument.create();
  const basePage = baseDoc.addPage([600, 800]);
  basePage.drawText('ORIGINAL_BASE_TEXT', { x: 60, y: 720, size: 16 });
  const baseBytes = await baseDoc.save();
  const baseTextHex = Buffer.from('ORIGINAL_BASE_TEXT').toString('hex').toUpperCase();

  // 2) Draw pen stroke, highlighter, circle, and underline onto page 1
  const store1 = new AnnotationStore();
  store1.loadDocument([{ sourceDocIndex: 0, sourcePageIndex: 0, widthPt: 600, heightPt: 800 }]);
  const p1 = store1.pages[0].id;
  store1.addAnnotation(p1, {
    id: 'pen-1',
    type: 'draw',
    color: '#e11d48',
    strokeWidth: 3,
    smoothed: true,
    points: [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.2 }, { x: 0.9, y: 0.2 }],
  });
  store1.addAnnotation(p1, {
    id: 'hl-1',
    type: 'draw',
    isHighlighter: true,
    color: '#fde047',
    opacity: 0.4,
    strokeWidth: 16,
    smoothed: true,
    points: [{ x: 0.1, y: 0.5 }, { x: 0.5, y: 0.5 }, { x: 0.9, y: 0.5 }],
  });
  store1.addAnnotation(p1, {
    id: 'circle-1',
    type: 'shape',
    shape: 'ellipse',
    x: 0.2,
    y: 0.65,
    w: 0.3,
    h: 0.2,
    color: '#1473e6',
    strokeWidth: 2.5,
  });
  store1.addAnnotation(p1, {
    id: 'u-1',
    type: 'underline',
    color: '#16a34a',
    strokeWidth: 2,
    rects: [{ x: 0.1, y: 0.9, w: 0.6, h: 0.02 }],
  });

  // 3) Default Editable Save (editable: true)
  const savedEditable1 = await savePdf({ sourcePdfBuffers: [baseBytes], store: store1, editable: true });
  const loadedEdit1 = await PDFDocument.load(savedEditable1, { updateMetadata: false });
  assert.equal(loadedEdit1.catalog.has(PDFName.of('AlasPDFState')), true, 'Editable PDF must embed /AlasPDFState');
  const streamEdit1 = extractDecompressedPageStreams(loadedEdit1, 0);
  assert.match(streamEdit1, new RegExp(`<${baseTextHex}>\\s*Tj`), 'Base text must remain visible');
  assert.match(streamEdit1, /\/GS_PB_A40_M gs/, 'Highlighter must be visibly rendered for external PDF readers');

  // 4) Reopen in AlasPDF: cleanBytes strips overlay without touching base text; all 4 annotations restore live
  const reopened1 = await extractEditableStateFromPdf(savedEditable1);
  assert.equal(reopened1.hasEditableState, true);
  assert.equal(reopened1.pages.length, 1);
  assert.equal(reopened1.pages[0].annotations.length, 4);

  const cleanDoc1 = await PDFDocument.load(reopened1.cleanBytes, { updateMetadata: false });
  assert.equal(cleanDoc1.catalog.has(PDFName.of('AlasPDFState')), false);
  const cleanStream1 = extractDecompressedPageStreams(cleanDoc1, 0);
  assert.match(cleanStream1, new RegExp(`<${baseTextHex}>\\s*Tj`), 'Clean base PDF must preserve original text');
  assert.doesNotMatch(cleanStream1, /\/GS_PB_A40_M gs/, 'Clean base PDF must NOT contain ghost overlay strokes');

  // 5) Restore into a fresh AnnotationStore, ERASE previously saved pen-1 & circle-1, and re-save!
  const store2 = new AnnotationStore();
  store2.loadDocument([{ sourceDocIndex: 0, sourcePageIndex: 0, widthPt: 600, heightPt: 800 }]);
  const p2 = store2.pages[0].id;
  assert.equal(store2.restoreEditableAnnotations(reopened1.pages), 4);
  assert.equal(store2.isDirty, false, 'Restoring saved annotations must not mark file dirty');

  // Erase pen-1 (at y=0.2) and circle-1 (top ring at x=0.35, y=0.65) in whole-stroke mode
  let afterErase = eraseStrokes(store2.getAnnotations(p2), { x: 0.5, y: 0.19 }, { x: 0.5, y: 0.21 }, 14, 'stroke', 600, 800);
  assert.equal(afterErase.changed, true);
  afterErase = eraseStrokes(afterErase.annotations, { x: 0.35, y: 0.64 }, { x: 0.35, y: 0.66 }, 14, 'stroke', 600, 800);
  assert.equal(afterErase.changed, true);
  store2.replacePageAnnotations(p2, afterErase.annotations, true);
  assert.equal(store2.getAnnotations(p2).length, 2);

  const savedEditable2 = await savePdf({ sourcePdfBuffers: [reopened1.cleanBytes], store: store2, editable: true });
  const reopened2 = await extractEditableStateFromPdf(savedEditable2);
  assert.equal(reopened2.hasEditableState, true);
  assert.deepEqual(
    reopened2.pages[0].annotations.map((a) => a.id).sort(),
    ['hl-1', 'u-1'],
    'Erased annotations must stay permanently deleted after re-save & reopen'
  );

  // Verify no content-stream buildup across multiple editable save/reopen cycles
  const cleanDoc2 = await PDFDocument.load(reopened2.cleanBytes, { updateMetadata: false });
  const c1 = cleanDoc1.getPages()[0].node.Contents();
  const c2 = cleanDoc2.getPages()[0].node.Contents();
  const sizeOf = (c) => (c && typeof c.size === 'function' ? c.size() : c ? 1 : 0);
  assert.equal(sizeOf(c2), sizeOf(c1), 'Repeated editable saves must not accumulate orphan wrapper streams');

  // 6) Secondary Save Copy (editable: false): brand-new flattened PDF with NO /AlasPDFState
  const savedCopy = await savePdf({ sourcePdfBuffers: [reopened1.cleanBytes], store: store2, editable: false });
  const copyExtract = await extractEditableStateFromPdf(savedCopy);
  assert.equal(copyExtract.hasEditableState, false, 'Save Copy must produce a clean flattened PDF without AlasPDFState');
  const copyDoc = await PDFDocument.load(savedCopy, { updateMetadata: false });
  const copyStream = extractDecompressedPageStreams(copyDoc, 0);
  assert.match(copyStream, new RegExp(`<${baseTextHex}>\\s*Tj`));
  assert.match(copyStream, /\/GS_PB_A40_M gs/, 'Flattened Save Copy must still visually bake remaining annotations');
});

test('Standalone Browser Pro Tools: DOCX, MD, HTML, TXT, Summary, Watermark, Bates, Sanitize, Compress & Preflight', async () => {
  const sampleTexts = [
    'AlasPDF is a lightweight standalone PDF editor built for smooth reading and vector stylus writing.',
    'این یک متن فارسی آزمایشی برای خروجی ورد و خلاصه‌سازی آفلاین در اکستنشن است.',
  ];

  const docx = buildDocxBytes(sampleTexts, 'Test Doc');
  assert.equal(docx[0], 0x50); // 'P'
  assert.equal(docx[1], 0x4b); // 'K'
  const docxStr = Buffer.from(docx).toString('utf8');
  assert.match(docxStr, /word\/document\.xml/);
  assert.match(docxStr, /<w:bidi\/>/);

  assert.match(Buffer.from(buildMarkdownBytes(sampleTexts, 'Test')).toString('utf8'), /## Page 1/);
  assert.match(Buffer.from(buildHtmlBytes(sampleTexts, 'Test')).toString('utf8'), /dir="rtl"/);
  assert.match(Buffer.from(buildPlainTextBytes(sampleTexts)).toString('utf8'), /--- Page 2 ---/);

  const summary = generateExtractiveSummary(sampleTexts, 3);
  assert.ok(summary.wordCount > 15);
  assert.ok(summary.points.length >= 1);

  const srcPdf = await makeSamplePdfBytes(2);
  const wmPdf = await applyWatermarkPdf(srcPdf, { text: 'CONFIDENTIAL' });
  assert.equal((await PDFDocument.load(wmPdf)).getPageCount(), 2);

  const batesPdf = await applyBatesPdf(srcPdf, { prefix: 'ALAS-', header: 'Header', footer: 'Footer', pageNumbers: true });
  assert.equal((await PDFDocument.load(batesPdf)).getPageCount(), 2);

  const san = await sanitizePdfBytes(batesPdf);
  const sanDoc = await PDFDocument.load(san.bytes);
  assert.equal(sanDoc.getTitle() || '', '');

  const comp = await compressPdfBytes(srcPdf, { preset: 'light' });
  assert.ok(comp.bytes.length > 100);

  const audit = await runPreflightAudit(srcPdf);
  assert.ok(audit.score >= 0 && audit.score <= 100);
  assert.equal(audit.pageCount, 2);
});

test('High-Density Ink Performance & Pinpoint 1pt Eraser: 2,000 strokes O(1) Undo, Spatial Grid & Transaction', () => {
  const vw = 595.28;
  const vh = 841.89;
  const store = new AnnotationStore(120);
  store.loadDocument([{ isBlank: true, sourceDocIndex: -1, sourcePageIndex: -1, widthPt: vw, heightPt: vh }]);
  const pid = store.pages[0].id;

  // 1) Add 2,000 vector strokes (each 20 points) and assert O(1) delta undo stays blazing fast
  const tAddStart = performance.now();
  for (let i = 0; i < 2000; i++) {
    const row = Math.floor(i / 40);
    const col = i % 40;
    const x0 = 0.03 + col * 0.023;
    const y0 = 0.03 + row * 0.019;
    const pts = [];
    for (let k = 0; k < 20; k++) {
      pts.push({ x: x0 + (k / 20) * 0.018, y: y0 + Math.sin(k * 0.7) * 0.004 });
    }
    store.addAnnotation(pid, {
      type: 'draw',
      color: '#1473e6',
      strokeWidth: 1.8,
      smoothed: true,
      points: pts,
    });
  }
  const addMs = performance.now() - tAddStart;
  assert.equal(store.getAnnotations(pid).length, 2000);
  assert.ok(addMs < 1500, `Adding 2,000 strokes with O(1) delta undo took too long: ${addMs.toFixed(1)}ms`);

  // Verify scoped Undo/Redo metadata returns { scope: 'annotation', pageId }
  let lastUndoMeta = null;
  const unsub = store.onChange((reason, meta) => {
    if (reason === 'undo') lastUndoMeta = meta;
  });
  assert.equal(store.undo(), true);
  assert.equal(store.getAnnotations(pid).length, 1999);
  assert.deepEqual(lastUndoMeta, { scope: 'annotation', pageId: pid });
  assert.equal(store.redo(), true);
  assert.equal(store.getAnnotations(pid).length, 2000);
  unsub();

  // 2) Spatial grid query + hitTestVectorAnnotationAt + candidate-scoped erase across 2,000 strokes
  const grid = new PageSpatialGrid(16, 16);
  const anns = store.getAnnotations(pid);
  grid.rebuild(anns, vw, vh);

  const hitCand = grid.queryRect(0.03, 0.02, 0.06, 0.05);
  assert.ok(hitCand.size > 0 && hitCand.size < 40, `Expected narrow spatial bucket, got ${hitCand.size}`);
  const hitAnn = hitTestVectorAnnotationAt(anns, 0.039, 0.03, vw, vh, hitCand);
  assert.ok(hitAnn && hitAnn.type === 'draw');

  // Pinpoint 1.0pt eraser cleanly splits a horizontal stroke with ~1pt gap (no artificial 2pt floor!)
  const fineLine = {
    id: 'fine-1',
    type: 'draw',
    color: '#111827',
    strokeWidth: 0.8,
    smoothed: false,
    points: [{ x: 0.2, y: 0.5 }, { x: 0.8, y: 0.5 }],
  };
  const fineErase = eraseStrokes([fineLine], { x: 0.5, y: 0.498 }, { x: 0.5, y: 0.502 }, 1.0, 'partial', vw, vh);
  assert.equal(fineErase.changed, true);
  assert.equal(fineErase.annotations.length, 2, '1.0pt pinpoint eraser must split line into 2 pieces');
  const leftEnd = fineErase.annotations[0].points[fineErase.annotations[0].points.length - 1].x * vw;
  const rightStart = fineErase.annotations[1].points[0].x * vw;
  const gapPt = rightStart - leftEnd;
  assert.ok(gapPt >= 1.8 && gapPt <= 3.6, `Expected pinpoint ~2.7pt cut gap for 1pt radius + 0.8pt pen, got ${gapPt.toFixed(2)}pt`);
  assert.ok(fineErase.dirtyBoundsPt && fineErase.vectorDirty === true);

  // 3) Benchmark 50 spatial-indexed erase sweeps across 2,000 strokes + single page transaction Undo
  store.beginPageTransaction(pid);
  const tEraseStart = performance.now();
  let cur = store.getAnnotations(pid);
  for (let s = 0; s < 50; s++) {
    const x = 0.1 + s * 0.015;
    const cands = grid.queryRect(x - 0.02, 0.48, x + 0.03, 0.52);
    const res = eraseStrokes(cur, { x, y: 0.5 }, { x: x + 0.01, y: 0.5 }, 8, 'partial', vw, vh, cands);
    if (res.changed) {
      cur = res.annotations;
      store.replacePageAnnotations(pid, cur, false, true);
      grid.rebuild(cur, vw, vh);
    }
  }
  const eraseMs = performance.now() - tEraseStart;
  store.commitPageTransaction(pid);
  assert.ok(eraseMs < 1500, `50 erase sweeps on 2,000 strokes took too long: ${eraseMs.toFixed(1)}ms`);

  // Single Undo restores all 2,000 strokes from the multi-frame erase gesture!
  assert.equal(store.undo(), true);
  assert.equal(store.getAnnotations(pid).length, 2000);
});

test('Open in Chrome Default Viewer bypass: strictly scoped to that single PDF in that single tab', () => {
  // URL classifiers
  assert.equal(isLocalPdfUrl('file:///home/user/book.pdf'), true);
  assert.equal(isLocalPdfUrl('file:///home/user/%D8%AF%D8%B1%D8%B3.PDF#page=3'), true);
  assert.equal(isLocalPdfUrl('file:///home/user/notes.txt'), false);
  assert.equal(isLocalPdfUrl('https://example.com/book.pdf'), false);

  assert.equal(isPdfHttpResponse('https://example.com/view?id=1', 'application/pdf; charset=utf-8', 'inline'), true);
  assert.equal(isPdfHttpResponse('https://example.com/doc.pdf', 'application/octet-stream', ''), true);
  assert.equal(isPdfHttpResponse('https://example.com/doc.pdf', 'application/pdf', 'attachment; filename="doc.pdf"'), false);
  assert.equal(isPdfHttpResponse('https://example.com/app.bin', 'application/octet-stream', ''), false);

  const tracker = new TabBypassTracker();
  const doc1Encoded = 'file:///tmp/%D8%B1%DB%8C%D8%A7%D8%B6%DB%8C.pdf';
  const doc1Decoded = 'file:///tmp/ریاضی.pdf#page=2';
  const doc2 = 'file:///tmp/other.pdf';

  assert.equal(normalizePdfUrl(doc1Encoded), normalizePdfUrl(doc1Decoded));

  // Bypass ONLY tab 10 for doc1
  assert.equal(tracker.markTabBypass(10, doc1Encoded), true);

  // Same tab (10) + same file (even with #page hash or decoded Persian chars) stays in Chrome Viewer
  assert.deepEqual(tracker.checkAndConsumeIfChanged(10, doc1Decoded), { bypassed: true, mutated: false });

  // Any OTHER file in another tab (11) opens in AlasPDF
  assert.deepEqual(tracker.checkAndConsumeIfChanged(11, doc2), { bypassed: false, mutated: false });

  // Even the SAME file opened in a DIFFERENT tab (12) opens in AlasPDF!
  assert.deepEqual(tracker.checkAndConsumeIfChanged(12, doc1Encoded), { bypassed: false, mutated: false });

  // Survives MV3 Service Worker sleep/wake via session storage serialization
  const snap = tracker.serialize();
  const restored = new TabBypassTracker();
  restored.hydrate(snap);
  assert.deepEqual(restored.checkAndConsumeIfChanged(10, doc1Encoded), { bypassed: true, mutated: false });

  // Opening/dragging a DIFFERENT PDF (doc2) into the bypassed tab (10) clears bypass and opens doc2 in AlasPDF
  assert.deepEqual(restored.checkAndConsumeIfChanged(10, doc2), { bypassed: false, mutated: true });
  // And now even revisiting doc1 in tab 10 opens in AlasPDF again
  assert.deepEqual(restored.checkAndConsumeIfChanged(10, doc1Encoded), { bypassed: false, mutated: false });

  // Navigating away to a normal webpage also clears the tab's bypass immediately
  restored.markTabBypass(20, doc1Encoded);
  assert.equal(restored.onTabNavigated(20, 'chrome-extension://afolfnaahenmljpglmaobbagpopjdded/viewer.html'), false);
  assert.equal(restored.onTabNavigated(20, 'https://example.com/'), true);
  assert.deepEqual(restored.checkAndConsumeIfChanged(20, doc1Encoded), { bypassed: false, mutated: false });

  // Closing the tab cleans up its entry
  restored.markTabBypass(30, doc1Encoded);
  assert.equal(restored.clearTab(30), true);
  assert.deepEqual(restored.checkAndConsumeIfChanged(30, doc1Encoded), { bypassed: false, mutated: false });
});

test('PDF Annotator-style Pen Pressure Sensitivity: response curve, stabilizer, vector PDF export & eraser taper', async () => {
  // 1) Curated handwriting sweet spots & monotonic pressure curve
  assert.deepEqual(PRESSURE_PRESETS.map((x) => x.value), [25, 50, 72, 92]);
  const wOff = computePressureWidth(3.0, 0.9, 0);
  assert.equal(wOff, 3.0);
  const wLight = computePressureWidth(3.0, 0.12, 72);
  const wMid = computePressureWidth(3.0, 0.5, 72);
  const wHeavy = computePressureWidth(3.0, 0.95, 72);
  assert.ok(wLight < wMid && wMid < wHeavy, `Pressure width must rise monotonically: ${wLight} < ${wMid} < ${wHeavy}`);
  assert.ok(computePressureWidth(3.0, 0.95, 92) > wHeavy, 'Higher sensitivity must increase dynamic swell');

  // 2) Stylus input with varying pressure produces variableWidth=true with per-point `p`; mouse stays uniform
  const vw = 600;
  const vh = 800;
  const stabPen = new StrokeStabilizer({
    enabled: true,
    strength: 'very_low',
    vw,
    vh,
    strokeWidth: 3,
    pressureEnabled: true,
    pressureSensitivity: 72,
  });
  stabPen.start({ x: 0.1, y: 0.5 }, 0.15, true);
  for (let i = 1; i <= 20; i++) {
    const t = i / 20;
    const p = 0.15 + Math.sin(t * Math.PI) * 0.8;
    stabPen.push({ x: 0.1 + t * 0.6, y: 0.5 + Math.sin(t * 4) * 0.02 }, p, true);
  }
  const penRes = stabPen.finish({ x: 0.72, y: 0.5 }, 0.0, true); // synthetic 0.0 on pointerup ignored
  assert.equal(penRes.variableWidth, true);
  assert.equal(penRes.pressureSensitivity, 72);
  assert.ok(penRes.points.every((pt) => typeof pt.p === 'number' && pt.p >= 0.04 && pt.p <= 1));

  const stabMouse = new StrokeStabilizer({
    enabled: true,
    strength: 'very_low',
    vw,
    vh,
    strokeWidth: 3,
    pressureEnabled: true,
    pressureSensitivity: 72,
  });
  stabMouse.start({ x: 0.1, y: 0.3 }, null, false);
  stabMouse.push({ x: 0.4, y: 0.3 }, null, false);
  const mouseRes = stabMouse.finish({ x: 0.7, y: 0.3 }, null, false);
  assert.equal(mouseRes.variableWidth, false);
  assert.equal(mouseRes.points[0].p, undefined);

  // 3) Translate & Scale preserve per-point pressure
  const store = new AnnotationStore();
  store.loadDocument([{ isBlank: true, sourceDocIndex: -1, sourcePageIndex: -1, widthPt: vw, heightPt: vh }]);
  const pid = store.pages[0].id;
  const added = store.addAnnotation(pid, {
    type: 'draw',
    color: '#111827',
    strokeWidth: 3,
    smoothed: true,
    variableWidth: true,
    pressureSensitivity: 72,
    points: penRes.points,
  });
  const moved = translateAnnotation(added, 0.05, 0.05);
  assert.equal(moved.points[0].p, added.points[0].p);

  // 4) Partial Eraser splits pressure stroke cleanly while preserving tapered per-point `p`
  const erased = eraseStrokes([added], { x: 0.4, y: 0.45 }, { x: 0.4, y: 0.55 }, 14, 'partial', vw, vh);
  assert.equal(erased.changed, true);
  assert.equal(erased.annotations.length, 2);
  assert.equal(erased.annotations[0].variableWidth, true);
  assert.equal(erased.annotations[1].variableWidth, true);
  assert.ok(erased.annotations[0].points.every((pt) => typeof pt.p === 'number'));
  assert.ok(erased.annotations[1].points.every((pt) => typeof pt.p === 'number'));

  // 5) Pure-vector PDF export + Editable Save round-trip (zero raster XObjects!)
  const saved = await savePdf({ sourcePdfBuffers: [], store, editable: true });
  const loaded = await PDFDocument.load(saved, { updateMetadata: false });
  const stream = extractDecompressedPageStreams(loaded, 0);
  assert.match(stream, /\bc\b/, 'Variable-width PDF vector path must emit cubic Bezier circle caps');
  assert.match(stream, /\bf\b/, 'Variable-width PDF vector path must fill vector contour');
  const resDict = loaded.getPages()[0].node.Resources();
  const xobjs = resDict ? resDict.get(PDFName.of('XObject')) : null;
  assert.equal(!xobjs || xobjs.dict.size === 0, true, 'Pressure-sensitive strokes must remain 100% vector (no raster XObjects)');

  const reopened = await extractEditableStateFromPdf(saved);
  assert.equal(reopened.hasEditableState, true);
  assert.equal(reopened.pages[0].annotations[0].variableWidth, true);
  assert.equal(reopened.pages[0].annotations[0].pressureSensitivity, 72);
  assert.equal(typeof reopened.pages[0].annotations[0].points[0].p, 'number');
});

test('v0.2.0 Adaptive 2-Tier Studio UI, Collapsed Default Sidebars, Unified SVG Icons & 3-Layer Customization', () => {
  const distDir = path.join(ROOT, 'dist');
  const viewerHtml = fs.readFileSync(path.join(distDir, 'viewer.html'), 'utf8');
  const viewerCss = fs.readFileSync(path.join(distDir, 'viewer.css'), 'utf8');

  // 1) Both Left & Right sidebars MUST start collapsed by default on PDF open
  assert.match(viewerHtml, /<aside[^>]*class="[^"]*\bleft-sidebar\b[^"]*\bcollapsed\b[^"]*"[^>]*id="left-sidebar"/i, 'Left sidebar must start collapsed by default');
  assert.match(viewerHtml, /<aside[^>]*class="[^"]*\bright-sidebar\b[^"]*\bcollapsed\b[^"]*"[^>]*id="right-sidebar"/i, 'Right sidebar must start collapsed by default');

  // 2) Adaptive 2-tier controls & popovers exist cleanly with ZERO OS emojis on toolbar chrome
  for (const id of [
    'btn-edit-toggle',
    'btn-zoom-menu',
    'btn-save-menu',
    'btn-overflow-menu',
    'btn-customize-toolbar',
    'btn-active-props',
    'quick-pen-slots',
    'btn-tool-math',
    'btn-tool-ocr-region',
    'btn-ocr-menu',
  ]) {
    assert.match(viewerHtml, new RegExp(`id="${id}"`), `Missing upgraded toolbar element #${id}`);
  }
  assert.doesNotMatch(viewerHtml, /[📂✋🖍📝✍🖼🔖🔍🖨⚡💾]/u, 'Toolbar must use unified monochrome SVGs instead of OS emojis');
  assert.match(viewerCss, /\[data-perf="low"\]\s+\.studio-popover[\s\S]*backdrop-filter:\s*none\s*!important/, 'Lite mode must disable backdrop-filter blur');

  // 3) 3-Layer toolbar customization config & 5 presets
  assert.deepEqual(Object.keys(TOOLBAR_PRESETS), ['adaptive', 'reader', 'floating', 'rail', 'classic']);
  assert.equal(Object.keys(ACCENT_PRESETS).length, 6);
  const def = createDefaultToolbarConfig();
  assert.equal(def.preset, 'adaptive');
  assert.equal(def.propsMode, 'popover');
  assert.equal(def.quickPens, true);

  const rail = applyPresetToConfig(def, 'rail');
  assert.equal(rail.position, 'rail-start');
  assert.equal(rail.labels, 'icons');

  const classic = applyPresetToConfig(def, 'classic');
  assert.equal(classic.propsMode, 'docked');
  assert.equal(classic.labels, 'full');

  const sanitized = normalizeToolbarConfig({ preset: 'invalid', accent: 'nope', penSlots: [] });
  assert.equal(sanitized.preset, 'adaptive');
  assert.equal(sanitized.accent, 'blue');
  assert.ok(sanitized.penSlots.length >= 4);
});

test('Zero-Bloat On-Demand Local OCR Architecture: 0 MB Bundled AI Weights, Hardware Profiler, Preprocess, CTC & Texo Tokenizer', () => {
  const distDir = path.join(ROOT, 'dist');
  const manifest = JSON.parse(fs.readFileSync(path.join(distDir, 'manifest.json'), 'utf8'));

  // 1) Manifest permissions & CSP for WASM + unlimitedStorage + separate OCR worker/Math chunk
  assert.equal(manifest.permissions.includes('unlimitedStorage'), true);
  assert.match(manifest.content_security_policy.extension_pages, /wasm-unsafe-eval/);
  assert.equal(fs.existsSync(path.join(distDir, 'ocr.worker.js')), true);
  assert.equal(fs.existsSync(path.join(distDir, 'ocr-sandbox.html')), true);
  assert.equal(fs.existsSync(path.join(distDir, 'ocrSandbox.js')), true);
  assert.equal(fs.existsSync(path.join(distDir, 'mathRenderer.js')), true);
  assert.equal(fs.existsSync(path.join(distDir, 'ort')), false, 'Legacy duplicate dist/ort/ glue directory must be removed');

  // Strict ZERO-BLOAT invariant: zero .onnx, .wasm, or Vazirmatn OCR font weights bundled inside dist/
  // (PDF.js's tiny standard_fonts/ fallback stays untouched)
  const walkFiles = (dir) => {
    const res = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) res.push(...walkFiles(full));
      else res.push(full);
    }
    return res;
  };
  const distFiles = walkFiles(distDir);
  assert.equal(distFiles.filter((f) => /\.(onnx|wasm)$/i.test(f)).length, 0, 'Must NOT bundle .onnx or .wasm AI runtimes/weights inside extension');
  assert.equal(distFiles.filter((f) => /vazirmatn/i.test(path.basename(f))).length, 0, 'Must NOT bundle Vazirmatn OCR font (downloads on demand)');

  // 2) On-demand model catalog & privacy-enforced Local Bridge
  assert.ok(MODEL_PACKS['ort-runtime'] && MODEL_PACKS['ppocr-fa-en'] && MODEL_PACKS['texo-math']);
  for (const pack of Object.values(MODEL_PACKS)) {
    for (const f of pack.files) {
      assert.ok(Array.isArray(f.urls) && f.urls.length >= 2 && f.urls[0].startsWith('https://'));
    }
  }
  assert.equal(isLocalhostEndpoint('http://127.0.0.1:11434'), true);
  assert.equal(isLocalhostEndpoint('http://localhost:8080'), true);
  assert.equal(isLocalhostEndpoint('https://evil.example.com/api'), false);

  // 3) Low-end-first Hardware Profiler
  const lowHw = detectHardwareProfile({ lowEndMode: true, deviceMemory: 4, hardwareConcurrency: 2, hasWebGpu: false });
  assert.equal(lowHw.tier, 'lite-cpu');
  assert.equal(lowHw.wasmThreads, 1);
  assert.ok(lowHw.maxImageDim <= 1280);

  // 4) Persian normalizer & RTL reading-order sorter
  const norm = normalizePersianText('مي روم به كتاب هاي عربي ١٢٣', { convertDigitsToPersian: true });
  assert.equal(norm, 'می\u200Cروم به کتاب\u200Cهای عربی ۱۲۳');
  assert.equal(detectDirection('سلام دنیا 2026'), 'rtl');
  assert.equal(detectDirection('Calculus Theorem 1'), 'ltr');
  assert.equal(looksLikeMathExpression('\\int_0^1 x^2 dx = 1/3'), true);
  assert.equal(looksLikeMathExpression('سلام به همه دوستان'), false);

  const rtlRow = sortBlocksReadingOrder([
    createOcrBlock({ id: 'left', bbox: { x: 0.1, y: 0.2, w: 0.2, h: 0.04 }, text: 'دوم', dir: 'rtl' }),
    createOcrBlock({ id: 'right', bbox: { x: 0.65, y: 0.2, w: 0.2, h: 0.04 }, text: 'اول', dir: 'rtl' }),
  ], 'rtl');
  assert.deepEqual(rtlRow.map((b) => b.id), ['right', 'left']);

  // 5) Preprocessing + DBNet CCL box extractor + CTC decoder + FormulaNet tokenizer
  const syntheticRgba = new Uint8ClampedArray(64 * 64 * 4).fill(255);
  // Draw dark ink square in center
  for (let y = 20; y < 44; y++) {
    for (let x = 16; x < 48; x++) {
      const i = (y * 64 + x) * 4;
      syntheticRgba[i] = 15; syntheticRgba[i + 1] = 15; syntheticRgba[i + 2] = 15;
    }
  }
  const detPrep = preparePpocrDetTensor(syntheticRgba, 64, 64, 128);
  assert.deepEqual(detPrep.dims, [1, 3, 64, 64]);
  const probMap = new Float32Array(64 * 64);
  for (let y = 20; y < 32; y++) for (let x = 12; x < 52; x++) probMap[y * 64 + x] = 0.92;
  const boxes = extractBoxesFromDbMap(probMap, 64, 64);
  assert.equal(boxes.length, 1);
  assert.ok(boxes[0].w > 0.5 && boxes[0].h > 0.15);

  const recPrep = preparePpocrRecTensor(syntheticRgba, 64, 32, { targetH: 32 });
  assert.equal(recPrep.dims[2], 32);

  const texoPrep = prepareTexoMathTensor(syntheticRgba, 64, 64, 384);
  assert.deepEqual(texoPrep.dims, [1, 3, 384, 384]);
  assert.equal(texoPrep.empty, false);

  const blankWhite = new Uint8ClampedArray(32 * 32 * 4).fill(255);
  assert.equal(prepareTexoMathTensor(blankWhite, 32, 32, 384).empty, true);

  const charset = parsePaddleDict('ا\nب\nپ\n');
  // Sequence: blank(0), ا(1), ا(1), blank(0), ب(2), پ(3) -> "ابپ"
  const logits = new Float32Array([
    0.9, 0.05, 0.02, 0.02, 0.01,
    0.05, 0.9, 0.02, 0.02, 0.01,
    0.05, 0.9, 0.02, 0.02, 0.01,
    0.9, 0.05, 0.02, 0.02, 0.01,
    0.05, 0.02, 0.9, 0.02, 0.01,
    0.05, 0.02, 0.02, 0.9, 0.01,
  ]);
  const ctc = decodeCtcGreedy(logits, 6, 5, charset);
  assert.equal(ctc.text, 'ابپ');
  assert.ok(ctc.confidence > 0.85);

  const tok = parseFormulaNetTokenizer({
    model: { vocab: { '<s>': 0, '<pad>': 1, '</s>': 2, '<unk>': 3, '\\frac': 4, '{': 5, '\\alpha': 6, 'x': 7, '}': 8, '{2}': 9 } },
  });
  assert.equal(decodeFormulaNetTokens([0, 4, 5, 6, 7, 8, 9, 2], tok), '\\frac{\\alpha x}{2}');
});

test('Local OCR 3-Way Export (Markdown LaTeX, Word Native OMML, Searchable PDF) & Transparent Math-to-LaTeX Placement', async () => {
  const ocrDoc = createOcrDocument({
    title: 'ریاضی دهم',
    pages: [{
      pageIndex: 0,
      width: 595.28,
      height: 841.89,
      blocks: [
        createOcrBlock({ type: 'text', bbox: { x: 0.1, y: 0.1, w: 0.8, h: 0.04 }, text: 'قضیه فیثاغورس در ریاضیات', dir: 'rtl' }),
        createOcrBlock({ type: 'math', bbox: { x: 0.2, y: 0.25, w: 0.6, h: 0.08 }, latex: '\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}' }),
      ],
    }],
  });

  // 1) Markdown with LaTeX
  const structured = ocrDocToStructuredPages(ocrDoc);
  const mdStr = Buffer.from(buildMarkdownBytes(structured, ocrDoc.title)).toString('utf8');
  assert.match(mdStr, /\$\$\n\\frac\{-b \\pm \\sqrt\{b\^2 - 4ac\}\}\{2a\}\n\$\$/);

  // 2) Word (.docx) with native editable OMML equations (<m:oMath>) + Persian RTL (<w:bidi/>)
  const omml = convertLatexToWordOmml('x^2 + y^2 = r^2', true);
  assert.match(omml, /<m:oMath/);
  const docxBytes = buildDocxBytes(structured, ocrDoc.title);
  const docxXml = Buffer.from(docxBytes).toString('utf8');
  assert.match(docxXml, /xmlns:m="http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/math"/);
  assert.match(docxXml, /<m:oMath/);
  assert.match(docxXml, /<w:bidi\/>/);

  // 3) Searchable PDF: invisible `3 Tr` + `/ActualText <FEFF...>` + `/AlasPDFOcr` re-editable metadata
  const hexFa = encodePdfUtf16BeHex('سلام');
  assert.ok(hexFa.startsWith('FEFF0633'));
  const searchableBytes = await buildSearchablePdf({ ocrDoc });
  const loadedOcrPdf = await PDFDocument.load(searchableBytes, { updateMetadata: false });
  const stream = extractDecompressedPageStreams(loadedOcrPdf, 0);
  assert.match(stream, /\b3 Tr\b/, 'Searchable PDF must render OCR text invisibly with 3 Tr');
  assert.match(stream, /ActualText/, 'Searchable PDF must wrap text with /ActualText UTF-16BE');
  const extractedOcr = await extractOcrStateFromPdf(searchableBytes);
  assert.ok(extractedOcr && extractedOcr.pages[0].blocks.length === 2);
  assert.equal(extractedOcr.pages[0].blocks[1].latex, '\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}');

  // 4) Handwritten Math-to-LaTeX renderer (pure vector SVG, transparent background, custom ink color)
  const svgOut = latexToSvgString('\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}', { color: '#1473e6' });
  assert.match(svgOut.svg, /^<svg\b/);
  assert.match(svgOut.svg, /background:\s*transparent/);
  assert.match(svgOut.svg, /#1473e6/);
  assert.doesNotMatch(svgOut.svg, /foreignObject/i);
  assert.match(latexToOmml('E = mc^2'), /<m:oMath/);

  // 5) First-class `type: 'math'` annotation with transparentBg: true -> Eraser + Editable Save round-trip
  const store = new AnnotationStore();
  store.loadDocument([{ isBlank: true, sourceDocIndex: -1, sourcePageIndex: -1, widthPt: 600, heightPt: 800 }]);
  const pid = store.pages[0].id;
  const mathAnn = store.addAnnotation(pid, {
    type: 'math',
    x: 0.2,
    y: 0.3,
    w: 0.35,
    h: 0.1,
    latex: 'a^2 + b^2 = c^2',
    color: '#111827',
    fontSize: 22,
    transparentBg: true,
    dataUrl: TINY_PNG_DATA_URL,
  });

  const savedMathPdf = await savePdf({ sourcePdfBuffers: [], store, editable: true });
  const reopenedMath = await extractEditableStateFromPdf(savedMathPdf);
  assert.equal(reopenedMath.hasEditableState, true);
  assert.equal(reopenedMath.pages[0].annotations[0].type, 'math');
  assert.equal(reopenedMath.pages[0].annotations[0].transparentBg, true);
  assert.equal(reopenedMath.pages[0].annotations[0].latex, 'a^2 + b^2 = c^2');

  // Eraser can erase placed math formulas cleanly!
  const erasedMath = eraseStrokes([mathAnn], { x: 0.35, y: 0.35 }, { x: 0.36, y: 0.35 }, 12, 'partial', 600, 800);
  assert.equal(erasedMath.changed, true);
  assert.equal(erasedMath.annotations.length, 0);
});

test('v0.2.1 Fixes: WASM CSP 3-Tier Runtime, Math Pad Zero-Latency Ink & Multi-Tier Hardware Model Catalog', async () => {
  const distDir = path.join(ROOT, 'dist');
  const manifest = JSON.parse(fs.readFileSync(path.join(distDir, 'manifest.json'), 'utf8'));

  // 1) Manifest declares extension_pages ('wasm-unsafe-eval', worker-src 'self') AND sandbox page (ocr-sandbox.html)
  assert.equal(manifest.version, '0.3.2.0');
  assert.equal(manifest.version_name, '0.3.2-alpha');
  assert.match(manifest.content_security_policy.extension_pages, /script-src[^;]*'wasm-unsafe-eval'/);
  assert.match(manifest.content_security_policy.extension_pages, /worker-src 'self'/);
  assert.doesNotMatch(manifest.content_security_policy.extension_pages, /worker-src[^;]*wasm-unsafe-eval/);
  assert.match(manifest.content_security_policy.sandbox, /'wasm-unsafe-eval'/);
  assert.deepEqual(manifest.sandbox?.pages, ['ocr-sandbox.html']);

  // Strict MV3 CSP check on ocr-sandbox.html too
  const sandboxHtml = fs.readFileSync(path.join(distDir, 'ocr-sandbox.html'), 'utf8');
  for (const [, attrs, body] of [...sandboxHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]) {
    assert.match(attrs, /\bsrc=/i);
    assert.equal(body.trim(), '');
  }
  assert.doesNotMatch(sandboxHtml, /\bon[a-z]+\s*=/i);

  // 2) ORT worker/wasmRuntime: no dynamic wasmPaths.mjs override, exact ArrayBuffer freed after load, SELF_TEST present
  const workerSrc = fs.readFileSync(path.join(ROOT, 'src', 'viewer', 'ocr', 'ocr.worker.js'), 'utf8');
  const wasmRtSrc = fs.readFileSync(path.join(ROOT, 'src', 'viewer', 'ocr', 'wasmRuntime.js'), 'utf8');
  const mgrSrc = fs.readFileSync(path.join(ROOT, 'src', 'viewer', 'ocr', 'ocrManager.js'), 'utf8');
  assert.doesNotMatch(workerSrc, /wasmPaths\s*=\s*\{/, 'ocr.worker.js must NOT override wasmPaths with external .mjs');
  assert.match(wasmRtSrc, /ort\.env\.wasm\.wasmPaths\s*=\s*undefined/);
  assert.match(workerSrc, /ort\.env\.wasm\.wasmBinary\s*=\s*undefined/);
  assert.match(workerSrc, /type === 'SELF_TEST'/);
  assert.match(mgrSrc, /this\._queue\s*=/);
  assert.match(mgrSrc, /diagnoseWasmStatus\s*\(/);
  assert.match(mgrSrc, /class WasmCspReloadError/);
  assert.match(mgrSrc, /_ensureSandbox\s*\(/);
  assert.match(mgrSrc, /addEventListener\('abort'/);

  // 3) Math Pad zero-latency dual-canvas ink fixes
  const padSrc = fs.readFileSync(path.join(ROOT, 'src', 'viewer', 'mathPadModal.js'), 'utf8');
  assert.doesNotMatch(padSrc, /getPreviewPoints/, 'Math Pad must never call nonexistent activeStab.getPreviewPoints()');
  assert.match(padSrc, /activeStab\.points/);
  assert.match(padSrc, /id="mp-active-canvas"/);
  assert.match(padSrc, /requestAnimationFrame\(/);
  assert.match(padSrc, /eraseStrokes\(/);
  assert.match(padSrc, /buildEraserCursorDataUrl\(/);
  assert.match(padSrc, /rawCoalesced\s*&&\s*rawCoalesced\.length\s*\?\s*rawCoalesced\s*:\s*\[e\]/);

  // 4) Hardware-tiered multi-model catalog + SHA-256 pinned ORT runtime + zero bundled AI weights
  const expectedPacks = [
    'ort-runtime',
    'ppocr-fa-lite',
    'ppocr-fa-en',
    'ppocr-v5-pro',
    'texo-math',
    'pix2text-mfr-fp16',
    'pix2text-mfr-fp32',
    'texify-int8',
  ];
  for (const id of expectedPacks) {
    assert.ok(MODEL_PACKS[id], `Missing model pack ${id}`);
  }
  assert.equal(ORT_WASM_EXACT_BYTES, 14_848_852);
  assert.equal(ORT_WASM_SHA256.length, 64);
  assert.equal(MODEL_PACKS['ort-runtime'].files[0].expectedSha256, ORT_WASM_SHA256);

  // 5) File integrity validation rejects Git LFS pointers, HTML 404s, truncated ONNX & wrong WASM hash
  // Node 18 `node --test` does not auto-expose WebCrypto globally outside REPL; polyfill from node:crypto in test only.
  if (!globalThis.crypto?.subtle && crypto.webcrypto) {
    globalThis.crypto = crypto.webcrypto;
  }
  const enc = new TextEncoder();
  const lfsBytes = enc.encode('version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12345\n');
  assert.equal((await validateModelFileBytes(lfsBytes, { filename: 'det.onnx', kind: 'onnx', minBytes: 10 })).ok, false);
  const html404 = enc.encode('<!DOCTYPE html><html><body>404 Not Found</body></html>');
  assert.equal((await validateModelFileBytes(html404, { filename: 'enc.onnx', kind: 'onnx', minBytes: 10 })).ok, false);
  assert.equal((await validateModelFileBytes(new Uint8Array(64), { filename: 'enc.onnx', kind: 'onnx', minBytes: 5000 })).ok, false);
  const badHashWasm = new Uint8Array(1_100_000);
  badHashWasm.set([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00], 0);
  assert.equal((await validateModelFileBytes(badHashWasm, {
    filename: 'ort-wasm-simd-threaded.wasm',
    kind: 'wasm',
    minBytes: 1_000_000,
    expectedSha256: ORT_WASM_SHA256,
  })).ok, false);
  const validTok = enc.encode(JSON.stringify({ model: { vocab: { '<s>': 0, x: 1 } } }));
  assert.equal((await validateModelFileBytes(validTok, { filename: 'tokenizer.json', kind: 'json', minBytes: 10 })).ok, true);
  const validDict = enc.encode(Array.from({ length: 25 }, (_, i) => `ch${i}`).join('\n'));
  assert.equal((await validateModelFileBytes(validDict, { filename: 'dict.txt', kind: 'dict', minBytes: 10 })).ok, true);

  // 6) PaddleOCR v5 YAML dictionary parser + rec height extractor (Persian letters & digits)
  const sampleYaml = `
PreProcess:
  transform_ops:
  - RecResizeImg:
      image_shape:
      - 3
      - 48
      - 320
PostProcess:
  name: CTCLabelDecode
  character_dict:
  - 'پ'
  - "چ"
  - ژ
  - گ
  - ی
  - ک
  - '۰'
  - '۹'
`;
  const parsedYamlDict = parsePaddleDict(sampleYaml);
  assert.deepEqual(parsedYamlDict, ['', 'پ', 'چ', 'ژ', 'گ', 'ی', 'ک', '۰', '۹', ' ']);
  assert.equal(parsePaddleRecHeightFromYaml(sampleYaml, 32), 48);

  // 7) ByteLevel BPE math tokenizer decoding (Pix2Text MFR 1.5 & Texify)
  const bpeTok = parseFormulaNetTokenizer({
    model: {
      type: 'BPE',
      vocab: { '<s>': 0, '<pad>': 1, '</s>': 2, '<unk>': 3, '$$': 4, '\\frac': 5, '{a}': 6, '{b}': 7, 'Ġ+': 8, 'Ġx': 9 },
    },
    decoder: { type: 'ByteLevel' },
    added_tokens: [
      { id: 0, content: '<s>', special: true },
      { id: 1, content: '<pad>', special: true },
      { id: 2, content: '</s>', special: true },
      { id: 3, content: '<unk>', special: true },
    ],
  });
  assert.equal(bpeTok.isByteLevel, true);
  assert.equal(decodeFormulaNetTokens([0, 4, 5, 6, 7, 8, 9, 4, 2], bpeTok), '\\frac{a}{b} + x');

  // 8) Multi-architecture math vision tensor shapes (Pix2Text 384 white pad & Texify 420 Donut)
  const inkRgba = new Uint8ClampedArray(64 * 64 * 4).fill(255);
  for (let y = 16; y < 48; y++) for (let x = 16; x < 48; x++) {
    const p = (y * 64 + x) * 4;
    inkRgba[p] = 10; inkRgba[p + 1] = 10; inkRgba[p + 2] = 10;
  }
  const p2tPrep = prepareMathVisionTensor(inkRgba, 64, 64, {
    size: 384, mean: [0.5, 0.5, 0.5], std: [0.5, 0.5, 0.5], padColor: 255, grayscale: false,
  });
  assert.deepEqual(p2tPrep.dims, [1, 3, 384, 384]);
  assert.equal(p2tPrep.empty, false);

  const texifyPrep = prepareMathVisionTensor(inkRgba, 64, 64, {
    size: 420, mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225], padColor: 255, grayscale: false,
  });
  assert.deepEqual(texifyPrep.dims, [1, 3, 420, 420]);
  assert.equal(texifyPrep.empty, false);

  // 9) 5-tier Hardware Profiler & overrides
  assert.equal(detectHardwareProfile({ deviceMemory: 2, hardwareConcurrency: 2 }).hardwareTier, 'ultra-low');
  assert.equal(detectHardwareProfile({ deviceMemory: 4, hardwareConcurrency: 4 }).hardwareTier, 'low');
  assert.equal(detectHardwareProfile({ deviceMemory: 8, hardwareConcurrency: 6, hasWebGpu: false }).hardwareTier, 'balanced');
  assert.equal(detectHardwareProfile({ deviceMemory: 8, hardwareConcurrency: 12, hasWebGpu: true }).hardwareTier, 'high');
  assert.equal(detectHardwareProfile({ deviceMemory: 8, hardwareConcurrency: 12, tierOverride: 'workstation' }).hardwareTier, 'workstation');
  assert.equal(detectHardwareProfile({ deviceMemory: 8, hardwareConcurrency: 12, tierOverride: 'ultra-low' }).recommendedPack, 'ppocr-fa-lite');
});

test('v0.3.0 Bug #1: Xournal++ single-stream PDF background, Form XObject & Resources survive 3 editable save/reopen cycles', async () => {
  // Build a genuine Xournal++-style PDF whose page /Contents is a SINGLE indirect PDFRef -> PDFRawStream (NOT a PDFArray!)
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]);
  // Add a Form XObject `/fm0` mimicking Xournal++ ruled notebook layer
  const fmStream = doc.context.flateStream(
    Buffer.from('q 0.6 0.75 0.95 RG 0.5 w 0 700 m 595 700 l S 0.95 0.45 0.65 RG 70 0 m 70 842 l S Q', 'latin1'),
    { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 595.28, 841.89], Resources: {} }
  );
  const fmRef = doc.context.register(fmStream);
  page.node.Resources().set(PDFName.of('XObject'), doc.context.obj({ fm0: fmRef }));
  const singleBgStream = doc.context.flateStream(Buffer.from('q /fm0 Do Q', 'latin1'));
  const singleBgRef = doc.context.register(singleBgStream);
  // Explicitly set /Contents to a single indirect PDFRef (exactly like Xournal++ / Cairo / Poppler!)
  page.node.set(PDFName.of('Contents'), singleBgRef);
  const xournalBytes = await doc.save();

  // Verify fixture really uses a single indirect PDFRef (not PDFArray)
  const fixtureLoaded = await PDFDocument.load(xournalBytes, { updateMetadata: false });
  assert.equal(fixtureLoaded.getPages()[0].node.get(PDFName.of('Contents')) instanceof PDFArray, false);

  let currentCleanBytes = xournalBytes;
  const countXObjects = (pdfDoc) => {
    const res = pdfDoc.getPages()[0].node.Resources();
    const xobj = res?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    return xobj ? xobj.keys().length : 0;
  };
  let baselineStreamCount = null;

  for (let cycle = 1; cycle <= 3; cycle++) {
    const store = new AnnotationStore();
    store.loadDocument([{ sourceDocIndex: 0, sourcePageIndex: 0, widthPt: 595.28, heightPt: 841.89 }]);
    const pid = store.pages[0].id;
    // Draw a vector stroke AND a PNG math formula (creates an Image XObject resource on overlay)
    store.addAnnotation(pid, {
      id: `ink-c${cycle}`,
      type: 'draw',
      color: '#1473e6',
      strokeWidth: 2,
      points: [{ x: 0.2, y: 0.2 }, { x: 0.6, y: 0.25 }],
    });
    store.addAnnotation(pid, {
      id: `math-c${cycle}`,
      type: 'math',
      x: 0.2,
      y: 0.4,
      w: 0.25,
      h: 0.08,
      latex: 'f(x)=x',
      dataUrl: TINY_PNG_DATA_URL,
    });

    const saved = await savePdf({ sourcePdfBuffers: [currentCleanBytes], store, editable: true });
    const reopened = await extractEditableStateFromPdf(saved);
    assert.equal(reopened.hasEditableState, true, `Cycle ${cycle}: editable state must be found`);
    assert.equal(reopened.pages[0].annotations.length, 2, `Cycle ${cycle}: annotations restored`);

    const cleanDoc = await PDFDocument.load(reopened.cleanBytes, { updateMetadata: false });
    const cleanStream = extractDecompressedPageStreams(cleanDoc, 0);
    assert.match(cleanStream, /\/fm0 Do/, `Cycle ${cycle}: Xournal++ background /fm0 Do MUST survive reopen!`);
    assert.equal(countXObjects(cleanDoc), 1, `Cycle ${cycle}: overlay PNG XObjects must be purged from clean Resources (only /fm0 remains)`);
    assert.equal(cleanDoc.getPages()[0].node.Resources().lookup(PDFName.of('XObject')).has(PDFName.of('fm0')), true);

    const cNode = cleanDoc.getPages()[0].node.Contents();
    const sCount = cNode instanceof PDFArray ? cNode.size() : (cNode ? 1 : 0);
    if (baselineStreamCount === null) baselineStreamCount = sCount;
    assert.equal(sCount, baselineStreamCount, `Cycle ${cycle}: clean base stream count must not grow`);

    // Verify no stale /AlasPDFOverlay flag remains on the base stream
    const baseRaw = cNode instanceof PDFArray ? cleanDoc.context.lookup(cNode.get(0)) : cNode;
    assert.notEqual(baseRaw?.dict?.lookup(PDFName.of('AlasPDFOverlay')), PDFBool.True);

    currentCleanBytes = reopened.cleanBytes;
  }

  // Merged editable AlasPDF page must strip stale /AlasPDFOverlay flag so merged ink is NOT deleted on reopen
  const mStore1 = new AnnotationStore();
  mStore1.loadDocument([{ sourceDocIndex: 0, sourcePageIndex: 0, widthPt: 595.28, heightPt: 841.89 }]);
  mStore1.addAnnotation(mStore1.pages[0].id, {
    type: 'draw',
    color: '#e11d48',
    strokeWidth: 4,
    points: [{ x: 0.1, y: 0.8 }, { x: 0.9, y: 0.8 }],
  });
  const mergedEditableSrc = await savePdf({ sourcePdfBuffers: [xournalBytes], store: mStore1, editable: true });

  const mStore2 = new AnnotationStore();
  mStore2.loadDocument([
    { sourceDocIndex: 0, sourcePageIndex: 0, widthPt: 595.28, heightPt: 841.89 },
    { sourceDocIndex: 1, sourcePageIndex: 0, widthPt: 595.28, heightPt: 841.89 },
  ]);
  const combinedSaved = await savePdf({ sourcePdfBuffers: [xournalBytes, mergedEditableSrc], store: mStore2, editable: true });
  const combinedReopened = await extractEditableStateFromPdf(combinedSaved);
  const combinedClean = await PDFDocument.load(combinedReopened.cleanBytes, { updateMetadata: false });
  const page2Stream = extractDecompressedPageStreams(combinedClean, 1);
  assert.match(page2Stream, /\/fm0 Do/, 'Merged editable page must retain background');
  assert.match(page2Stream, /\b4 w\b/, 'Merged editable page must retain baked strokes instead of wiping them as overlays');
});

test('v0.3.0 Bug #2: MathJax strict XML serializer eliminates duplicate style attr, escapes merror <title>, preserves tables & tags', () => {
  function assertStrictSvgXml(svg, label) {
    assert.match(svg, /^<svg\b/, `${label}: must start with <svg`);
    assert.match(svg, /<\/svg>$/, `${label}: must end with </svg>`);
    assert.match(svg, /\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `${label}: must declare xmlns`);
    assert.match(svg, /<style>[\s\S]*merror[\s\S]*mtable[\s\S]*<\/style>/, `${label}: must include standalone MathJax <style>`);
    // Ensure zero duplicate attributes on ANY opening tag (the exact bug that broke f(x)=x!)
    const tagRe = /<([a-zA-Z][\w:-]*)((?:\s+[^<>]*?)?)\s*\/?>/g;
    let m;
    while ((m = tagRe.exec(svg)) !== null) {
      const attrsStr = m[2] || '';
      const seen = new Set();
      const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*"([^"]*)"/g;
      let am;
      while ((am = attrRe.exec(attrsStr)) !== null) {
        const name = am[1];
        assert.equal(seen.has(name), false, `${label}: duplicate attribute "${name}" on <${m[1]}>`);
        seen.add(name);
        // No raw unescaped `<` or naked `&` inside XML attribute values
        assert.doesNotMatch(am[2], /</, `${label}: raw '<' in attr ${name}`);
        assert.doesNotMatch(am[2], /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/, `${label}: raw '&' in attr ${name}`);
      }
    }
    // Check text nodes outside <style> for raw `<` or naked `&`
    const noStyle = svg.replace(/<style>[\s\S]*?<\/style>/g, '');
    const textChunks = noStyle.split(/<[^>]+>/g).filter(Boolean);
    for (const chunk of textChunks) {
      assert.doesNotMatch(chunk, /[<>]/, `${label}: unescaped angle bracket in text node: ${chunk}`);
      assert.doesNotMatch(chunk, /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/, `${label}: unescaped '&' in text node: ${chunk}`);
    }
  }

  // Exact formula from user screenshot!
  const fx = latexToSvgString('f(x)=x', { color: '#111827' });
  assertStrictSvgXml(fx.svg, 'f(x)=x');
  assert.equal((fx.svg.match(/<svg[^>]*>/)[0].match(/\bstyle="/g) || []).length, 1, 'Root <svg> must have exactly ONE style attribute');
  assert.match(fx.svg, /color:\s*#111827/);
  assert.match(fx.svg, /background:\s*transparent/);
  assert.equal(fx.hasError, false);

  const frac = latexToSvgString('\\frac{a}{b}', { color: '#1473e6' });
  assertStrictSvgXml(frac.svg, '\\frac{a}{b}');

  const tbl = latexToSvgString('\\begin{array}{|c|c|} a & b \\\\ \\hline c & d \\end{array}', { color: '#111827' });
  assertStrictSvgXml(tbl.svg, 'mtable');

  const errRes = latexToSvgString('a < b & \\badcmd', { color: '#111827' });
  assertStrictSvgXml(errRes.svg, 'merror with < and &');
  assert.equal(errRes.hasError, true);

  const litColor = latexToSvgString('\\text{currentColor}', { color: '#e11d48' });
  assertStrictSvgXml(litColor.svg, 'literal currentColor text');
  assert.match(litColor.svg, /data-mml-node="mtext"/, 'Literal text renders cleanly as vector mtext glyphs');
  assert.equal((litColor.svg.match(/<path\b/g) || []).length, 'currentColor'.length, 'All 12 glyphs of currentColor must render');
  const titleColor = latexToSvgString('currentColor \\badcmd', { color: '#e11d48' });
  assertStrictSvgXml(titleColor.svg, 'merror with currentColor in title');
  assert.match(titleColor.svg, /#e11d48/, 'Error SVG attributes must still use chosen ink color');
  assert.doesNotMatch(titleColor.svg, /<title>[^<]*#e11d48/, 'Text content inside <title> must not be mutated into hex color');

  const tagged = latexToSvgString('x = 1 \\tag{1}', { color: '#111827' });
  assertStrictSvgXml(tagged.svg, 'equation with \\tag{1}');
  assert.doesNotMatch(tagged.svg.match(/<svg[^>]*>/)[0], /\bwidth="100%"/, 'Tagged equation must replace width="100%" with numeric ex width');
});

test('v0.3.0 Feature #3: 9 pure-vector paper templates, insert anywhere, delete guard & editable save survival', async () => {
  const expectedKinds = ['blank', 'ruled', 'ruled-rtl', 'narrow-ruled', 'grid', 'dotted', 'isometric', 'cornell', 'music'];
  assert.deepEqual(PAPER_TEMPLATES.map((t) => t.id), expectedKinds);

  for (const kind of expectedKinds) {
    const bytes = await buildTemplatePdfBytes({ kind, widthPt: 595.28, heightPt: 841.89, paperColor: 'white' });
    const loaded = await PDFDocument.load(bytes, { updateMetadata: false });
    assert.equal(loaded.getPageCount(), 1);
    const res = loaded.getPages()[0].node.Resources();
    const fonts = res?.lookupMaybe(PDFName.of('Font'), PDFDict);
    assert.equal(!fonts || fonts.keys().length === 0, true, `Template ${kind} must embed zero fonts`);
    const stream = extractDecompressedPageStreams(loaded, 0);
    assert.match(stream, /\bq\b[\s\S]*\bQ\b/, `Template ${kind} must wrap ops in q...Q`);
    if (kind === 'dotted') {
      assert.ok(bytes.byteLength < 6144, `Dotted A4 template must stay compact via Form XObject row instancing, got ${bytes.byteLength} bytes`);
    }
  }

  // Dark slate tone variant compiles cleanly
  const darkBytes = await buildTemplatePdfBytes({ kind: 'ruled-rtl', widthPt: 595.28, heightPt: 841.89, paperColor: 'dark' });
  assert.ok(darkBytes.byteLength > 200);

  // insertPagesAt (start, before, after, end) + delete guard + undo
  const store = new AnnotationStore();
  store.loadDocument([{ sourceDocIndex: 0, sourcePageIndex: 0, widthPt: 595.28, heightPt: 841.89 }]);
  const origId = store.pages[0].id;
  store.insertPagesAt(0, [{ isBlank: true, sourceDocIndex: -1, sourcePageIndex: -1, widthPt: 595.28, heightPt: 841.89, template: { kind: 'ruled-rtl', paperColor: 'cream' } }]);
  assert.equal(store.pages.length, 2);
  assert.equal(store.pages[0].template.kind, 'ruled-rtl');
  assert.equal(store.pages[1].id, origId);

  store.insertPagesAt(99, [{ isBlank: true, sourceDocIndex: -1, sourcePageIndex: -1, widthPt: 595.28, heightPt: 841.89, template: { kind: 'cornell', paperColor: 'white' } }]);
  assert.equal(store.pages.length, 3);
  assert.equal(store.pages[2].template.kind, 'cornell');

  // Guard: cannot delete ALL pages
  assert.equal(store.deletePages(store.pages.map((p) => p.id)), false);
  assert.equal(store.pages.length, 3);

  // Template page with annotation survives Editable Save + Reopen with template background intact!
  const tplPageId = store.pages[0].id;
  store.addAnnotation(tplPageId, { type: 'draw', color: '#1473e6', strokeWidth: 2, points: [{ x: 0.2, y: 0.2 }, { x: 0.5, y: 0.3 }] });
  const srcBytes = await makeSamplePdfBytes(1);
  const saved = await savePdf({ sourcePdfBuffers: [srcBytes], store, editable: true });
  const reopened = await extractEditableStateFromPdf(saved);
  assert.equal(reopened.hasEditableState, true);
  assert.equal(reopened.pages[0].annotations.length, 1);
  const cleanDoc = await PDFDocument.load(reopened.cleanBytes, { updateMetadata: false });
  const tplStream = extractDecompressedPageStreams(cleanDoc, 0);
  assert.ok(tplStream.length > 40, 'Template background lines must remain in clean base stream after editable reopen');
});

test('v0.3.0 Feature #4: Bookmark Manager CRUD, child promotion on deletePages, Undo & ISO 32000-1 UTF-16BE /Outlines round-trip', async () => {
  const srcBytes = await makeSamplePdfBytes(4);
  const store = new AnnotationStore();
  store.loadDocument([0, 1, 2, 3].map((i) => ({ sourceDocIndex: 0, sourcePageIndex: i, widthPt: 595.28, heightPt: 841.89 })));
  const [p0, p1, p2, p3] = store.pages.map((p) => p.id);

  const ch1 = store.addBookmark({ title: 'فصل اول — انتگرال', targetPageId: p0 });
  const sec11 = store.addBookmark({ title: 'بخش ۱.۱', targetPageId: p1, parentId: ch1.id });
  const ch2 = store.addBookmark({ title: 'Chapter 2', targetPageId: p2 });
  assert.equal(store.bookmarks.length, 2);
  assert.equal(store.bookmarks[0].children.length, 1);

  // Rename + Undo + Redo
  assert.equal(store.renameBookmark(ch2.id, 'فصل دوم — مشتق'), true);
  assert.equal(store.bookmarks[1].title, 'فصل دوم — مشتق');
  assert.equal(store.undo(), true);
  assert.equal(store.bookmarks[1].title, 'Chapter 2');
  assert.equal(store.redo(), true);
  assert.equal(store.bookmarks[1].title, 'فصل دوم — مشتق');

  // Toggle collapse does NOT dirty or push undo
  store.markSaved();
  store.toggleBookmarkCollapsed(ch1.id);
  assert.equal(store.isDirty, false);

  // Delete p0 (chapter cover page): child sec11 targeting surviving p1 MUST be promoted, NOT wiped!
  assert.equal(store.deletePages([p0]), true);
  assert.equal(store.bookmarks.some((b) => b.id === sec11.id), true, 'Surviving child bookmark must be promoted when parent page is deleted');
  // Undo restores BOTH deleted page AND nested hierarchy
  assert.equal(store.undo(), true);
  assert.equal(store.pages.length, 4);
  assert.equal(store.bookmarks[0].id, ch1.id);
  assert.equal(store.bookmarks[0].children[0].id, sec11.id);

  // Save (both editable: true AND editable: false) writes valid ISO 32000-1 UTF-16BE /Outlines
  for (const editable of [true, false]) {
    const saved = await savePdf({ sourcePdfBuffers: [srcBytes], store, editable });
    const loaded = await PDFDocument.load(saved, { updateMetadata: false });
    const outlines = loaded.catalog.lookup(PDFName.of('Outlines'), PDFDict);
    assert.ok(outlines, `editable=${editable}: /Outlines missing from catalog`);
    assert.equal(outlines.get(PDFName.of('Type')).toString(), '/Outlines');
    const firstRef = outlines.get(PDFName.of('First'));
    const lastRef = outlines.get(PDFName.of('Last'));
    const firstItem = loaded.context.lookup(firstRef, PDFDict);
    const lastItem = loaded.context.lookup(lastRef, PDFDict);
    assert.equal(firstItem.get(PDFName.of('Title')).decodeText(), 'فصل اول — انتگرال');
    assert.equal(lastItem.get(PDFName.of('Title')).decodeText(), 'فصل دوم — مشتق');
    assert.equal(firstItem.get(PDFName.of('Title')) instanceof PDFHexString, true);
    // ch1 is collapsed with 1 child -> /Count must be negative (-1), root visible /Count must be 2
    assert.equal(firstItem.get(PDFName.of('Count')).asNumber(), -1);
    assert.equal(outlines.get(PDFName.of('Count')).asNumber(), 2);
    // Linked list Prev/Next symmetry
    assert.equal(firstItem.get(PDFName.of('Next')).toString(), lastRef.toString());
    assert.equal(lastItem.get(PDFName.of('Prev')).toString(), firstRef.toString());
    // Zoom-preserving /XYZ dest
    const dest = loaded.context.lookup(firstItem.get(PDFName.of('Dest')), PDFArray);
    assert.equal(dest.get(1).toString(), '/XYZ');
    assert.equal(dest.get(0).toString(), loaded.getPages()[0].ref.toString());
    // Leaf node omits /Count
    assert.equal(lastItem.has(PDFName.of('Count')), false);
  }
});

test('v0.3.0 Feature #5 & #6: revision-accurate isDirty, unsaved guard, URL canonicalization, fingerprints & deleted-file detection', async () => {
  // 1) Revision-accurate isDirty
  const store = new AnnotationStore();
  store.loadDocument([{ sourceDocIndex: 0, sourcePageIndex: 0, widthPt: 600, heightPt: 800 }], { title: 'Doc' });
  const pid = store.pages[0].id;
  assert.equal(store.isDirty, false);

  // No-op metadata & rotation must NOT mark dirty
  store.updateMetadata({ title: 'Doc' });
  assert.equal(store.isDirty, false);
  store.rotatePages([pid], 360);
  assert.equal(store.isDirty, false);

  // Draw + Undo -> cleanly returns to isDirty === false!
  store.addAnnotation(pid, { type: 'draw', color: '#111', strokeWidth: 2, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
  assert.equal(store.isDirty, true);
  store.undo();
  assert.equal(store.isDirty, false);
  store.redo();
  assert.equal(store.isDirty, true);
  store.markSaved();
  assert.equal(store.isDirty, false);
  store.undo();
  assert.equal(store.isDirty, true);
  store.redo();
  assert.equal(store.isDirty, false);

  // cancelPageTransaction restores clean state
  store.beginPageTransaction(pid);
  store.replacePageAnnotations(pid, [], false, true);
  store.cancelPageTransaction();
  assert.equal(store.isDirty, false);

  // markDirty() (for Pro Tools) marks dirty
  store.markDirty();
  assert.equal(store.isDirty, true);

  // beforeunload + #unsaved-modal wired in app.js & viewer.html
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'viewer', 'app.js'), 'utf8');
  const viewerHtml = fs.readFileSync(path.join(ROOT, 'src', 'viewer.html'), 'utf8');
  assert.match(appSrc, /addEventListener\('beforeunload'/);
  assert.match(viewerHtml, /id="unsaved-modal"/);

  // 2) URL canonicalization for file:// overwrite keys (ignores http/https)
  assert.equal(canonicalizeLocalFileUrl('https://example.com/a.pdf'), null);
  const k1 = canonicalizeLocalFileUrl('file:///home/alas/My%20Notes/%D8%AF%D8%B1%D8%B3.pdf#page=3');
  const k2 = canonicalizeLocalFileUrl('file:///home/alas/My Notes/درس.pdf?v=2');
  assert.equal(k1.key, k2.key);
  assert.equal(k1.fileName, 'درس.pdf');
  const win1 = canonicalizeLocalFileUrl('file:///C:/Users/Ali/doc.pdf');
  const win2 = canonicalizeLocalFileUrl('file:///c%3A/Users/Ali/doc.pdf');
  assert.equal(win1.key, win2.key);
  assert.equal(sanitizeSuggestedFilename('my/bad:file*name?.pdf'), 'my_bad_file_name_.pdf');

  // 3) Fingerprint & deleted-file detection
  if (!globalThis.crypto?.subtle && crypto.webcrypto) {
    globalThis.crypto = crypto.webcrypto;
  }
  const bytesA = new Uint8Array(1024).fill(42);
  const bytesB = new Uint8Array(1024).fill(42);
  const bytesC = new Uint8Array(1024).fill(99);
  const fpA = await computeBufferFingerprint(bytesA);
  const fpB = await computeBufferFingerprint(bytesB);
  const fpC = await computeBufferFingerprint(bytesC);
  assert.equal(fingerprintsMatch(fpA, fpB), true);
  assert.equal(fingerprintsMatch(fpA, fpC), false);

  const missingHandle = {
    getFile: async () => { const e = new Error('gone'); e.name = 'NotFoundError'; throw e; },
  };
  assert.deepEqual(await verifyFileHandleExists(missingHandle), { exists: false, reason: 'not-found' });
  const liveHandle = { getFile: async () => ({ size: 1024 }) };
  assert.equal((await verifyFileHandleExists(liveHandle)).exists, true);

  // 4) resolveFileInTrustedDirs strictly passes { create: false }, detects missing & rejects mismatch
  const createFlagsSeen = [];
  const makeMockFileHandle = (dataBytes) => ({
    kind: 'file',
    name: 'درس.pdf',
    getFile: async () => ({
      size: dataBytes.byteLength,
      arrayBuffer: async () => dataBytes.buffer.slice(dataBytes.byteOffset, dataBytes.byteOffset + dataBytes.byteLength),
      slice: (s, e) => ({
        arrayBuffer: async () => dataBytes.slice(s, e).buffer,
      }),
    }),
  });
  const makeDirHandle = (subFileHandle, throwMissing = false) => ({
    kind: 'directory',
    name: 'My Notes',
    queryPermission: async () => 'granted',
    requestPermission: async () => 'granted',
    getDirectoryHandle: async (_n, opts) => { createFlagsSeen.push(opts?.create); return makeDirHandle(subFileHandle, throwMissing); },
    getFileHandle: async (_n, opts) => {
      createFlagsSeen.push(opts?.create);
      if (throwMissing) { const e = new Error('missing'); e.name = 'NotFoundError'; throw e; }
      return subFileHandle;
    },
  });

  const matched = await resolveFileInTrustedDirs(k1, fpA, [{ id: 'd1', nameNfc: 'My Notes', handle: makeDirHandle(makeMockFileHandle(bytesA)) }]);
  assert.equal(matched.status, 'matched');
  assert.ok(createFlagsSeen.every((f) => f === false), 'Must strictly pass { create: false }');

  const conflict = await resolveFileInTrustedDirs(k1, fpA, [{ id: 'd2', nameNfc: 'My Notes', handle: makeDirHandle(makeMockFileHandle(bytesC)) }]);
  assert.equal(conflict.status, 'conflict');

  const missing = await resolveFileInTrustedDirs(k1, fpA, [{ id: 'd3', nameNfc: 'My Notes', handle: makeDirHandle(null, true) }]);
  assert.equal(missing.status, 'missing');
});

test('v0.3.0 Second-Pass Audit Regression Guards', async () => {
  // 1) markSaved(saveRev) preserves mid-save edits instead of falsely clearing isDirty
  const store = new AnnotationStore();
  store.loadDocument([{ isBlank: true, sourceDocIndex: -1, sourcePageIndex: -1, widthPt: 600, heightPt: 800 }]);
  const pid = store.pages[0].id;
  store.addAnnotation(pid, { type: 'draw', color: '#111827', strokeWidth: 2, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
  const saveRev = store._currentRev;
  // Simulate user editing while savePdf() is in flight
  store.addAnnotation(pid, { type: 'draw', color: '#1473e6', strokeWidth: 2, points: [{ x: 0.3, y: 0.3 }, { x: 0.4, y: 0.4 }] });
  store.markSaved(saveRev);
  assert.equal(store.isDirty, true, 'Mid-save edits must keep isDirty === true when markSaved(saveRev) resolves');
  store.markSaved(store._currentRev);
  assert.equal(store.isDirty, false);

  // 2) MathJax \newcommand isolation (no Redefinition error) & \tag{1} finite numeric viewBox
  const macroRes = await renderLatexToPng('\\newcommand{\\R}{\\mathbb{R}} \\R^2', {
    color: '#111827',
    transparentBg: true,
    fontSizePt: 22,
  });
  assert.ok(macroRes && typeof macroRes.svg === 'string' && macroRes.svg.startsWith('<svg'));
  assert.equal(macroRes.hasError, false);
  const macroRes2 = await renderLatexToPng('\\newcommand{\\R}{\\mathbb{R}} \\R^3', {
    color: '#111827',
    transparentBg: true,
    fontSizePt: 22,
  });
  assert.equal(macroRes2.hasError, false, 'Repeated \\newcommand must stay isolated and never throw Redefinition');

  const tagRes = await renderLatexToPng('a = b \\tag{1}', {
    color: '#111827',
    transparentBg: true,
    fontSizePt: 22,
  });
  assert.ok(Number.isFinite(tagRes.widthPt) && tagRes.widthPt > 0);
  assert.ok(Number.isFinite(tagRes.heightPt) && tagRes.heightPt > 0);
  const vbMatch = tagRes.svg.match(/viewBox="([^"]+)"/);
  assert.ok(vbMatch, 'Tagged equation SVG must carry a valid viewBox');
  const vbNums = vbMatch[1].trim().split(/\s+/).map(Number);
  assert.equal(vbNums.length, 4);
  assert.ok(vbNums.every((n) => Number.isFinite(n)), `viewBox must be numeric without NaN: ${vbMatch[1]}`);

  // 3) Rotated (90°) page math annotation + targetPageId: null chapter header bookmark survive savePdf()
  const rotStore = new AnnotationStore();
  const srcBytes = await makeSamplePdfBytes(1);
  rotStore.loadDocument([{ sourceDocIndex: 0, sourcePageIndex: 0, rotation: 90, widthPt: 600, heightPt: 800 }]);
  const rPid = rotStore.pages[0].id;
  rotStore.addAnnotation(rPid, {
    type: 'math',
    x: 0.2,
    y: 0.3,
    w: 0.3,
    h: 0.1,
    latex: 'E=mc^2',
    color: '#111827',
    fontSize: 20,
    transparentBg: true,
    dataUrl: TINY_PNG_DATA_URL,
  });
  rotStore.loadBookmarks([
    {
      id: 'hdr-1',
      title: 'Section Header',
      targetPageId: null,
      destYNorm: null,
      collapsed: false,
      children: [
        { id: 'ch-1', title: 'Page 1 Item', targetPageId: rPid, destYNorm: null, collapsed: false, children: [] },
      ],
    },
  ]);
  const savedRot = await savePdf({ sourcePdfBuffers: [srcBytes], store: rotStore, editable: true });
  const loadedRot = await PDFDocument.load(savedRot, { updateMetadata: false });
  const outlines = loadedRot.catalog.lookup(PDFName.of('Outlines'), PDFDict);
  assert.ok(outlines, '/Outlines must preserve chapter header with valid child');
  const hdrRef = outlines.get(PDFName.of('First'));
  const hdrDict = loadedRot.context.lookup(hdrRef, PDFDict);
  assert.equal(hdrDict.get(PDFName.of('Title')).decodeText(), 'Section Header');
  const childDict = loadedRot.context.lookup(hdrDict.get(PDFName.of('First')), PDFDict);
  assert.equal(childDict.get(PDFName.of('Title')).decodeText(), 'Page 1 Item');

  // 4) resolveFileInTrustedDirs skips unrelated urlPrefixHint without querying permission or returning 'missing'
  let permissionCalled = false;
  const targetUrl = canonicalizeLocalFileUrl('file:///home/alas/Docs/Notes/lecture.pdf');
  const skipped = await resolveFileInTrustedDirs(targetUrl, null, [
    {
      id: 'd-other',
      nameNfc: 'Notes',
      urlPrefixHint: ['tmp', 'Other', 'Notes'],
      handle: {
        kind: 'directory',
        name: 'Notes',
        queryPermission: async () => { permissionCalled = true; return 'granted'; },
        requestPermission: async () => { permissionCalled = true; return 'granted'; },
        getDirectoryHandle: async () => { throw new Error('Should not be traversed'); },
        getFileHandle: async () => { const e = new Error('missing'); e.name = 'NotFoundError'; throw e; },
      },
    },
  ]);
  assert.deepEqual(skipped, { status: 'none' });
  assert.equal(permissionCalled, false, 'Mismatched urlPrefixHint must skip permission query');
});

test('v0.3.0 Overlay Slot Lifecycle & Toolbar Tool Activation Guard', () => {
  const vrSrc = fs.readFileSync(path.join(ROOT, 'src', 'viewer', 'virtualRenderer.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'viewer', 'app.js'), 'utf8');

  // 1) VirtualPageManager invokes onBeforeRebuildSlots() inside rebuildSlots() BEFORE clearing/registering slots
  const rebuildStart = vrSrc.indexOf('rebuildSlots() {');
  assert.ok(rebuildStart >= 0, 'rebuildSlots() must exist in virtualRenderer.js');
  const rebuildBody = vrSrc.slice(rebuildStart, vrSrc.indexOf('\n  }', rebuildStart + 10));
  const beforeIdx = rebuildBody.indexOf('this.onBeforeRebuildSlots();');
  const clearIdx = rebuildBody.indexOf('this.slots.clear();');
  const readyIdx = rebuildBody.indexOf('this.onSlotReady(');
  assert.ok(beforeIdx >= 0, 'rebuildSlots() must invoke this.onBeforeRebuildSlots()');
  assert.ok(clearIdx > beforeIdx, 'onBeforeRebuildSlots() must run before this.slots.clear()');
  assert.ok(readyIdx > beforeIdx, 'onBeforeRebuildSlots() must run before this.onSlotReady(...)');

  // 2) app.js wires onBeforeRebuildSlots -> clearSelection/clearSlots and does NOT wipe slots after openBuffer()
  assert.match(appSrc, /onBeforeRebuildSlots:\s*\(\)\s*=>\s*\{[\s\S]*?this\.overlay\.clearSlots\(\);/);
  const loadStart = appSrc.indexOf('async loadBytes(');
  assert.ok(loadStart >= 0);
  const loadBody = appSrc.slice(loadStart, appSrc.indexOf('\n  _hasAnyAnnotations()', loadStart));
  assert.ok(loadBody.includes('await this.renderer.openBuffer('));
  assert.equal(loadBody.includes('this.overlay.clearSlots('), false, 'loadBytes() must NOT call clearSlots() after openBuffer()');

  // 3) Secondary bug guards: active tool toggle, Signature Studio modal shortcut lock, save-popover order & dark-slate page 1
  assert.match(appSrc, /e\.target\.closest\('\.tool-btn\[data-tool\]'\)/);
  assert.match(appSrc, /_isAnyModalOpen\(\)[\s\S]*?this\.signatureModal\.modal/);
  assert.match(appSrc, /savePop\.insertBefore\(node,\s*savePop\.querySelector\('\.pop-sep'\)\)/);
  assert.match(appSrc, /this\.store\.pages\[0\]\.template\s*=\s*\{\s*kind,\s*paperColor\s*\}/);

  // 4) Functional EditorOverlayManager contract: clearSlots() -> registered slot -> setTool('draw') updates overlay dataset
  const mgr = Object.create(EditorOverlayManager.prototype);
  mgr.tool = 'select';
  mgr.scrollContainer = { dataset: {} };
  mgr.overlays = new Map();
  mgr.pages = new Map();
  mgr.selection = null;
  mgr._activeInlineEditor = null;
  mgr._eraserCursor = null;
  mgr._hideEraserCursor = () => {};
  mgr._refreshEraserCursorCss = () => {};
  mgr._releasePageCanvases = () => {};
  mgr.clearSelection = () => {};

  mgr.clearSlots();
  const mockOverlay = { dataset: { tool: 'select' } };
  mgr.overlays.set('p1', mockOverlay);
  mgr.pages.set('p1', { overlay: mockOverlay });
  mgr.setTool('draw');
  assert.equal(mgr.overlays.size, 1);
  assert.equal(mockOverlay.dataset.tool, 'draw', 'setTool("draw") must update registered overlay dataset.tool');

  mgr.clearSlots();
  assert.equal(mgr.overlays.size, 0);
  assert.equal(mgr.pages.size, 0);
});

test('v0.3.1 Horizontal Highlight Mode: LTR/RTL straight bar, tap-dot, Partial/Whole Eraser, Editable PDF round-trip & UI wiring', async () => {
  // 1) LTR drag
  const ltr = buildHorizontalHighlightStroke(0.1, 0.4, 0.8, 600, 800, 16);
  assert.equal(ltr.isDot, false);
  assert.equal(ltr.smoothed, false);
  assert.equal(ltr.points.length, 2);
  assert.equal(ltr.points[0].y, 0.4);
  assert.equal(ltr.points[1].y, 0.4);
  assert.equal(ltr.points[0].x, 0.1);
  assert.equal(ltr.points[1].x, 0.8);

  // 2) RTL drag (Persian lines)
  const rtl = buildHorizontalHighlightStroke(0.85, 0.6, 0.2, 600, 800, 16);
  assert.equal(rtl.isDot, false);
  assert.equal(rtl.smoothed, false);
  assert.equal(rtl.points.length, 2);
  assert.equal(rtl.points[0].y, 0.6);
  assert.equal(rtl.points[1].y, 0.6);
  assert.equal(rtl.points[0].x, 0.85);
  assert.equal(rtl.points[1].x, 0.2);

  // 3) Short tap -> clean dot (never zero-length vector)
  const tap = buildHorizontalHighlightStroke(0.5, 0.3, 0.502, 600, 800, 16);
  assert.equal(tap.isDot, true);
  assert.equal(tap.smoothed, false);
  assert.equal(tap.points.length, 1);
  assert.equal(tap.points[0].y, 0.3);

  // 4) Eraser: partial splits horizontal bar into 2 horizontal pieces; whole-stroke removes it
  const hlAnn = {
    id: 'hl-horiz-1',
    type: 'draw',
    isHighlighter: true,
    color: '#fde047',
    opacity: 0.35,
    strokeWidth: 16,
    points: ltr.points,
    isDot: false,
    smoothed: false,
  };
  const partial = eraseStrokes([hlAnn], { x: 0.45, y: 0.38 }, { x: 0.45, y: 0.42 }, 16, 'partial', 600, 800);
  assert.equal(partial.changed, true);
  assert.equal(partial.annotations.length, 2);
  for (const piece of partial.annotations) {
    assert.ok(piece.points.every((p) => Math.abs(p.y - 0.4) < 1e-4));
  }
  const whole = eraseStrokes([hlAnn], { x: 0.45, y: 0.4 }, { x: 0.46, y: 0.4 }, 12, 'stroke', 600, 800);
  assert.equal(whole.changed, true);
  assert.equal(whole.annotations.length, 0);

  // 5) Editable PDF save + reopen round-trip
  const store = new AnnotationStore();
  store.loadDocument([{ isBlank: true, sourceDocIndex: -1, sourcePageIndex: -1, widthPt: 600, heightPt: 800 }]);
  const pid = store.pages[0].id;
  store.addAnnotation(pid, { ...hlAnn, id: undefined });
  const saved = await savePdf({ sourcePdfBuffers: [], store, editable: true });
  const reopened = await extractEditableStateFromPdf(saved);
  assert.equal(reopened.hasEditableState, true);
  const restored = reopened.pages[0].annotations[0];
  assert.equal(restored.isHighlighter, true);
  assert.equal(restored.opacity, 0.35);
  assert.equal(restored.points.length, 2);
  assert.equal(restored.points[0].y, 0.4);
  assert.equal(restored.points[1].y, 0.4);

  // 6) UI, symmetric i18n, and persistence wiring
  const viewerHtml = fs.readFileSync(path.join(ROOT, 'src', 'viewer.html'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'viewer', 'app.js'), 'utf8');
  assert.match(viewerHtml, /id="btn-hl-horizontal-toggle"/);
  assert.match(appSrc, /highlightHorizontal/);
  assert.match(appSrc, /setHighlightHorizontal/);
  for (const k of ['hlHorizontal', 'hlHorizontalTip', 'cmdToggleHlHorizontal']) {
    assert.ok(typeof STRINGS.fa.ink[k] === 'string' && STRINGS.fa.ink[k].length > 0, `Missing fa.ink.${k}`);
    assert.ok(typeof STRINGS.en.ink[k] === 'string' && STRINGS.en.ink[k].length > 0, `Missing en.ink.${k}`);
  }
});

test('v0.3.2 Fullscreen Toolbar Visibility & Top/Left/Right Positioning', () => {
  // 1) Defaults in toolbarConfig
  const def = createDefaultToolbarConfig();
  assert.equal(def.focusShowToolbar, false);
  assert.equal(def.focusToolbarPos, 'top');

  // 2) Normalization accepts valid values and safely falls back on invalid ones
  const leftCfg = normalizeToolbarConfig({ focusShowToolbar: true, focusToolbarPos: 'left' });
  assert.equal(leftCfg.focusShowToolbar, true);
  assert.equal(leftCfg.focusToolbarPos, 'left');
  const rightCfg = normalizeToolbarConfig({ focusShowToolbar: true, focusToolbarPos: 'right' });
  assert.equal(rightCfg.focusToolbarPos, 'right');
  const badCfg = normalizeToolbarConfig({ focusShowToolbar: 'yes', focusToolbarPos: 'bottom' });
  assert.equal(badCfg.focusShowToolbar, false);
  assert.equal(badCfg.focusToolbarPos, 'top');
  const badCfg2 = normalizeToolbarConfig({ focusToolbarPos: 'invalid' });
  assert.equal(badCfg2.focusToolbarPos, 'top');

  // 3) Presets preserve user's fullscreen toolbar preferences
  const withPrefs = normalizeToolbarConfig({ ...def, focusShowToolbar: true, focusToolbarPos: 'right' });
  const afterPreset = applyPresetToConfig(withPrefs, 'classic');
  assert.equal(afterPreset.focusShowToolbar, true);
  assert.equal(afterPreset.focusToolbarPos, 'right');

  // 4) applyToolbarConfigToDom reflects dataset.focusToolbar and dataset.focusTbPos
  const styleProps = {};
  const mockRoot = {
    dataset: {},
    ownerDocument: {
      documentElement: {
        style: { setProperty: (k, v) => { styleProps[k] = v; } },
      },
    },
  };
  applyToolbarConfigToDom(mockRoot, leftCfg);
  assert.equal(mockRoot.dataset.focusToolbar, 'show');
  assert.equal(mockRoot.dataset.focusTbPos, 'left');
  applyToolbarConfigToDom(mockRoot, { ...leftCfg, focusShowToolbar: false });
  assert.equal(mockRoot.dataset.focusToolbar, 'hide');

  // 5) HTML markup, physical CSS docking, symmetric i18n, Customize modal & app.js wiring
  const html = fs.readFileSync(path.join(ROOT, 'src', 'viewer.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'src', 'viewer.css'), 'utf8');
  const customizeSrc = fs.readFileSync(path.join(ROOT, 'src', 'viewer', 'customizeToolbarModal.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'viewer', 'app.js'), 'utf8');

  for (const id of ['btn-focus-tb-toggle', 'focus-editbar-controls', 'btn-editbar-focus-hide', 'btn-editbar-exit-focus']) {
    assert.match(html, new RegExp(`id="${id}"`), `viewer.html missing #${id}`);
  }
  for (const pos of ['top', 'left', 'right']) {
    assert.match(html, new RegExp(`data-focus-pos="${pos}"`), `viewer.html missing data-focus-pos="${pos}"`);
  }

  assert.match(css, /\.studio-root\.focus-mode\[data-focus-toolbar="show"\]/);
  assert.match(css, /\[data-focus-tb-pos="left"\][\s\S]*?left:\s*10px/);
  assert.match(css, /\[data-focus-tb-pos="right"\][\s\S]*?right:\s*10px/);

  const topKeys = [
    'focusExitFullscreen',
    'focusToggleToolbar',
    'focusHideToolbar',
    'focusPosTop',
    'focusPosLeft',
    'focusPosRight',
    'focusShowToolbarOpt',
    'focusPosOpt',
  ];
  for (const k of topKeys) {
    assert.ok(typeof STRINGS.fa[k] === 'string' && STRINGS.fa[k].length > 0, `Missing STRINGS.fa.${k}`);
    assert.ok(typeof STRINGS.en[k] === 'string' && STRINGS.en[k].length > 0, `Missing STRINGS.en.${k}`);
  }
  for (const k of ['cmdToggleFocusToolbar', 'cmdFocusPosTop', 'cmdFocusPosLeft', 'cmdFocusPosRight']) {
    assert.ok(typeof STRINGS.fa.ink[k] === 'string' && STRINGS.fa.ink[k].length > 0, `Missing STRINGS.fa.ink.${k}`);
    assert.ok(typeof STRINGS.en.ink[k] === 'string' && STRINGS.en.ink[k].length > 0, `Missing STRINGS.en.ink.${k}`);
  }

  assert.match(customizeSrc, /id="ct-focus-show-tb"/);
  assert.match(customizeSrc, /id="ct-focus-pos-group"/);
  assert.match(appSrc, /_setFocusToolbarVisible\s*\(/);
  assert.match(appSrc, /_setFocusToolbarPos\s*\(/);
  assert.match(appSrc, /fullscreenchange/);
});
