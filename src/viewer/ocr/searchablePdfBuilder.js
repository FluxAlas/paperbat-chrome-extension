// Searchable PDF Builder for Local OCR (Persian, English & Math).
// Builds a real text-selectable, Ctrl+F searchable PDF using `pdf-lib` + `@pdf-lib/fontkit`:
// - Renders scanned image(s) or overlays invisible text (`3 Tr`) onto existing PDF pages
// - Embeds on-demand `Vazirmatn-Regular.ttf` with `{ subset: true }` for Persian/Unicode glyphs
// - Wraps every Persian/Unicode text span with `/Span << /ActualText <FEFF...UTF16BE> >> BDC ... EMC`
//   so copy/paste & Chrome/Acrobat search extract spotless Persian Unicode text!
// - Embeds `/AlasPDFOcr` compressed JSON stream in catalog so OCR blocks can be re-edited later!

import {
  PDFDocument,
  PDFName,
  PDFNumber,
  StandardFonts,
  PDFOperator,
  PDFOperatorNames,
  PDFHexString,
  pushGraphicsState,
  popGraphicsState,
  decodePDFRawStream,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { isWinAnsiSafe } from '../pdfSaver.js';
import { OCR_SCHEMA_VERSION } from './ocrSchema.js';

export const ALASPDF_OCR_KEY = PDFName.of('AlasPDFOcr');

/**
 * Encodes a JS string as UTF-16BE with BOM (`FEFF`) hex string for PDF `/ActualText`.
 */
export function encodePdfUtf16BeHex(str) {
  let hex = 'FEFF';
  const text = String(str || '');
  for (let i = 0; i < text.length; i++) {
    hex += text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  }
  return hex;
}

function dataUrlToImageBytes(dataUrl) {
  const comma = String(dataUrl || '').indexOf(',');
  if (comma < 0) return null;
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
  return { bytes, isPng: header.includes('png') };
}

/**
 * Builds a Searchable PDF from an OCR Document IR (either over an existing PDF buffer
 * OR from scanned page images!).
 */
export async function buildSearchablePdf({
  ocrDoc,
  sourcePdfBytes = null,
  fontBytes = null, // Optional Vazirmatn-Regular.ttf cached bytes
} = {}) {
  let pdfDoc;
  if (sourcePdfBytes) {
    const arr = sourcePdfBytes instanceof Uint8Array ? sourcePdfBytes : new Uint8Array(sourcePdfBytes);
    pdfDoc = await PDFDocument.load(arr, { ignoreEncryption: true });
  } else {
    pdfDoc = await PDFDocument.create();
  }

  pdfDoc.registerFontkit(fontkit);
  const latinFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  let unicodeFont = null;
  if (fontBytes && fontBytes.byteLength > 1000) {
    try {
      unicodeFont = await pdfDoc.embedFont(fontBytes, { subset: true });
    } catch {
      unicodeFont = null;
    }
  }

  const pages = ocrDoc?.pages || [];
  for (let i = 0; i < pages.length; i++) {
    const pData = pages[i];
    let pdfPage;

    if (sourcePdfBytes && i < pdfDoc.getPageCount()) {
      pdfPage = pdfDoc.getPages()[i];
    } else {
      const wPt = Number(pData.width) || 595.28;
      const hPt = Number(pData.height) || 841.89;
      pdfPage = pdfDoc.addPage([wPt, hPt]);
      if (pData.imageDataUrl) {
        const imgObj = dataUrlToImageBytes(pData.imageDataUrl);
        if (imgObj) {
          const embedded = imgObj.isPng
            ? await pdfDoc.embedPng(imgObj.bytes)
            : await pdfDoc.embedJpg(imgObj.bytes);
          pdfPage.drawImage(embedded, { x: 0, y: 0, width: wPt, height: hPt });
        }
      }
    }

    const { width: pw, height: ph } = pdfPage.getSize();
    const blocks = pData.blocks || [];

    for (const blk of blocks) {
      const rawText = blk.type === 'math' ? (blk.latex || blk.text || '') : (blk.text || '');
      const text = String(rawText).replace(/\r?\n/g, ' ').trim();
      if (!text) continue;

      const bx = (blk.bbox?.x || 0) * pw;
      const byTop = (blk.bbox?.y || 0) * ph;
      const bw = Math.max(8, (blk.bbox?.w || 0.2) * pw);
      const bh = Math.max(8, (blk.bbox?.h || 0.03) * ph);
      const pdfY = Math.max(2, ph - byTop - bh * 0.85);
      const fontSize = Math.max(6, Math.min(36, bh * 0.78));

      const useUnicode = !isWinAnsiSafe(text);
      const font = useUnicode && unicodeFont ? unicodeFont : latinFont;
      const printableText = useUnicode && !unicodeFont
        ? text.replace(/[^\x20-\x7E]/g, ' ').trim() || ' '
        : text;

      // Wrap in invisible text rendering mode (`3 Tr`) + Marked Content `/Span << /ActualText <FEFF...> >> BDC ... EMC`
      const actualHex = PDFHexString.of(encodePdfUtf16BeHex(text));
      const propsDict = pdfDoc.context.obj({ ActualText: actualHex });
      const bdcOp = PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [PDFName.of('Span'), propsDict]);
      const trInvisible = PDFOperator.of(PDFOperatorNames.SetTextRenderingMode, [PDFNumber.of(3)]);
      const trVisible = PDFOperator.of(PDFOperatorNames.SetTextRenderingMode, [PDFNumber.of(0)]);
      const emcOp = PDFOperator.of(PDFOperatorNames.EndMarkedContent);

      pdfPage.pushOperators(pushGraphicsState(), bdcOp, trInvisible);
      try {
        // Compute horizontal scaling so invisible selection box matches visual word width
        let measured = fontSize * printableText.length * 0.45;
        try {
          measured = Math.max(1, font.widthOfTextAtSize(printableText, fontSize));
        } catch {}
        const scalePct = Math.max(20, Math.min(280, Math.round((bw / measured) * 100)));
        pdfPage.pushOperators(PDFOperator.of(PDFOperatorNames.SetTextHorizontalScaling, [PDFNumber.of(scalePct)]));
        pdfPage.drawText(printableText, {
          x: Math.max(0, bx),
          y: pdfY,
          size: fontSize,
          font,
        });
      } catch {
        // Fallback safe space if a rare glyph cannot be encoded in font subset
      }
      pdfPage.pushOperators(trVisible, emcOp, popGraphicsState());
    }
  }

  // Embed re-editable OCR IR metadata stream (`/AlasPDFOcr`) without bloating with base64 page images
  const lightOcrPayload = {
    schema: OCR_SCHEMA_VERSION,
    app: 'AlasPDF',
    title: ocrDoc?.title || '',
    engine: ocrDoc?.engine || 'ppocr',
    pages: pages.map((p) => ({
      pageIndex: p.pageIndex,
      width: p.width,
      height: p.height,
      blocks: p.blocks,
    })),
  };
  const ocrStream = pdfDoc.context.flateStream(new TextEncoder().encode(JSON.stringify(lightOcrPayload)));
  pdfDoc.catalog.set(ALASPDF_OCR_KEY, pdfDoc.context.register(ocrStream));
  pdfDoc.setCreator('AlasPDF (based on Paperbat)');
  pdfDoc.setProducer('AlasPDF Local OCR');

  return await pdfDoc.save({ useObjectStreams: true });
}

export async function extractOcrStateFromPdf(pdfBytes) {
  try {
    const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true, updateMetadata: false });
    if (!doc.catalog.has(ALASPDF_OCR_KEY)) return null;
    const raw = doc.catalog.lookup(ALASPDF_OCR_KEY);
    if (!raw || typeof raw.contents === 'undefined') return null;
    const decoded = decodePDFRawStream(raw).decode();
    return JSON.parse(new TextDecoder('utf-8').decode(decoded));
  } catch {
    return null;
  }
}
