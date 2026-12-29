// Canonical OCR Document Schema (IR) & Persian/English Text Normalizer for AlasPDF.
// Shared across Web Worker engines (PP-OCR, Texo Math, Local AI Bridge), Review Studio,
// Markdown/Word OMML exporters, and Searchable PDF generator.

export const OCR_SCHEMA_VERSION = 1;

const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
const ARABIC_INDIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

export function hasRtlScript(text) {
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF\u0590-\u05FF]/.test(String(text || ''));
}

export function detectDirection(text) {
  const s = String(text || '');
  const rtlMatches = s.match(/[\u0600-\u06FF\u0590-\u05FF]/g) || [];
  const ltrMatches = s.match(/[A-Za-z]/g) || [];
  if (rtlMatches.length === 0 && ltrMatches.length === 0) return 'ltr';
  return rtlMatches.length >= ltrMatches.length ? 'rtl' : 'ltr';
}

/**
 * Normalizes OCR output for Persian/Arabic & mixed English documents:
 * - Unifies Arabic Kaf (ك) -> Persian Kaf (ک) and Arabic Yeh (ي/ى) -> Persian Yeh (ی)
 * - Normalizes Arabic-Indic digits (٠-٩) -> Persian digits (۰-۹) in RTL context (optional)
 * - Cleans redundant whitespace, fixes spacing around ZWNJ (می‌روم, کتاب‌ها)
 * - Normalizes Persian punctuation & collapses repeated spaces
 */
