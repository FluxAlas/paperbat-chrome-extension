// Lazy-loaded LaTeX Math Renderer for AlasPDF (based on Paperbat).
// Produces:
// 1) Pure-vector Computer Modern TeX SVG (`mathjax-full` SVG, fontCache:'none') — zero external fonts,
//    zero <foreignObject>, 100% transparent background, crisp at any zoom on Linux/Windows/macOS!
// 2) High-DPI transparent PNG (`dataUrl`) for seamless placement on lecture-note PDFs & lossless export.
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

/**
 * Converts LaTeX string -> standalone pure-vector `<svg>` string with explicit ink color and transparent background.
 */
export function latexToSvgString(latex, { color = '#111827', displayMode = true } = {}) {
  const clean = String(latex || '').trim();
  if (!clean) return { svg: '', widthEx: 0, heightEx: 0, aspect: 0.4 };

  const { adaptor, doc } = ensureMathJax();
  const node = doc.convert(clean, { display: Boolean(displayMode) });
  let svg = adaptor.innerHTML(node);

  // Extract intrinsic dimensions in `ex` units from MathJax <svg width="..ex" height="..ex">
  const wMatch = svg.match(/\bwidth="([\d.]+)ex"/);
  const hMatch = svg.match(/\bheight="([\d.]+)ex"/);
  const vbMatch = svg.match(/\bviewBox="([^"]+)"/);

  let widthEx = wMatch ? parseFloat(wMatch[1]) : 4;
  let heightEx = hMatch ? parseFloat(hMatch[1]) : 1.6;
  if ((!wMatch || !hMatch) && vbMatch) {
    const [, , vbw, vbh] = vbMatch[1].split(/\s+/).map(Number);
    if (vbw > 0 && vbh > 0) {
      widthEx = vbw / 442;
      heightEx = vbh / 442;
    }
  }
  widthEx = Math.max(0.6, widthEx);
  heightEx = Math.max(0.6, heightEx);

  // Replace `currentColor` explicitly with chosen ink color so standalone <img> / Canvas2D rendering
  // never falls back to default black when loaded as a data URL!
  const safeColor = /^#[0-9a-fA-F]{3,8}$|^rgb\([^)]+\)$/.test(String(color || '').trim())
    ? String(color).trim()
    : '#111827';
  svg = svg
    .replace(/currentColor/g, safeColor)
    .replace(/<svg\b([^>]*)>/, `<svg$1 style="color:${safeColor};background:transparent;">`);

  return {
    svg,
    widthEx,
    heightEx,
    aspect: heightEx / Math.max(0.2, widthEx),
  };
}

/**
 * Renders LaTeX -> crisp high-DPI PNG data URL (4x retina scale) with OPTIONAL Transparent Background!
 * Default `transparentBg = true` so equations blend seamlessly over lecture notes / PDFs.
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
  const res = latexToSvgString(latex, { color, displayMode });
  if (!res.svg) return null;

  // 1ex ≈ 0.52 * fontSizePt in Computer Modern TeX metrics
  const pxPerEx = Math.max(6, Number(fontSizePt) || 20) * 0.54;
  const padPt = transparentBg ? 4 : 8;
  const innerW = Math.max(16, Math.ceil(res.widthEx * pxPerEx));
  const innerH = Math.max(12, Math.ceil(res.heightEx * pxPerEx));
  const widthPt = innerW + padPt * 2;
  const heightPt = innerH + padPt * 2;

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return {
      dataUrl: null,
      svg: res.svg,
      widthPt,
      heightPt,
      aspect: heightPt / Math.max(1, widthPt),
      transparentBg: Boolean(transparentBg),
    };
  }

  // Stamp explicit pixel width/height on the standalone SVG so Chrome rasterizes crisp vector paths at full scale
  const scale = Math.max(2, Math.min(5, Number(dpiScale) || 4));
  const pxW = Math.min(2600, Math.max(16, Math.round(innerW * scale)));
  const pxH = Math.min(1800, Math.max(12, Math.round(innerH * scale)));
  const sizedSvg = res.svg
    .replace(/\bwidth="[^"]+"/, `width="${pxW}"`)
    .replace(/\bheight="[^"]+"/, `height="${pxH}"`);

  const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sizedSvg)}`;

  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = (e) => reject(new Error('Failed to rasterize formula SVG'));
    el.src = svgDataUrl;
  });

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(widthPt * scale);
  canvas.height = Math.round(heightPt * scale);
  const ctx = canvas.getContext('2d');

  if (!transparentBg) {
    // Soft paper pill background only when user explicitly switches off Transparent Background
    const r = Math.round(6 * scale);
    ctx.fillStyle = bgColor || '#ffffff';
    ctx.beginPath();
    ctx.roundRect(0, 0, canvas.width, canvas.height, r);
    ctx.fill();
  }
  // When transparentBg is true, DO NOT fill canvas -> full alpha transparency!

  ctx.drawImage(img, Math.round(padPt * scale), Math.round(padPt * scale), pxW, pxH);
  const dataUrl = canvas.toDataURL('image/png');
  canvas.width = 0;
  canvas.height = 0;

  return {
    dataUrl,
    svg: res.svg,
    widthPt,
    heightPt,
    aspect: heightPt / Math.max(1, widthPt),
    transparentBg: Boolean(transparentBg),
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
