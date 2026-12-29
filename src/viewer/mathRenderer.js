// Lazy-loaded LaTeX Math Renderer for AlasPDF (based on Paperbat).
// Produces:
// 1) Strict well-formed standalone pure-vector `<svg>` (`mathjax-full` SVG, fontCache:'none')
//    — single merged `style` attribute, escaped XML text/titles (incl. merror), inline `<style>`
//    for merror/mtable rules, zero external fonts, zero <foreignObject>, 100% transparent bg.
// 2) Uniformly scaled high-DPI transparent PNG (`dataUrl`) for seamless placement on lecture notes.
// 3) Native MathML (`temml`) + Native Editable Word OMML (`mathml2omml`).

import temml from 'temml';
import { mml2omml } from 'mathml2omml';
import { mathjax } from 'mathjax-full/js/mathjax.js';
import { TeX } from 'mathjax-full/js/input/tex.js';
import { SVG } from 'mathjax-full/js/output/svg.js';
import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js';
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html.js';
import 'mathjax-full/js/input/tex/base/BaseConfiguration.js';
import 'mathjax-full/js/input/tex/ams/AmsConfiguration.js';
import 'mathjax-full/js/input/tex/newcommand/NewcommandConfiguration.js';
import 'mathjax-full/js/input/tex/boldsymbol/BoldsymbolConfiguration.js';
import 'mathjax-full/js/input/tex/color/ColorConfiguration.js';
import 'mathjax-full/js/input/tex/cancel/CancelConfiguration.js';

const STANDALONE_MATH_CSS =
  'svg{overflow:visible;}' +
  'g[data-mml-node="merror"]>g{fill:#dc2626;stroke:#dc2626;}' +
  'g[data-mml-node="merror"]>rect[data-background]{fill:#fef08a;stroke:none;}' +
  'g[data-mml-node="mtable"]>line[data-line],g[data-mml-node="mtable"]>rect[data-frame]{stroke-width:70px;fill:none;}' +
  'g[data-mml-node="mtable"]>.mjx-dashed{stroke-dasharray:140;}' +
  'g[data-mml-node="mtable"]>.mjx-dotted{stroke-linecap:round;stroke-dasharray:0,140;}' +
  'g[data-mml-node="mtable"]>g>svg{overflow:visible;}';

let _mjAdaptor = null;
let _mjDoc = null;

function ensureMathJax() {
  if (_mjDoc) return { adaptor: _mjAdaptor, doc: _mjDoc };
  _mjAdaptor = liteAdaptor();
  RegisterHTMLHandler(_mjAdaptor);
  _mjDoc = mathjax.document('', {
    InputJax: new TeX({ packages: ['base', 'ams', 'newcommand', 'boldsymbol', 'color', 'cancel'] }),
    OutputJax: new SVG({ fontCache: 'none' }),
  });
  return { adaptor: _mjAdaptor, doc: _mjDoc };
}

function escapeXmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeXmlText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sanitizeInkColor(color) {
  const c = String(color || '').trim();
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$|^rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)$/.test(c)
    ? c
    : '#111827';
}

function treeUsesXlink(adaptor, node) {
  if (!node || adaptor.kind(node) === '#text' || adaptor.kind(node) === '#comment') return false;
  const attrs = adaptor.allAttributes(node);
  for (const a of attrs) {
    if (a.name.startsWith('xlink:')) return true;
  }
  for (const child of adaptor.childNodes(node)) {
    if (treeUsesXlink(adaptor, child)) return true;
  }
  return false;
}

function serializeLiteToStrictXml(adaptor, node, safeColor) {
  const kind = adaptor.kind(node);
  if (kind === '#text') return escapeXmlText(adaptor.value(node));
  if (kind === '#comment') return '';

  // Note: raw <style> text must keep CSS selectors (`>`) valid while avoiding accidental XML breakout
  const isStyle = kind === 'style';
  const attrParts = [];
  const seen = new Set();
  for (const { name, value } of adaptor.allAttributes(node)) {
    if (seen.has(name)) continue;
    seen.add(name);
    const replaced = String(value).replace(/\bcurrentColor\b/g, safeColor);
    attrParts.push(`${name}="${escapeXmlAttr(replaced)}"`);
  }

  const children = adaptor.childNodes(node);
  if (!children.length) {
    return `<${kind}${attrParts.length ? ' ' + attrParts.join(' ') : ''}/>`;
  }

  const inner = isStyle
    ? children.map((c) => adaptor.kind(c) === '#text' ? String(adaptor.value(c)).replace(/\]\]>/g, ']]&gt;').replace(/<\/style/gi, '&lt;/style') : '').join('')
    : children.map((c) => serializeLiteToStrictXml(adaptor, c, safeColor)).join('');
  return `<${kind}${attrParts.length ? ' ' + attrParts.join(' ') : ''}>${inner}</${kind}>`;
}

