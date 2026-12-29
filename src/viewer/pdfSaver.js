// Pure-JS PDF exporter using pdf-lib.
// Supports reordered/rotated/merged/blank pages, all Paperbat annotation types, AcroForm values,
// document metadata, and crisp HarfBuzz-shaped PNG embedding for Persian/Arabic/non-WinAnsi text.

import {
  PDFDocument,
  PDFName,
  PDFBool,
  PDFArray,
  PDFDict,
  PDFRef,
  PDFHexString,
  PDFNull,
  PDFNumber,
  PDFString,
  decodePDFRawStream,
  StandardFonts,
  LineCapStyle,
  LineJoinStyle,
  degrees,
  rgb,
  pushGraphicsState,
  popGraphicsState,
  setGraphicsState,
  setLineCap,
  setLineJoin,
  setLineWidth,
  setStrokingColor,
  setFillingColor,
  moveTo,
  lineTo,
  appendBezierCurve,
  closePath,
  stroke,
  fill,
} from 'pdf-lib';
import {
  isStrokeDot,
  dotCenter,
  buildPdfStrokeSegments,
  computePressureWidth,
  flattenStrokeToPts,
} from './inkEngine.js';
import { drawTemplateToPdfPage } from './paperTemplates.js';

const PDF_CIRCLE_KAPPA = 0.55228475;

function appendPdfCcwCircle(ops, cx, cy, r) {
  const k = r * PDF_CIRCLE_KAPPA;
  ops.push(
    moveTo(cx + r, cy),
    appendBezierCurve(cx + r, cy + k, cx + k, cy + r, cx, cy + r),
    appendBezierCurve(cx - k, cy + r, cx - r, cy + k, cx - r, cy),
    appendBezierCurve(cx - r, cy - k, cx - k, cy - r, cx, cy - r),
    appendBezierCurve(cx + k, cy - r, cx + r, cy - k, cx + r, cy),
    closePath()
  );
}

function appendPdfVariableWidthOps(ops, pdfPtsWithR) {
  if (!pdfPtsWithR.length) return;
  appendPdfCcwCircle(ops, pdfPtsWithR[0].x, pdfPtsWithR[0].y, pdfPtsWithR[0].r);
  for (let i = 1; i < pdfPtsWithR.length; i++) {
    const a = pdfPtsWithR[i - 1];
    const b = pdfPtsWithR[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.hypot(dx, dy);
    appendPdfCcwCircle(ops, b.x, b.y, b.r);
    if (d > Math.abs(a.r - b.r) + 1e-3) {
      const ang = Math.atan2(dy, dx);
      const cosPhi = Math.max(-1, Math.min(1, (a.r - b.r) / d));
      const phi = Math.acos(cosPhi);
      const aL = ang + phi;
      const aR = ang - phi;
      // CCW quad in PDF coordinates (+Y up) so non-zero winding `f` fills solidly with zero holes
      ops.push(
        moveTo(a.x + a.r * Math.cos(aR), a.y + a.r * Math.sin(aR)),
        lineTo(b.x + b.r * Math.cos(aR), b.y + b.r * Math.sin(aR)),
        lineTo(b.x + b.r * Math.cos(aL), b.y + b.r * Math.sin(aL)),
        lineTo(a.x + a.r * Math.cos(aL), a.y + a.r * Math.sin(aL)),
        closePath()
      );
    }
  }
}

const ALASPDF_OVERLAY_KEY = PDFName.of('AlasPDFOverlay');
const ALASPDF_OVERLAY_RES_KEY = PDFName.of('AlasPDFOverlayRes');
const ALASPDF_STATE_KEY = PDFName.of('AlasPDFState');
const ALASPDF_SCHEMA_VERSION = 1;
const RESOURCE_CATS = ['Font', 'XObject', 'ExtGState'];

export function hexToRgb(hex, fallback = '#1473e6') {
  const raw = String(hex || fallback).trim().replace(/^#/, '');
  const full = raw.length === 3
    ? raw.split('').map((c) => c + c).join('')
    : raw.padEnd(6, '0').slice(0, 6);
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  if ([r, g, b].some(Number.isNaN)) return hexToRgb(fallback, '#000000');
  return rgb(r / 255, g / 255, b / 255);
}

export function isWinAnsiSafe(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // Basic printable ASCII + newline/tab + common Latin-1 printable range
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code >= 0x20 && code <= 0x7e) continue;
    if (code >= 0xa0 && code <= 0xff) continue;
    return false;
  }
  return true;
}

export function mapPointToPdf(nx, ny, pw, ph, totalRot) {
  const rot = ((Math.round(totalRot / 90) * 90) % 360 + 360) % 360;
  switch (rot) {
    case 90:
      return { x: ny * pw, y: nx * ph };
    case 180:
      return { x: (1 - nx) * pw, y: ny * ph };
    case 270:
      return { x: (1 - ny) * pw, y: (1 - nx) * ph };
    default:
      return { x: nx * pw, y: (1 - ny) * ph };
  }
}

