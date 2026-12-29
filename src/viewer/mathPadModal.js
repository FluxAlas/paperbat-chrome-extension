// Handwritten Math-to-LaTeX Pad Modal for AlasPDF (suggested by DJ5).
// Uses the same zero-latency Dual-Canvas + O(1) incremental rAF stylus ink engine as
// `editorOverlay.js` (isotropic HiDPI, cached rect, coalesced events, palm rejection,
// stylus pressure modulation, true vector eraser + 0.00ms OS SVG cursor, and crisp
// vector rasterization for FormulaNet / Pix2Text MFR 1.5 / Texify / Local AI Bridge).

import {
  StrokeStabilizer,
  computePressureWidth,
  drawCapsuleCanvas2D,
  drawAnnotationToCanvas2D,
  eraseStrokes,
  computeGroupBounds,
} from './inkEngine.js';
import { buildEraserCursorDataUrl } from './editorOverlay.js';
import { MODEL_PACKS } from './ocr/modelStore.js';

const MATH_CHIPS = [
  { label: 'a/b', tex: '\\frac{a}{b}' },
  { label: '√x', tex: '\\sqrt{x}' },
  { label: 'xⁿ', tex: 'x^{n}' },
  { label: 'xᵢ', tex: 'x_{i}' },
  { label: '∫', tex: '\\int_{a}^{b} f(x)\\,dx' },
  { label: '∑', tex: '\\sum_{i=1}^{n} ' },
  { label: 'lim', tex: '\\lim_{x \\to 0} ' },
  { label: '±', tex: '\\pm ' },
  { label: '≤', tex: '\\leq ' },
  { label: '≥', tex: '\\geq ' },
  { label: '≠', tex: '\\neq ' },
  { label: '∞', tex: '\\infty' },
  { label: 'α', tex: '\\alpha' },
  { label: 'β', tex: '\\beta' },
  { label: 'θ', tex: '\\theta' },
  { label: 'π', tex: '\\pi' },
  { label: '[ ]', tex: '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}' },
];

const INK_COLORS = ['#111827', '#1473e6', '#e11d48', '#16a34a', '#7c3aed', '#b45309'];
const PAD_BASE_STROKE_PX = 3.2;
const PAD_ERASER_RADIUS_PX = 14;
const MAX_PAD_UNDO = 50;

let _mathRendererPromise = null;
function loadMathRenderer() {
  if (!_mathRendererPromise) {
    _mathRendererPromise = import('./mathRenderer.js');
  }
  return _mathRendererPromise;
}

function readStylusPressure(ev) {
  if (!ev || ev.pointerType !== 'pen') return null;
  if (typeof ev.pressure === 'number' && Number.isFinite(ev.pressure) && ev.pressure > 0) {
    return ev.pressure;
  }
  return 0.5;
}

function cloneStrokes(list) {
  return list.map((s) => ({
    ...s,
    points: Array.isArray(s.points) ? s.points.map((p) => ({ ...p })) : [],
  }));
}

export class MathPadModal {
  constructor({ ocrManager, getLabels, getInkSettings, onPlace, onUpdateExisting, onOpenModels, toast }) {
    this.ocrManager = ocrManager;
    this.getLabels = getLabels;
    this.getInkSettings = getInkSettings || (() => ({
      stabilizerEnabled: true,
      stabilizerStrength: 'very_low',
      pressureEnabled: true,
      pressureSensitivity: 45,
      lowEndMode: false,
    }));
    this.onPlace = onPlace;
    this.onUpdateExisting = onUpdateExisting;
    this.onOpenModels = onOpenModels;
    this.toast = toast || (() => {});
    this.modal = null;
    this._dlAbort = null;
    this._openSeq = 0;
    this._cleanupFns = [];
  }

