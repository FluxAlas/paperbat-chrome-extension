// High-performance Dual-Canvas + Spatial-Grid + DOM annotation overlay wired to AnnotationStore.
// Architecture:
// - Committed vector layers: `inkCanvas` (pen, shapes, underline, strikeout) + lazy `hlCanvas` (highlighters)
//   rendered strictly in PDF-point space (1:1 WYSIWYG with pure-vector PDF export) and virtualized with PDF pages.
// - Single shared ephemeral `activeCanvas` for O(1) rAF-batched incremental live stylus drawing (zero O(K^2) SVG churn,
//   zero highlighter segment-joint double-darkening via opaque strokes + CSS canvas opacity).
// - Per-page 16x16 `PageSpatialGrid` for O(1) click hit-testing and clipped dirty-rect partial/whole-stroke erasing.
// - Zero-latency Hardware OS SVG Eraser Cursor (<= 122px CSS diameter, 0.00ms pointer latency) with GPU translate3d fallback.
// - Xournal++-style Select Region tool: drag-box multi-selection, group drag/move, resize, recolor, duplicate, delete & nudge.
// - Live true-shape SVG previews while drawing circle/ellipse (Shift = perfect circle), rect, line, arrow & redact.

import {
  DEFAULT_PAGE_W,
  DEFAULT_PAGE_H,
  isStrokeDot,
  buildHorizontalHighlightStroke,
  dotCenter,
  StrokeStabilizer,
  eraseStrokes,
  computeGroupBounds,
  findAnnotationsInRect,
  translateAnnotation,
  scaleAnnotationInGroup,
  getCachedBounds,
  PageSpatialGrid,
  isCanvasVectorAnnotation,
  isHighlighterLayerAnnotation,
  drawAnnotationToCanvas2D,
  hitTestVectorAnnotationAt,
  computePressureWidth,
  drawCapsuleCanvas2D,
} from './inkEngine.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const CSS_PT_TO_PX = 96 / 72;

// Cute minimal tilted eraser badge (24x24 viewBox) used inside the hardware OS cursor
const ERASER_ICON_PATHS =
  `<path d='M14.7 4.3a2.4 2.4 0 0 1 3.4 0l2.6 2.6a2.4 2.4 0 0 1 0 3.4l-7.9 7.9a2 2 0 0 1-1.4.6H7.6a2 2 0 0 1-1.4-.6l-2.9-2.9a2.4 2.4 0 0 1 0-3.4l7.4-7.6z' fill='#ffffff' stroke='#ffffff' stroke-width='4.2' stroke-linejoin='round'/>` +
  `<path d='M14.7 4.3a2.4 2.4 0 0 1 3.4 0l2.6 2.6a2.4 2.4 0 0 1 0 3.4l-7.9 7.9a2 2 0 0 1-1.4.6H7.6a2 2 0 0 1-1.4-.6l-2.9-2.9a2.4 2.4 0 0 1 0-3.4l7.4-7.6z' fill='#f9a8d4' stroke='#111827' stroke-width='1.9' stroke-linejoin='round'/>` +
  `<path d='M9.6 9.4l6 6' stroke='#111827' stroke-width='1.8' stroke-linecap='round'/>` +
  `<path d='M7.6 18.8H11.4l4.2-4.2-6-6-6.3 6.5a2.4 2.4 0 0 0 0 3.4l2.9 2.9a2 2 0 0 0 1.4.6z' fill='#ffffff' fill-opacity='0.82' stroke='#111827' stroke-width='1.7' stroke-linejoin='round'/>`;

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

// Composite 0.00ms OS Hardware SVG Cursor: exact coverage circle (centered at hotspot) + cute eraser icon tucked at rim
export function buildEraserCursorDataUrl(diamPx, mode) {
  const r = Math.max(2.5, diamPx / 2);
  const cx = Math.ceil(r + 3);
  const cy = Math.ceil(r + 3);
  const iconScale = 0.68;
  const iconBox = Math.ceil(24 * iconScale); // 17px
  const ix = Math.round(cx + r * 0.58);
  const iy = Math.round(cy + r * 0.58);
  const size = Math.ceil(Math.max(cx + r + 3, ix + iconBox + 1, iy + iconBox + 1));

  const stroke = mode === 'stroke' ? '#f59e0b' : '#e11d48';
  const fill = mode === 'stroke' ? 'rgba(245,158,11,0.14)' : 'rgba(225,29,72,0.12)';
  const dash = mode === 'stroke' ? ' stroke-dasharray="4 3"' : '';
  const centerDot = diamPx <= 20
    ? `<circle cx="${cx}" cy="${cy}" r="1.2" fill="${stroke}"/>`
    : '';

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
    `<circle cx="${cx}" cy="${cy}" r="${r.toFixed(1)}" fill="none" stroke="#ffffff" stroke-opacity="0.92" stroke-width="3.2"/>` +
    `<circle cx="${cx}" cy="${cy}" r="${r.toFixed(1)}" fill="${fill}" stroke="${stroke}" stroke-width="1.8"${dash}/>` +
    centerDot +
    `<g transform="translate(${ix} ${iy}) scale(${iconScale})">${ERASER_ICON_PATHS}</g>` +
    `</svg>`;
  return {
    url: `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${cx} ${cy}, default`,
    size,
  };
}

// Standalone 24x24 eraser icon hardware cursor used alongside GPU-composited circle when circle exceeds OS cursor cap
function buildEraserIconOnlyCursorUrl() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">${ERASER_ICON_PATHS}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 6 19, default`;
}

export class EditorOverlayManager {
  constructor({ store, scrollContainer, getLabels, onSelectChange, onEditMath, onOcrRegion }) {
    this.store = store;
    this.scrollContainer = scrollContainer;
    this.getLabels = getLabels || (() => ({}));
    this.onSelectChange = onSelectChange || (() => {});
    this.onEditMath = onEditMath || (() => {});
    this.onOcrRegion = onOcrRegion || (() => {});

    this.tool = 'select';
    this.color = '#1473e6';
    this.strokeWidth = 2.5;
    this.highlightColor = '#fde047';
    this.highlightOpacity = 0.35;
    this.highlightWidth = 16;
    this.highlightHorizontal = false;
    this.fontSize = 15;
    this.bold = false;
    this.italic = false;
    this.stabilizerEnabled = true;
    this.stabilizerStrength = 'very_low';
    this.pressureEnabled = true;
    this.pressureSensitivity = 50;
    this.eraserMode = 'partial';
    this.eraserRadius = 16;
    this.scale = 1.0;
    this.lowEndMode = false;

    this.pendingStamp = { text: 'APPROVED', color: '#16a34a' };
    this.pendingImage = null;
    this.pendingMath = null;
    this._activeInlineEditor = null;

    // Multi-object selection (Xournal++ style): { pageId, ids: Set<string> } | null
    this.selection = null;
    this.overlays = new Map(); // pageId -> overlayEl (backwards-compatible)
    this.pages = new Map(); // pageId -> PageOverlayState
    this._activeCanvas = null;
    this._activeCtx = null;

    this._handPan = null;
    this._selectionPopup = null;
    this._eraserCursor = null;
    this._useHwEraserCursor = true;
    this._eraserHalfPx = 21;
    this._lastEraserCursorKey = '';

    this._initHandPan();
    this._initSelectionPopup();
    this._initEraserCursor();
    this._refreshEraserCursorCss();
  }

  _getPageDims(pageId) {
    const page = this.store.getPage(pageId);
    if (!page) return { vw: DEFAULT_PAGE_W, vh: DEFAULT_PAGE_H };
    const { widthPt, heightPt } = this.store.getEffectiveDimensions(page);
    return { vw: widthPt || DEFAULT_PAGE_W, vh: heightPt || DEFAULT_PAGE_H };
  }

  _computeCanvasBacking(vw, vh) {
    const cssW = Math.max(1, Math.round(vw * CSS_PT_TO_PX * this.scale));
    const cssH = Math.max(1, Math.round(vh * CSS_PT_TO_PX * this.scale));
    const maxDpr = this.lowEndMode ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    const maxSide = this.lowEndMode ? 1600 : 4096;
    const maxPixels = this.lowEndMode ? 4_000_000 : 12_000_000;
    const dimScale = Math.min(maxSide / cssW, maxSide / cssH);
    const areaScale = Math.sqrt(maxPixels / Math.max(1, cssW * cssH));
    const dpr = Math.max(0.25, Math.min(maxDpr, dimScale, areaScale));
    const pxW = Math.max(1, Math.floor(cssW * dpr));
    const pxH = Math.max(1, Math.floor(cssH * dpr));
    return { cssW, cssH, pxW, pxH, dpr };
  }

  setScale(scale) {
    const next = Math.max(0.25, Math.min(5.0, Number(scale) || 1.0));
    if (Math.abs(next - this.scale) < 0.001) return;
    this.scale = next;
    this._refreshEraserCursorCss();
  }

  onZoomCommit(scale = this.scale) {
    this.scale = Math.max(0.25, Math.min(5.0, Number(scale) || 1.0));
    this._refreshEraserCursorCss();
    for (const [pageId, st] of this.pages) {
      st.renderedScale = null;
      if (st.active) {
        this._repaintVectorCanvases(pageId, st);
      } else {
        this._releasePageCanvases(st);
      }
    }
  }

  setLowEndMode(enabled) {
    const next = Boolean(enabled);
    if (next === this.lowEndMode) return;
    this.lowEndMode = next;
    for (const [pageId, st] of this.pages) {
      st.renderedScale = null;
      if (st.active) {
        this._repaintVectorCanvases(pageId, st);
      } else {
        this._releasePageCanvases(st);
      }
    }
  }

  setTool(tool) {
    this.tool = tool;
    this.scrollContainer.dataset.tool = tool;
    if (tool !== 'select' && tool !== 'select-region') {
      this.clearSelection();
    }
    if (tool !== 'eraser') {
      this._hideEraserCursor();
    } else {
      this._refreshEraserCursorCss();
    }
    for (const overlay of this.overlays.values()) {
      overlay.dataset.tool = tool;
      delete overlay.dataset.hwEraser;
    }
  }

  setColor(color) {
    this.color = color;
    if (this.selection && this.selection.ids.size > 0) {
      const { pageId, ids } = this.selection;
      this.store.updateAnnotationsBatch(pageId, [...ids], (ann) => ({ ...ann, color }));
      this.renderPage(pageId);
    }
  }

  setStrokeWidth(w) {
    this.strokeWidth = Math.max(0.4, Math.min(20, Number(w) || 2.5));
  }

  setHighlightColor(color) {
    this.highlightColor = color;
    if (this.selection && this.selection.ids.size > 0) {
      const { pageId, ids } = this.selection;
      this.store.updateAnnotationsBatch(pageId, [...ids], (ann) => ({ ...ann, color }));
      this.renderPage(pageId);
    }
  }

