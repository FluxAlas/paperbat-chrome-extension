// Pure-JS PDF exporter using pdf-lib.
// Supports reordered/rotated/merged/blank pages, all Paperbat annotation types, AcroForm values,
// document metadata, and crisp HarfBuzz-shaped PNG embedding for Persian/Arabic/non-WinAnsi text.

import {
  PDFDocument,
  PDFName,
  PDFBool,
  PDFArray,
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
const ALASPDF_STATE_KEY = PDFName.of('AlasPDFState');
const ALASPDF_SCHEMA_VERSION = 1;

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
  return Boolean(obj && obj.dict && obj.dict.get(ALASPDF_OVERLAY_KEY) === PDFBool.True);
}

/**
 * Inspects a PDF buffer for embedded AlasPDF editable annotation state.
 * If found, strips only the tagged `/AlasPDFOverlay` content streams from every page so
 * the caller receives the spotless original base PDF plus the live JSON annotations
 * (ready to erase, move, resize, edit, and re-save without double-rendering or file bloat).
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
      const contents = page.node.Contents();
      if (!contents) continue;
      if (contents instanceof PDFArray) {
        for (let i = contents.size() - 1; i >= 0; i--) {
          if (isAlasOverlayStream(pdfDoc.context, contents.get(i))) {
            contents.remove(i);
          }
        }
        if (contents.size() === 0) {
          page.node.delete(PDFName.of('Contents'));
        }
      } else if (isAlasOverlayStream(pdfDoc.context, contents)) {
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
  const loadedSources = [];
  for (const buf of sourcePdfBuffers) {
    const arr = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    loadedSources.push(await PDFDocument.load(arr, { ignoreEncryption: true }));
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

  for (const pageEntry of store.pages) {
    let pdfPage;
    let totalRot = 0;

    if (pageEntry.isBlank || pageEntry.sourceDocIndex < 0) {
      pdfPage = outDoc.addPage([pageEntry.widthPt || 595.28, pageEntry.heightPt || 841.89]);
      totalRot = ((pageEntry.rotation || 0) % 360 + 360) % 360;
      if (totalRot) pdfPage.setRotation(degrees(totalRot));
    } else {
      const srcDoc = loadedSources[pageEntry.sourceDocIndex];
      if (!srcDoc) continue;
      const [copied] = await outDoc.copyPages(srcDoc, [pageEntry.sourcePageIndex]);
      pdfPage = outDoc.addPage(copied);
      const existingRot = pdfPage.getRotation().angle || 0;
      totalRot = ((existingRot + (pageEntry.rotation || 0)) % 360 + 360) % 360;
      pdfPage.setRotation(degrees(totalRot));
    }

    const { width: pw, height: ph } = pdfPage.getSize();
    const visualSize = totalRot === 90 || totalRot === 270
      ? { vw: ph, vh: pw }
      : { vw: pw, vh: ph };
    const annotations = store.getAnnotations(pageEntry.id);

    if (editable) {
      editablePages.push({
        pageIndex: editablePages.length,
        annotations: JSON.parse(JSON.stringify(annotations)),
      });
      if (annotations.length > 0) {
        // Record the page's original base content stream refs before pdf-lib adds any wrapper or overlay streams.
        const origContents = pdfPage.node.Contents();
        const origRefs = new Set();
        if (origContents instanceof PDFArray) {
          for (let i = 0; i < origContents.size(); i++) origRefs.add(origContents.get(i));
        } else if (origContents) {
          origRefs.add(origContents);
        }

        // Let pdf-lib isolate base streams (q...Q) and create a fresh overlay stream, then tag every newly
        // added stream with `/AlasPDFOverlay true` so reopening strips them cleanly with zero stream buildup.
        pdfPage.getContentStream(false);
        const updatedContents = pdfPage.node.Contents();
        if (updatedContents instanceof PDFArray) {
          for (let i = 0; i < updatedContents.size(); i++) {
            const ref = updatedContents.get(i);
            if (!origRefs.has(ref)) {
              const streamObj = outDoc.context.lookup(ref);
              if (streamObj && streamObj.dict) {
                streamObj.dict.set(ALASPDF_OVERLAY_KEY, PDFBool.True);
              }
            }
          }
        } else if (updatedContents && !origRefs.has(updatedContents)) {
          const streamObj = outDoc.context.lookup(updatedContents);
          if (streamObj && streamObj.dict) {
            streamObj.dict.set(ALASPDF_OVERLAY_KEY, PDFBool.True);
          }
        }
      }
    }

    for (const ann of annotations) {
      const color = hexToRgb(ann.color || '#f59e0b');
      const opacity = typeof ann.opacity === 'number' ? Math.max(0.05, Math.min(1, ann.opacity)) : 1;

      if (ann.type === 'highlight') {
        const rects = Array.isArray(ann.rects) && ann.rects.length ? ann.rects : [{ x: ann.x, y: ann.y, w: ann.w, h: ann.h }];
        for (const r of rects) {
          const box = mapRectToPdf(r.x, r.y, r.w, r.h, pw, ph, totalRot);
          pdfPage.drawRectangle({ ...box, color, opacity: ann.opacity ?? 0.35 });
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
          const anchor = mapPointToPdf(ann.x, ann.y, pw, ph, totalRot);
          const lines = String(ann.text).split(/\r?\n/);
          const lineH = fontSize * 1.3;
          lines.forEach((ln, idx) => {
            const lineAnchor = mapPointToPdf(ann.x, ann.y + (idx * lineH) / visualSize.vh, pw, ph, totalRot);
            pdfPage.drawText(ln, {
              x: lineAnchor.x,
              y: lineAnchor.y - fontSize,
              size: fontSize,
              font,
              color: hexToRgb(textColor),
              rotate: degrees(totalRot),
            });
          });
          void anchor;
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
        const box = mapRectToPdf(ann.x, ann.y, ann.w, ann.h, pw, ph, totalRot);
        pdfPage.drawImage(embedded, {
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
          opacity,
        });
      }
    }
  }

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