export function normalizePersianText(input, { convertDigitsToPersian = false } = {}) {
  let s = String(input || '');
  if (!s) return '';

  // Remove bidi control noise & soft hyphens
  s = s.replace(/[\u00AD\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');

  // Unify Arabic characters to standard Persian Unicode
  s = s
    .replace(/\u064A/g, '\u06CC') // ي -> ی
    .replace(/\u0649/g, '\u06CC') // ى -> ی
    .replace(/\u0643/g, '\u06A9') // ك -> ک
    .replace(/\u0629/g, '\u0647') // ة -> ه
    .replace(/\u06C0/g, '\u0647\u200C\u06CC') // ۀ -> ه‌ی
    .replace(/\u06D2/g, '\u06CC'); // ے -> ی

  // Unify Arabic-Indic digits ٠-٩ to Persian digits ۰-۹
  s = s.replace(/[\u0660-\u0669]/g, (ch) => PERSIAN_DIGITS[ARABIC_INDIC_DIGITS.indexOf(ch)] || ch);

  if (convertDigitsToPersian && hasRtlScript(s)) {
    s = s.replace(/[0-9]/g, (d) => PERSIAN_DIGITS[Number(d)]);
  }

  // Collapse multiple spaces around ZWNJ and fix common Persian prefix/suffix spacing
  s = s.replace(/\s*\u200C+\s*/g, '\u200C');
  s = s.replace(/(^|\s)(ن?می)\s+(?=[آابپتثجچحخدذرزژسشصضطظعغفقکگلمنوهی])/g, '$1$2\u200C');
  s = s.replace(/([آابپتثجچحخدذرزژسشصضطظعغفقکگلمنوهی])\s+(های|ها|تر|ترین)(?=\s|$|[.،؛؟!:])/g, '$1\u200C$2');

  // Trim per-line excess whitespace without stripping newlines
  s = s
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return s;
}

/**
 * Reverses RTL visual order produced by left-to-right CTC models when needed,
 * while keeping embedded LTR runs (English words, numbers, math) in natural order.
 */
export function fixVisualRtlOrder(text) {
  const s = String(text || '').trim();
  if (!s || !hasRtlScript(s)) return s;
  // PaddleOCR Arabic rec already outputs logical RTL order in v3/v5;
  // this helper is exposed for manual one-click fix in Review Studio if a custom model outputs visual order.
  const tokens = s.match(/[A-Za-z0-9._+-]+|[^\sA-Za-z0-9._+-]+|\s+/g) || [s];
  return tokens
    .reverse()
    .map((tok) => (/^[A-Za-z0-9._+-]+$/.test(tok) ? tok : [...tok].reverse().join('')))
    .join('')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function createOcrBlock({
  id,
  type = 'text', // 'text' | 'math' | 'heading' | 'table'
  bbox = { x: 0, y: 0, w: 0.2, h: 0.05 }, // normalized 0..1 top-left origin
  text = '',
  latex = '',
  lang = 'auto', // 'fa' | 'en' | 'mixed' | 'math' | 'auto'
  dir = 'auto', // 'rtl' | 'ltr' | 'auto'
  confidence = 0.85,
  engine = 'ppocr',
} = {}) {
  const cleanText = type === 'math' ? String(text || latex || '').trim() : normalizePersianText(text);
  const cleanLatex = type === 'math' ? String(latex || text || '').trim() : String(latex || '').trim();
  const resolvedDir = dir === 'auto' ? (type === 'math' ? 'ltr' : detectDirection(cleanText)) : dir;
  const resolvedLang = lang === 'auto'
    ? (type === 'math' ? 'math' : (hasRtlScript(cleanText) ? (/[A-Za-z]/.test(cleanText) ? 'mixed' : 'fa') : 'en'))
    : lang;

  return {
    id: id || `blk-${Math.random().toString(36).slice(2, 9)}`,
    type,
    bbox: {
      x: Math.max(0, Math.min(1, Number(bbox.x) || 0)),
      y: Math.max(0, Math.min(1, Number(bbox.y) || 0)),
      w: Math.max(0.005, Math.min(1, Number(bbox.w) || 0.1)),
      h: Math.max(0.005, Math.min(1, Number(bbox.h) || 0.03)),
    },
    text: cleanText,
    latex: cleanLatex,
    lang: resolvedLang,
    dir: resolvedDir,
    confidence: Math.max(0, Math.min(1, Number(confidence) || 0)),
    engine,
  };
}

export function createOcrDocument({ title = 'OCR Document', pages = [], engine = 'ppocr' } = {}) {
  return {
    schema: OCR_SCHEMA_VERSION,
    app: 'AlasPDF',
    title,
    engine,
    createdAt: new Date().toISOString(),
    pages: pages.map((p, idx) => ({
      pageIndex: typeof p.pageIndex === 'number' ? p.pageIndex : idx,
      width: Number(p.width) || 595.28,
      height: Number(p.height) || 841.89,
      imageDataUrl: p.imageDataUrl || null,
      blocks: Array.isArray(p.blocks) ? p.blocks.map((b) => createOcrBlock(b)) : [],
    })),
  };
}

/**
 * Sorts detected OCR blocks into natural reading order:
 * - Top-to-bottom by vertical line band (overlapping Y > 45%)
 * - Within the same line band: Right-to-Left if page is predominantly Persian/RTL, else Left-to-Right.
 */
export function sortBlocksReadingOrder(blocks, forceDir = 'auto') {
  if (!Array.isArray(blocks) || blocks.length <= 1) return [...(blocks || [])];
  const isRtlPage = forceDir === 'rtl' || (forceDir === 'auto' && blocks.filter((b) => b.dir === 'rtl').length >= blocks.length * 0.45);

  const sortedByY = [...blocks].sort((a, b) => a.bbox.y - b.bbox.y);
  const rows = [];
  for (const blk of sortedByY) {
    const cy = blk.bbox.y + blk.bbox.h * 0.5;
    let placed = false;
    for (const row of rows) {
      const ref = row[0];
      const tol = Math.max(ref.bbox.h, blk.bbox.h) * 0.65;
      const refCy = ref.bbox.y + ref.bbox.h * 0.5;
      if (Math.abs(cy - refCy) <= tol) {
        row.push(blk);
        placed = true;
        break;
      }
    }
    if (!placed) rows.push([blk]);
  }

  const out = [];
  for (const row of rows) {
    row.sort((a, b) => (isRtlPage ? b.bbox.x - a.bbox.x : a.bbox.x - b.bbox.x));
    out.push(...row);
  }
  return out;
}

/**
 * Heuristic check: does a cropped text block look like a standalone mathematical formula?
 */
export function looksLikeMathExpression(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/\\[a-zA-Z]+/.test(s)) return true;
  if (/[∑∫∏√∞≈≠≤≥±∂∇∈∀∃→⇒↔α-ωΑ-Ω]/.test(s)) return true;
  const mathOps = (s.match(/[=+\-*/^_{}()[\]<>]/g) || []).length;
  const letters = (s.match(/[A-Za-z0-9]/g) || []).length;
  const rtl = (s.match(/[\u0600-\u06FF]/g) || []).length;
  return rtl === 0 && mathOps >= 2 && letters >= 1 && (mathOps / Math.max(1, s.length)) >= 0.14;
}

/**
 * Converts an OCR Document IR into per-page structured items ready for Markdown / Word OMML / Plain Text export.
 */
export function ocrDocToStructuredPages(ocrDoc) {
  return (ocrDoc?.pages || []).map((page) => {
    const ordered = sortBlocksReadingOrder(page.blocks || []);
    return ordered.map((b) => ({
      type: b.type,
      text: b.text || '',
      latex: b.latex || '',
      dir: b.dir || 'ltr',
      lang: b.lang || 'en',
      confidence: b.confidence ?? 1,
    }));
  });
}