  setHighlightOpacity(op) {
    this.highlightOpacity = Math.max(0.1, Math.min(0.9, Number(op) || 0.35));
  }

  setHighlightWidth(w) {
    this.highlightWidth = Math.max(4, Math.min(60, Number(w) || 16));
  }

  setHighlightHorizontal(enabled) {
    this.highlightHorizontal = Boolean(enabled);
  }

  setStabilizer(enabled, strength = this.stabilizerStrength) {
    this.stabilizerEnabled = Boolean(enabled);
    if (strength) this.stabilizerStrength = strength;
  }

  setPressure(enabled, sensitivity = this.pressureSensitivity) {
    this.pressureEnabled = Boolean(enabled);
    if (sensitivity !== undefined && sensitivity !== null) {
      this.pressureSensitivity = Math.max(10, Math.min(100, Number(sensitivity) || 50));
    }
  }

  setEraserMode(mode) {
    this.eraserMode = mode === 'stroke' ? 'stroke' : 'partial';
    if (this._eraserCursor) {
      this._eraserCursor.dataset.mode = this.eraserMode;
    }
    this._refreshEraserCursorCss();
  }

  setEraserRadius(radiusPt) {
    this.eraserRadius = Math.max(1, Math.min(60, Number(radiusPt) || 16));
    this._refreshEraserCursorCss();
  }

  setPendingImage(dataUrl, aspectRatio = 0.35, isSignature = false) {
    this.pendingImage = { dataUrl, aspectRatio, isSignature };
    this.setTool('image');
  }

  setPendingMath(mathSpec) {
    this.pendingMath = mathSpec;
    this.setTool('math-place');
  }

  setPendingStamp(text, color = '#e11d48') {
    this.pendingStamp = { text, color };
    this.setTool('stamp');
  }

  hasSelection() {
    return Boolean(this.selection && this.selection.ids.size > 0);
  }

  _isSelected(pageId, annId) {
    return Boolean(this.selection && this.selection.pageId === pageId && this.selection.ids.has(annId));
  }

  selectIds(pageId, ids) {
    const valid = (ids || []).filter(Boolean);
    if (!valid.length) {
      this.clearSelection();
      return;
    }
    const prevPage = this.selection?.pageId;
    this.selection = { pageId, ids: new Set(valid) };
    this.onSelectChange({ pageId, ids: [...this.selection.ids] });
    if (prevPage && prevPage !== pageId) this.renderPage(prevPage);
    this.renderPage(pageId);
  }

  clearSelection() {
    if (!this.selection) return;
    const prevPage = this.selection.pageId;
    this.selection = null;
    this.onSelectChange(null);
    if (prevPage) this.renderPage(prevPage);
  }

  deleteSelected() {
    if (!this.hasSelection()) return false;
    const { pageId, ids } = this.selection;
    const ok = this.store.deleteAnnotationsBatch(pageId, [...ids]);
    if (ok) {
      this.selection = null;
      this.onSelectChange(null);
      this.renderPage(pageId);
    }
    return ok;
  }

  duplicateSelected() {
    if (!this.hasSelection()) return false;
    const { pageId, ids } = this.selection;
    const newIds = this.store.duplicateAnnotationsBatch(pageId, [...ids], 0.02, 0.02, translateAnnotation);
    if (newIds.length) {
      this.selectIds(pageId, newIds);
      return true;
    }
    return false;
  }

  nudgeSelected(dxPt, dyPt) {
    if (!this.hasSelection()) return false;
    const { pageId, ids } = this.selection;
    const { vw, vh } = this._getPageDims(pageId);
    const dx = dxPt / vw;
    const dy = dyPt / vh;
    const ok = this.store.updateAnnotationsBatch(pageId, [...ids], (ann) => translateAnnotation(ann, dx, dy));
    if (ok) this.renderPage(pageId);
    return ok;
  }

  registerSlot(pageId, overlayEl) {
    const domLayer = document.createElement('div');
    domLayer.className = 'annot-dom-layer';
    overlayEl.textContent = '';
    overlayEl.dataset.tool = this.tool;
    overlayEl.appendChild(domLayer);

    const state = {
      overlay: overlayEl,
      domLayer,
      inkCanvas: null,
      inkCtx: null,
      hlCanvas: null,
      hlCtx: null,
      grid: new PageSpatialGrid(16, 16),
      gridDirty: true,
      renderedScale: null,
      renderedDpr: null,
      active: false,
    };

    this.overlays.set(pageId, overlayEl);
    this.pages.set(pageId, state);
    this._bindOverlayEvents(pageId, overlayEl, state);

    const anns = this.store.getAnnotations(pageId);
    if (anns.length > 0) {
      this._renderDomLayer(pageId, state, anns);
    }
  }

  clearSlots() {
    this.discardActiveEditor();
    for (const st of this.pages.values()) {
      this._releasePageCanvases(st);
    }
    this.overlays.clear();
    this.pages.clear();
  }

  ensurePageRendered(pageId) {
    const st = this.pages.get(pageId);
    if (!st) return;
    st.active = true;
    const anns = this.store.getAnnotations(pageId);
    if (!anns.length) return;
    const { vw, vh } = this._getPageDims(pageId);
    const { dpr } = this._computeCanvasBacking(vw, vh);
    if (st.renderedScale !== this.scale || st.renderedDpr !== dpr) {
      this._repaintVectorCanvases(pageId, st, anns);
    }
  }

  evictPageCanvas(pageId) {
    const st = this.pages.get(pageId);
    if (!st) return;
    st.active = false;
    this._releasePageCanvases(st);
  }

  _releasePageCanvases(st) {
    if (st.inkCanvas) {
      st.inkCanvas.width = 0;
      st.inkCanvas.height = 0;
      st.inkCanvas.remove();
      st.inkCanvas = null;
      st.inkCtx = null;
    }
    if (st.hlCanvas) {
      st.hlCanvas.width = 0;
      st.hlCanvas.height = 0;
      st.hlCanvas.remove();
      st.hlCanvas = null;
      st.hlCtx = null;
    }
    st.renderedScale = null;
    st.renderedDpr = null;
  }

  _ensureGrid(pageId, st, anns = null) {
    if (!st.gridDirty) return st.grid;
    const list = anns || this.store.getAnnotations(pageId);
    const { vw, vh } = this._getPageDims(pageId);
    st.grid.rebuild(list, vw, vh);
    st.gridDirty = false;
    return st.grid;
  }