function mapRectToPdf(nx, ny, nw, nh, pw, ph, totalRot) {
  const p1 = mapPointToPdf(nx, ny, pw, ph, totalRot);
  const p2 = mapPointToPdf(nx + nw, ny + nh, pw, ph, totalRot);
  return {
    x: Math.min(p1.x, p2.x),
    y: Math.min(p1.y, p2.y),
    width: Math.abs(p2.x - p1.x),
    height: Math.abs(p2.y - p1.y),
  };
}

function dataUrlToBytes(dataUrl) {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error('Invalid image data URL');
  const header = dataUrl.slice(0, comma).toLowerCase();
  const b64 = dataUrl.slice(comma + 1);
  let bytes;
  if (typeof atob === 'function') {
    const bin = atob(b64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } else {
    bytes = new Uint8Array(Buffer.from(b64, 'base64'));
  }
  return { bytes, isPng: header.includes('png') || !header.includes('jpeg') && !header.includes('jpg') };
}

/**
 * Browser HarfBuzz/Skia text-to-PNG renderer (4x scale = ~300 DPI crisp vector-like text).
 * Used automatically in Chrome when text contains Persian/Arabic/non-WinAnsi glyphs.
 */
export function defaultBrowserRenderTextToPng({
  text,
  fontSize = 14,
  color = '#141720',
  bold = false,
  italic = false,
  rtl = false,
  maxWidthPt = 360,
}) {
  if (typeof document === 'undefined') return null;
  const scale = 4;
  const fontFamily = '"Vazirmatn", "Noto Naskh Arabic", "DejaVu Sans", "Segoe UI", sans-serif';
  const weight = bold ? '700' : '400';
  const style = italic ? 'italic' : 'normal';
  const lineHeight = fontSize * 1.45;
  const padX = 6;
  const padY = 4;

  const measureCanvas = document.createElement('canvas');
  const mctx = measureCanvas.getContext('2d');
  mctx.font = `${style} ${weight} ${fontSize}px ${fontFamily}`;

  const rawLines = String(text || '').split(/\r?\n/);
  const lines = [];
  for (const para of rawLines) {
    if (!para) {
      lines.push('');
      continue;
    }
    const words = para.split(/\s+/);
    let current = '';
    for (const w of words) {
      const test = current ? `${current} ${w}` : w;
      if (maxWidthPt > 40 && mctx.measureText(test).width > maxWidthPt - padX * 2 && current) {
        lines.push(current);
        current = w;
      } else {
        current = test;
      }
    }
    if (current) lines.push(current);
  }
  if (!lines.length) lines.push(' ');

  let maxLineW = 20;
  for (const ln of lines) {
    maxLineW = Math.max(maxLineW, mctx.measureText(ln).width);
  }
  const widthPt = Math.ceil(maxLineW + padX * 2);
  const heightPt = Math.ceil(lines.length * lineHeight + padY * 2);

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, widthPt * scale);
  canvas.height = Math.max(1, heightPt * scale);
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  ctx.font = `${style} ${weight} ${fontSize}px ${fontFamily}`;
  ctx.fillStyle = color;
  ctx.textBaseline = 'top';
  ctx.direction = rtl ? 'rtl' : 'ltr';
  ctx.textAlign = rtl ? 'right' : 'left';

  lines.forEach((ln, idx) => {
    const x = rtl ? widthPt - padX : padX;
    const y = padY + idx * lineHeight;
    ctx.fillText(ln, x, y);
  });

  return {
    dataUrl: canvas.toDataURL('image/png'),
    widthPt,
    heightPt,
  };
}

function drawArrowHead(page, tipX, tipY, fromX, fromY, size, color) {
  const angle = Math.atan2(tipY - fromY, tipX - fromX);
  const spread = Math.PI / 6;
  const x1 = tipX - size * Math.cos(angle - spread);
  const y1 = tipY - size * Math.sin(angle - spread);
  const x2 = tipX - size * Math.cos(angle + spread);
  const y2 = tipY - size * Math.sin(angle + spread);
  page.drawLine({ start: { x: tipX, y: tipY }, end: { x: x1, y: y1 }, thickness: Math.max(1.5, size * 0.18), color });
  page.drawLine({ start: { x: tipX, y: tipY }, end: { x: x2, y: y2 }, thickness: Math.max(1.5, size * 0.18), color });
}

function isAlasOverlayStream(context, refOrObj) {
  const obj = context.lookup(refOrObj);
  return Boolean(obj && obj.dict && obj.dict.lookup(ALASPDF_OVERLAY_KEY) === PDFBool.True);
}

function collectPageContentStreamObjects(pageNode, context) {
  const objs = [];
  const raw = pageNode.get(PDFName.of('Contents'));
  if (!raw) return objs;
  const resolved = context.lookup(raw);
  if (resolved instanceof PDFArray) {
    for (let i = 0; i < resolved.size(); i++) {
      const s = context.lookup(resolved.get(i));
      if (s) objs.push(s);
    }
  } else if (resolved) {
    objs.push(resolved);
  }
  return objs;
}

function snapshotResourceKeys(pageNode) {
  const res = pageNode.Resources();
  const snap = { Font: new Set(), XObject: new Set(), ExtGState: new Set() };
  if (!res) return snap;
  for (const cat of RESOURCE_CATS) {
    const dict = res.lookupMaybe(PDFName.of(cat), PDFDict);
    if (dict) {
      for (const k of dict.keys()) snap[cat].add(k.asString());
    }
  }
  return snap;
}