function parseExNumber(raw) {
  if (!raw) return null;
  const m = String(raw).trim().match(/^([\d.]+)(?:ex)?$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  return Number.isFinite(n) ? n : null;
}

function buildMathSvgModel(latex, { color = '#111827', displayMode = true, pixelWidth = null, pixelHeight = null } = {}) {
  const clean = String(latex || '').trim();
  if (!clean) return { svg: '', widthEx: 0, heightEx: 0, aspect: 0.4, hasError: false };

  const safeColor = sanitizeInkColor(color);
  // Use an isolated TeX document when `\newcommand`/`\def`/`\renewcommand` is present so
  // repeated renders & live typing never pollute the singleton with "already defined" errors.
  const hasMacroDef = /\\(?:re)?newcommand\b|\\def\b|\\let\b/.test(clean);
  const { adaptor, doc } = hasMacroDef
    ? (() => {
        const a = ensureMathJax().adaptor;
        const d = mathjax.document('', {
          InputJax: new TeX({ packages: ['base', 'ams', 'newcommand', 'boldsymbol', 'color', 'cancel'] }),
          OutputJax: new SVG({ fontCache: 'none' }),
        });
        return { adaptor: a, doc: d };
      })()
    : ensureMathJax();

  const wrapper = doc.convert(clean, { display: Boolean(displayMode) });
  const svgEl = adaptor.firstChild(wrapper);
  if (!svgEl || adaptor.kind(svgEl) !== 'svg') {
    return { svg: '', widthEx: 0, heightEx: 0, aspect: 0.4, hasError: true };
  }

  const rawWidth = adaptor.getAttribute(svgEl, 'width') || '';
  const rawHeight = adaptor.getAttribute(svgEl, 'height') || '';
  const viewBox = adaptor.getAttribute(svgEl, 'viewBox') || '';
  const minWidthStyle = adaptor.getStyle(svgEl, 'min-width') || '';

  let widthEx = parseExNumber(rawWidth);
  let heightEx = parseExNumber(rawHeight);
  const minWEx = parseExNumber(minWidthStyle);

  // Handle `pwidth` / `width="100%"` equations (e.g. `\tag{1}` or labeled `align`).
  // MathJax removes `viewBox` and bakes CSS-px scale into `<g transform="scale(s, -s) translate(0, -y)">`.
  const isPercentWidth = /%$/.test(rawWidth.trim());
  if ((widthEx === null || isPercentWidth) && minWEx !== null && minWEx > 0) {
    widthEx = minWEx;
  }
  if ((widthEx === null || heightEx === null) && viewBox) {
    const parts = viewBox.split(/\s+/).map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      if (widthEx === null) widthEx = parts[2] / 442;
      if (heightEx === null) heightEx = parts[3] / 442;
    }
  }
  if (isPercentWidth) {
    widthEx = Math.max(widthEx || 18, (minWEx || 12) + 8);
    if (!viewBox) {
      const g = adaptor.firstChild(svgEl);
      const gT = g ? (adaptor.getAttribute(g, 'transform') || '') : '';
      const sm = gT.match(/scale\(\s*([\d.eE+-]+)\s*,/);
      if (sm) {
        const exPx = parseFloat(sm[1]) * 442;
        if (exPx > 0) {
          adaptor.setAttribute(svgEl, 'viewBox', `0 0 ${(widthEx * exPx).toFixed(2)} ${(Math.max(1.2, heightEx || 2.2) * exPx).toFixed(2)}`);
        }
      }
    }
  }

  widthEx = Math.max(0.6, widthEx ?? 4);
  heightEx = Math.max(0.6, heightEx ?? 1.6);

  // Merge ink color & transparent background into the SINGLE existing `style` attribute (never duplicates!)
  adaptor.setStyle(svgEl, 'color', safeColor);
  adaptor.setStyle(svgEl, 'background', 'transparent');
  adaptor.setAttribute(svgEl, 'xmlns', 'http://www.w3.org/2000/svg');
  if (treeUsesXlink(adaptor, svgEl)) {
    adaptor.setAttribute(svgEl, 'xmlns:xlink', 'http://www.w3.org/1999/xlink');
  }

  if (pixelWidth !== null && pixelHeight !== null) {
    adaptor.setAttribute(svgEl, 'width', String(pixelWidth));
    adaptor.setAttribute(svgEl, 'height', String(pixelHeight));
  } else if (isPercentWidth || rawWidth === '0' || !rawWidth) {
    adaptor.setAttribute(svgEl, 'width', `${widthEx.toFixed(3)}ex`);
    if (rawHeight === '0' || !rawHeight) {
      adaptor.setAttribute(svgEl, 'height', `${heightEx.toFixed(3)}ex`);
    }
  }

  const hasError = adaptor.tags(svgEl, 'g').some((g) => adaptor.getAttribute(g, 'data-mml-node') === 'merror');

  // Prepend standalone CSS for merror & mtable borders/lines
  const styleNode = adaptor.node('style', {}, [adaptor.text(STANDALONE_MATH_CSS)]);
  const firstChild = adaptor.firstChild(svgEl);
  if (firstChild) {
    adaptor.insert(styleNode, firstChild);
  } else {
    adaptor.append(svgEl, styleNode);
  }

  const svg = serializeLiteToStrictXml(adaptor, svgEl, safeColor);
  return {
    svg,
    widthEx,
    heightEx,
    aspect: heightEx / Math.max(0.2, widthEx),
    hasError,
    _applyPixelSize(pw, ph) {
      adaptor.setAttribute(svgEl, 'width', String(pw));
      adaptor.setAttribute(svgEl, 'height', String(ph));
      return serializeLiteToStrictXml(adaptor, svgEl, safeColor);
    },
  };
}

/**
 * Converts LaTeX string -> strict well-formed standalone pure-vector `<svg>` string
 * with explicit ink color, single merged `style` attribute, and transparent background.
 */
export function latexToSvgString(latex, { color = '#111827', displayMode = true } = {}) {
  const { svg, widthEx, heightEx, aspect, hasError } = buildMathSvgModel(latex, { color, displayMode });
  return { svg, widthEx, heightEx, aspect, hasError };
}

/**
 * Renders LaTeX -> crisp high-DPI PNG data URL with uniform scaling & OPTIONAL Transparent Background.
 * Calls MathJax `convert()` ONCE per formula (safe even with `\newcommand`!).
 */
export async function renderLatexToPng(
  latex,
  {
    color = '#111827',
    fontSizePt = 20,
    transparentBg = true,
    bgColor = '#ffffff',
    displayMode = true,
    dpiScale = 4,
  } = {}
) {
  const base = buildMathSvgModel(latex, { color, displayMode });
  if (!base.svg) return null;

  // 1ex ≈ 0.54 * fontSizePt in Computer Modern TeX metrics
  const pxPerEx = Math.max(6, Number(fontSizePt) || 20) * 0.54;
  const padPt = transparentBg ? 4 : 8;
  const innerW = Math.max(16, Math.ceil(base.widthEx * pxPerEx));
  const innerH = Math.max(12, Math.ceil(base.heightEx * pxPerEx));
  const widthPt = innerW + padPt * 2;
  const heightPt = innerH + padPt * 2;

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return {
      dataUrl: null,
      svg: base.svg,
      widthPt,
      heightPt,
      aspect: heightPt / Math.max(1, widthPt),
      transparentBg: Boolean(transparentBg),
      hasError: base.hasError,
    };
  }

  // Compute ONE uniform scale factor so wide/tall equations never squash or distort
  const reqScale = Math.max(2, Math.min(5, Number(dpiScale) || 4));
  const effScale = Math.min(reqScale, 2600 / Math.max(1, widthPt), 1800 / Math.max(1, heightPt));
  const pxW = Math.max(16, Math.round(innerW * effScale));
  const pxH = Math.max(12, Math.round(innerH * effScale));
  const padPx = Math.round(padPt * effScale);

  // Mutate the ALREADY-converted LiteElement tree directly — zero double `doc.convert()`!
  const sizedSvg = base._applyPixelSize(pxW, pxH);
  const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sizedSvg)}`;

  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Failed to rasterize formula SVG'));
    el.src = svgDataUrl;
  });

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(16, Math.round(widthPt * effScale));
  canvas.height = Math.max(12, Math.round(heightPt * effScale));
  const ctx = canvas.getContext('2d');

  if (!transparentBg) {
    const r = Math.round(6 * effScale);
    ctx.fillStyle = bgColor || '#ffffff';
    ctx.beginPath();
    ctx.roundRect(0, 0, canvas.width, canvas.height, r);
    ctx.fill();
  }

  ctx.drawImage(img, padPx, padPx, pxW, pxH);
  const dataUrl = canvas.toDataURL('image/png');
  canvas.width = 0;
  canvas.height = 0;

  return {
    dataUrl,
    svg: base.svg,
    widthPt,
    heightPt,
    aspect: heightPt / Math.max(1, widthPt),
    transparentBg: Boolean(transparentBg),
    hasError: base.hasError,
  };
}

/**
 * Fast lightweight MathML rendering via Temml (great for instant live UI previews & Word OMML).
 */
export function latexToMathMl(latex, displayMode = true) {
  const clean = String(latex || '').trim();
  if (!clean) return '';
  return temml.renderToString(clean, { displayMode: Boolean(displayMode), xml: true, throwOnError: false });
}

/**
 * Converts LaTeX -> native editable Microsoft Word OMML (<m:oMath> / <m:oMathPara>).
 */
export function latexToOmml(latex, displayMode = true) {
  const mml = latexToMathMl(latex, displayMode);
  if (!mml) return '';
  try {
    return mml2omml(mml);
  } catch {
    return '';
  }
}