  /**
   * Opens the Handwritten Math-to-LaTeX Pad.
   * When `editTarget` (`{ pageId, ann }`) is provided, edits an existing placed formula in-place!
   */
  async open({ editTarget = null, initialLatex = '' } = {}) {
    if (this.modal) this.close();
    const myOpenSeq = ++this._openSeq;
    await this.ocrManager.ready();
    if (myOpenSeq !== this._openSeq) return;

    const tr = this.getLabels();
    const mt = tr.mathPad;
    const ot = tr.ocr;
    const inkCfg = this.getInkSettings();

    const initLatex = editTarget?.ann?.latex || initialLatex || '';
    const initColor = editTarget?.ann?.color || '#111827';
    const initSize = Number(editTarget?.ann?.fontSize) || 22;
    const initTransparent = editTarget?.ann ? editTarget.ann.transparentBg !== false : true;

    const modal = document.createElement('div');
    modal.className = 'modal-backdrop';
    modal.id = 'math-pad-modal';
    modal.innerHTML = `
      <div class="modal-card math-pad-card">
        <div class="modal-header">
          <div class="math-header-title">
            <h3 id="mp-title"></h3>
            <span class="badge-pill" id="mp-engine-badge"></span>
            <button type="button" class="chip-sm" id="mp-switch-model"></button>
          </div>
          <button type="button" class="icon-close" data-act="close" aria-label="Close">×</button>
        </div>

        <div class="math-csp-banner hidden" id="mp-csp-banner">
          <div class="math-banner-copy">
            <strong id="mp-csp-title"></strong>
            <span id="mp-csp-sub"></span>
          </div>
          <div class="math-banner-actions">
            <button type="button" class="btn-primary" id="mp-btn-reload-ext"></button>
          </div>
        </div>

        <div class="math-model-banner hidden" id="mp-model-banner">
          <div class="math-banner-copy">
            <strong id="mp-banner-title"></strong>
            <span id="mp-banner-sub"></span>
          </div>
          <div class="math-banner-actions">
            <button type="button" class="btn-primary" id="mp-btn-download"></button>
            <button type="button" class="btn-ghost" id="mp-btn-models"></button>
          </div>
          <div class="progress-track hidden" id="mp-dl-progress-wrap">
            <div class="progress-fill" id="mp-dl-progress-fill" style="width:0%"></div>
          </div>
          <div class="progress-meta hidden" id="mp-dl-progress-text"></div>
        </div>

        <div class="math-workspace">
          <div class="math-draw-pane">
            <div class="math-pane-bar">
              <span class="math-pane-label" id="mp-lbl-pad"></span>
              <div class="math-pad-tools">
                <button type="button" class="chip-sm active" id="mp-pen-mode"></button>
                <button type="button" class="chip-sm" id="mp-erase-mode"></button>
                <button type="button" class="chip-sm" id="mp-undo-stroke"></button>
                <button type="button" class="chip-sm" id="mp-clear-pad"></button>
                <button type="button" class="chip-sm" id="mp-upload-img"></button>
                <input type="file" id="mp-file-input" accept="image/png,image/jpeg,image/webp" hidden />
              </div>
            </div>
            <div class="math-canvas-wrap" id="mp-canvas-wrap" data-pad-mode="pen">
              <canvas id="mp-canvas" class="math-pad-canvas"></canvas>
              <canvas id="mp-active-canvas" class="math-pad-active-canvas"></canvas>
              <div class="math-canvas-hint" id="mp-canvas-hint"></div>
            </div>
            <div class="math-recognize-row">
              <button type="button" class="btn-primary full" id="mp-btn-recognize"></button>
            </div>
          </div>

          <div class="math-output-pane">
            <div class="math-pane-bar">
              <span class="math-pane-label" id="mp-lbl-latex"></span>
              <button type="button" class="chip-sm" id="mp-btn-copy"></button>
            </div>
            <textarea id="mp-latex-input" class="math-latex-textarea" dir="ltr" spellcheck="false" rows="3"></textarea>
            <div class="math-chips-row" id="mp-chips-row"></div>

            <div class="math-pane-bar">
              <span class="math-pane-label" id="mp-lbl-preview"></span>
              <span class="math-preview-status" id="mp-preview-status"></span>
            </div>
            <div class="math-preview-stage transparent-checker" id="mp-preview-stage" dir="ltr">
              <div class="math-preview-inner" id="mp-preview-inner"></div>
            </div>

            <div class="math-style-row">
              <div class="math-style-group">
                <span class="subbar-label" id="mp-lbl-color"></span>
                <div class="swatch-row" id="mp-color-swatches"></div>
                <input type="color" id="mp-color-picker" class="mini-color" />
              </div>
              <div class="math-style-group">
                <span class="subbar-label" id="mp-lbl-size"></span>
                <input type="range" id="mp-size-slider" class="subbar-range" min="12" max="46" step="1" value="${initSize}" />
                <span class="range-val" id="mp-size-val">${initSize}pt</span>
              </div>
              <label class="math-bg-toggle" id="mp-bg-toggle-wrap">
                <input type="checkbox" id="mp-transparent-bg" ${initTransparent ? 'checked' : ''} />
                <span id="mp-lbl-transparent"></span>
              </label>
            </div>
          </div>
        </div>

        <div class="modal-footer">
          <button type="button" class="btn-ghost" data-act="close" id="mp-btn-cancel"></button>
          <button type="button" class="btn-primary" id="mp-btn-place"></button>
        </div>
      </div>
    `;

    // Populate bilingual text
    modal.querySelector('#mp-title').textContent = editTarget ? mt.editTitle : mt.title;
    modal.querySelector('#mp-switch-model').textContent = mt.switchModelBtn;
    modal.querySelector('#mp-csp-title').textContent = ot.cspReloadTitle;
    modal.querySelector('#mp-csp-sub').textContent = ot.cspReloadSub;
    modal.querySelector('#mp-btn-reload-ext').textContent = ot.cspReloadBtn;
    modal.querySelector('#mp-banner-title').textContent = mt.modelNotInstalledTitle;
    modal.querySelector('#mp-banner-sub').textContent = mt.modelNotInstalledSub;
    modal.querySelector('#mp-btn-download').textContent = mt.downloadBtn;
    modal.querySelector('#mp-btn-models').textContent = mt.manageModelsBtn;
    modal.querySelector('#mp-lbl-pad').textContent = mt.drawLabel;
    modal.querySelector('#mp-pen-mode').textContent = mt.pen;
    modal.querySelector('#mp-erase-mode').textContent = mt.eraser;
    modal.querySelector('#mp-undo-stroke').textContent = tr.tools.undo;
    modal.querySelector('#mp-clear-pad').textContent = tr.clear;
    modal.querySelector('#mp-upload-img').textContent = mt.uploadImage;
    modal.querySelector('#mp-canvas-hint').textContent = mt.canvasHint;
    modal.querySelector('#mp-btn-recognize').textContent = mt.recognizeBtn;
    modal.querySelector('#mp-lbl-latex').textContent = mt.latexLabel;
    modal.querySelector('#mp-btn-copy').textContent = mt.copyLatex;
    modal.querySelector('#mp-lbl-preview').textContent = mt.previewLabel;
    modal.querySelector('#mp-lbl-color').textContent = mt.inkColor;
    modal.querySelector('#mp-lbl-size').textContent = mt.fontSize;
    modal.querySelector('#mp-lbl-transparent').textContent = mt.transparentBg;
    modal.querySelector('#mp-btn-cancel').textContent = tr.cancel;
    modal.querySelector('#mp-btn-place').textContent = editTarget ? mt.updateOnPdf : mt.placeOnPdf;

    // Color swatches
    let inkColor = initColor;
    let fontSizePt = initSize;
    let transparentBg = initTransparent;
    const swatchRow = modal.querySelector('#mp-color-swatches');
    const colorPicker = modal.querySelector('#mp-color-picker');
    colorPicker.value = initColor;
    for (const col of INK_COLORS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `ink-swatch${col.toLowerCase() === inkColor.toLowerCase() ? ' active' : ''}`;
      b.style.background = col;
      b.dataset.col = col;
      b.addEventListener('click', () => {
        inkColor = col;
        colorPicker.value = col;
        swatchRow.querySelectorAll('.ink-swatch').forEach((s) => s.classList.toggle('active', s === b));
        refreshPreview();
      });
      swatchRow.appendChild(b);
    }
    colorPicker.addEventListener('input', () => {
      inkColor = colorPicker.value;
      swatchRow.querySelectorAll('.ink-swatch').forEach((s) => s.classList.toggle('active', s.dataset.col.toLowerCase() === inkColor.toLowerCase()));
      refreshPreview();
    });

    // Symbol quick-insert chips
    const latexInput = modal.querySelector('#mp-latex-input');
    latexInput.value = initLatex;
    latexInput.placeholder = mt.latexPlaceholder;
    const chipsRow = modal.querySelector('#mp-chips-row');
    for (const chip of MATH_CHIPS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'math-chip';
      b.textContent = chip.label;
      b.title = chip.tex;
      b.addEventListener('click', () => {
        const start = latexInput.selectionStart ?? latexInput.value.length;
        const end = latexInput.selectionEnd ?? latexInput.value.length;
        const val = latexInput.value;
        latexInput.value = val.slice(0, start) + chip.tex + val.slice(end);
        const pos = start + chip.tex.length;
        latexInput.setSelectionRange(pos, pos);
        latexInput.focus();
        refreshPreview();
      });
      chipsRow.appendChild(b);
    }

    // Live SVG formula preview (pure vector MathJax, transparent checkerboard stage)
    const previewStage = modal.querySelector('#mp-preview-stage');
    const previewInner = modal.querySelector('#mp-preview-inner');
    const previewStatus = modal.querySelector('#mp-preview-status');
    const sizeSlider = modal.querySelector('#mp-size-slider');
    const sizeVal = modal.querySelector('#mp-size-val');
    const transparentCheck = modal.querySelector('#mp-transparent-bg');

    const updateBgStageStyle = () => {
      previewStage.classList.toggle('transparent-checker', transparentBg);
      previewStage.classList.toggle('solid-paper', !transparentBg);
      previewInner.classList.toggle('paper-pill', !transparentBg);
    };
    updateBgStageStyle();

    let previewTimer = null;
    let previewSeq = 0;
    const refreshPreview = () => {
      clearTimeout(previewTimer);
      const mySeq = ++previewSeq;
      previewTimer = setTimeout(async () => {
        const tex = latexInput.value.trim();
        if (!tex) {
          previewInner.textContent = '';
          previewStatus.textContent = '';
          return;
        }
        try {
          const mr = await loadMathRenderer();
          if (mySeq !== previewSeq) return;
          const res = mr.latexToSvgString(tex, { color: inkColor, displayMode: true });
          const parsed = new DOMParser().parseFromString(res.svg, 'image/svg+xml');
          const parseErr = parsed.querySelector('parsererror');
          const svgNode = parsed.documentElement;
          previewInner.textContent = '';
          if (parseErr || !svgNode || svgNode.tagName.toLowerCase() !== 'svg') {
            previewStatus.textContent = mt.previewError || 'Invalid formula SVG';
            previewStatus.classList.add('is-err');
            previewStatus.classList.remove('is-warn');
            return;
          }
          svgNode.style.fontSize = `${Math.round(fontSizePt * 0.95)}px`;
          previewInner.appendChild(document.importNode(svgNode, true));
          if (res.hasError) {
            previewStatus.textContent = mt.latexSyntaxWarn || 'LaTeX syntax warning';
            previewStatus.classList.add('is-warn');
            previewStatus.classList.remove('is-err');
          } else {
            previewStatus.textContent = transparentBg ? mt.bgTransparentTag : mt.bgSolidTag;
            previewStatus.classList.remove('is-warn', 'is-err');
          }
        } catch (err) {
          if (mySeq === previewSeq) {
            previewStatus.textContent = err?.message || 'LaTeX syntax error';
          }
        }
      }, 90);
    };
    this._cleanupFns.push(() => clearTimeout(previewTimer));

    latexInput.addEventListener('input', refreshPreview);
    sizeSlider.addEventListener('input', () => {
      fontSizePt = Number(sizeSlider.value) || 22;
      sizeVal.textContent = `${fontSizePt}pt`;
      refreshPreview();
    });
    transparentCheck.addEventListener('change', () => {
      transparentBg = transparentCheck.checked;
      updateBgStageStyle();
      refreshPreview();
    });
    if (initLatex) refreshPreview();

    // Mount modal BEFORE sizing canvases so CSS geometry is exact and isotropic!
    document.body.appendChild(modal);
    this.modal = modal;

    // ==================== ZERO-LATENCY DUAL-CANVAS STYLUS INK ENGINE ====================
    const wrap = modal.querySelector('#mp-canvas-wrap');
    const bgCanvas = modal.querySelector('#mp-canvas');
    const activeCanvas = modal.querySelector('#mp-active-canvas');
    const bgCtx = bgCanvas.getContext('2d', { alpha: false });
    const activeCtx = activeCanvas.getContext('2d', { alpha: true });
    const hintEl = modal.querySelector('#mp-canvas-hint');

    let cssW = 460;
    let cssH = 236;
    let pxW = 460;
    let pxH = 236;
    let dpr = 1;

    let strokes = [];
    const undoStack = [];
    let strokeSeq = 1;
    let uploadedBgImg = null;
    let padMode = 'pen'; // 'pen' | 'erase'

    // Active pointer & rAF live-drawing state
    let activePointerId = null;
    let lastPenTs = 0;
    let padRect = null;
    let activeAction = null; // 'pen' | 'erase' | null
    let activeStab = null;
    let drawnCount = 0;
    let drawRaf = 0;
    let erasePrevPt = null;
    let erasePendingPt = null;
    let eraseRaf = 0;
    let eraseMutated = false;

    const pushUndoSnapshot = () => {
      undoStack.push(cloneStrokes(strokes));
      if (undoStack.length > MAX_PAD_UNDO) undoStack.shift();
    };

    const updateHintVisibility = () => {
      const hasInk = strokes.length > 0 || Boolean(uploadedBgImg) || activeAction === 'pen';
      hintEl.classList.toggle('hidden', hasInk);
    };

    const updatePadCursor = () => {
      wrap.dataset.padMode = padMode;
      if (padMode === 'erase') {
        const cur = buildEraserCursorDataUrl(PAD_ERASER_RADIUS_PX * 2, 'partial');
        bgCanvas.style.cursor = cur.url;
      } else {
        bgCanvas.style.cursor = '';
      }
    };
    updatePadCursor();

    const paintBgLayer = (clipRectCss = null) => {
      bgCtx.save();
      bgCtx.setTransform(pxW / cssW, 0, 0, pxH / cssH, 0, 0);
      if (clipRectCss) {
        bgCtx.beginPath();
        bgCtx.rect(clipRectCss.x, clipRectCss.y, clipRectCss.w, clipRectCss.h);
        bgCtx.clip();
      }
      bgCtx.fillStyle = '#ffffff';
      bgCtx.fillRect(0, 0, cssW, cssH);

      if (uploadedBgImg) {
        const scale = Math.min(cssW / uploadedBgImg.width, cssH / uploadedBgImg.height);
        const dw = uploadedBgImg.width * scale;
        const dh = uploadedBgImg.height * scale;
        bgCtx.drawImage(uploadedBgImg, (cssW - dw) / 2, (cssH - dh) / 2, dw, dh);
      }

      const lowEnd = Boolean(inkCfg.lowEndMode);
      for (const st of strokes) {
        drawAnnotationToCanvas2D(bgCtx, st, cssW, cssH, { lowEnd });
      }
      bgCtx.restore();
      updateHintVisibility();
    };

    const appendStrokeToBg = (stroke) => {
      bgCtx.save();
      bgCtx.setTransform(pxW / cssW, 0, 0, pxH / cssH, 0, 0);
      drawAnnotationToCanvas2D(bgCtx, stroke, cssW, cssH, { lowEnd: Boolean(inkCfg.lowEndMode) });
      bgCtx.restore();
      updateHintVisibility();
    };

    const clearActiveCanvas = () => {
      activeCtx.save();
      activeCtx.setTransform(1, 0, 0, 1, 0, 0);
      activeCtx.clearRect(0, 0, pxW, pxH);
      activeCtx.restore();
    };

    const syncCanvasSize = () => {
      const rect = wrap.getBoundingClientRect();
      const nextW = Math.max(240, Math.round(rect.width || wrap.clientWidth || 460));
      const nextH = Math.max(180, Math.round(rect.height || wrap.clientHeight || 236));
      const nextDpr = inkCfg.lowEndMode ? 1 : Math.min(window.devicePixelRatio || 1, 2);
      const nextPxW = Math.max(1, Math.round(nextW * nextDpr));
      const nextPxH = Math.max(1, Math.round(nextH * nextDpr));

      if (nextPxW === pxW && nextPxH === pxH && nextW === cssW && nextH === cssH) return;
      cssW = nextW;
      cssH = nextH;
      dpr = nextDpr;
      pxW = nextPxW;
      pxH = nextPxH;

      bgCanvas.width = pxW;
      bgCanvas.height = pxH;
      activeCanvas.width = pxW;
      activeCanvas.height = pxH;
      paintBgLayer();
    };
    syncCanvasSize();

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => syncCanvasSize());
      ro.observe(wrap);
      this._cleanupFns.push(() => ro.disconnect());
    }

    const toNormFromCachedRect = (ev) => {
      const r = padRect || bgCanvas.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width))),
        y: Math.max(0, Math.min(1, (ev.clientY - r.top) / Math.max(1, r.height))),
      };
    };

    // O(1) incremental live stroke flush — renders ONLY newly pushed points since `drawnCount`!
    const flushActivePreview = () => {
      drawRaf = 0;
      if (!activeStab || activeAction !== 'pen') return;
      const pts = activeStab.points;
      const len = pts.length;
      if (len <= drawnCount) return;

      const usePressure = Boolean(activeStab.pressureEnabled && activeStab._hasVariablePressure());
      const sens = activeStab.pressureSensitivity;

      activeCtx.save();
      activeCtx.setTransform(pxW / cssW, 0, 0, pxH / cssH, 0, 0);
      activeCtx.fillStyle = '#111827';
      activeCtx.strokeStyle = '#111827';
      activeCtx.lineCap = 'round';
      activeCtx.lineJoin = 'round';

      if (usePressure) {
        const startIdx = Math.max(1, drawnCount);
        for (let i = startIdx; i < len; i++) {
          const a = pts[i - 1];
          const b = pts[i];
          // Clamp minimum radius >= 0.9px so light stylus hairlines remain crisp at 384px ML scale
          const ra = Math.max(0.9, computePressureWidth(PAD_BASE_STROKE_PX, a.p, sens) * 0.5);
          const rb = Math.max(0.9, computePressureWidth(PAD_BASE_STROKE_PX, b.p, sens) * 0.5);
          drawCapsuleCanvas2D(activeCtx, a.x * cssW, a.y * cssH, ra, b.x * cssW, b.y * cssH, rb);
        }
      } else {
        activeCtx.lineWidth = PAD_BASE_STROKE_PX;
        activeCtx.beginPath();
        const startIdx = Math.max(1, drawnCount);
        for (let i = startIdx; i < len; i++) {
          if (i === 1) {
            const p0 = pts[0];
            const p1 = pts[1];
            const mx = ((p0.x + p1.x) * 0.5) * cssW;
            const my = ((p0.y + p1.y) * 0.5) * cssH;
            activeCtx.moveTo(p0.x * cssW, p0.y * cssH);
            activeCtx.lineTo(mx, my);
          } else {
            const prev = pts[i - 2];
            const ctrl = pts[i - 1];
            const cur = pts[i];
            const m0x = ((prev.x + ctrl.x) * 0.5) * cssW;
            const m0y = ((prev.y + ctrl.y) * 0.5) * cssH;
            const m1x = ((ctrl.x + cur.x) * 0.5) * cssW;
            const m1y = ((ctrl.y + cur.y) * 0.5) * cssH;
            activeCtx.moveTo(m0x, m0y);
            activeCtx.quadraticCurveTo(ctrl.x * cssW, ctrl.y * cssH, m1x, m1y);
          }
        }
        activeCtx.stroke();
      }

      activeCtx.restore();
      drawnCount = len;
    };

    const flushEraseStep = () => {
      eraseRaf = 0;
      if (activeAction !== 'erase' || !erasePrevPt || !erasePendingPt) return;
      const a = erasePrevPt;
      const b = erasePendingPt;
      erasePrevPt = b;
      erasePendingPt = null;

      const res = eraseStrokes(strokes, a, b, PAD_ERASER_RADIUS_PX, 'partial', cssW, cssH);
      if (res.changed) {
        if (!eraseMutated) {
          pushUndoSnapshot();
          eraseMutated = true;
        }
        strokes = res.annotations;
        if (res.dirtyBoundsPt) {
          const pad = PAD_ERASER_RADIUS_PX + 8;
          const db = res.dirtyBoundsPt;
          paintBgLayer({
            x: Math.max(0, db.minX - pad),
            y: Math.max(0, db.minY - pad),
            w: Math.min(cssW, db.maxX - db.minX + pad * 2),
            h: Math.min(cssH, db.maxY - db.minY + pad * 2),
          });
        } else {
          paintBgLayer();
        }
      }
    };

    this._cleanupFns.push(() => {
      if (drawRaf) cancelAnimationFrame(drawRaf);
      if (eraseRaf) cancelAnimationFrame(eraseRaf);
    });

    bgCanvas.addEventListener('pointerdown', (e) => {
      const isPen = e.pointerType === 'pen';
      const isTailErase = isPen && (e.button === 5 || Boolean(e.buttons & 32));
      if (e.button !== 0 && !isTailErase) return;

      // Palm rejection: ignore stray touch contacts during or immediately after stylus input
      if (isPen) {
        lastPenTs = performance.now();
      } else if (e.pointerType === 'touch' && (activePointerId !== null || performance.now() - lastPenTs < 1500)) {
        return;
      }
      if (activePointerId !== null) return;

      e.preventDefault();
      activePointerId = e.pointerId;
      try { bgCanvas.setPointerCapture(e.pointerId); } catch {}
      padRect = bgCanvas.getBoundingClientRect();

      const pt = toNormFromCachedRect(e);
      const mode = isTailErase ? 'erase' : padMode;
      activeAction = mode;

      if (mode === 'erase') {
        erasePrevPt = pt;
        erasePendingPt = pt;
        eraseMutated = false;
        flushEraseStep();
        return;
      }

      const pressure = readStylusPressure(e);
      const curCfg = this.getInkSettings();
      activeStab = new StrokeStabilizer({
        enabled: curCfg.stabilizerEnabled !== false,
        strength: curCfg.stabilizerStrength === 'very_high' ? 'very_low' : (curCfg.stabilizerStrength || 'very_low'),
        vw: cssW,
        vh: cssH,
        strokeWidth: PAD_BASE_STROKE_PX,
        pressureEnabled: Boolean(curCfg.pressureEnabled) && isPen,
        pressureSensitivity: Math.min(60, Number(curCfg.pressureSensitivity) || 45),
      });
      activeStab.start(pt, pressure, isPen);
      drawnCount = 1;
      clearActiveCanvas();

      // Immediate 0ms visual feedback on first stylus/mouse contact!
      activeCtx.save();
      activeCtx.setTransform(pxW / cssW, 0, 0, pxH / cssH, 0, 0);
      const r0 = activeStab.pressureEnabled
        ? Math.max(0.9, computePressureWidth(PAD_BASE_STROKE_PX, pressure, activeStab.pressureSensitivity) * 0.5)
        : PAD_BASE_STROKE_PX * 0.5;
      activeCtx.fillStyle = '#111827';
      activeCtx.beginPath();
      activeCtx.arc(pt.x * cssW, pt.y * cssH, r0, 0, Math.PI * 2);
      activeCtx.fill();
      activeCtx.restore();
      updateHintVisibility();
    });

    bgCanvas.addEventListener('pointermove', (e) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      const isPen = e.pointerType === 'pen';
      if (isPen) lastPenTs = performance.now();

      if (activeAction === 'erase') {
        erasePendingPt = toNormFromCachedRect(e);
        if (!eraseRaf) eraseRaf = requestAnimationFrame(flushEraseStep);
        return;
      }

      if (activeAction !== 'pen' || !activeStab) return;
      const rawCoalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
      const evs = rawCoalesced && rawCoalesced.length ? rawCoalesced : [e];
      let dirty = false;
      for (const ev of evs) {
        const pt = toNormFromCachedRect(ev);
        if (activeStab.push(pt, readStylusPressure(ev), isPen)) {
          dirty = true;
        }
      }
      if (dirty && !drawRaf) {
        drawRaf = requestAnimationFrame(flushActivePreview);
      }
    });

    const endPadStroke = (e) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      try {
        if (bgCanvas.hasPointerCapture?.(e.pointerId)) bgCanvas.releasePointerCapture(e.pointerId);
      } catch {}
      activePointerId = null;

      if (activeAction === 'erase') {
        if (eraseRaf) {
          cancelAnimationFrame(eraseRaf);
          eraseRaf = 0;
        }
        if (erasePendingPt) flushEraseStep();
        erasePrevPt = null;
        erasePendingPt = null;
        eraseMutated = false;
        activeAction = null;
        padRect = null;
        return;
      }

      if (activeAction === 'pen' && activeStab) {
        if (drawRaf) {
          cancelAnimationFrame(drawRaf);
          drawRaf = 0;
        }
        const isPen = e.pointerType === 'pen';
        const res = activeStab.finish(toNormFromCachedRect(e), readStylusPressure(e), isPen);
        clearActiveCanvas();

        if (res.points && res.points.length) {
          pushUndoSnapshot();
          const stroke = {
            id: `mp-${strokeSeq++}`,
            type: 'draw',
            color: '#111827',
            strokeWidth: PAD_BASE_STROKE_PX,
            smoothed: res.smoothed,
            isDot: res.isDot,
            variableWidth: res.variableWidth,
            pressureSensitivity: res.pressureSensitivity,
            points: res.points,
          };
          strokes.push(stroke);
          // O(1) append-paint onto committed canvas — zero full redraw!
          appendStrokeToBg(stroke);
        }
      }

      activeStab = null;
      activeAction = null;
      drawnCount = 0;
      padRect = null;
      updateHintVisibility();
    };

    bgCanvas.addEventListener('pointerup', endPadStroke);
    bgCanvas.addEventListener('pointercancel', endPadStroke);

    // Pad controls & Ctrl+Z Undo inside modal
    const penBtn = modal.querySelector('#mp-pen-mode');
    const eraseBtn = modal.querySelector('#mp-erase-mode');
    const setPadMode = (m) => {
      padMode = m;
      penBtn.classList.toggle('active', m === 'pen');
      eraseBtn.classList.toggle('active', m === 'erase');
      updatePadCursor();
    };
    penBtn.addEventListener('click', () => setPadMode('pen'));
    eraseBtn.addEventListener('click', () => setPadMode('erase'));

    const undoLast = () => {
      if (undoStack.length) {
        strokes = undoStack.pop();
        paintBgLayer();
      } else if (strokes.length) {
        strokes.pop();
        paintBgLayer();
      }
    };
    modal.querySelector('#mp-undo-stroke').addEventListener('click', undoLast);
    modal.querySelector('#mp-clear-pad').addEventListener('click', () => {
      if (strokes.length) pushUndoSnapshot();
      strokes = [];
      uploadedBgImg = null;
      clearActiveCanvas();
      paintBgLayer();
    });

    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && document.activeElement !== latexInput) {
        e.preventDefault();
        undoLast();
      } else if (e.key === 'Escape') {
        this.close();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    this._cleanupFns.push(() => window.removeEventListener('keydown', onKeyDown));

    const fileInput = modal.querySelector('#mp-file-input');
    modal.querySelector('#mp-upload-img').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      const url = URL.createObjectURL(f);
      const img = new Image();
      img.onload = () => {
        uploadedBgImg = img;
        URL.revokeObjectURL(url);
        paintBgLayer();
      };
      img.src = url;
      fileInput.value = '';
    });

    /**
     * Dedicated on-demand vector rasterizer for ML math recognition:
     * Renders pure vector ink crisply in #000000 on #FFFFFF at tight isotropic scale (<= 448px)
     * with clamped stroke thickness for peak FormulaNet / Pix2Text / Texify accuracy.
     */
    const captureForMathRecognition = (needBase64Png = false) => {
      const off = document.createElement('canvas');
      let outW;
      let outH;

      if (!uploadedBgImg && strokes.length > 0) {
        const bounds = computeGroupBounds(strokes, cssW, cssH);
        const bw = Math.max(24, (bounds.maxX - bounds.minX) * cssW);
        const bh = Math.max(24, (bounds.maxY - bounds.minY) * cssH);
        const padCss = Math.max(18, Math.round(Math.max(bw, bh) * 0.08));
        const srcX = bounds.minX * cssW - padCss;
        const srcY = bounds.minY * cssH - padCss;
        const srcW = bw + padCss * 2;
        const srcH = bh + padCss * 2;

        const targetMax = 448;
        const scale = Math.min(2, targetMax / Math.max(srcW, srcH));
        outW = Math.max(64, Math.round(srcW * scale));
        outH = Math.max(64, Math.round(srcH * scale));
        off.width = outW;
        off.height = outH;
        const octx = off.getContext('2d', { alpha: false });
        octx.fillStyle = '#ffffff';
        octx.fillRect(0, 0, outW, outH);
        octx.save();
        octx.scale(scale, scale);
        octx.translate(-srcX, -srcY);
        // Clamp visual stroke thickness in output space between 2.4px and 4.6px for crisp OCR
        const idealStrokeCss = Math.max(2.4 / scale, Math.min(4.6 / scale, PAD_BASE_STROKE_PX));
        for (const st of strokes) {
          drawAnnotationToCanvas2D(octx, {
            ...st,
            color: '#000000',
            strokeWidth: idealStrokeCss,
            variableWidth: false, // uniform dark ink survives 384x384 downscaling best!
          }, cssW, cssH, { lowEnd: false });
        }
        octx.restore();
      } else {
        const targetMax = 768;
        const scale = Math.min(1, targetMax / Math.max(cssW, cssH));
        outW = Math.max(64, Math.round(cssW * scale));
        outH = Math.max(64, Math.round(cssH * scale));
        off.width = outW;
        off.height = outH;
        const octx = off.getContext('2d', { alpha: false });
        octx.fillStyle = '#ffffff';
        octx.fillRect(0, 0, outW, outH);
        octx.drawImage(bgCanvas, 0, 0, pxW, pxH, 0, 0, outW, outH);
      }

      const octx = off.getContext('2d', { alpha: false });
      const imageData = octx.getImageData(0, 0, outW, outH);
      const base64Png = needBase64Png ? off.toDataURL('image/png') : null;
      off.width = 0;
      off.height = 0;
      return { imageData, base64Png };
    };

    // ==================== MODEL READINESS, CSP SELF-CHECK & DOWNLOAD ====================
    const cspBanner = modal.querySelector('#mp-csp-banner');
    const banner = modal.querySelector('#mp-model-banner');
    const engineBadge = modal.querySelector('#mp-engine-badge');
    const dlBtn = modal.querySelector('#mp-btn-download');
    const dlProgWrap = modal.querySelector('#mp-dl-progress-wrap');
    const dlProgFill = modal.querySelector('#mp-dl-progress-fill');
    const dlProgText = modal.querySelector('#mp-dl-progress-text');

    modal.querySelector('#mp-btn-reload-ext').addEventListener('click', () => {
      if (!this.ocrManager.reloadExtensionNow()) {
        this.toast(ot.cspReloadManualToast, 'err');
      }
    });

    const getPackLabel = (packId) => ot.packNames?.[packId] || packId;

    const refreshModelBanner = async () => {
      const bridgeOn = Boolean(this.ocrManager.bridgeConfig?.enabled);
      const diag = bridgeOn ? { ok: true, status: 'ready' } : await this.ocrManager.diagnoseWasmStatus();
      cspBanner.classList.toggle('hidden', diag.status !== 'stale-csp');

      const readyPackId = bridgeOn ? null : await this.ocrManager.resolveReadyPack('math');
      const activePackId = readyPackId || this.ocrManager.getActiveMathPackId();
      const activeMeta = MODEL_PACKS[activePackId] || MODEL_PACKS['texo-math'];

      if (bridgeOn) {
        engineBadge.textContent = `${mt.engineBridge} (${this.ocrManager.bridgeConfig.model})`;
        engineBadge.className = 'badge-pill ok';
        banner.classList.add('hidden');
      } else if (readyPackId) {
        engineBadge.textContent = `${getPackLabel(readyPackId)} · ${ot.readyShort}`;
        engineBadge.className = 'badge-pill ok';
        banner.classList.add('hidden');
      } else {
        engineBadge.textContent = mt.engineNotDownloaded;
        engineBadge.className = 'badge-pill warn';
        dlBtn.textContent = `${mt.downloadPackPrefix} ${getPackLabel(activePackId)} (~${activeMeta.approxSizeMB} MB)`;
        banner.classList.remove('hidden');
      }
      return bridgeOn || Boolean(readyPackId);
    };

    dlBtn.addEventListener('click', async () => {
      if (this._dlAbort) {
        this._dlAbort.abort();
        this._dlAbort = null;
        return;
      }
      const targetPackId = this.ocrManager.getActiveMathPackId();
      const ctrl = new AbortController();
      this._dlAbort = ctrl;
      dlBtn.textContent = tr.cancel;
      dlProgWrap.classList.remove('hidden');
      dlProgText.classList.remove('hidden');
      try {
        await this.ocrManager.downloadPack(targetPackId, {
          signal: ctrl.signal,
          onProgress: (p) => {
            dlProgFill.style.width = `${p.percent}%`;
            const mbDone = (p.loadedBytes / 1048576).toFixed(1);
            const mbTot = (Math.max(p.totalBytes, p.loadedBytes) / 1048576).toFixed(1);
            dlProgText.textContent = `${p.filename} — ${p.percent}% (${mbDone} / ${mbTot} MB)`;
          },
        });
        this.toast(mt.downloadDoneToast, 'ok');
      } catch (err) {
        if (!ctrl.signal.aborted) {
          this.toast(err?.message || 'Download failed', 'err');
        }
      } finally {
        if (this._dlAbort === ctrl) this._dlAbort = null;
        dlProgWrap.classList.add('hidden');
        dlProgText.classList.add('hidden');
        await refreshModelBanner();
      }
    });

    const openModelsManager = () => {
      this.close();
      if (this.onOpenModels) this.onOpenModels();
    };
    modal.querySelector('#mp-btn-models').addEventListener('click', openModelsManager);
    modal.querySelector('#mp-switch-model').addEventListener('click', openModelsManager);

    // --- Recognize Handwritten Formula -> LaTeX ---
    const recBtn = modal.querySelector('#mp-btn-recognize');
    recBtn.addEventListener('click', async () => {
      if (strokes.length === 0 && !uploadedBgImg) {
        this.toast(mt.drawSomethingFirst, 'err');
        return;
      }
      const ready = await refreshModelBanner();
      if (!ready) {
        this.toast(mt.downloadFirstToast, 'err');
        banner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        return;
      }

      recBtn.disabled = true;
      recBtn.textContent = mt.recognizing;
      try {
        const bridgeOn = Boolean(this.ocrManager.bridgeConfig?.enabled);
        const { imageData, base64Png } = captureForMathRecognition(bridgeOn);
        const res = await this.ocrManager.recognizeMathImage(imageData, {
          base64Png,
          onProgress: (p) => {
            if (p.partialLatex) {
              latexInput.value = p.partialLatex;
              refreshPreview();
            }
          },
        });
        if (res.latex) {
          latexInput.value = res.latex;
          refreshPreview();
          this.toast(mt.recognizedToast, 'ok');
        } else {
          this.toast(mt.nothingRecognized, 'err');
        }
      } catch (err) {
        if (err?.code === 'WASM_CSP_RELOAD_REQUIRED') {
          cspBanner.classList.remove('hidden');
          cspBanner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          this.toast(ot.cspReloadTitle, 'err');
        } else {
          this.toast(err?.message || 'Math recognition failed', 'err');
        }
      } finally {
        recBtn.disabled = false;
        recBtn.textContent = mt.recognizeBtn;
      }
    });

    // Copy LaTeX
    modal.querySelector('#mp-btn-copy').addEventListener('click', async () => {
      const tex = latexInput.value.trim();
      if (!tex) return;
      try {
        await navigator.clipboard.writeText(tex);
        this.toast(mt.copiedToast, 'ok');
      } catch {}
    });

    // Place on PDF (or Update existing Math annotation) with Transparent Background
    const placeBtn = modal.querySelector('#mp-btn-place');
    placeBtn.addEventListener('click', async () => {
      const tex = latexInput.value.trim();
      if (!tex) {
        this.toast(mt.enterLatexFirst, 'err');
        return;
      }
      placeBtn.disabled = true;
      try {
        const mr = await loadMathRenderer();
        const rendered = await mr.renderLatexToPng(tex, {
          color: inkColor,
          fontSizePt,
          transparentBg,
          bgColor: '#ffffff',
          displayMode: true,
          dpiScale: 4,
        });
        if (!rendered || !rendered.dataUrl) {
          throw new Error('Could not render formula');
        }
        const payload = {
          latex: tex,
          color: inkColor,
          fontSize: fontSizePt,
          transparentBg,
          bgColor: '#ffffff',
          dataUrl: rendered.dataUrl,
          widthPt: rendered.widthPt,
          heightPt: rendered.heightPt,
          aspect: rendered.aspect,
        };
        if (editTarget && this.onUpdateExisting) {
          this.onUpdateExisting(editTarget.pageId, editTarget.ann.id, payload);
        } else if (this.onPlace) {
          this.onPlace(payload);
        }
        this.close();
      } catch (err) {
        this.toast(err?.message || 'Formula render failed', 'err');
      } finally {
        placeBtn.disabled = false;
      }
    });

    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target.closest('[data-act="close"]')) {
        this.close();
      }
    });

    if (this.modal === modal) {
      await refreshModelBanner();
    }
  }

  close() {
    if (this._dlAbort) {
      this._dlAbort.abort();
      this._dlAbort = null;
    }
    while (this._cleanupFns.length) {
      const fn = this._cleanupFns.pop();
      try { fn(); } catch {}
    }
    if (this.modal) {
      this.modal.remove();
      this.modal = null;
    }
  }
}
