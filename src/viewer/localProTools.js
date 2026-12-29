// 100% Standalone Browser Pro Tools for AlasPDF (based on Paperbat).
// Zero external binaries, zero native messaging host, zero server calls — everything runs offline inside Chrome.

import { PDFDocument, PDFName, StandardFonts, degrees, rgb } from 'pdf-lib';
import temml from 'temml';
import { mml2omml } from 'mathml2omml';
import { isWinAnsiSafe, defaultBrowserRenderTextToPng } from './pdfSaver.js';

export function convertLatexToWordOmml(latex, displayMode = true) {
  const clean = String(latex || '').trim();
  if (!clean) return '';
  try {
    const mml = temml.renderToString(clean, { displayMode: Boolean(displayMode), xml: true, throwOnError: false });
    const raw = mml2omml(mml);
    if (!raw) return '';
    return raw.replace(/\s+xmlns:m="[^"]*"/g, '');
  } catch {
    return '';
  }
}

const encoder = new TextEncoder();

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// --- Pure-JS Minimal ZIP Writer (CRC32 + Store method, valid OOXML .docx in Word / LibreOffice / Docs) ---

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function buildZipBytes(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content } of entries) {
    const nameBytes = encoder.encode(name);
    const data = content instanceof Uint8Array ? content : encoder.encode(String(content));
    const crc = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 flag
    lv.setUint16(8, 0, true); // Store
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);

    localParts.push(local, data);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length + data.length;
  }

  const centralLen = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralLen, true);
  ev.setUint32(16, offset, true);

  const totalLen = offset + centralLen + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

// --- Exports: Word (.docx), Markdown (.md), Standalone HTML (.html), Plain Text (.txt) ---

export function buildDocxBytes(pageTexts, title = 'Document') {
  const paragraphs = [];

  const pushTextLine = (trimmed) => {
    const isRtl = /[\u0600-\u06FF\u0590-\u05FF]/.test(trimmed);
    const pPr = isRtl ? '<w:pPr><w:bidi/><w:jc w:val="right"/></w:pPr>' : '';
    const rPr = isRtl ? '<w:rPr><w:rtl/></w:rPr>' : '';

    const displayMath = trimmed.match(/^\$\$([\s\S]+)\$\$$/);
    if (displayMath) {
      const omml = convertLatexToWordOmml(displayMath[1], true);
      if (omml) {
        const inner = omml.includes('<m:oMathPara') ? omml : `<m:oMathPara>${omml}</m:oMathPara>`;
        paragraphs.push(`<w:p>${inner}</w:p>`);
        return;
      }
    }

    if (/\$[^$\n]+\$/.test(trimmed)) {
      const parts = trimmed.split(/(\$[^$\n]+\$)/g);
      const runs = [];
      for (const part of parts) {
        if (!part) continue;
        if (part.startsWith('$') && part.endsWith('$') && part.length > 2) {
          const omml = convertLatexToWordOmml(part.slice(1, -1), false);
          if (omml) {
            runs.push(omml);
            continue;
          }
        }
        runs.push(`<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(part)}</w:t></w:r>`);
      }
      paragraphs.push(`<w:p>${pPr}${runs.join('')}</w:p>`);
      return;
    }

    paragraphs.push(`<w:p>${pPr}<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(trimmed)}</w:t></w:r></w:p>`);
  };

  pageTexts.forEach((pageItem, idx) => {
    const heading = `Page ${idx + 1}`;
    paragraphs.push(
      `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>${escapeXml(heading)}</w:t></w:r></w:p>`
    );

    if (Array.isArray(pageItem)) {
      for (const blk of pageItem) {
        if (!blk) continue;
        if (blk.type === 'math') {
          const latex = String(blk.latex || blk.text || '').trim();
          const omml = convertLatexToWordOmml(latex, true);
          if (omml) {
            const inner = omml.includes('<m:oMathPara') ? omml : `<m:oMathPara>${omml}</m:oMathPara>`;
            paragraphs.push(`<w:p>${inner}</w:p>`);
          } else if (latex) {
            pushTextLine(`$$${latex}$$`);
          }
        } else {
          const lines = String(blk.text || '').split(/\r?\n/);
          for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed) pushTextLine(trimmed);
          }
        }
      }
      return;
    }

    const lines = String(pageItem || '').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      pushTextLine(trimmed);
    }
  });

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    ${paragraphs.join('\n    ')}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`;

  const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>${escapeXml(title)}</dc:title>
  <dc:creator>AlasPDF (based on Paperbat)</dc:creator>
</cp:coreProperties>`;

  return buildZipBytes([
    { name: '[Content_Types].xml', content: contentTypesXml },
    { name: '_rels/.rels', content: relsXml },
    { name: 'docProps/core.xml', content: coreXml },
    { name: 'word/document.xml', content: documentXml },
  ]);
}