function purgeOverlayResourcesForStream(pageNode, context, streamObj) {
  if (!streamObj || !streamObj.dict) return;
  const overlayRes = streamObj.dict.lookupMaybe(ALASPDF_OVERLAY_RES_KEY, PDFDict);
  if (!overlayRes) return;
  const rawRes = pageNode.get(PDFName.of('Resources'));
  if (!rawRes) return;
  let res = context.lookupMaybe(rawRes, PDFDict);
  if (!res) return;
  // Clone indirect /Resources and touched sub-dicts so sibling pages sharing resources are never affected
  if (rawRes instanceof PDFRef) {
    res = res.clone(context);
    pageNode.set(PDFName.of('Resources'), res);
  }
  for (const cat of RESOURCE_CATS) {
    const catName = PDFName.of(cat);
    const keyArr = overlayRes.lookupMaybe(catName, PDFArray);
    if (!keyArr) continue;
    const rawSub = res.get(catName);
    let targetDict = context.lookupMaybe(rawSub, PDFDict);
    if (!targetDict) continue;
    if (rawSub instanceof PDFRef) {
      targetDict = targetDict.clone(context);
      res.set(catName, targetDict);
    }
    for (let i = 0; i < keyArr.size(); i++) {
      const k = context.lookup(keyArr.get(i));
      if (k instanceof PDFName) {
        targetDict.delete(k);
      }
    }
  }
}

function sanitizeOutlineNodes(nodes, pageMetaById) {
  if (!Array.isArray(nodes) || !nodes.length) return [];
  const out = [];
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    const validChildren = sanitizeOutlineNodes(n.children, pageMetaById);
    const hasPage = Boolean(n.targetPageId && pageMetaById.has(n.targetPageId));
    const safeUrl = typeof n.url === 'string' && /^https?:\/\//i.test(n.url) ? n.url : null;
    if (!hasPage && !safeUrl && !validChildren.length) {
      continue;
    }
    out.push({
      title: String(n.title || '(Untitled)'),
      targetPageId: hasPage ? n.targetPageId : null,
      destYNorm: typeof n.destYNorm === 'number' && Number.isFinite(n.destYNorm) ? n.destYNorm : null,
      collapsed: Boolean(n.collapsed),
      bold: Boolean(n.bold),
      italic: Boolean(n.italic),
      color: Array.isArray(n.color) && n.color.length === 3 ? n.color : null,
      url: hasPage ? null : safeUrl,
      children: validChildren,
    });
  }
  return out;
}

function writeOutlinesToPdf(outDoc, pageMetaById, rawBookmarks) {
  const tree = sanitizeOutlineNodes(rawBookmarks, pageMetaById);
  if (!tree.length) {
    outDoc.catalog.delete(PDFName.of('Outlines'));
    return;
  }

  // Pass 1: Pre-allocate indirect PDFRef for root and every node (ISO 32000-1 §12.3.3)
  const rootRef = outDoc.context.nextRef();
  const refMap = new WeakMap();
  const allocRefs = (nodes) => {
    for (const n of nodes) {
      refMap.set(n, outDoc.context.nextRef());
      if (n.children.length) allocRefs(n.children);
    }
  };
  allocRefs(tree);

  // Computes total open visible descendants (used for /Count sign rules)
  const countOpenDescendants = (nodes) => {
    let total = 0;
    for (const n of nodes) {
      total += 1;
      if (n.children.length && !n.collapsed) {
        total += countOpenDescendants(n.children);
      }
    }
    return total;
  };

  // Pass 2: Build linked dictionaries with UTF-16BE Persian/Unicode titles & zoom-preserving /XYZ dests
  const buildLevel = (nodes, parentRef) => {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const ref = refMap.get(node);
      const spec = {
        Title: PDFHexString.fromText(node.title),
        Parent: parentRef,
      };
      if (i > 0) spec.Prev = refMap.get(nodes[i - 1]);
      if (i < nodes.length - 1) spec.Next = refMap.get(nodes[i + 1]);

      if (node.targetPageId && pageMetaById.has(node.targetPageId)) {
        const meta = pageMetaById.get(node.targetPageId);
        const yPdf = node.destYNorm !== null
          ? Math.round((1 - Math.max(0, Math.min(1, node.destYNorm))) * meta.heightPt * 100) / 100
          : Math.round(meta.heightPt * 100) / 100;
        spec.Dest = outDoc.context.obj([meta.ref, PDFName.of('XYZ'), PDFNull, PDFNumber.of(yPdf), PDFNull]);
      } else if (node.url) {
        spec.A = outDoc.context.obj({
          Type: PDFName.of('Action'),
          S: PDFName.of('URI'),
          URI: PDFString.of(node.url),
        });
      }

      const flags = (node.italic ? 1 : 0) | (node.bold ? 2 : 0);
      if (flags) spec.F = PDFNumber.of(flags);
      if (node.color) spec.C = outDoc.context.obj(node.color.map((v) => PDFNumber.of(Math.max(0, Math.min(1, Number(v) || 0)))));

      if (node.children.length > 0) {
        spec.First = refMap.get(node.children[0]);
        spec.Last = refMap.get(node.children[node.children.length - 1]);
        const descCount = countOpenDescendants(node.children);
        // Collapsed branches MUST carry negative /Count per ISO 32000-1 Table 153
        spec.Count = PDFNumber.of(node.collapsed ? -descCount : descCount);
        buildLevel(node.children, ref);
      }

      outDoc.context.assign(ref, outDoc.context.obj(spec));
    }
  };

  buildLevel(tree, rootRef);

  const rootCount = countOpenDescendants(tree);
  outDoc.context.assign(rootRef, outDoc.context.obj({
    Type: PDFName.of('Outlines'),
    First: refMap.get(tree[0]),
    Last: refMap.get(tree[tree.length - 1]),
    Count: PDFNumber.of(rootCount),
  }));
  outDoc.catalog.set(PDFName.of('Outlines'), rootRef);
}