  _ensureLayerCanvas(st, kind, vw, vh) {
    const { pxW, pxH, dpr } = this._computeCanvasBacking(vw, vh);
    const isHl = kind === 'hl';
    let canvas = isHl ? st.hlCanvas : st.inkCanvas;
    let ctx = isHl ? st.hlCtx : st.inkCtx;
    let resized = false;

    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.className = isHl ? 'annot-canvas annot-hl-canvas' : 'annot-canvas annot-ink-canvas';
      canvas.dir = 'ltr';
      canvas.width = pxW;
      canvas.height = pxH;
      ctx = canvas.getContext('2d', { alpha: true });
      if (isHl) {
        st.hlCanvas = canvas;
        st.hlCtx = ctx;
        st.overlay.prepend(canvas);
      } else {
        st.inkCanvas = canvas;
        st.inkCtx = ctx;
        if (st.hlCanvas && st.hlCanvas.parentNode === st.overlay) {
          st.hlCanvas.after(canvas);
        } else {
          st.overlay.prepend(canvas);
        }
      }
      resized = true;
    } else if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
      resized = true;
    }

    st.renderedScale = this.scale;
    st.renderedDpr = dpr;
    return { canvas, ctx, pxW, pxH, resized };
  }

  renderAll() {
    for (const [pageId, st] of this.pages) {
      if (st.active) {
        this.renderPage(pageId);
      } else {
        st.gridDirty = true;
        st.renderedScale = null;
        this._releasePageCanvases(st);
        const anns = this.store.getAnnotations(pageId);
        if (anns.length > 0) this._renderDomLayer(pageId, st, anns);
      }
    }
  }

  renderPage(pageId) {
    const st = this.pages.get(pageId);
    if (!st) return;
    st.gridDirty = true;
    st.renderedScale = null;
    const anns = this.store.getAnnotations(pageId);
    if (st.active) {
      this._repaintVectorCanvases(pageId, st, anns);
    } else {
      this._releasePageCanvases(st);
    }
    this._renderDomLayer(pageId, st, anns);
  }

  _repaintVectorCanvases(pageId, st, anns = null) {
    const list = anns || this.store.getAnnotations(pageId);
    const { vw, vh } = this._getPageDims(pageId);

    let hasInk = false;
    let hasHl = false;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!isCanvasVectorAnnotation(a)) continue;
      if (isHighlighterLayerAnnotation(a)) hasHl = true;
      else hasInk = true;
      if (hasInk && hasHl) break;
    }

    if (!hasInk && st.inkCanvas) {
      st.inkCanvas.width = 0;
      st.inkCanvas.height = 0;
      st.inkCanvas.remove();
      st.inkCanvas = null;
      st.inkCtx = null;
    }
    if (!hasHl && st.hlCanvas) {
      st.hlCanvas.width = 0;
      st.hlCanvas.height = 0;
      st.hlCanvas.remove();
      st.hlCanvas = null;
      st.hlCtx = null;
    }

    if (!hasInk && !hasHl) {
      st.renderedScale = this.scale;
      return;
    }

    let inkTarget = null;
    let hlTarget = null;
    if (hasInk) {
      inkTarget = this._ensureLayerCanvas(st, 'ink', vw, vh);
      inkTarget.ctx.setTransform(1, 0, 0, 1, 0, 0);
      inkTarget.ctx.clearRect(0, 0, inkTarget.pxW, inkTarget.pxH);
      inkTarget.ctx.setTransform(inkTarget.pxW / vw, 0, 0, inkTarget.pxH / vh, 0, 0);
    }
    if (hasHl) {
      hlTarget = this._ensureLayerCanvas(st, 'hl', vw, vh);
      hlTarget.ctx.setTransform(1, 0, 0, 1, 0, 0);
      hlTarget.ctx.clearRect(0, 0, hlTarget.pxW, hlTarget.pxH);
      hlTarget.ctx.setTransform(hlTarget.pxW / vw, 0, 0, hlTarget.pxH / vh, 0, 0);
    }

    const lowEnd = this.lowEndMode;
    for (let i = 0; i < list.length; i++) {
      const ann = list[i];
      if (!isCanvasVectorAnnotation(ann)) continue;
      const selected = this._isSelected(pageId, ann.id);
      if (isHighlighterLayerAnnotation(ann)) {
        if (hlTarget) drawAnnotationToCanvas2D(hlTarget.ctx, ann, vw, vh, { selected, lowEnd });
      } else if (inkTarget) {
        drawAnnotationToCanvas2D(inkTarget.ctx, ann, vw, vh, { selected, lowEnd });
      }
    }
  }

  // O(1) incremental append-paint for a newly committed single vector stroke (never repaints existing strokes!)
  _appendPaintVectorAnnotation(pageId, st, ann) {
    if (!isCanvasVectorAnnotation(ann)) return;
    st.active = true;
    const { vw, vh } = this._getPageDims(pageId);
    const isHl = isHighlighterLayerAnnotation(ann);
    const target = this._ensureLayerCanvas(st, isHl ? 'hl' : 'ink', vw, vh);
    if (target.resized) {
      // Backing size changed (e.g. zoom settled or first allocation while existing strokes exist)
      const list = this.store.getAnnotations(pageId);
      if (list.length > 1) {
        this._repaintVectorCanvases(pageId, st, list);
        return;
      }
    }
    target.ctx.setTransform(target.pxW / vw, 0, 0, target.pxH / vh, 0, 0);
    drawAnnotationToCanvas2D(target.ctx, ann, vw, vh, {
      selected: this._isSelected(pageId, ann.id),
      lowEnd: this.lowEndMode,
    });
  }

  // Clipped dirty-rect canvas repaint for O(local strokes) erasing on dense pages (2,000+ strokes)
  _repaintVectorDirtyRect(pageId, st, anns, dirtyBoundsPt, { vectorDirty, hlDirty }) {
    if (!dirtyBoundsPt) {
      this._repaintVectorCanvases(pageId, st, anns);
      return;
    }
    const { vw, vh } = this._getPageDims(pageId);
    const bw = dirtyBoundsPt.maxX - dirtyBoundsPt.minX;
    const bh = dirtyBoundsPt.maxY - dirtyBoundsPt.minY;
    // If dirty rect covers > 45% of page area, a clean full pass is just as fast
    if (bw * bh > vw * vh * 0.45) {
      this._repaintVectorCanvases(pageId, st, anns);
      return;
    }

    const grid = this._ensureGrid(pageId, st, anns);
    const minNx = Math.max(0, (dirtyBoundsPt.minX - 6) / vw);
    const minNy = Math.max(0, (dirtyBoundsPt.minY - 6) / vh);
    const maxNx = Math.min(1, (dirtyBoundsPt.maxX + 6) / vw);
    const maxNy = Math.min(1, (dirtyBoundsPt.maxY + 6) / vh);
    const overlapIds = grid.queryRect(minNx, minNy, maxNx, maxNy);
    const lowEnd = this.lowEndMode;

    const paintLayer = (kind) => {
      const isHl = kind === 'hl';
      const canvas = isHl ? st.hlCanvas : st.inkCanvas;
      const ctx = isHl ? st.hlCtx : st.inkCtx;
      if (!canvas || !ctx || canvas.width === 0 || canvas.height === 0) {
        this._repaintVectorCanvases(pageId, st, anns);
        return;
      }
      const sx = canvas.width / vw;
      const sy = canvas.height / vh;
      // Snap clip rect outward to whole device pixels so AA edges never leave 1px ghost fringes
      const px0 = Math.max(0, Math.floor(dirtyBoundsPt.minX * sx) - 2);
      const py0 = Math.max(0, Math.floor(dirtyBoundsPt.minY * sy) - 2);
      const px1 = Math.min(canvas.width, Math.ceil(dirtyBoundsPt.maxX * sx) + 2);
      const py1 = Math.min(canvas.height, Math.ceil(dirtyBoundsPt.maxY * sy) + 2);
      const pw = px1 - px0;
      const ph = py1 - py0;
      if (pw <= 0 || ph <= 0) return;

      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.beginPath();
      ctx.rect(px0, py0, pw, ph);
      ctx.clip();
      ctx.clearRect(px0, py0, pw, ph);
      ctx.setTransform(sx, 0, 0, sy, 0, 0);

      for (let i = 0; i < anns.length; i++) {
        const ann = anns[i];
        if (!overlapIds.has(ann.id)) continue;
        if (!isCanvasVectorAnnotation(ann)) continue;
        if (isHighlighterLayerAnnotation(ann) !== isHl) continue;
        drawAnnotationToCanvas2D(ctx, ann, vw, vh, {
          selected: this._isSelected(pageId, ann.id),
          lowEnd,
        });
      }
      ctx.restore();
    };

    if (vectorDirty) paintLayer('ink');
    if (hlDirty) paintLayer('hl');
  }

  _renderDomLayer(pageId, st, anns = null) {
    const list = anns || this.store.getAnnotations(pageId);
    const domLayer = st.domLayer;
    domLayer.textContent = '';

    const isMultiSelected = this.selection && this.selection.pageId === pageId && this.selection.ids.size > 0;
    const { vw, vh } = this._getPageDims(pageId);

    for (let i = 0; i < list.length; i++) {
      const ann = list[i];
      if (isCanvasVectorAnnotation(ann)) continue;
      const isSelected = this._isSelected(pageId, ann.id);

      if (ann.type === 'redact') {
        const el = document.createElement('div');
        el.dataset.annId = ann.id;
        el.className = `annot-redact${isSelected ? ' selected' : ''}`;
        el.style.left = `${ann.x * 100}%`;
        el.style.top = `${ann.y * 100}%`;
        el.style.width = `${ann.w * 100}%`;
        el.style.height = `${ann.h * 100}%`;
        el.addEventListener('pointerdown', (e) => this._onAnnotDrag(e, pageId, st.overlay, el, ann));
        if (isSelected && !isMultiSelected) this._appendDeleteHandle(el, pageId, ann.id);
        domLayer.appendChild(el);
      } else if (ann.type === 'text') {
        const el = document.createElement('div');
        el.dataset.annId = ann.id;
        el.className = `annot-text${isSelected ? ' selected' : ''}`;
        el.style.left = `${ann.x * 100}%`;
        el.style.top = `${ann.y * 100}%`;
        el.style.fontSize = `${ann.fontSize || 15}px`;
        el.style.color = ann.color || '#141720';
        el.style.fontWeight = ann.bold ? '700' : '400';
        el.style.fontStyle = ann.italic ? 'italic' : 'normal';
        el.dir = ann.rtl || /[\u0600-\u06FF]/.test(ann.text || '') ? 'rtl' : 'ltr';
        el.textContent = ann.text || '';
        el.addEventListener('pointerdown', (e) => this._onAnnotDrag(e, pageId, st.overlay, el, ann));
        el.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          this._openInlineTextEditor(pageId, st.overlay, ann);
        });
        if (isSelected && !isMultiSelected) this._appendDeleteHandle(el, pageId, ann.id);
        domLayer.appendChild(el);
      } else if (ann.type === 'note') {
        const el = document.createElement('button');
        el.type = 'button';
        el.dataset.annId = ann.id;
        el.className = `annot-note-pin${ann.done ? ' done' : ''}${isSelected ? ' selected' : ''}`;
        el.style.left = `${ann.x * 100}%`;
        el.style.top = `${ann.y * 100}%`;
        el.style.background = ann.color || '#f59e0b';
        el.title = ann.text || '';
        el.textContent = '✎';
        el.addEventListener('pointerdown', (e) => this._onAnnotDrag(e, pageId, st.overlay, el, ann));
        domLayer.appendChild(el);
      } else if (ann.type === 'stamp') {
        const el = document.createElement('div');
        el.dataset.annId = ann.id;
        el.className = `annot-stamp${isSelected ? ' selected' : ''}`;
        el.style.left = `${ann.x * 100}%`;
        el.style.top = `${ann.y * 100}%`;
        el.style.width = `${(ann.w || 0.22) * 100}%`;
        el.style.height = `${(ann.h || 0.065) * 100}%`;
        el.style.color = ann.color || '#e11d48';
        el.style.borderColor = ann.color || '#e11d48';
        el.textContent = ann.text || 'APPROVED';
        el.addEventListener('pointerdown', (e) => this._onAnnotDrag(e, pageId, st.overlay, el, ann));
        if (isSelected && !isMultiSelected) this._appendDeleteHandle(el, pageId, ann.id);
        domLayer.appendChild(el);
      } else if ((ann.type === 'image' || ann.type === 'signature' || ann.type === 'math') && ann.dataUrl) {
        const wrap = document.createElement('div');
        wrap.dataset.annId = ann.id;
        const isMath = ann.type === 'math';
        wrap.className = `annot-image${isMath ? ' annot-math' : ''}${isMath && ann.transparentBg !== false ? ' transparent-bg' : ''}${isSelected ? ' selected' : ''}`;
        wrap.style.left = `${ann.x * 100}%`;
        wrap.style.top = `${ann.y * 100}%`;
        wrap.style.width = `${ann.w * 100}%`;
        wrap.style.height = `${ann.h * 100}%`;
        if (isMath && ann.latex) {
          wrap.title = `${ann.latex} (Double-click to edit)`;
        }
        const img = document.createElement('img');
        img.src = ann.dataUrl;
        img.alt = isMath ? (ann.latex || 'Math formula') : '';
        img.draggable = false;
        wrap.appendChild(img);
        wrap.addEventListener('pointerdown', (e) => this._onAnnotDrag(e, pageId, st.overlay, wrap, ann));
        if (isMath) {
          wrap.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            this.onEditMath(pageId, ann);
          });
        }
        if (isSelected && !isMultiSelected) {
          this._appendResizeHandle(wrap, pageId, st.overlay, ann);
          this._appendDeleteHandle(wrap, pageId, ann.id);
        }
        domLayer.appendChild(wrap);
      }
    }

    // Xournal++-style interactive selection bounding box for selected stroke(s)/object(s)
    if (isMultiSelected) {
      const selectedAnns = list.filter((a) => this.selection.ids.has(a.id));
      const needsGroupBox =
        selectedAnns.length > 1 ||
        selectedAnns.some((a) => isCanvasVectorAnnotation(a)) ||
        this.tool === 'select-region';
      if (selectedAnns.length > 0 && needsGroupBox) {
        const box = computeGroupBounds(selectedAnns, vw, vh);
        if (box) this._renderGroupSelectionBox(pageId, st, box, selectedAnns.length);
      }
    }
  }

  _renderGroupSelectionBox(pageId, st, box, count) {
    const labels = this.getLabels();
    const overlay = st.overlay;
    const el = document.createElement('div');
    el.className = 'selection-group-box';
    const w = Math.max(0.015, box.maxX - box.minX);
    const h = Math.max(0.015, box.maxY - box.minY);
    el.style.left = `${box.minX * 100}%`;
    el.style.top = `${box.minY * 100}%`;
    el.style.width = `${w * 100}%`;
    el.style.height = `${h * 100}%`;

    const bar = document.createElement('div');
    bar.className = 'selection-group-bar';
    const badge = document.createElement('span');
    badge.className = 'selection-group-count';
    badge.textContent = labels.selectionCount ? labels.selectionCount(count) : `${count}`;

    const dupBtn = document.createElement('button');
    dupBtn.type = 'button';
    dupBtn.className = 'sel-bar-btn';
    dupBtn.textContent = '⧉';
    dupBtn.title = labels.orgDuplicate || 'Duplicate';
    dupBtn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      this.duplicateSelected();
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'sel-bar-btn danger';
    delBtn.textContent = '×';
    delBtn.title = labels.delete || 'Delete';
    delBtn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      this.deleteSelected();
    });

    bar.append(badge, dupBtn, delBtn);
    el.appendChild(bar);

    // Drag body to move all selected strokes/annotations together (1 rAF/frame + 1 compact Undo transaction)
    el.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button') || e.target.classList.contains('annot-resize-handle')) return;
      e.stopPropagation();
      e.preventDefault();
      const rect = overlay.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const selIds = [...this.selection.ids];
      const origSnapshot = this.store.getAnnotations(pageId).filter((a) => this.selection.ids.has(a.id));
      const origMap = new Map(origSnapshot.map((a) => [a.id, a]));
      let startedTx = false;
      let moveRaf = null;
      let latestEv = null;

      const applyMove = () => {
        moveRaf = null;
        if (!latestEv) return;
        const rawDx = latestEv.clientX - startX;
        const rawDy = latestEv.clientY - startY;
        if (!startedTx && Math.hypot(rawDx, rawDy) < 2) return;
        if (!startedTx) {
          this.store.beginPageTransaction(pageId);
          startedTx = true;
        }
        let dx = rawDx / rect.width;
        let dy = rawDy / rect.height;
        dx = Math.max(-box.minX, Math.min(1 - box.maxX, dx));
        dy = Math.max(-box.minY, Math.min(1 - box.maxY, dy));

        this.store.updateAnnotationsBatch(
          pageId,
          selIds,
          (ann) => translateAnnotation(origMap.get(ann.id) || ann, dx, dy),
          false,
          true
        );
        st.gridDirty = true;
        this._repaintVectorCanvases(pageId, st);
        el.style.transform = `translate3d(${dx * rect.width}px, ${dy * rect.height}px, 0)`;
      };

      const onMove = (ev) => {
        latestEv = ev;
        if (!moveRaf) moveRaf = requestAnimationFrame(applyMove);
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (moveRaf) {
          cancelAnimationFrame(moveRaf);
          applyMove();
        }
        el.style.transform = '';
        if (startedTx) {
          this.store.commitPageTransaction(pageId);
          this.renderPage(pageId);
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });

    // Bottom-right scale handle (rAF-batched + 1 compact Undo transaction)
    const resize = document.createElement('div');
    resize.className = 'annot-resize-handle';
    resize.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      const rect = overlay.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const selIds = [...this.selection.ids];
      const origSnapshot = this.store.getAnnotations(pageId).filter((a) => this.selection.ids.has(a.id));
      const origMap = new Map(origSnapshot.map((a) => [a.id, a]));
      this.store.beginPageTransaction(pageId);
      let resizeRaf = null;
      let latestEv = null;

      const applyResize = () => {
        resizeRaf = null;
        if (!latestEv) return;
        const dx = (latestEv.clientX - startX) / rect.width;
        const dy = (latestEv.clientY - startY) / rect.height;
        const newBox = {
          minX: box.minX,
          minY: box.minY,
          maxX: Math.max(box.minX + 0.02, Math.min(1, box.maxX + dx)),
          maxY: Math.max(box.minY + 0.02, Math.min(1, box.maxY + dy)),
        };
        this.store.updateAnnotationsBatch(
          pageId,
          selIds,
          (ann) => scaleAnnotationInGroup(origMap.get(ann.id) || ann, box, newBox),
          false,
          true
        );
        st.gridDirty = true;
        this._repaintVectorCanvases(pageId, st);
        el.style.width = `${Math.max(0.015, newBox.maxX - newBox.minX) * 100}%`;
        el.style.height = `${Math.max(0.015, newBox.maxY - newBox.minY) * 100}%`;
      };

      const onMove = (ev) => {
        latestEv = ev;
        if (!resizeRaf) resizeRaf = requestAnimationFrame(applyResize);
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (resizeRaf) {
          cancelAnimationFrame(resizeRaf);
          applyResize();
        }
        this.store.commitPageTransaction(pageId);
        this.renderPage(pageId);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
    el.appendChild(resize);

    st.domLayer.appendChild(el);
  }

  _appendDeleteHandle(parent, pageId, annId) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'annot-del-handle';
    btn.textContent = '×';
    btn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      this.store.deleteAnnotation(pageId, annId);
      this.selection = null;
      this.onSelectChange(null);
      this.renderPage(pageId);
    });
    parent.appendChild(btn);
  }

  _appendResizeHandle(parent, pageId, overlay, ann) {
    const handle = document.createElement('div');
    handle.className = 'annot-resize-handle';
    handle.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      const rect = overlay.getBoundingClientRect();
      const aspect = (ann.w * rect.width) / Math.max(1, ann.h * rect.height);
      const startX = e.clientX;
      let newW = ann.w;
      let newH = ann.h;
      let moved = false;

      const onMove = (ev) => {
        const dx = (ev.clientX - startX) / rect.width;
        newW = Math.max(0.04, Math.min(0.95 - ann.x, ann.w + dx));
        newH = Math.max(0.02, (newW * rect.width) / aspect / rect.height);
        moved = true;
        parent.style.width = `${newW * 100}%`;
        parent.style.height = `${newH * 100}%`;
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (moved) {
          this.store.updateAnnotation(pageId, ann.id, { w: newW, h: newH });
          this.renderPage(pageId);
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
    parent.appendChild(handle);
  }

  _onAnnotSelect(e, pageId, ann) {
    if (this.tool !== 'select' && this.tool !== 'select-region') return;
    e.stopPropagation();
    if (e.shiftKey && this.selection && this.selection.pageId === pageId) {
      const next = new Set(this.selection.ids);
      if (next.has(ann.id)) next.delete(ann.id);
      else next.add(ann.id);
      this.selectIds(pageId, [...next]);
    } else {
      this.selectIds(pageId, [ann.id]);
    }
  }

  // GPU-composited single DOM annotation drag (zero DOM rebuilds during drag, 1 Undo delta on release)
  _onAnnotDrag(e, pageId, overlay, el, ann) {
    if (this.tool !== 'select' && this.tool !== 'select-region') return;
    e.stopPropagation();
    let liveEl = el;
    if (!this._isSelected(pageId, ann.id) || (this.selection && this.selection.ids.size > 1)) {
      this.selectIds(pageId, [ann.id]);
      const st = this.pages.get(pageId);
      const found = st?.domLayer?.querySelector(`[data-ann-id="${ann.id}"]`);
      if (found) liveEl = found;
    }

    const rect = overlay.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = ann.x;
    const origY = ann.y;
    let moved = false;
    let nx = origX;
    let ny = origY;

    const onMove = (ev) => {
      const rawDx = ev.clientX - startX;
      const rawDy = ev.clientY - startY;
      if (!moved && rawDx * rawDx + rawDy * rawDy < 9) return;
      moved = true;
      nx = Math.max(0, Math.min(0.96, origX + rawDx / rect.width));
      ny = Math.max(0, Math.min(0.96, origY + rawDy / rect.height));
      liveEl.style.left = `${nx * 100}%`;
      liveEl.style.top = `${ny * 100}%`;
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (moved) {
        this.store.updateAnnotation(pageId, ann.id, { x: nx, y: ny });
        this.renderPage(pageId);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  // --- Zero-Delay Hardware OS SVG Eraser Cursor (<= 122px) + GPU translate3d Fallback (> 122px) ---

  _initEraserCursor() {
    const cursor = document.createElement('div');
    cursor.className = 'eraser-cursor hidden';
    cursor.dataset.mode = this.eraserMode;
    document.body.appendChild(cursor);
    this._eraserCursor = cursor;
  }

  _refreshEraserCursorCss() {
    const cssDiam = Math.max(6, Math.round(this.eraserRadius * 2 * CSS_PT_TO_PX * this.scale));
    const dpr = Math.max(1, Number(window.devicePixelRatio) || 1);
    const maxHwTotalPx = Math.max(62, Math.min(122, Math.floor(124 / dpr)));
    const key = `${cssDiam}:${this.eraserMode}:${dpr.toFixed(2)}`;
    if (key === this._lastEraserCursorKey) return;
    this._lastEraserCursorKey = key;

    const built = buildEraserCursorDataUrl(cssDiam, this.eraserMode);
    if (built.size <= maxHwTotalPx) {
      // Single 0.00ms OS hardware cursor containing BOTH exact coverage circle AND eraser icon!
      this._useHwEraserCursor = true;
      this.scrollContainer.style.setProperty('--eraser-cursor', built.url);
      this.scrollContainer.dataset.eraserHw = '1';
      this._hideEraserCursor();
    } else {
      // Giant diameter fallback: 0.00ms eraser icon OS cursor + GPU-composited translate3d coverage ring
      this._useHwEraserCursor = false;
      this.scrollContainer.style.setProperty('--eraser-cursor', buildEraserIconOnlyCursorUrl());
      this.scrollContainer.dataset.eraserHw = '0';
      this._eraserHalfPx = cssDiam * 0.5;
      if (this._eraserCursor) {
        this._eraserCursor.style.width = `${cssDiam}px`;
        this._eraserCursor.style.height = `${cssDiam}px`;
        this._eraserCursor.dataset.mode = this.eraserMode;
      }
    }
  }

  // Pure GPU-composited transform update ONLY used when diameter > 122px (zero layout read, zero reflow!)
  _moveFallbackEraserCursor(e) {
    if (this._useHwEraserCursor || !this._eraserCursor) return;
    const x = e.clientX - this._eraserHalfPx;
    const y = e.clientY - this._eraserHalfPx;
    this._eraserCursor.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    if (this._eraserCursor.classList.contains('hidden')) {
      this._eraserCursor.classList.remove('hidden');
    }
  }

  _hideEraserCursor() {
    if (this._eraserCursor && !this._eraserCursor.classList.contains('hidden')) {
      this._eraserCursor.classList.add('hidden');
    }
  }

  _bindOverlayEvents(pageId, overlay, state) {
    // Support clicking canvas-rendered strokes/shapes/highlights in 'select' mode without blocking PDF text selection
    const pageInner = overlay.parentElement;
    if (pageInner) {
      pageInner.addEventListener('pointerdown', (e) => {
        if (this.tool !== 'select' || e.button !== 0) return;
        if (e.target.closest('.annot-dom-layer') || e.target.closest('.pdf-form-layer')) return;
        const anns = this.store.getAnnotations(pageId);
        if (!anns.length) {
          this.clearSelection();
          return;
        }
        const rect = overlay.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        const { vw, vh } = this._getPageDims(pageId);
        const grid = this._ensureGrid(pageId, state, anns);
        const padX = 12 / vw;
        const padY = 12 / vh;
        const candidates = grid.queryRect(nx - padX, ny - padY, nx + padX, ny + padY);
        if (!candidates.size) {
          this.clearSelection();
          return;
        }
        const hit = hitTestVectorAnnotationAt(anns, nx, ny, vw, vh, candidates);
        if (hit) {
          this._onAnnotSelect(e, pageId, hit);
        } else {
          this.clearSelection();
        }
      });
    }

    // Hover listener: ZERO work in hardware cursor mode (<=122px) unless stylus tail toggles hardware eraser!
    overlay.addEventListener('pointermove', (e) => {
      if (this.tool === 'draw' || this.tool === 'highlight') {
        const hwEraser = e.pointerType === 'pen' && Boolean(e.buttons & 32);
        if (hwEraser) {
          if (overlay.dataset.hwEraser !== '1') overlay.dataset.hwEraser = '1';
          if (!this._useHwEraserCursor) this._moveFallbackEraserCursor(e);
        } else if (overlay.dataset.hwEraser === '1') {
          delete overlay.dataset.hwEraser;
          this._hideEraserCursor();
        }
        return;
      }
      if (this.tool === 'eraser' && !this._useHwEraserCursor) {
        this._moveFallbackEraserCursor(e);
      }
    });

    overlay.addEventListener('pointerleave', () => {
      if (overlay.dataset.hwEraser) delete overlay.dataset.hwEraser;
      this._hideEraserCursor();
    });

    overlay.addEventListener('pointerdown', (e) => {
      if (this.tool === 'select' || this.tool === 'hand') {
        if (e.target === overlay) this.clearSelection();
        return;
      }

      const isHardwareEraser = e.pointerType === 'pen' && (e.button === 5 || Boolean(e.buttons & 32));
      if (e.button !== 0 && !isHardwareEraser) return;

      const rect = overlay.getBoundingClientRect();
      const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));

      if (this.tool === 'select-region') {
        if (e.target !== overlay && !e.target.classList.contains('annot-canvas')) return;
        e.preventDefault();
        this._handleRegionSelect(e, pageId, state, rect, nx, ny);
        return;
      }

      if (this.tool === 'eraser' || ((this.tool === 'draw' || this.tool === 'highlight') && isHardwareEraser)) {
        e.preventDefault();
        if (isHardwareEraser) overlay.dataset.hwEraser = '1';
        this._handleErase(e, pageId, state, rect, nx, ny);
        return;
      }

      if (this.tool === 'text') {
        e.preventDefault();
        this._createInlineTextAt(pageId, overlay, nx, ny);
        return;
      }
      if (this.tool === 'note') {
        e.preventDefault();
        this._createNoteAt(pageId, overlay, nx, ny);
        return;
      }
      if (this.tool === 'stamp') {
        e.preventDefault();
        this.store.addAnnotation(pageId, {
          type: 'stamp',
          x: Math.max(0, Math.min(0.75, nx - 0.11)),
          y: Math.max(0, Math.min(0.92, ny - 0.032)),
          w: 0.22,
          h: 0.064,
          text: this.pendingStamp.text,
          color: this.pendingStamp.color,
        });
        this.renderPage(pageId);
        this.setTool('select');
        return;
      }
      if (this.tool === 'math-place' && this.pendingMath) {
        e.preventDefault();
        const { vw, vh } = this._getPageDims(pageId);
        // Scale (w, h) uniformly so wide/tall equations never distort aspect ratio in PDF export
        let w = Math.max(0.04, (this.pendingMath.widthPt || 140) / vw);
        let h = Math.max(0.02, (this.pendingMath.heightPt || 44) / vh);
        const fit = Math.min(1, 0.86 / w, 0.65 / h);
        w *= fit;
        h *= fit;
        const ann = this.store.addAnnotation(pageId, {
          type: 'math',
          x: Math.max(0, Math.min(1 - w, nx - w * 0.5)),
          y: Math.max(0, Math.min(1 - h, ny - h * 0.5)),
          w,
          h,
          latex: this.pendingMath.latex,
          color: this.pendingMath.color || '#111827',
          fontSize: this.pendingMath.fontSize || 20,
          transparentBg: this.pendingMath.transparentBg !== false,
          bgColor: this.pendingMath.bgColor || '#ffffff',
          dataUrl: this.pendingMath.dataUrl,
        });
        this.pendingMath = null;
        this.selectIds(pageId, [ann.id]);
        this.setTool('select');
        return;
      }

      if (this.tool === 'ocr-region') {
        e.preventDefault();
        this._handleOcrRegionSelect(e, pageId, state, rect, nx, ny);
        return;
      }

      if (this.tool === 'image' && this.pendingImage) {
        e.preventDefault();
        const w = this.pendingImage.isSignature ? 0.24 : 0.30;
        const h = w * this.pendingImage.aspectRatio;
        const ann = this.store.addAnnotation(pageId, {
          type: this.pendingImage.isSignature ? 'signature' : 'image',
          x: Math.max(0, Math.min(1 - w, nx - w * 0.5)),
          y: Math.max(0, Math.min(1 - h, ny - h * 0.5)),
          w,
          h,
          dataUrl: this.pendingImage.dataUrl,
        });
        this.pendingImage = null;
        this.selectIds(pageId, [ann.id]);
        this.setTool('select');
        return;
      }

      if (this.tool === 'draw') {
        e.preventDefault();
        this._handleFreehand(e, pageId, state, rect, nx, ny, { isHighlighter: false });
        return;
      }

      if (this.tool === 'highlight') {
        e.preventDefault();
        this._handleFreehand(e, pageId, state, rect, nx, ny, { isHighlighter: true });
        return;
      }

      if (['underline', 'strikeout', 'rect', 'ellipse', 'line', 'arrow', 'redact'].includes(this.tool)) {
        e.preventDefault();
        this._handleDragBox(e, pageId, state, rect, nx, ny, this.tool);
      }
    });
  }

  _handleRegionSelect(startEvent, pageId, state, rect, startX, startY) {
    const overlay = state.overlay;
    overlay.setPointerCapture(startEvent.pointerId);
    const marquee = document.createElement('div');
    marquee.className = 'region-select-marquee';
    overlay.appendChild(marquee);

    let endX = startX;
    let endY = startY;

    const update = () => {
      marquee.style.left = `${Math.min(startX, endX) * 100}%`;
      marquee.style.top = `${Math.min(startY, endY) * 100}%`;
      marquee.style.width = `${Math.abs(endX - startX) * 100}%`;
      marquee.style.height = `${Math.abs(endY - startY) * 100}%`;
    };
    update();

    const onMove = (ev) => {
      endX = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      endY = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
      update();
    };

    const finish = () => {
      overlay.removeEventListener('pointermove', onMove);
      overlay.removeEventListener('pointerup', finish);
      overlay.removeEventListener('pointercancel', finish);
      try { overlay.releasePointerCapture(startEvent.pointerId); } catch {}
      marquee.remove();

      const { vw, vh } = this._getPageDims(pageId);
      const x = Math.min(startX, endX);
      const y = Math.min(startY, endY);
      const w = Math.abs(endX - startX);
      const h = Math.abs(endY - startY);
      const anns = this.store.getAnnotations(pageId);

      if (w < 0.005 && h < 0.005) {
        const grid = this._ensureGrid(pageId, state, anns);
        const padX = 12 / vw;
        const padY = 12 / vh;
        const candidates = grid.queryRect(x - padX, y - padY, x + padX, y + padY);
        const hit = hitTestVectorAnnotationAt(anns, x, y, vw, vh, candidates);
        if (hit) {
          this.selectIds(pageId, [hit.id]);
        } else {
          const hits = findAnnotationsInRect(anns, { x: x - padX, y: y - padY, w: padX * 2, h: padY * 2 }, vw, vh);
          this.selectIds(pageId, hits.length ? [hits[hits.length - 1]] : []);
        }
      } else {
        const hits = findAnnotationsInRect(anns, { x, y, w, h }, vw, vh);
        this.selectIds(pageId, hits);
      }
    };

    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('pointerup', finish);
    overlay.addEventListener('pointercancel', finish);
  }

  _handleOcrRegionSelect(startEvent, pageId, state, rect, startX, startY) {
    const overlay = state.overlay;
    overlay.setPointerCapture(startEvent.pointerId);
    const marquee = document.createElement('div');
    marquee.className = 'region-select-marquee ocr-region-marquee';
    overlay.appendChild(marquee);

    let endX = startX;
    let endY = startY;
    const update = () => {
      marquee.style.left = `${Math.min(startX, endX) * 100}%`;
      marquee.style.top = `${Math.min(startY, endY) * 100}%`;
      marquee.style.width = `${Math.abs(endX - startX) * 100}%`;
      marquee.style.height = `${Math.abs(endY - startY) * 100}%`;
    };
    update();

    const onMove = (ev) => {
      endX = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      endY = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
      update();
    };

    const finish = () => {
      overlay.removeEventListener('pointermove', onMove);
      overlay.removeEventListener('pointerup', finish);
      overlay.removeEventListener('pointercancel', finish);
      try { overlay.releasePointerCapture(startEvent.pointerId); } catch {}
      marquee.remove();

      const x = Math.min(startX, endX);
      const y = Math.min(startY, endY);
      const w = Math.abs(endX - startX);
      const h = Math.abs(endY - startY);
      if (w >= 0.015 && h >= 0.012) {
        this.onOcrRegion(pageId, { x, y, w, h });
      }
    };

    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('pointerup', finish);
    overlay.addEventListener('pointercancel', finish);
  }

  _acquireActiveCanvas(overlay, vw, vh, { isHighlighter, opacity }) {
    if (!this._activeCanvas) {
      this._activeCanvas = document.createElement('canvas');
      this._activeCanvas.dir = 'ltr';
      this._activeCtx = this._activeCanvas.getContext('2d', { alpha: true });
    }
    const { pxW, pxH } = this._computeCanvasBacking(vw, vh);
    const canvas = this._activeCanvas;
    const ctx = this._activeCtx;
    canvas.className = isHighlighter
      ? 'annot-canvas annot-active-canvas annot-hl-active'
      : 'annot-canvas annot-active-canvas';
    const effOp = isHighlighter && this.lowEndMode ? Math.min(0.42, opacity) : opacity;
    canvas.style.opacity = isHighlighter ? String(effOp) : '1';
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    } else {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, pxW, pxH);
    }
    ctx.setTransform(pxW / vw, 0, 0, pxH / vh, 0, 0);
    overlay.appendChild(canvas);
    return { canvas, ctx, pxW, pxH };
  }

  _releaseActiveCanvas() {
    if (!this._activeCanvas) return;
    if (this._activeCtx) {
      this._activeCtx.setTransform(1, 0, 0, 1, 0, 0);
      this._activeCtx.clearRect(0, 0, this._activeCanvas.width, this._activeCanvas.height);
    }
    this._activeCanvas.remove();
  }

  // O(1) incremental rAF-batched live Canvas2D stroke capture -> O(1) append-paint on pointerup
  _handleFreehand(startEvent, pageId, state, rect, startX, startY, { isHighlighter = false } = {}) {
    const overlay = state.overlay;
    state.active = true;
    overlay.setPointerCapture(startEvent.pointerId);
    const { vw, vh } = this._getPageDims(pageId);
    const sw = isHighlighter
      ? Math.max(4, Number(this.highlightWidth) || 16)
      : Math.max(0.4, Number(this.strokeWidth) || 2.5);
    const col = isHighlighter ? this.highlightColor : this.color;
    const op = isHighlighter ? this.highlightOpacity : 1;
    const useSmooth = isHighlighter ? true : this.stabilizerEnabled;
    const usePressure = !isHighlighter && this.pressureEnabled;
    const sens = this.pressureSensitivity;

    const readPressure = (ev) => {
      if (!usePressure || !ev || typeof ev.pressure !== 'number' || ev.pressure <= 0) return null;
      if (ev.pointerType === 'pen') return ev.pressure;
      if (Math.abs(ev.pressure - 0.5) > 0.015 && ev.pressure < 0.999) return ev.pressure;
      return null;
    };

    const stabilizer = new StrokeStabilizer({
      enabled: isHighlighter ? true : this.stabilizerEnabled,
      strength: isHighlighter ? 'low' : this.stabilizerStrength,
      vw,
      vh,
      strokeWidth: sw,
      pressureEnabled: usePressure,
      pressureSensitivity: sens,
    });
    const startP = readPressure(startEvent);
    stabilizer.start({ x: startX, y: startY }, startP, startEvent.pointerType === 'pen');

    const { ctx, pxW, pxH } = this._acquireActiveCanvas(overlay, vw, vh, { isHighlighter, opacity: op });
    // Draw live stroke at globalAlpha = 1; for highlighters CSS canvas opacity prevents joint double-darkening!
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = col;
    ctx.fillStyle = col;
    ctx.lineWidth = sw;
    ctx.globalAlpha = 1;

    const startR = usePressure && startP !== null
      ? Math.max(0.55, computePressureWidth(sw, stabilizer._fp, sens) * 0.5)
      : Math.max(0.75, sw * 0.5);

    // Immediate tap dot feedback
    ctx.beginPath();
    ctx.arc(startX * vw, startY * vh, startR, 0, Math.PI * 2);
    ctx.fill();

    let drawnCount = 1;
    let prevMidX = startX * vw;
    let prevMidY = startY * vh;
    let prevMidR = startR;
    let clearedDot = false;
    let drawRaf = null;
    let lastClientX = startX;
    let lastClientY = startY;
    let shiftLocked = Boolean(startEvent.shiftKey && isHighlighter);
    const horizontalMode = Boolean(isHighlighter && (this.highlightHorizontal || startEvent.shiftKey));
    const livePressureMode = usePressure && (startEvent.pointerType === 'pen' || startP !== null);

    const flushPreview = () => {
      drawRaf = null;
      if (horizontalMode) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, pxW, pxH);
        ctx.restore();
        const dxPt = Math.abs(lastClientX - startX) * vw;
        if (dxPt < Math.max(2.0, sw * 0.35)) {
          ctx.beginPath();
          ctx.arc(startX * vw, startY * vh, startR, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.moveTo(startX * vw, startY * vh);
          ctx.lineTo(lastClientX * vw, startY * vh);
          ctx.stroke();
        }
        return;
      }
      const pts = stabilizer.points;
      const len = pts.length;
      if (len <= drawnCount) return;

      if (!clearedDot) {
        clearedDot = true;
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, pxW, pxH);
        ctx.restore();
      }

      if (livePressureMode || (usePressure && stabilizer._hasVariablePressure())) {
        if (!useSmooth) {
          for (let i = drawnCount; i < len; i++) {
            const a = pts[i - 1];
            const b = pts[i];
            const ra = computePressureWidth(sw, a.p, sens) * 0.5;
            const rb = computePressureWidth(sw, b.p, sens) * 0.5;
            drawCapsuleCanvas2D(ctx, a.x * vw, a.y * vh, ra, b.x * vw, b.y * vh, rb);
          }
        } else {
          for (let i = drawnCount; i < len; i++) {
            const ctrl = pts[i - 1];
            const nxt = pts[i];
            const cx = ctrl.x * vw;
            const cy = ctrl.y * vh;
            const nx = nxt.x * vw;
            const ny = nxt.y * vh;
            const mx = (cx + nx) * 0.5;
            const my = (cy + ny) * 0.5;
            const ctrlR = computePressureWidth(sw, ctrl.p, sens) * 0.5;
            const nxtR = computePressureWidth(sw, nxt.p, sens) * 0.5;
            const midR = (ctrlR + nxtR) * 0.5;

            const approxLen = Math.hypot(cx - prevMidX, cy - prevMidY) + Math.hypot(mx - cx, my - cy);
            const steps = Math.max(1, Math.min(8, Math.ceil(approxLen / (this.lowEndMode ? 5 : 3))));
            let sx = prevMidX;
            let sy = prevMidY;
            let sr = prevMidR;
            for (let s = 1; s <= steps; s++) {
              const t = s / steps;
              const mt = 1 - t;
              const qx = mt * mt * prevMidX + 2 * mt * t * cx + t * t * mx;
              const qy = mt * mt * prevMidY + 2 * mt * t * cy + t * t * my;
              const qr = mt * mt * prevMidR + 2 * mt * t * ctrlR + t * t * midR;
              drawCapsuleCanvas2D(ctx, sx, sy, sr, qx, qy, qr);
              sx = qx;
              sy = qy;
              sr = qr;
            }
            prevMidX = mx;
            prevMidY = my;
            prevMidR = midR;
          }
        }
        drawnCount = len;
        return;
      }

      ctx.beginPath();
      if (!useSmooth) {
        ctx.moveTo(pts[drawnCount - 1].x * vw, pts[drawnCount - 1].y * vh);
        for (let i = drawnCount; i < len; i++) {
          ctx.lineTo(pts[i].x * vw, pts[i].y * vh);
        }
      } else {
        ctx.moveTo(prevMidX, prevMidY);
        for (let i = drawnCount; i < len; i++) {
          const cx = pts[i - 1].x * vw;
          const cy = pts[i - 1].y * vh;
          const nx = pts[i].x * vw;
          const ny = pts[i].y * vh;
          const mx = (cx + nx) * 0.5;
          const my = (cy + ny) * 0.5;
          ctx.quadraticCurveTo(cx, cy, mx, my);
          prevMidX = mx;
          prevMidY = my;
        }
      }
      ctx.stroke();
      drawnCount = len;
    };

    const sampleEvent = (ev) => {
      const px = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      const pyRaw = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
      if (horizontalMode) {
        lastClientX = px;
        lastClientY = startY;
        return true;
      }
      if (isHighlighter && ev.shiftKey) shiftLocked = true;
      const py = shiftLocked ? startY : pyRaw;
      lastClientX = px;
      lastClientY = py;
      return stabilizer.push({ x: px, y: py }, readPressure(ev), ev.pointerType === 'pen');
    };

    const onMove = (ev) => {
      const events = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : null;
      let dirty = false;
      if (events && events.length) {
        for (let i = 0; i < events.length; i++) {
          if (sampleEvent(events[i])) dirty = true;
        }
      } else if (sampleEvent(ev)) {
        dirty = true;
      }
      if (dirty && !drawRaf) {
        drawRaf = requestAnimationFrame(flushPreview);
      }
    };

    const finish = (ev) => {
      overlay.removeEventListener('pointermove', onMove);
      overlay.removeEventListener('pointerup', finish);
      overlay.removeEventListener('pointercancel', finish);
      try { overlay.releasePointerCapture(startEvent.pointerId); } catch {}
      if (drawRaf) {
        cancelAnimationFrame(drawRaf);
        drawRaf = null;
      }
      this._releaseActiveCanvas();

      if (ev && typeof ev.clientX === 'number') {
        const px = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
        const pyRaw = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
        lastClientX = px;
        lastClientY = horizontalMode || shiftLocked ? startY : pyRaw;
      }

      const result = horizontalMode
        ? buildHorizontalHighlightStroke(startX, startY, lastClientX, vw, vh, sw)
        : stabilizer.finish({ x: lastClientX, y: lastClientY }, readPressure(ev), ev?.pointerType === 'pen');
      if (result.points.length >= 1) {
        const annData = {
          type: 'draw',
          isHighlighter,
          color: col,
          opacity: op,
          strokeWidth: sw,
          points: result.points,
          isDot: result.isDot,
          smoothed: result.smoothed,
        };
        if (result.variableWidth) {
          annData.variableWidth = true;
          annData.pressureSensitivity = result.pressureSensitivity;
        }
        const added = this.store.addAnnotation(pageId, annData);
        if (added) {
          if (!state.gridDirty) state.grid.insert(added, vw, vh);
          this._appendPaintVectorAnnotation(pageId, state, added);
        }
      }
    };

    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('pointerup', finish);
    overlay.addEventListener('pointercancel', finish);
  }

  // rAF-batched spatial-indexed Eraser with clipped dirty-rect repaints & single Undo transaction
  _handleErase(startEvent, pageId, state, rect, startX, startY) {
    const overlay = state.overlay;
    state.active = true;
    overlay.setPointerCapture(startEvent.pointerId);
    const { vw, vh } = this._getPageDims(pageId);
    let prevPt = { x: startX, y: startY };
    const pendingPts = [{ x: startX, y: startY }];
    let eraseRaf = null;
    let txOpen = false;

    const flushErase = () => {
      eraseRaf = null;
      if (!pendingPts.length) return;
      const pts = pendingPts.splice(0, pendingPts.length);
      let current = this.store.getAnnotations(pageId);
      if (!current.length) {
        prevPt = pts[pts.length - 1];
        return;
      }

      // Compute normalized sweep bbox for 1 spatial grid query per frame
      let minX = prevPt.x;
      let maxX = prevPt.x;
      let minY = prevPt.y;
      let maxY = prevPt.y;
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }

      const grid = this._ensureGrid(pageId, state, current);
      const padX = (this.eraserRadius + 36) / vw;
      const padY = (this.eraserRadius + 36) / vh;
      const candidates = grid.queryRect(minX - padX, minY - padY, maxX + padX, maxY + padY);
      if (!candidates.size) {
        prevPt = pts[pts.length - 1];
        return;
      }

      let anyChanged = false;
      let anyVectorDirty = false;
      let anyHlDirty = false;
      let anyDomDirty = false;
      let dMinX = Infinity;
      let dMinY = Infinity;
      let dMaxX = -Infinity;
      let dMaxY = -Infinity;

      for (let i = 0; i < pts.length; i++) {
        const nextPt = pts[i];
        const res = eraseStrokes(current, prevPt, nextPt, this.eraserRadius, this.eraserMode, vw, vh, candidates);
        prevPt = nextPt;
        if (res.changed) {
          anyChanged = true;
          if (res.vectorDirty) anyVectorDirty = true;
          if (res.hlDirty) anyHlDirty = true;
          if (res.domDirty) anyDomDirty = true;
          if (res.dirtyBoundsPt) {
            if (res.dirtyBoundsPt.minX < dMinX) dMinX = res.dirtyBoundsPt.minX;
            if (res.dirtyBoundsPt.minY < dMinY) dMinY = res.dirtyBoundsPt.minY;
            if (res.dirtyBoundsPt.maxX > dMaxX) dMaxX = res.dirtyBoundsPt.maxX;
            if (res.dirtyBoundsPt.maxY > dMaxY) dMaxY = res.dirtyBoundsPt.maxY;
          }
          current = res.annotations;
          if (Array.isArray(res.addedIds) && res.addedIds.length) {
            for (let k = 0; k < res.addedIds.length; k++) candidates.add(res.addedIds[k]);
          }
        }
      }

      if (!anyChanged) return;

      if (!txOpen) {
        this.store.beginPageTransaction(pageId);
        txOpen = true;
      }
      // Silent during continuous drag — 1 single commit happens on pointerup/pointercancel
      this.store.replacePageAnnotations(pageId, current, false, true);
      state.gridDirty = true;

      let selChanged = false;
      if (this.selection && this.selection.pageId === pageId) {
        const alive = new Set(current.map((a) => a.id));
        for (const id of [...this.selection.ids]) {
          if (!alive.has(id)) {
            this.selection.ids.delete(id);
            selChanged = true;
          }
        }
        if (!this.selection.ids.size) {
          this.selection = null;
          this.onSelectChange(null);
          selChanged = true;
        }
      }

      if (anyVectorDirty || anyHlDirty) {
        const dirtyBounds = dMinX < dMaxX && dMinY < dMaxY
          ? { minX: dMinX, minY: dMinY, maxX: dMaxX, maxY: dMaxY }
          : null;
        this._repaintVectorDirtyRect(pageId, state, current, dirtyBounds, {
          vectorDirty: anyVectorDirty,
          hlDirty: anyHlDirty,
        });
      }
      if (anyDomDirty || selChanged) {
        this._renderDomLayer(pageId, state, current);
      }
    };

    if (!this._useHwEraserCursor) this._moveFallbackEraserCursor(startEvent);
    flushErase();

    const onMove = (ev) => {
      if (!this._useHwEraserCursor) this._moveFallbackEraserCursor(ev);
      const events = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : null;
      const list = events && events.length ? events : [ev];
      for (let i = 0; i < list.length; i++) {
        const cev = list[i];
        pendingPts.push({
          x: Math.max(0, Math.min(1, (cev.clientX - rect.left) / rect.width)),
          y: Math.max(0, Math.min(1, (cev.clientY - rect.top) / rect.height)),
        });
      }
      if (!eraseRaf) {
        eraseRaf = requestAnimationFrame(flushErase);
      }
    };

    const finish = () => {
      overlay.removeEventListener('pointermove', onMove);
      overlay.removeEventListener('pointerup', finish);
      overlay.removeEventListener('pointercancel', finish);
      try { overlay.releasePointerCapture(startEvent.pointerId); } catch {}
      if (eraseRaf) {
        cancelAnimationFrame(eraseRaf);
        eraseRaf = null;
      }
      flushErase();
      if (txOpen) {
        this.store.commitPageTransaction(pageId);
      }
      if (overlay.dataset.hwEraser) delete overlay.dataset.hwEraser;
      if (this.tool !== 'eraser') {
        this._hideEraserCursor();
      }
    };

    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('pointerup', finish);
    overlay.addEventListener('pointercancel', finish);
  }

  // Live true-shape SVG preview (renders real <ellipse>, <line>, <arrow>, <rect>, etc. while dragging!)
  _handleDragBox(startEvent, pageId, state, rect, startX, startY, tool) {
    const overlay = state.overlay;
    state.active = true;
    overlay.setPointerCapture(startEvent.pointerId);
    const { vw, vh } = this._getPageDims(pageId);
    const sw = Math.max(1, Number(this.strokeWidth) || 2.2);

    const previewSvg = svgEl('svg', {
      class: 'annot-svg preview shape-preview-svg',
      viewBox: `0 0 ${vw} ${vh}`,
      preserveAspectRatio: 'none',
    });

    let shapeEl;
    let arrowHeadEl = null;
    if (tool === 'ellipse') {
      shapeEl = svgEl('ellipse', {
        cx: startX * vw,
        cy: startY * vh,
        rx: 0,
        ry: 0,
        fill: 'none',
        stroke: this.color,
        'stroke-width': sw,
      });
      previewSvg.appendChild(shapeEl);
    } else if (tool === 'line' || tool === 'arrow') {
      shapeEl = svgEl('line', {
        x1: startX * vw,
        y1: startY * vh,
        x2: startX * vw,
        y2: startY * vh,
        stroke: this.color,
        'stroke-width': sw,
        'stroke-linecap': 'round',
      });
      previewSvg.appendChild(shapeEl);
      if (tool === 'arrow') {
        arrowHeadEl = svgEl('polyline', {
          points: '',
          fill: 'none',
          stroke: this.color,
          'stroke-width': sw,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        });
        previewSvg.appendChild(arrowHeadEl);
      }
    } else if (tool === 'underline' || tool === 'strikeout') {
      shapeEl = svgEl('line', {
        x1: startX * vw,
        y1: startY * vh,
        x2: startX * vw,
        y2: startY * vh,
        stroke: this.color,
        'stroke-width': Math.max(1.6, sw),
        'stroke-linecap': 'round',
      });
      previewSvg.appendChild(shapeEl);
    } else {
      const isHighlight = tool === 'highlight';
      const isRedact = tool === 'redact';
      shapeEl = svgEl('rect', {
        x: startX * vw,
        y: startY * vh,
        width: 0,
        height: 0,
        fill: isRedact ? '#000000' : isHighlight ? this.color : 'none',
        'fill-opacity': isRedact ? 0.85 : isHighlight ? 0.35 : 0,
        stroke: isRedact || isHighlight ? 'none' : this.color,
        'stroke-width': sw,
      });
      previewSvg.appendChild(shapeEl);
    }
    overlay.appendChild(previewSvg);

    let endX = startX;
    let endY = startY;

    const update = (shiftHeld = false) => {
      let ex = endX;
      let ey = endY;

      // Holding Shift constrains ellipse -> perfect circle, rect -> perfect square in isotropic PDF points
      if (shiftHeld && (tool === 'ellipse' || tool === 'rect')) {
        const dxPt = (ex - startX) * vw;
        const dyPt = (ey - startY) * vh;
        const side = Math.max(Math.abs(dxPt), Math.abs(dyPt));
        ex = Math.max(0, Math.min(1, startX + (Math.sign(dxPt) || 1) * (side / vw)));
        ey = Math.max(0, Math.min(1, startY + (Math.sign(dyPt) || 1) * (side / vh)));
      }

      const x = Math.min(startX, ex);
      const y = Math.min(startY, ey);
      const w = Math.abs(ex - startX);
      const h = Math.abs(ey - startY);

      if (tool === 'ellipse') {
        shapeEl.setAttribute('cx', ((x + w * 0.5) * vw).toFixed(2));
        shapeEl.setAttribute('cy', ((y + h * 0.5) * vh).toFixed(2));
        shapeEl.setAttribute('rx', (w * vw * 0.5).toFixed(2));
        shapeEl.setAttribute('ry', (h * vh * 0.5).toFixed(2));
      } else if (tool === 'line' || tool === 'arrow') {
        const x1 = startX * vw;
        const y1 = startY * vh;
        const x2 = ex * vw;
        const y2 = ey * vh;
        shapeEl.setAttribute('x2', x2.toFixed(2));
        shapeEl.setAttribute('y2', y2.toFixed(2));
        if (arrowHeadEl) {
          const ang = Math.atan2(y2 - y1, x2 - x1);
          const len = Math.max(8, sw * 4);
          arrowHeadEl.setAttribute(
            'points',
            `${(x2 - len * Math.cos(ang - 0.52)).toFixed(2)},${(y2 - len * Math.sin(ang - 0.52)).toFixed(2)} ${x2.toFixed(2)},${y2.toFixed(2)} ${(x2 - len * Math.cos(ang + 0.52)).toFixed(2)},${(y2 - len * Math.sin(ang + 0.52)).toFixed(2)}`
          );
        }
      } else if (tool === 'underline' || tool === 'strikeout') {
        const ly = (tool === 'underline' ? y + h : y + h * 0.5) * vh;
        shapeEl.setAttribute('x1', (x * vw).toFixed(2));
        shapeEl.setAttribute('y1', ly.toFixed(2));
        shapeEl.setAttribute('x2', ((x + w) * vw).toFixed(2));
        shapeEl.setAttribute('y2', ly.toFixed(2));
      } else {
        shapeEl.setAttribute('x', (x * vw).toFixed(2));
        shapeEl.setAttribute('y', (y * vh).toFixed(2));
        shapeEl.setAttribute('width', (w * vw).toFixed(2));
        shapeEl.setAttribute('height', (h * vh).toFixed(2));
      }
      return { x, y, w, h, ex, ey };
    };

    let lastGeom = update(false);

    const onMove = (ev) => {
      endX = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      endY = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
      lastGeom = update(ev.shiftKey);
    };

    const onUp = () => {
      overlay.removeEventListener('pointermove', onMove);
      overlay.removeEventListener('pointerup', onUp);
      overlay.removeEventListener('pointercancel', onUp);
      try { overlay.releasePointerCapture(startEvent.pointerId); } catch {}
      previewSvg.remove();
      const { x, y, w, h, ex, ey } = lastGeom;
      if (w < 0.008 && h < 0.008) return;

      let added = null;
      if (tool === 'highlight' || tool === 'underline' || tool === 'strikeout') {
        added = this.store.addAnnotation(pageId, {
          type: tool,
          color: this.color,
          opacity: tool === 'highlight' ? 0.35 : 1,
          rects: [{ x, y, w, h }],
        });
      } else if (tool === 'redact') {
        added = this.store.addAnnotation(pageId, { type: 'redact', x, y, w, h, color: '#000000' });
      } else {
        added = this.store.addAnnotation(pageId, {
          type: 'shape',
          shape: tool,
          x,
          y,
          w,
          h,
          x1: startX,
          y1: startY,
          x2: ex,
          y2: ey,
          color: this.color,
          strokeWidth: sw,
        });
      }
      if (added) {
        if (!state.gridDirty) state.grid.insert(added, vw, vh);
        if (isCanvasVectorAnnotation(added)) {
          this._appendPaintVectorAnnotation(pageId, state, added);
        } else {
          this._renderDomLayer(pageId, state);
        }
      }
    };

    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('pointerup', onUp);
    overlay.addEventListener('pointercancel', onUp);
  }

  hasActiveEditorWithDraft() {
    const ed = this._activeInlineEditor;
    if (!ed || !ed.ta || !ed.ta.isConnected) return false;
    return ed.ta.value.trim() !== ed.initialText.trim();
  }

  commitActiveEditor() {
    const ed = this._activeInlineEditor;
    if (ed && typeof ed.commit === 'function') {
      ed.commit();
    }
  }

  discardActiveEditor() {
    const ed = this._activeInlineEditor;
    this._activeInlineEditor = null;
    if (ed && typeof ed.discard === 'function') {
      ed.discard();
    }
  }

  _createInlineTextAt(pageId, overlay, nx, ny) {
    const labels = this.getLabels();
    const ta = document.createElement('textarea');
    ta.className = 'annot-inline-editor';
    ta.placeholder = labels.textPlaceholder || 'Type text...';
    ta.style.left = `${nx * 100}%`;
    ta.style.top = `${ny * 100}%`;
    ta.style.fontSize = `${this.fontSize}px`;
    ta.style.color = this.color === '#f59e0b' ? '#141720' : this.color;
    ta.dir = 'auto';
    overlay.appendChild(ta);
    ta.focus();

    let committed = false;
    const discard = () => {
      committed = true;
      if (this._activeInlineEditor?.ta === ta) this._activeInlineEditor = null;
      ta.removeEventListener('blur', commit);
      ta.remove();
    };
    const commit = () => {
      if (committed) return;
      committed = true;
      if (this._activeInlineEditor?.ta === ta) this._activeInlineEditor = null;
      const val = ta.value.trim();
      ta.remove();
      if (val) {
        const ann = this.store.addAnnotation(pageId, {
          type: 'text',
          x: nx,
          y: ny,
          w: 0.45,
          h: 0.06,
          text: val,
          fontSize: this.fontSize,
          color: ta.style.color || '#141720',
          bold: this.bold,
          italic: this.italic,
          rtl: /[\u0600-\u06FF\u0590-\u05FF]/.test(val),
        });
        this.selectIds(pageId, [ann.id]);
        this.setTool('select');
      }
    };
    this._activeInlineEditor = { ta, initialText: '', commit, discard };

    ta.addEventListener('blur', commit);
    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        discard();
      } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault();
        commit();
      }
    });
  }

  _openInlineTextEditor(pageId, overlay, ann) {
    const ta = document.createElement('textarea');
    ta.className = 'annot-inline-editor';
    ta.value = ann.text || '';
    ta.style.left = `${ann.x * 100}%`;
    ta.style.top = `${ann.y * 100}%`;
    ta.style.fontSize = `${ann.fontSize || 15}px`;
    ta.style.color = ann.color || '#141720';
    ta.dir = 'auto';
    overlay.appendChild(ta);
    ta.focus();
    ta.select();

    let done = false;
    const discard = () => {
      done = true;
      if (this._activeInlineEditor?.ta === ta) this._activeInlineEditor = null;
      ta.removeEventListener('blur', commit);
      ta.remove();
    };
    const commit = () => {
      if (done) return;
      done = true;
      if (this._activeInlineEditor?.ta === ta) this._activeInlineEditor = null;
      const val = ta.value.trim();
      ta.remove();
      if (!val) {
        this.store.deleteAnnotation(pageId, ann.id);
      } else {
        this.store.updateAnnotation(pageId, ann.id, {
          text: val,
          rtl: /[\u0600-\u06FF\u0590-\u05FF]/.test(val),
        });
      }
      this.renderPage(pageId);
    };
    this._activeInlineEditor = { ta, initialText: ann.text || '', commit, discard };
    ta.addEventListener('blur', commit);
    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        discard();
      }
    });
  }

  _createNoteAt(pageId, overlay, nx, ny) {
    const labels = this.getLabels();
    const ta = document.createElement('textarea');
    ta.className = 'annot-inline-editor note-editor';
    ta.placeholder = labels.notePlaceholder || 'Write a note...';
    ta.style.left = `${Math.min(72, nx * 100)}%`;
    ta.style.top = `${Math.min(82, ny * 100)}%`;
    ta.dir = 'auto';
    overlay.appendChild(ta);
    ta.focus();

    let done = false;
    const discard = () => {
      done = true;
      if (this._activeInlineEditor?.ta === ta) this._activeInlineEditor = null;
      ta.removeEventListener('blur', commit);
      ta.remove();
    };
    const commit = () => {
      if (done) return;
      done = true;
      if (this._activeInlineEditor?.ta === ta) this._activeInlineEditor = null;
      const val = ta.value.trim();
      ta.remove();
      if (val) {
        this.store.addAnnotation(pageId, {
          type: 'note',
          x: nx,
          y: ny,
          text: val,
          color: '#f59e0b',
        });
        this.renderPage(pageId);
        this.setTool('select');
      }
    };
    this._activeInlineEditor = { ta, initialText: '', commit, discard };
    ta.addEventListener('blur', commit);
    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        discard();
      } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault();
        commit();
      }
    });
  }

  // Lazy window listeners: attached ONLY while actively hand-panning (zero idle pointermove overhead!)
  _initHandPan() {
    this.scrollContainer.addEventListener('pointerdown', (e) => {
      if (this.tool !== 'hand' || e.button !== 0) return;
      this._handPan = {
        x: e.clientX,
        y: e.clientY,
        left: this.scrollContainer.scrollLeft,
        top: this.scrollContainer.scrollTop,
      };
      this.scrollContainer.classList.add('panning');

      const onMove = (ev) => {
        if (!this._handPan) return;
        this.scrollContainer.scrollLeft = this._handPan.left - (ev.clientX - this._handPan.x);
        this.scrollContainer.scrollTop = this._handPan.top - (ev.clientY - this._handPan.y);
      };
      const onEnd = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
        this._handPan = null;
        this.scrollContainer.classList.remove('panning');
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onEnd);
      window.addEventListener('pointercancel', onEnd);
    });
  }

  _initSelectionPopup() {
    const popup = document.createElement('div');
    popup.className = 'selection-popup hidden';
    const mkBtn = (key, label, type, color) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.markupKey = key;
      b.textContent = label;
      b.addEventListener('mousedown', (e) => {
        e.preventDefault();
        this._applyMarkupToSelection(type, color);
        popup.classList.add('hidden');
      });
      return b;
    };
    const sp = this.getLabels().selectionPopup || {};
    popup.append(
      mkBtn('highlight', sp.highlight || 'Highlight', 'highlight', '#f59e0b'),
      mkBtn('underline', sp.underline || 'Underline', 'underline', '#1473e6'),
      mkBtn('strikeout', sp.strikeout || 'Strike', 'strikeout', '#e11d48')
    );
    document.body.appendChild(popup);
    this._selectionPopup = popup;
    this.updateLabels();

    document.addEventListener('selectionchange', () => {
      if (this.tool !== 'select') {
        popup.classList.add('hidden');
        return;
      }
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        popup.classList.add('hidden');
        return;
      }
      const range = sel.getRangeAt(0);
      const anchorEl = range.commonAncestorContainer.nodeType === 1
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement;
      if (!anchorEl || !anchorEl.closest('.textLayer')) {
        popup.classList.add('hidden');
        return;
      }
      const r = range.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return;
      popup.style.left = `${Math.max(12, Math.min(window.innerWidth - 220, r.left + r.width * 0.5 - 100))}px`;
      popup.style.top = `${Math.max(12, Math.min(window.innerHeight - 50, r.top - 42))}px`;
      popup.classList.remove('hidden');
    });
  }

  updateLabels() {
    if (!this._selectionPopup) return;
    const sp = this.getLabels().selectionPopup || {};
    this._selectionPopup.querySelectorAll('button[data-markup-key]').forEach((btn) => {
      const k = btn.dataset.markupKey;
      if (sp[k]) btn.textContent = sp[k];
    });
  }

  _applyMarkupToSelection(type, color) {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const clientRects = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
    if (!clientRects.length) return;

    // Cache page slot rects once (zero O(R*P) repeated getBoundingClientRect calls)
    const slotRects = [...document.querySelectorAll('.pdf-page-slot')].map((el) => ({
      pageId: el.dataset.pageId,
      sr: el.getBoundingClientRect(),
    }));

    const byPage = new Map();
    for (const r of clientRects) {
      const midX = r.left + r.width * 0.5;
      const midY = r.top + r.height * 0.5;
      const match = slotRects.find(({ sr }) => midX >= sr.left && midX <= sr.right && midY >= sr.top && midY <= sr.bottom);
      if (!match) continue;
      const { pageId, sr } = match;
      const norm = {
        x: Math.max(0, (r.left - sr.left) / sr.width),
        y: Math.max(0, (r.top - sr.top) / sr.height),
        w: Math.min(1, r.width / sr.width),
        h: Math.min(1, r.height / sr.height),
      };
      if (!byPage.has(pageId)) byPage.set(pageId, []);
      byPage.get(pageId).push(norm);
    }

    for (const [pageId, rects] of byPage) {
      const added = this.store.addAnnotation(pageId, {
        type,
        color,
        opacity: type === 'highlight' ? 0.35 : 1,
        rects,
      });
      const st = this.pages.get(pageId);
      if (added && st) {
        const { vw, vh } = this._getPageDims(pageId);
        if (!st.gridDirty) st.grid.insert(added, vw, vh);
        this._appendPaintVectorAnnotation(pageId, st, added);
      } else {
        this.renderPage(pageId);
      }
    }
    sel.removeAllRanges();
  }
}