export function buildMarkdownBytes(pageTexts, title = 'Document') {
  const sections = [`# ${title}\n`];
  pageTexts.forEach((item, i) => {
    if (Array.isArray(item)) {
      const body = item
        .map((blk) => {
          if (!blk) return '';
          if (blk.type === 'math') {
            const latex = String(blk.latex || blk.text || '').trim();
            return latex ? `$$\n${latex}\n$$` : '';
          }
          if (blk.type === 'heading') {
            return `### ${String(blk.text || '').trim()}`;
          }
          return String(blk.text || '').trim();
        })
        .filter(Boolean)
        .join('\n\n');
      sections.push(`## Page ${i + 1}\n\n${body}\n`);
    } else {
      sections.push(`## Page ${i + 1}\n\n${String(item || '').trim()}\n`);
    }
  });
  return encoder.encode(sections.join('\n'));
}

export function buildPlainTextBytes(pageTexts) {
  return encoder.encode(pageTexts.map((t, i) => `--- Page ${i + 1} ---\n${String(t || '').trim()}`).join('\n\n'));
}

export function buildHtmlBytes(pageTexts, title = 'Document') {
  const allText = pageTexts.join(' ');
  const isRtl = /[\u0600-\u06FF\u0590-\u05FF]/.test(allText);
  const body = pageTexts
    .map((txt, i) => {
      const paras = String(txt || '')
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l) => `<p dir="auto">${escapeHtml(l.trim())}</p>`)
        .join('\n');
      return `<section class="page"><h2>Page ${i + 1}</h2>${paras}</section>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="${isRtl ? 'fa' : 'en'}" dir="${isRtl ? 'rtl' : 'ltr'}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(title)}</title>
<style>
  body { max-width: 820px; margin: 32px auto; padding: 0 20px; font-family: "Vazirmatn", system-ui, sans-serif; line-height: 1.75; color: #181a20; background: #f8fafc; }
  .page { background: #fff; padding: 28px; margin-bottom: 24px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.06); }
  h2 { font-size: 14px; color: #64748b; border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; margin-bottom: 14px; }
</style>
</head>
<body>${body}</body>
</html>`;
  return encoder.encode(html);
}

// --- Extractive Offline Summary (TF scoring, English & Persian compatible) ---

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were', 'have', 'has', 'had', 'not', 'but', 'you', 'your', 'can', 'will', 'all', 'its', 'into', 'also', 'their', 'which', 'when', 'been', 'they', 'more', 'than',
  'است', 'های', 'این', 'برای', 'که', 'با', 'در', 'از', 'به', 'را', 'یک', 'می', 'شود', 'شده', 'آن', 'خود', 'هم', 'یا', 'اما', 'تا', 'بر', 'نیز', 'بود', 'دارد', 'کند', 'باید', 'هر',
]);

export function generateExtractiveSummary(pageTexts, maxPoints = 5) {
  const full = pageTexts.join('\n').replace(/\s+/g, ' ').trim();
  const words = full ? full.split(/\s+/) : [];
  const wordCount = words.length;
  const readingMinutes = Math.max(1, Math.ceil(wordCount / 200));

  const sentences = full
    .split(/(?<=[.!?؟۔])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 24 && s.length <= 420);

  if (!sentences.length) {
    return { wordCount, readingMinutes, points: full ? [full.slice(0, 260)] : [] };
  }

  const freq = new Map();
  for (const w of words) {
    const clean = w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (clean.length < 3 || STOP_WORDS.has(clean)) continue;
    freq.set(clean, (freq.get(clean) || 0) + 1);
  }

  const scored = sentences.map((sentence, idx) => {
    const tokens = sentence.split(/\s+/);
    let score = 0;
    for (const tok of tokens) {
      const clean = tok.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
      score += freq.get(clean) || 0;
    }
    score = score / Math.max(4, Math.sqrt(tokens.length));
    if (idx === 0) score *= 1.15;
    return { sentence, idx, score };
  });

  const top = scored
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.min(12, maxPoints)))
    .sort((a, b) => a.idx - b.idx)
    .map((s) => s.sentence);

  return { wordCount, readingMinutes, points: top };
}

