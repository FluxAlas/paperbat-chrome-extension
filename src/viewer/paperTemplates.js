// Pure-JS vector paper template factory for AlasPDF (zero DOM dependencies, Node-testable).
// Compiles 9 Xournal++-style stationery templates into compact standard 1-page vector PDFs:
//   - Zero embedded fonts (100% deterministic across PDF.js, PDFium, Acrobat, Poppler, Preview, Xournal++)
//   - Wrapped in q ... Q graphics state isolation so colors/lineWidths/clipping never leak
//   - Batched `m l ... S` subpaths and Form XObject row instancing for Dotted A4 (<2 KB Flate!)

import {
  PDFDocument,
  PDFName,
  rgb,
  pushGraphicsState,
  popGraphicsState,
  setLineWidth,
  setLineCap,
  setStrokingColor,
  setFillingColor,
  LineCapStyle,
  moveTo,
  lineTo,
  rectangle,
  clip,
  endPath,
  appendBezierCurve,
  closePath,
  stroke,
  fill,
  concatTransformationMatrix,
  drawObject,
} from 'pdf-lib';

const MM_TO_PT = 72 / 25.4;
const KAPPA = 0.55228475;

export const PAPER_SIZES = {
  match: null,
  a4: [595.28, 841.89],
  letter: [612, 792],
  a5: [419.53, 595.28],
  slide: [960, 540],
};

export const PAPER_TONES = {
  white: {
    id: 'white',
    bg: [1, 1, 1],
    hex: '#ffffff',
    line: [0.76, 0.82, 0.91],
    lineMajor: [0.60, 0.69, 0.83],
    margin: [0.89, 0.45, 0.52],
    accent: [0.58, 0.66, 0.78],
    dot: [0.58, 0.65, 0.75],
    staff: [0.46, 0.50, 0.58],
  },
  cream: {
    id: 'cream',
    bg: [0.992, 0.973, 0.925],
    hex: '#fdf8ec',
    line: [0.83, 0.79, 0.70],
    lineMajor: [0.71, 0.66, 0.56],
    margin: [0.83, 0.46, 0.45],
    accent: [0.68, 0.62, 0.52],
    dot: [0.65, 0.60, 0.51],
    staff: [0.48, 0.44, 0.37],
  },
  dark: {
    id: 'dark',
    bg: [0.118, 0.141, 0.188],
    hex: '#1e2430',
    line: [0.24, 0.30, 0.39],
    lineMajor: [0.33, 0.41, 0.53],
    margin: [0.65, 0.32, 0.40],
    accent: [0.38, 0.46, 0.58],
    dot: [0.40, 0.48, 0.60],
    staff: [0.44, 0.51, 0.63],
  },
};

export const PAPER_TEMPLATES = [
  { id: 'blank' },
  { id: 'ruled' },
  { id: 'ruled-rtl' },
  { id: 'narrow-ruled' },
  { id: 'grid' },
  { id: 'dotted' },
  { id: 'isometric' },
  { id: 'cornell' },
  { id: 'music' },
];

function cRgb(arr) {
  return rgb(arr[0], arr[1], arr[2]);
}

function pushBatchedLines(ops, segments, colorArr, widthPt) {
  if (!segments.length) return;
  ops.push(
    setStrokingColor(cRgb(colorArr)),
    setLineWidth(widthPt),
    setLineCap(LineCapStyle.Butt)
  );
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    ops.push(moveTo(s[0], s[1]), lineTo(s[2], s[3]));
  }
  ops.push(stroke());
}

function pushFilledCircle(ops, cx, cy, r) {
  const k = r * KAPPA;
  ops.push(
    moveTo(cx + r, cy),
    appendBezierCurve(cx + r, cy + k, cx + k, cy + r, cx, cy + r),
    appendBezierCurve(cx - k, cy + r, cx - r, cy + k, cx - r, cy),
    appendBezierCurve(cx - r, cy - k, cx - k, cy - r, cx, cy - r),
    appendBezierCurve(cx + k, cy - r, cx + r, cy - k, cx + r, cy),
    closePath()
  );
}

/**
 * Draws a pure-vector stationery template directly onto an unrotated `pdfPage` base content stream.
 * All drawing is isolated inside `q ... Q` and uses zero fonts.
 */
