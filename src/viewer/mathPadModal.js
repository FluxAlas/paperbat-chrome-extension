// Handwritten Math-to-LaTeX Pad Modal for AlasPDF (suggested by DJ5).
// Lets users write mathematical formulas with a stylus or mouse on an interactive canvas,
// converts handwriting to editable LaTeX using the lightweight on-demand Texo ONNX model
// (or optional Local Bridge), previews cleanly, and places onto any PDF page with a
// Transparent Background (default!) or subtle white card.

import { StrokeStabilizer } from './inkEngine.js';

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

let _mathRendererPromise = null;
function loadMathRenderer() {
  if (!_mathRendererPromise) {
    _mathRendererPromise = import('./mathRenderer.js');
  }
  return _mathRendererPromise;
}

export class MathPadModal {
  constructor({ ocrManager, getLabels, onPlace, onUpdateExisting, onOpenModels, toast }) {
    this.ocrManager = ocrManager;
    this.getLabels = getLabels;
    this.onPlace = onPlace;
    this.onUpdateExisting = onUpdateExisting;
    this.onOpenModels = onOpenModels;
    this.toast = toast || (() => {});
    this.modal = null;
    this._dlAbort = null;
  }

  /**
   * Opens the Handwritten Math-to-LaTeX Pad.
   * When `editTarget` (`{ pageId, ann }`) is provided, edits an existing placed formula in-place!
   */
  async open({ editTarget = null, initialLatex = '' } = {}) {
    if (this.modal) this.close();
    const tr = this.getLabels();
    const mt = tr.mathPad;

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
          </div>
          <button type="button" class="icon-close" data-act="close" aria-label="Close">×</button>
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
            <div class="math-canvas-wrap">
              <canvas id="mp-canvas" class="math-pad-canvas" width="760" height="280"></canvas>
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
            <div class="math-preview-stage transparent-checker" id="mp-preview-stage">
              <div class="math-preview-inner" id="mp-preview-inner"></div>
            </div>

            <div class="math-style-row">
              <div class="math-style-group">
                <span class="subbar-label" id="mp-lbl-color"></span>
                <div class="swatch-row" id="mp-color-swatches"></div>
                <input type="color" id="mp-color-picker" value="${initColor}" class="mini-color" />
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

    // Live SVG formula preview (pure vector MathJax, transparent checkerboard stage!)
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
    const refreshPreview = () => {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(async () => {
        const tex = latexInput.value.trim();
        if (!tex) {
          previewInner.textContent = '';
          previewStatus.textContent = '';
          return;
        }
        try {
          const mr = await loadMathRenderer();
          const res = mr.latexToSvgString(tex, { color: inkColor, displayMode: true });
          // Sanitize via DOMParser as SVG (no scripts)
          const parsed = new DOMParser().parseFromString(res.svg, 'image/svg+xml');
          const svgNode = parsed.documentElement;
          previewInner.textContent = '';
          if (svgNode && svgNode.tagName.toLowerCase() === 'svg') {
            svgNode.style.fontSize = `${Math.round(fontSizePt * 0.95)}px`;
            previewInner.appendChild(document.importNode(svgNode, true));
          }
          previewStatus.textContent = transparentBg ? mt.bgTransparentTag : mt.bgSolidTag;
        } catch (err) {
          previewStatus.textContent = err?.message || 'LaTeX syntax error';
        }
      }, 90);
    };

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

    // --- Interactive Stylus / Mouse Drawing Canvas ---
    const canvas = modal.querySelector('#mp-canvas');
    const ctx = canvas.getContext('2d');
    const hintEl = modal.querySelector('#mp-canvas-hint');
    const strokes = []; // Array<{ mode: 'pen'|'erase', points: Array<{x,y,p}> }>
    let uploadedBgImg = null;
    let padMode = 'pen';
    let activeStroke = null;
    let activeStab = null;

    const redrawPad = () => {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      if (uploadedBgImg) {
        const scale = Math.min(canvas.width / uploadedBgImg.width, canvas.height / uploadedBgImg.height);
        const dw = uploadedBgImg.width * scale;
        const dh = uploadedBgImg.height * scale;
        ctx.drawImage(uploadedBgImg, (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh);
      }
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const st of strokes) {
        if (!st.points.length) continue;
        ctx.strokeStyle = st.mode === 'erase' ? '#ffffff' : '#111827';
        ctx.lineWidth = st.mode === 'erase' ? 18 : 3.6;
        ctx.beginPath();
        ctx.moveTo(st.points[0].x * canvas.width, st.points[0].y * canvas.height);
        if (st.points.length === 1) {
          ctx.arc(st.points[0].x * canvas.width, st.points[0].y * canvas.height, st.mode === 'erase' ? 9 : 2.1, 0, Math.PI * 2);
          ctx.fillStyle = ctx.strokeStyle;
          ctx.fill();
        } else {
          for (let i = 1; i < st.points.length - 1; i++) {
            const p1 = st.points[i];
            const p2 = st.points[i + 1];
            const mx = ((p1.x + p2.x) * 0.5) * canvas.width;
            const my = ((p1.y + p2.y) * 0.5) * canvas.height;
            ctx.quadraticCurveTo(p1.x * canvas.width, p1.y * canvas.height, mx, my);
          }
          const last = st.points[st.points.length - 1];
          ctx.lineTo(last.x * canvas.width, last.y * canvas.height);
          ctx.stroke();
        }
      }
      hintEl.classList.toggle('hidden', strokes.length > 0 || Boolean(uploadedBgImg));
    };
    redrawPad();

    const toNorm = (ev) => {
      const r = canvas.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width))),
        y: Math.max(0, Math.min(1, (ev.clientY - r.top) / Math.max(1, r.height))),
      };
    };

    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && !(e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32)))) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      const isTailErase = e.pointerType === 'pen' && (e.button === 5 || Boolean(e.buttons & 32));
      const mode = isTailErase ? 'erase' : padMode;
      const pt = toNorm(e);
      activeStab = new StrokeStabilizer({
        enabled: mode === 'pen',
        strength: 'very_low',
        vw: canvas.width,
        vh: canvas.height,
        strokeWidth: 3.6,
      });
      activeStab.start(pt);
      activeStroke = { mode, points: [pt] };
      strokes.push(activeStroke);
      redrawPad();
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!activeStroke || !activeStab) return;
      const evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
      let dirty = false;
      for (const ev of evs) {
        const pt = toNorm(ev);
        if (activeStab.push(pt)) {
          activeStroke.points = activeStab.getPreviewPoints();
          dirty = true;
        }
      }
      if (dirty) redrawPad();
    });

    const endPadStroke = (e) => {
      if (!activeStroke || !activeStab) return;
      const res = activeStab.finish(toNorm(e));
      activeStroke.points = res.points;
      activeStroke = null;
      activeStab = null;
      redrawPad();
    };
    canvas.addEventListener('pointerup', endPadStroke);
    canvas.addEventListener('pointercancel', endPadStroke);

    const penBtn = modal.querySelector('#mp-pen-mode');
    const eraseBtn = modal.querySelector('#mp-erase-mode');
    penBtn.addEventListener('click', () => {
      padMode = 'pen';
      penBtn.classList.add('active');
      eraseBtn.classList.remove('active');
    });
    eraseBtn.addEventListener('click', () => {
      padMode = 'erase';
      eraseBtn.classList.add('active');
      penBtn.classList.remove('active');
    });
    modal.querySelector('#mp-undo-stroke').addEventListener('click', () => {
      strokes.pop();
      redrawPad();
    });
    modal.querySelector('#mp-clear-pad').addEventListener('click', () => {
      strokes.length = 0;
      uploadedBgImg = null;
      redrawPad();
    });

    const fileInput = modal.querySelector('#mp-file-input');
    modal.querySelector('#mp-upload-img').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      const url = URL.createObjectURL(f);
      const img = new Image();
      img.onload = () => {
        uploadedBgImg = img;
        URL.revokeObjectURL(url);
        redrawPad();
      };
      img.src = url;
      fileInput.value = '';
    });

    // --- Model Readiness & Inline On-Demand Download ---
    const banner = modal.querySelector('#mp-model-banner');
    const engineBadge = modal.querySelector('#mp-engine-badge');
    const dlBtn = modal.querySelector('#mp-btn-download');
    const dlProgWrap = modal.querySelector('#mp-dl-progress-wrap');
    const dlProgFill = modal.querySelector('#mp-dl-progress-fill');
    const dlProgText = modal.querySelector('#mp-dl-progress-text');

    const refreshModelBanner = async () => {
      const bridgeOn = Boolean(this.ocrManager.bridgeConfig?.enabled);
      const ready = await this.ocrManager.isPackReady('texo-math');
      if (bridgeOn) {
        engineBadge.textContent = `${mt.engineBridge} (${this.ocrManager.bridgeConfig.model})`;
        engineBadge.className = 'badge-pill ok';
        banner.classList.add('hidden');
      } else if (ready) {
        engineBadge.textContent = mt.engineTexoReady;
        engineBadge.className = 'badge-pill ok';
        banner.classList.add('hidden');
      } else {
        engineBadge.textContent = mt.engineNotDownloaded;
        engineBadge.className = 'badge-pill warn';
        banner.classList.remove('hidden');
      }
      return bridgeOn || ready;
    };
    await refreshModelBanner();

    dlBtn.addEventListener('click', async () => {
      if (this._dlAbort) {
        this._dlAbort.abort();
        this._dlAbort = null;
        return;
      }
      this._dlAbort = new AbortController();
      dlBtn.textContent = tr.cancel;
      dlProgWrap.classList.remove('hidden');
      dlProgText.classList.remove('hidden');
      try {
        await this.ocrManager.downloadPack('texo-math', {
          signal: this._dlAbort.signal,
          onProgress: (p) => {
            dlProgFill.style.width = `${p.percent}%`;
            const mbDone = (p.loadedBytes / 1048576).toFixed(1);
            const mbTot = (Math.max(p.totalBytes, p.loadedBytes) / 1048576).toFixed(1);
            dlProgText.textContent = `${p.filename} — ${p.percent}% (${mbDone} / ${mbTot} MB)`;
          },
        });
        this.toast(mt.downloadDoneToast, 'ok');
      } catch (err) {
        if (!this._dlAbort?.signal?.aborted) {
          this.toast(err?.message || 'Download failed', 'err');
        }
      } finally {
        this._dlAbort = null;
        dlBtn.textContent = mt.downloadBtn;
        dlProgWrap.classList.add('hidden');
        dlProgText.classList.add('hidden');
        await refreshModelBanner();
      }
    });

    modal.querySelector('#mp-btn-models').addEventListener('click', () => {
      this.close();
      if (this.onOpenModels) this.onOpenModels();
    });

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
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const base64Png = this.ocrManager.bridgeConfig?.enabled ? canvas.toDataURL('image/png') : null;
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
        this.toast(err?.message || 'Math recognition failed', 'err');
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

    // Place on PDF (or Update existing Math annotation) with Transparent Background!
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

    document.body.appendChild(modal);
    this.modal = modal;
  }

  close() {
    if (this._dlAbort) {
      this._dlAbort.abort();
      this._dlAbort = null;
    }
    if (this.modal) {
      this.modal.remove();
      this.modal = null;
    }
  }
}