/**
 * Inspects a PDF buffer for embedded AlasPDF editable annotation state.
 * If found, strips only the tagged `/AlasPDFOverlay` content streams (and ONLY the exact
 * Resource entries those overlays added!) from every page so the caller receives the spotless
 * original base PDF (including single-stream Xournal++ backgrounds & Form XObjects!) plus the
 * live JSON annotations. Standard `/Outlines` bookmarks remain untouched in the catalog.
 */
export async function extractEditableStateFromPdf(pdfBytes) {
  const arr = pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);
  try {
    const pdfDoc = await PDFDocument.load(arr, { ignoreEncryption: false, updateMetadata: false });
    if (!pdfDoc.catalog.has(ALASPDF_STATE_KEY)) {
      return { hasEditableState: false, cleanBytes: arr, pages: [] };
    }

    const rawState = pdfDoc.catalog.lookup(ALASPDF_STATE_KEY);
    if (!rawState || typeof rawState.contents === 'undefined') {
      return { hasEditableState: false, cleanBytes: arr, pages: [] };
    }

    const decodedBytes = decodePDFRawStream(rawState).decode();
    const payload = JSON.parse(new TextDecoder('utf-8').decode(decodedBytes));
    if (!payload || payload.app !== 'AlasPDF' || !Array.isArray(payload.pages)) {
      return { hasEditableState: false, cleanBytes: arr, pages: [] };
    }

    for (const page of pdfDoc.getPages()) {
      const rawContentsRef = page.node.get(PDFName.of('Contents'));
      if (!rawContentsRef) continue;
      // Clone indirect PDFArray before mutating so shared source arrays are never corrupted
      if (rawContentsRef instanceof PDFRef) {
        const resolved = pdfDoc.context.lookup(rawContentsRef);
        if (resolved instanceof PDFArray) {
          page.node.set(PDFName.of('Contents'), resolved.clone(pdfDoc.context));
        }
      }
      const contents = page.node.Contents();
      if (!contents) continue;
      if (contents instanceof PDFArray) {
        for (let i = contents.size() - 1; i >= 0; i--) {
          const item = contents.get(i);
          if (isAlasOverlayStream(pdfDoc.context, item)) {
            purgeOverlayResourcesForStream(page.node, pdfDoc.context, pdfDoc.context.lookup(item));
            contents.remove(i);
          }
        }
        if (contents.size() === 0) {
          page.node.delete(PDFName.of('Contents'));
        }
      } else if (isAlasOverlayStream(pdfDoc.context, contents)) {
        purgeOverlayResourcesForStream(page.node, pdfDoc.context, pdfDoc.context.lookup(contents));
        page.node.delete(PDFName.of('Contents'));
      }
    }

    pdfDoc.catalog.delete(ALASPDF_STATE_KEY);
    const cleanBytes = await pdfDoc.save({ updateFieldAppearances: false });
    return {
      hasEditableState: true,
      cleanBytes: cleanBytes instanceof Uint8Array ? cleanBytes : new Uint8Array(cleanBytes),
      pages: payload.pages,
    };
  } catch {
    // Encrypted or non-AlasPDF document: leave original bytes completely untouched
    return { hasEditableState: false, cleanBytes: arr, pages: [] };
  }
}