// --- Pure-Browser PDF Mutations: Watermark, Bates/Headers, Sanitize, Compress, Preflight ---

function dataUrlToBytes(dataUrl) {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

export async function applyWatermarkPdf(pdfBytes, { text, opacity = 0.22, size = 54, renderTextToPng = defaultBrowserRenderTextToPng }) {
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const pages = doc.getPages();
  const cleanText = String(text || '').trim();
  if (!cleanText) throw new Error('Watermark text is required');

  const isRtl = /[\u0600-\u06FF\u0590-\u05FF]/.test(cleanText);
  if (isWinAnsiSafe(cleanText) && !isRtl) {
    const font = await doc.embedFont(StandardFonts.HelveticaBold);
    for (const page of pages) {
      const { width, height } = page.getSize();
      const tw = font.widthOfTextAtSize(cleanText, size);
      page.drawText(cleanText, {
        x: Math.max(20, (width - tw * 0.72) * 0.5),
        y: height * 0.42,
        size,
        font,
        color: rgb(0.45, 0.45, 0.52),
        opacity: Math.max(0.05, Math.min(1, opacity)),
        rotate: degrees(38),
      });
    }
  } else if (renderTextToPng) {
    const rendered = await renderTextToPng({
      text: cleanText,
      fontSize: size,
      color: '#5b5f6e',
      bold: true,
      rtl: isRtl,
      maxWidthPt: 520,
    });
    if (rendered?.dataUrl) {
      const png = await doc.embedPng(dataUrlToBytes(rendered.dataUrl));
      for (const page of pages) {
        const { width, height } = page.getSize();
        const scale = Math.min((width * 0.78) / rendered.widthPt, 1.2);
        const dw = rendered.widthPt * scale;
        const dh = rendered.heightPt * scale;
        page.drawImage(png, {
          x: (width - dw) * 0.5,
          y: (height - dh) * 0.5,
          width: dw,
          height: dh,
          opacity: Math.max(0.05, Math.min(1, opacity)),
          rotate: degrees(32),
        });
      }
    }
  }
  return await doc.save({ useObjectStreams: true });
}

export async function applyBatesPdf(
  pdfBytes,
  { header = '', footer = '', pageNumbers = true, prefix = '', start = 1, fontSize = 9, renderTextToPng = defaultBrowserRenderTextToPng } = {}
) {
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = doc.getPages();
  const total = pages.length;
  const fSize = Math.max(6, Math.min(24, Number(fontSize) || 9));
  const color = rgb(0.32, 0.34, 0.4);

  async function drawLabel(page, label, x, y, alignRight = false) {
    if (!label) return;
    const isRtl = /[\u0600-\u06FF\u0590-\u05FF]/.test(label);
    if (isWinAnsiSafe(label) && !isRtl) {
      const tw = font.widthOfTextAtSize(label, fSize);
      page.drawText(label, {
        x: alignRight ? Math.max(16, x - tw) : x,
        y,
        size: fSize,
        font,
        color,
      });
    } else if (renderTextToPng) {
      const rendered = await renderTextToPng({ text: label, fontSize: fSize, color: '#4b5563', rtl: isRtl, maxWidthPt: 260 });
      if (rendered?.dataUrl) {
        const png = await doc.embedPng(dataUrlToBytes(rendered.dataUrl));
        page.drawImage(png, {
          x: alignRight ? Math.max(16, x - rendered.widthPt) : x,
          y: y - 2,
          width: rendered.widthPt,
          height: rendered.heightPt,
        });
      }
    }
  }

  for (let i = 0; i < total; i++) {
    const page = pages[i];
    const { width, height } = page.getSize();
    const num = start + i;
    if (header) await drawLabel(page, header, 28, height - 24, false);
    if (footer) await drawLabel(page, footer, 28, 16, false);
    if (prefix) {
      const batesStr = `${prefix}${String(num).padStart(6, '0')}`;
      await drawLabel(page, batesStr, width - 28, 16, true);
    } else if (pageNumbers) {
      await drawLabel(page, `${i + 1} / ${total}`, width - 28, 16, true);
    }
  }

  return await doc.save({ useObjectStreams: true });
}

export async function sanitizePdfBytes(pdfBytes) {
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true, updateMetadata: false });
  doc.setTitle('');
  doc.setAuthor('');
  doc.setSubject('');
  doc.setKeywords([]);
  doc.setCreator('');
  doc.setProducer('');
  try {
    doc.catalog.delete(PDFName.of('Metadata'));
  } catch {
    // No XMP metadata stream
  }
  const out = await doc.save({ useObjectStreams: true });
  return { bytes: out, originalSize: pdfBytes.length, newSize: out.length };
}