export function drawTemplateToPdfPage(pdfDoc, pdfPage, spec = {}) {
  const kind = PAPER_TEMPLATES.some((t) => t.id === spec.kind) ? spec.kind : 'blank';
  const tone = PAPER_TONES[spec.paperColor] || PAPER_TONES.white;
  const { width: w, height: h } = pdfPage.getSize();
  const isDark = tone.id === 'dark';

  const ops = [pushGraphicsState()];

  // Explicitly fill paper background color for cross-viewer consistency
  ops.push(
    setFillingColor(cRgb(tone.bg)),
    rectangle(0, 0, w, h),
    fill()
  );

  const topPad = 24 * MM_TO_PT;
  const botPad = 16 * MM_TO_PT;
  const sidePad = 14 * MM_TO_PT;

  if (kind === 'ruled' || kind === 'narrow-ruled') {
    const pitch = (kind === 'narrow-ruled' ? 6.35 : 7.5) * MM_TO_PT;
    const hLines = [];
    for (let y = h - topPad; y >= botPad; y -= pitch) {
      hLines.push([0, y, w, y]);
    }
    pushBatchedLines(ops, hLines, tone.line, 0.55);
    // Top header separator line
    pushBatchedLines(ops, [[0, h - topPad + pitch * 0.9, w, h - topPad + pitch * 0.9]], tone.lineMajor, 0.75);
    // Left vertical margin rule
    const marginX = Math.min(w * 0.16, 25 * MM_TO_PT);
    pushBatchedLines(ops, [[marginX, 0, marginX, h]], tone.margin, 0.85);
  } else if (kind === 'ruled-rtl') {
    // Classic Iranian/Persian right-margin notebook paper (8mm ruling, double right margin, header band)
    const pitch = 8.0 * MM_TO_PT;
    const headerY = h - 22 * MM_TO_PT;
    const hLines = [];
    for (let y = headerY - pitch; y >= botPad; y -= pitch) {
      hLines.push([0, y, w, y]);
    }
    pushBatchedLines(ops, hLines, tone.line, 0.58);
    // Header double rule at top
    pushBatchedLines(ops, [
      [0, headerY, w, headerY],
      [0, headerY + 2.2, w, headerY + 2.2],
    ], tone.lineMajor, 0.75);
    // Right-side Persian vertical double margin rule
    const rightMarginX = w - Math.min(w * 0.16, 24 * MM_TO_PT);
    pushBatchedLines(ops, [
      [rightMarginX, 0, rightMarginX, h],
      [rightMarginX + 2.4, 0, rightMarginX + 2.4, h],
    ], tone.margin, 0.75);
  } else if (kind === 'grid') {
    const pitch = 5 * MM_TO_PT;
    const majorEvery = 5;
    const minor = [];
    const major = [];
    let col = 0;
    for (let x = sidePad; x <= w - sidePad + 0.5; x += pitch) {
      (col % majorEvery === 0 ? major : minor).push([x, botPad, x, h - botPad]);
      col++;
    }
    let row = 0;
    for (let y = h - botPad; y >= botPad - 0.5; y -= pitch) {
      (row % majorEvery === 0 ? major : minor).push([sidePad, y, w - sidePad, y]);
      row++;
    }
    pushBatchedLines(ops, minor, tone.line, 0.35);
    pushBatchedLines(ops, major, tone.lineMajor, 0.65);
  } else if (kind === 'dotted') {
    // Form XObject single-row instancing: ~1.5 KB Flate-compressed for ~2,500 crisp Bezier dots!
    const pitch = 5 * MM_TO_PT;
    const dotR = isDark ? 0.8 : 0.72;
    const padX = Math.max(12 * MM_TO_PT, (w % pitch) * 0.5 + 2 * pitch);
    const padY = Math.max(12 * MM_TO_PT, (h % pitch) * 0.5 + 2 * pitch);

    const rowOps = [setFillingColor(cRgb(tone.dot))];
    let hasDots = false;
    for (let x = padX; x <= w - padX + 0.5; x += pitch) {
      pushFilledCircle(rowOps, x, 0, dotR);
      hasDots = true;
    }
    if (hasDots) {
      rowOps.push(fill());
      const rowXObj = pdfDoc.context.formXObject(rowOps, {
        BBox: [0, -dotR * 1.5, w, dotR * 1.5],
        Resources: {},
      });
      const rowRef = pdfDoc.context.register(rowXObj);
      const rowName = PDFName.of('AlasDotRow');
      pdfPage.node.setXObject(rowName, rowRef);

      for (let y = h - padY; y >= padY - 0.5; y -= pitch) {
        ops.push(
          pushGraphicsState(),
          concatTransformationMatrix(1, 0, 0, 1, 0, y),
          drawObject(rowName),
          popGraphicsState()
        );
      }
    }
  } else if (kind === 'isometric') {
    // Clipped 30-degree triangular isometric lattice
    const spacing = 6 * MM_TO_PT;
    const clipX = sidePad;
    const clipY = botPad;
    const clipW = Math.max(40, w - sidePad * 2);
    const clipH = Math.max(40, h - botPad * 2);

    ops.push(
      pushGraphicsState(),
      rectangle(clipX, clipY, clipW, clipH),
      clip(),
      endPath()
    );

    const dx = spacing * Math.cos(Math.PI / 6); // horizontal step between vertical columns
    const tan30 = Math.tan(Math.PI / 6);
    const segs = [];

    // Vertical lines
    for (let x = clipX; x <= clipX + clipW + dx; x += dx) {
      segs.push([x, clipY, x, clipY + clipH]);
    }
    // +30 deg and -30 deg diagonals covering full clipped rectangle
    const spanY = clipW * tan30;
    for (let y0 = clipY - spanY; y0 <= clipY + clipH + spanY; y0 += spacing) {
      segs.push([clipX, y0, clipX + clipW, y0 + spanY]);
      segs.push([clipX, y0, clipX + clipW, y0 - spanY]);
    }
    pushBatchedLines(ops, segs, tone.line, 0.42);
    ops.push(popGraphicsState());
    // Crisp outer frame
    pushBatchedLines(ops, [
      [clipX, clipY, clipX + clipW, clipY],
      [clipX + clipW, clipY, clipX + clipW, clipY + clipH],
      [clipX + clipW, clipY + clipH, clipX, clipY + clipH],
      [clipX, clipY + clipH, clipX, clipY],
    ], tone.lineMajor, 0.6);
  } else if (kind === 'cornell') {
    const headerH = 22 * MM_TO_PT;
    const footerH = Math.min(h * 0.20, 52 * MM_TO_PT);
    const cueX = Math.min(w * 0.30, 60 * MM_TO_PT);
    const pitch = 7.5 * MM_TO_PT;
    const bodyTop = h - headerH;
    const bodyBot = footerH;

    // Ruled lines inside main notes area (right of cue column)
    const noteLines = [];
    for (let y = bodyTop - pitch; y >= bodyBot + pitch * 0.4; y -= pitch) {
      noteLines.push([cueX, y, w - sidePad * 0.5, y]);
    }
    pushBatchedLines(ops, noteLines, tone.line, 0.52);

    // Subtle lines inside summary band
    const sumLines = [];
    for (let y = bodyBot - pitch; y >= 10 * MM_TO_PT; y -= pitch) {
      sumLines.push([sidePad * 0.5, y, w - sidePad * 0.5, y]);
    }
    pushBatchedLines(ops, sumLines, tone.line, 0.40);

    // Structural Cornell dividers (header, footer, cue column)
    pushBatchedLines(ops, [
      [0, bodyTop, w, bodyTop],
      [0, bodyBot, w, bodyBot],
      [cueX, bodyBot, cueX, bodyTop],
    ], tone.margin, 0.95);
  } else if (kind === 'music') {
    // Evenly spaced 5-line musical staves with left & right barlines
    const staffLineGap = 2.0 * MM_TO_PT;
    const staffHeight = staffLineGap * 4;
    const usableH = h - 32 * MM_TO_PT;
    const numStaves = Math.max(4, Math.min(12, Math.floor(usableH / (staffHeight + 13 * MM_TO_PT))));
    const step = numStaves > 1 ? (usableH - staffHeight) / (numStaves - 1) : 0;
    const x0 = sidePad;
    const x1 = w - sidePad;
    const topY = h - 16 * MM_TO_PT;

    const lines = [];
    const bars = [];
    for (let s = 0; s < numStaves; s++) {
      const sy = topY - s * step;
      for (let i = 0; i < 5; i++) {
        const y = sy - i * staffLineGap;
        lines.push([x0, y, x1, y]);
      }
      bars.push([x0, sy, x0, sy - staffHeight]);
      bars.push([x1, sy, x1, sy - staffHeight]);
    }
    pushBatchedLines(ops, lines, tone.staff, 0.52);
    pushBatchedLines(ops, bars, tone.staff, 0.85);
  }

  ops.push(popGraphicsState());
  const contentStream = pdfDoc.context.contentStream(ops);
  const contentRef = pdfDoc.context.register(contentStream);
  // Prepend template stream cleanly before any existing/overlay streams
  const existing = pdfPage.node.get(PDFName.of('Contents'));
  if (!existing) {
    pdfPage.node.set(PDFName.of('Contents'), contentRef);
  } else {
    pdfPage.node.normalize();
    const arr = pdfPage.node.Contents();
    arr.insert(0, contentRef);
  }
}

/**
 * Generates a standalone 1-page pure-vector PDF buffer for any stationery template.
 * Cached by `VirtualPageManager` as a flyweight source document.
 */
export async function buildTemplatePdfBytes({
  kind = 'blank',
  widthPt = 595.28,
  heightPt = 841.89,
  paperColor = 'white',
} = {}) {
  const doc = await PDFDocument.create();
  const w = Math.max(100, Number(widthPt) || 595.28);
  const h = Math.max(100, Number(heightPt) || 841.89);
  const page = doc.addPage([w, h]);
  drawTemplateToPdfPage(doc, page, { kind, paperColor });
  doc.setCreator('AlasPDF (based on Paperbat)');
  doc.setProducer('AlasPDF (based on Paperbat)');
  return await doc.save();
}