export async function savePdf({
  sourcePdfBuffers,
  store,
  renderTextToPng = defaultBrowserRenderTextToPng,
  editable = true,
}) {
  const outDoc = await PDFDocument.create();
  // Lazily parse ONLY source PDF buffers actually referenced by store.pages
  const loadedSourcesMap = new Map();
  async function getLoadedSource(idx) {
    if (loadedSourcesMap.has(idx)) return loadedSourcesMap.get(idx);
    const buf = sourcePdfBuffers?.[idx];
    if (!buf) return null;
    const arr = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const doc = await PDFDocument.load(arr, { ignoreEncryption: true });
    loadedSourcesMap.set(idx, doc);
    return doc;
  }

  // Embed standard fonts lazily
  const fontCache = {};
  async function getFont(bold, italic) {
    const key = `${bold ? 'B' : 'R'}${italic ? 'I' : ''}`;
    if (!fontCache[key]) {
      const name = bold && italic
        ? StandardFonts.HelveticaBoldOblique
        : bold
          ? StandardFonts.HelveticaBold
          : italic
            ? StandardFonts.HelveticaOblique
            : StandardFonts.Helvetica;
      fontCache[key] = await outDoc.embedFont(name);
    }
    return fontCache[key];
  }

  // Cache ExtGState objects per document for stroke opacity < 1 and multiply highlight blending
  const extGStateCache = new Map();
  function getStrokeOpacityGState(page, opacity, multiply = false) {
    const key = `${Math.round(opacity * 100)}_${multiply ? 'M' : 'N'}`;
    let entry = extGStateCache.get(key);
    if (!entry) {
      const gsName = PDFName.of(`GS_PB_A${key}`);
      const dictSpec = { Type: 'ExtGState', CA: opacity, ca: opacity };
      if (multiply) dictSpec.BM = PDFName.of('Multiply');
      const gsDict = outDoc.context.obj(dictSpec);
      const gsRef = outDoc.context.register(gsDict);
      entry = { gsName, gsRef };
      extGStateCache.set(key, entry);
    }
    page.node.setExtGState(entry.gsName, entry.gsRef);
    return entry.gsName;
  }

  // Metadata
  if (store.metadata.title) outDoc.setTitle(store.metadata.title);
  if (store.metadata.author) outDoc.setAuthor(store.metadata.author);
  if (store.metadata.subject) outDoc.setSubject(store.metadata.subject);
  if (store.metadata.keywords) {
    outDoc.setKeywords(store.metadata.keywords.split(',').map((s) => s.trim()).filter(Boolean));
  }
  outDoc.setCreator('AlasPDF (based on Paperbat)');
  outDoc.setProducer('AlasPDF (based on Paperbat)');

  const editablePages = [];
  const pageMetaById = new Map();

  for (const pageEntry of store.pages) {
    let pdfPage;
    let totalRot = 0;

    if (pageEntry.isBlank || pageEntry.sourceDocIndex < 0) {
      pdfPage = outDoc.addPage([pageEntry.widthPt || 595.28, pageEntry.heightPt || 841.89]);
      if (pageEntry.template) {
        // Render pure-vector template onto the permanent base stream BEFORE overlay isolation
        drawTemplateToPdfPage(outDoc, pdfPage, pageEntry.template);
      }
      totalRot = ((pageEntry.rotation || 0) % 360 + 360) % 360;
      if (totalRot) pdfPage.setRotation(degrees(totalRot));
    } else {
      const srcDoc = await getLoadedSource(pageEntry.sourceDocIndex);
      if (!srcDoc) continue;
      const [copied] = await outDoc.copyPages(srcDoc, [pageEntry.sourcePageIndex]);
      pdfPage = outDoc.addPage(copied);
      const existingRot = pdfPage.getRotation().angle || 0;
      totalRot = ((existingRot + (pageEntry.rotation || 0)) % 360 + 360) % 360;
      pdfPage.setRotation(degrees(totalRot));
    }

    const { width: pw, height: ph } = pdfPage.getSize();
    pageMetaById.set(pageEntry.id, { ref: pdfPage.ref, widthPt: pw, heightPt: ph, totalRot });
    const visualSize = totalRot === 90 || totalRot === 270
      ? { vw: ph, vh: pw }
      : { vw: pw, vh: ph };
    const annotations = store.getAnnotations(pageEntry.id);

    // Strip any stale /AlasPDFOverlay tags inherited from merged editable AlasPDF pages
    // so base/template content streams are NEVER deleted as overlays on reopen.
    const baseStreams = collectPageContentStreamObjects(pdfPage.node, outDoc.context);
    for (const s of baseStreams) {
      if (s.dict?.has(ALASPDF_OVERLAY_KEY)) s.dict.delete(ALASPDF_OVERLAY_KEY);
      if (s.dict?.has(ALASPDF_OVERLAY_RES_KEY)) s.dict.delete(ALASPDF_OVERLAY_RES_KEY);
    }

    let overlayStream = null;
    let resBefore = null;

    if (editable) {
      editablePages.push({
        pageIndex: editablePages.length,
        annotations: JSON.parse(JSON.stringify(annotations)),
        template: pageEntry.template ? { ...pageEntry.template } : null,
      });
      if (annotations.length > 0) {
        resBefore = snapshotResourceKeys(pdfPage.node);
        // Disable pdf-lib's document-wide shared q/Q singletons; normalize safely ourselves
        pdfPage.node.autoNormalizeCTM = false;
        const rawContents = pdfPage.node.get(PDFName.of('Contents'));
        if (rawContents instanceof PDFRef) {
          const resolved = outDoc.context.lookup(rawContents);
          if (resolved instanceof PDFArray) {
            pdfPage.node.set(PDFName.of('Contents'), resolved.clone(outDoc.context));
          }
        }
        // Wraps single indirect PDFRef->PDFStream (e.g. Xournal++) or inline stream into direct PDFArray
        pdfPage.node.normalize();

        if (baseStreams.length > 0) {
          // Dedicated per-page tagged q/Q streams isolate base CTM/clip without touching base streams or shared singletons
          const qStream = outDoc.context.contentStream([pushGraphicsState()], { AlasPDFOverlay: true });
          const QStream = outDoc.context.contentStream([popGraphicsState()], { AlasPDFOverlay: true });
          pdfPage.node.wrapContentStreams(
            outDoc.context.register(qStream),
            outDoc.context.register(QStream)
          );
        }

        // Fresh dedicated overlay stream for all user annotations on this page
        overlayStream = pdfPage.getContentStream(false);
        overlayStream.dict.set(ALASPDF_OVERLAY_KEY, PDFBool.True);
      }
    }

    for (const ann of annotations) {
      const color = hexToRgb(ann.color || '#f59e0b');
      const opacity = typeof ann.opacity === 'number' ? Math.max(0.05, Math.min(1, ann.opacity)) : 1;

      if (ann.type === 'highlight') {
        const rects = Array.isArray(ann.rects) && ann.rects.length ? ann.rects : [{ x: ann.x, y: ann.y, w: ann.w, h: ann.h }];
        const hlOp = typeof ann.opacity === 'number' ? opacity : 0.35;
        for (const r of rects) {
          const box = mapRectToPdf(r.x, r.y, r.w, r.h, pw, ph, totalRot);
          pdfPage.drawRectangle({ ...box, color, opacity: hlOp });
        }
      } else if (ann.type === 'underline' || ann.type === 'strikeout') {
        const rects = Array.isArray(ann.rects) && ann.rects.length ? ann.rects : [{ x: ann.x, y: ann.y, w: ann.w, h: ann.h }];
        for (const r of rects) {
          const yNorm = ann.type === 'underline' ? r.y + r.h : r.y + r.h * 0.5;
          const p1 = mapPointToPdf(r.x, yNorm, pw, ph, totalRot);
          const p2 = mapPointToPdf(r.x + r.w, yNorm, pw, ph, totalRot);
          pdfPage.drawLine({
            start: p1,
            end: p2,
            thickness: Math.max(1.2, (ann.strokeWidth || 1.6)),
            color,
            opacity,
          });
        }
      } else if (ann.type === 'redact') {
        const box = mapRectToPdf(ann.x, ann.y, ann.w, ann.h, pw, ph, totalRot);
        pdfPage.drawRectangle({ ...box, color: rgb(0, 0, 0), opacity: 1 });
      } else if (ann.type === 'draw' && Array.isArray(ann.points) && ann.points.length >= 1) {
        const thickness = Math.max(0.4, Number(ann.strokeWidth) || 2.5);
        const isHighlighter = Boolean(ann.isHighlighter);
        const isVarWidth = Boolean(ann.variableWidth) && !isHighlighter;
        const sens = ann.pressureSensitivity ?? 50;
        const treatAsDot = Boolean(ann.isDot) || isStrokeDot(ann.points, visualSize.vw, visualSize.vh, thickness);

        if (treatAsDot) {
          // Xournal++ dot bug fix: emit a real filled vector circle instead of a 0-length stroked segment
          // so every PDF reader (PDFium, PDF.js, Poppler, Acrobat, Preview, Hayro) renders dots reliably.
          const c = dotCenter(ann.points);
          const center = mapPointToPdf(c.x, c.y, pw, ph, totalRot);
          const dotThick = isVarWidth ? computePressureWidth(thickness, c.p ?? ann.points[0]?.p, sens) : thickness;
          if (isHighlighter) {
            pdfPage.pushOperators(pushGraphicsState(), setGraphicsState(getStrokeOpacityGState(pdfPage, opacity, true)));
            // Omit `opacity` here so pdf-lib does not emit a second /GS operator overriding our Multiply + alpha ExtGState
            pdfPage.drawCircle({
              x: center.x,
              y: center.y,
              size: Math.max(0.65, dotThick * 0.5),
              color,
              borderWidth: 0,
            });
            pdfPage.pushOperators(popGraphicsState());
          } else {
            pdfPage.drawCircle({
              x: center.x,
              y: center.y,
              size: Math.max(0.65, dotThick * 0.5),
              color,
              opacity,
              borderWidth: 0,
            });
          }
        } else if (isVarWidth) {
          // Pure-vector variable-width calligraphy stroke (tangent capsules + CCW Bezier circles, 0 raster XObjects!)
          const densePt = flattenStrokeToPts(ann.points, visualSize.vw, visualSize.vh, Boolean(ann.smoothed), 2.2);
          const pdfPtsWithR = densePt.map((pt) => {
            const mapped = mapPointToPdf(pt.x / visualSize.vw, pt.y / visualSize.vh, pw, ph, totalRot);
            return {
              x: mapped.x,
              y: mapped.y,
              r: Math.max(0.25, computePressureWidth(thickness, pt.p, sens) * 0.5),
            };
          });
          const ops = [pushGraphicsState()];
          if (opacity < 0.995) {
            ops.push(setGraphicsState(getStrokeOpacityGState(pdfPage, opacity, false)));
          }
          ops.push(setFillingColor(color));
          appendPdfVariableWidthOps(ops, pdfPtsWithR);
          ops.push(fill(), popGraphicsState());
          pdfPage.pushOperators(...ops);
        } else {
          // Pure vector Xournal++-style continuous Bezier/polyline path with Round Cap & Round Join
          const pdfPts = ann.points.map((p) => mapPointToPdf(p.x, p.y, pw, ph, totalRot));
          const segs = buildPdfStrokeSegments(pdfPts, Boolean(ann.smoothed));
          const ops = [pushGraphicsState()];
          if (opacity < 0.995 || isHighlighter) {
            ops.push(setGraphicsState(getStrokeOpacityGState(pdfPage, opacity, isHighlighter)));
          }
          ops.push(
            setLineCap(LineCapStyle.Round),
            setLineJoin(LineJoinStyle.Round),
            setLineWidth(thickness),
            setStrokingColor(color),
            moveTo(pdfPts[0].x, pdfPts[0].y)
          );
          for (const seg of segs) {
            if (seg.type === 'cubic') {
              ops.push(appendBezierCurve(seg.c1.x, seg.c1.y, seg.c2.x, seg.c2.y, seg.to.x, seg.to.y));
            } else {
              ops.push(lineTo(seg.to.x, seg.to.y));
            }
          }
          ops.push(stroke(), popGraphicsState());
          pdfPage.pushOperators(...ops);
        }
      } else if (ann.type === 'shape') {
        const strokeW = Math.max(1, ann.strokeWidth || 2);
        if (ann.shape === 'rect') {
          const box = mapRectToPdf(ann.x, ann.y, ann.w, ann.h, pw, ph, totalRot);
          pdfPage.drawRectangle({ ...box, borderColor: color, borderWidth: strokeW, borderOpacity: opacity });
        } else if (ann.shape === 'ellipse') {
          const center = mapPointToPdf(ann.x + ann.w * 0.5, ann.y + ann.h * 0.5, pw, ph, totalRot);
          const rx = (ann.w * visualSize.vw) * 0.5;
          const ry = (ann.h * visualSize.vh) * 0.5;
          pdfPage.drawEllipse({
            x: center.x,
            y: center.y,
            xScale: totalRot === 90 || totalRot === 270 ? ry : rx,
            yScale: totalRot === 90 || totalRot === 270 ? rx : ry,
            borderColor: color,
            borderWidth: strokeW,
            borderOpacity: opacity,
          });
        } else if (ann.shape === 'line' || ann.shape === 'arrow') {
          const p1 = mapPointToPdf(ann.x1 ?? ann.x, ann.y1 ?? ann.y, pw, ph, totalRot);
          const p2 = mapPointToPdf(ann.x2 ?? (ann.x + ann.w), ann.y2 ?? (ann.y + ann.h), pw, ph, totalRot);
          pdfPage.drawLine({ start: p1, end: p2, thickness: strokeW, color, opacity });
          if (ann.shape === 'arrow') {
            drawArrowHead(pageRef(pdfPage), p2.x, p2.y, p1.x, p1.y, Math.max(8, strokeW * 4), color);
          }
        }
      } else if (ann.type === 'text' && ann.text) {
        const fontSize = Math.max(6, Math.min(96, Number(ann.fontSize) || 14));
        const textColor = ann.color || '#141720';
        const isRtl = Boolean(ann.rtl) || /[\u0600-\u06FF\u0590-\u05FF]/.test(ann.text);

        if (isWinAnsiSafe(ann.text) && !isRtl) {
          const font = await getFont(Boolean(ann.bold), Boolean(ann.italic));
          const lines = String(ann.text).split(/\r?\n/);
          const lineH = fontSize * 1.3;
          lines.forEach((ln, idx) => {
            // Map visual baseline point so text aligns accurately on rotated pages too
            const lineAnchor = mapPointToPdf(ann.x, ann.y + (idx * lineH + fontSize) / visualSize.vh, pw, ph, totalRot);
            pdfPage.drawText(ln, {
              x: lineAnchor.x,
              y: lineAnchor.y,
              size: fontSize,
              font,
              color: hexToRgb(textColor),
              rotate: degrees(totalRot),
            });
          });
        } else if (renderTextToPng) {
          const rendered = await renderTextToPng({
            text: ann.text,
            fontSize,
            color: textColor,
            bold: Boolean(ann.bold),
            italic: Boolean(ann.italic),
            rtl: isRtl,
            maxWidthPt: Math.max(80, (ann.w || 0.55) * visualSize.vw),
          });
          if (rendered && rendered.dataUrl) {
            const { bytes } = dataUrlToBytes(rendered.dataUrl);
            const png = await outDoc.embedPng(bytes);
            const anchor = mapPointToPdf(ann.x, ann.y + rendered.heightPt / visualSize.vh, pw, ph, totalRot);
            pdfPage.drawImage(png, {
              x: anchor.x,
              y: anchor.y,
              width: rendered.widthPt,
              height: rendered.heightPt,
              rotate: degrees(totalRot),
            });
          }
        }
      } else if (ann.type === 'stamp' && ann.text) {
        const box = mapRectToPdf(ann.x, ann.y, ann.w || 0.22, ann.h || 0.065, pw, ph, totalRot);
        const stampColor = hexToRgb(ann.color || '#e11d48');
        pdfPage.drawRectangle({
          ...box,
          borderColor: stampColor,
          borderWidth: 2,
          borderOpacity: 0.88,
          color: stampColor,
          opacity: 0.08,
        });
        if (isWinAnsiSafe(ann.text)) {
          const font = await getFont(true, false);
          const fSize = Math.max(9, Math.min(22, box.height * 0.42));
          const tw = font.widthOfTextAtSize(ann.text, fSize);
          pdfPage.drawText(ann.text, {
            x: box.x + Math.max(4, (box.width - tw) * 0.5),
            y: box.y + (box.height - fSize) * 0.52,
            size: fSize,
            font,
            color: stampColor,
            opacity: 0.9,
          });
        } else if (renderTextToPng) {
          const rendered = await renderTextToPng({
            text: ann.text,
            fontSize: 16,
            color: ann.color || '#e11d48',
            bold: true,
            rtl: /[\u0600-\u06FF]/.test(ann.text),
            maxWidthPt: Math.max(60, box.width - 8),
          });
          if (rendered && rendered.dataUrl) {
            const { bytes } = dataUrlToBytes(rendered.dataUrl);
            const png = await outDoc.embedPng(bytes);
            const scaleFit = Math.min((box.width - 6) / rendered.widthPt, (box.height - 4) / rendered.heightPt, 1.4);
            const dw = rendered.widthPt * scaleFit;
            const dh = rendered.heightPt * scaleFit;
            pdfPage.drawImage(png, {
              x: box.x + (box.width - dw) * 0.5,
              y: box.y + (box.height - dh) * 0.5,
              width: dw,
              height: dh,
            });
          }
        }
      } else if (ann.type === 'note' && ann.text) {
        // Draw compact note badge indicator so exported PDFs show sticky note location
        const pt = mapPointToPdf(ann.x, ann.y, pw, ph, totalRot);
        pdfPage.drawRectangle({
          x: pt.x,
          y: pt.y - 16,
          width: 16,
          height: 16,
          color: hexToRgb(ann.color || '#f59e0b'),
          borderColor: rgb(0.45, 0.25, 0.02),
          borderWidth: 1,
          opacity: 0.95,
        });
      } else if ((ann.type === 'image' || ann.type === 'signature' || ann.type === 'math') && ann.dataUrl) {
        const { bytes, isPng } = dataUrlToBytes(ann.dataUrl);
        const embedded = isPng ? await outDoc.embedPng(bytes) : await outDoc.embedJpg(bytes);
        const dw = ann.w * visualSize.vw;
        const dh = ann.h * visualSize.vh;
        const anchor = mapPointToPdf(ann.x, ann.y + ann.h, pw, ph, totalRot);
        pdfPage.drawImage(embedded, {
          x: anchor.x,
          y: anchor.y,
          width: dw,
          height: dh,
          rotate: degrees(totalRot),
          opacity,
        });
      }
    }

    // Record exact Resource keys added ONLY by this page's overlay so reopening purges orphaned PNG/ExtGState bloat
    if (editable && overlayStream && resBefore) {
      const resAfter = pdfPage.node.Resources();
      if (resAfter) {
        const addedRes = {};
        let hasAdded = false;
        for (const cat of RESOURCE_CATS) {
          const dict = resAfter.lookupMaybe(PDFName.of(cat), PDFDict);
          if (!dict) continue;
          const addedKeys = [];
          for (const k of dict.keys()) {
            if (!resBefore[cat].has(k.asString())) addedKeys.push(k);
          }
          if (addedKeys.length) {
            addedRes[cat] = outDoc.context.obj(addedKeys);
            hasAdded = true;
          }
        }
        if (hasAdded) {
          overlayStream.dict.set(ALASPDF_OVERLAY_RES_KEY, outDoc.context.obj(addedRes));
        }
      }
    }
  }

  // Write standard ISO 32000-1 UTF-16BE /Outlines (works in both Editable Save and Save Copy!)
  writeOutlinesToPdf(outDoc, pageMetaById, store.bookmarks);

  // Apply AcroForm values safely (never abort save on read-only/mismatched fields)
  const formEntries = Object.entries(store.formValues || {});
  if (formEntries.length > 0) {
    try {
      const form = outDoc.getForm();
      for (const [fieldName, value] of formEntries) {
        try {
          const field = form.getField(fieldName);
          const ctor = field.constructor?.name || '';
          if (ctor.includes('Text') || typeof field.setText === 'function') {
            field.setText(String(value ?? ''));
          } else if (ctor.includes('CheckBox') || typeof field.check === 'function') {
            if (value) field.check();
            else field.uncheck();
          } else if (typeof field.select === 'function') {
            field.select(String(value ?? ''));
          }
        } catch {
          // Skip incompatible field
        }
      }
    } catch {
      // PDF has no interactive AcroForm
    }
  }

  if (editable) {
    const payload = {
      schema: ALASPDF_SCHEMA_VERSION,
      app: 'AlasPDF',
      pages: editablePages,
    };
    const stateBytes = new TextEncoder().encode(JSON.stringify(payload));
    const stateStream = outDoc.context.flateStream(stateBytes);
    outDoc.catalog.set(ALASPDF_STATE_KEY, outDoc.context.register(stateStream));
  } else {
    outDoc.catalog.delete(ALASPDF_STATE_KEY);
  }

  return await outDoc.save();
}

function pageRef(p) {
  return p;
}