/**
 * Pure-browser PDF compression:
 * - 'light': lossless object-stream compaction via pdf-lib (preserves 100% vector & text)
 * - 'balanced' / 'extreme': if a `renderPageToJpeg` callback is provided (browser mode),
 *   re-encodes pages at optimized DPI/JPEG quality and keeps the smaller result!
 */
export async function compressPdfBytes(pdfBytes, { preset = 'balanced', renderPageToJpeg = null } = {}) {
  const originalSize = pdfBytes.length;
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const compacted = await doc.save({ useObjectStreams: true });

  if (preset === 'light' || !renderPageToJpeg) {
    return { bytes: compacted, originalSize, newSize: compacted.length, preset };
  }

  const dpi = preset === 'extreme' ? 105 : 145;
  const quality = preset === 'extreme' ? 0.52 : 0.74;
  const pageCount = doc.getPageCount();
  const rebuilt = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    const srcPage = doc.getPages()[i];
    const { width, height } = srcPage.getSize();
    const jpgBytes = await renderPageToJpeg(i, dpi, quality);
    if (!jpgBytes) {
      return { bytes: compacted, originalSize, newSize: compacted.length, preset };
    }
    const img = await rebuilt.embedJpg(jpgBytes);
    const outPage = rebuilt.addPage([width, height]);
    outPage.drawImage(img, { x: 0, y: 0, width, height });
  }
  const rasterOut = await rebuilt.save({ useObjectStreams: true });
  const best = rasterOut.length < compacted.length ? rasterOut : compacted;
  return { bytes: best, originalSize, newSize: best.length, preset };
}

export async function runPreflightAudit(pdfBytes) {
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true, updateMetadata: false });
  const pages = doc.getPages();
  const issues = [];
  let score = 100;

  if (pages.length === 0) {
    issues.push({ severity: 'error', message: 'Document has 0 pages' });
    score -= 40;
  }

  // Check page-size consistency
  const sizes = new Set(pages.map((p) => `${Math.round(p.getSize().width)}x${Math.round(p.getSize().height)}`));
  if (sizes.size > 1) {
    issues.push({ severity: 'warning', message: `Mixed page sizes detected (${sizes.size} distinct dimensions)` });
    score -= 8;
  }

  // Check metadata privacy / completeness
  const hasMetadata = Boolean(doc.getTitle() || doc.getAuthor() || doc.getCreator() || doc.getProducer());
  const hasXmp = Boolean(doc.catalog.get(PDFName.of('Metadata')));
  if (hasXmp) {
    issues.push({ severity: 'info', message: 'Contains embedded XMP metadata stream (consider Sanitize before sharing)' });
    score -= 4;
  }
  if (!doc.getTitle()) {
    issues.push({ severity: 'info', message: 'Document Title metadata is empty' });
    score -= 3;
  }

  // Check file size per page
  const kbPerPage = pages.length ? (pdfBytes.length / 1024) / pages.length : 0;
  if (kbPerPage > 1500) {
    issues.push({ severity: 'warning', message: `Large average page size (${Math.round(kbPerPage)} KB/page) — try Compress PDF` });
    score -= 10;
  }

  if (doc.isEncrypted) {
    issues.push({ severity: 'warning', message: 'PDF is encrypted' });
    score -= 5;
  }

  if (issues.length === 0) {
    issues.push({ severity: 'ok', message: 'No structural or print issues detected' });
  }

  return {
    score: Math.max(0, Math.min(100, score)),
    pageCount: pages.length,
    sizeBytes: pdfBytes.length,
    hasMetadata,
    hasXmp,
    distinctPageSizes: [...sizes],
    issues,
  };
}
