// Local On-Demand OCR Studio, Model Manager & Split-View Correction Modal for AlasPDF
// (suggested by MKazemi).
// 0 MB of AI models bundled! Everything downloads on demand into Cache API with progress,
// delete cache, offline manual file import, and optional Local AI Bridge (Ollama / llama.cpp).

import temml from 'temml';
import {
  createOcrDocument,
  createOcrBlock,
  normalizePersianText,
  fixVisualRtlOrder,
  ocrDocToStructuredPages,
} from './ocrSchema.js';
import { MODEL_PACKS, readCachedModelFile } from './modelStore.js';
import { buildSearchablePdf } from './searchablePdfBuilder.js';
import { buildDocxBytes, buildMarkdownBytes } from '../localProTools.js';

function fmtSizeMB(bytes) {
  if (!bytes || bytes < 1024) return '0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export class OcrStudioModal {
  constructor({
    ocrManager,
    renderer,
    store,
    getLabels,
    getFileName,
    getWorkingPdfBytes,
    triggerDownload,
    onLoadSearchablePdf,
    onInsertMathLatex,
    toast,
  }) {
    this.ocrManager = ocrManager;
    this.renderer = renderer;
    this.store = store;
    this.getLabels = getLabels;
    this.getFileName = getFileName;
    this.getWorkingPdfBytes = getWorkingPdfBytes;
    this.triggerDownload = triggerDownload;
    this.onLoadSearchablePdf = onLoadSearchablePdf;
    this.onInsertMathLatex = onInsertMathLatex;
    this.toast = toast || (() => {});

    this.modal = null;
    this.ocrDoc = null;
    this.activePageIdx = 0;
    this.selectedBlockId = null;
    this._abort = null;
    this._sourcePdfForExport = null;
    this._pageImageCache = new Map(); // pageIndex -> { imageData, dataUrl }
  }

  async open({ initialTab = 'run', preloadedDoc = null, pageImages = null } = {}) {
    if (this.modal) this.close();
    const tr = this.getLabels();
    const ot = tr.ocr;
    const hw = this.ocrManager.getHardwareProfile();

    if (preloadedDoc) {
      this.ocrDoc = preloadedDoc;
      this.activePageIdx = 0;
      this.selectedBlockId = null;
    }
    if (pageImages) {
      this._pageImageCache = pageImages;
    }

    const modal = document.createElement('div');
    modal.className = 'modal-backdrop';
    modal.id = 'ocr-studio-modal';
    modal.innerHTML = `
      <div class="modal-card ocr-studio-card">
        <div class="modal-header">
          <div class="math-header-title">
            <h3 id="ocr-title"></h3>
            <span class="badge-pill" id="ocr-hw-badge"></span>
          </div>
          <button type="button" class="icon-close" data-act="close" aria-label="Close">×</button>
        </div>

        <div class="tabs-bar ocr-tabs">
          <button type="button" class="tab-btn" data-ocr-tab="run" id="ocr-tab-run"></button>
          <button type="button" class="tab-btn" data-ocr-tab="review" id="ocr-tab-review"></button>
          <button type="button" class="tab-btn" data-ocr-tab="models" id="ocr-tab-models"></button>
        </div>

        <!-- TAB 1: RUN OCR -->
        <div class="ocr-pane" data-ocr-pane="run">
          <div class="ocr-run-grid">
            <div class="pro-card">
              <div class="pro-card-title" id="ocr-lbl-source"></div>
              <div class="ocr-radio-row">
                <label class="check-row"><input type="radio" name="ocr-src" value="current" checked /> <span id="ocr-src-cur"></span></label>
                <label class="check-row"><input type="radio" name="ocr-src" value="all" /> <span id="ocr-src-all"></span></label>
                <label class="check-row"><input type="radio" name="ocr-src" value="images" /> <span id="ocr-src-imgs"></span></label>
              </div>
              <input type="file" id="ocr-img-files" accept="image/png,image/jpeg,image/webp" multiple hidden />
              <div class="ocr-file-pick-row hidden" id="ocr-img-pick-row">
                <button type="button" class="btn-ghost" id="ocr-btn-pick-imgs"></button>
                <span class="modal-desc" id="ocr-picked-count"></span>
              </div>
            </div>

            <div class="pro-card">
              <div class="pro-card-title" id="ocr-lbl-lang"></div>
              <select id="ocr-lang-select" class="text-input">
                <option value="fa+en" selected id="ocr-opt-faen"></option>
                <option value="fa" id="ocr-opt-fa"></option>
                <option value="en" id="ocr-opt-en"></option>
              </select>
              <label class="check-row">
                <input type="checkbox" id="ocr-auto-math" />
                <span id="ocr-lbl-automath"></span>
              </label>
            </div>
          </div>

          <div class="ocr-status-box hidden" id="ocr-run-progress">
            <div class="progress-track"><div class="progress-fill" id="ocr-run-fill" style="width:0%"></div></div>
            <div class="progress-meta" id="ocr-run-meta"></div>
          </div>

          <div class="ocr-run-actions">
            <button type="button" class="btn-primary lg" id="ocr-btn-start"></button>
            <button type="button" class="btn-danger hidden" id="ocr-btn-cancel-run"></button>
          </div>
          <p class="modal-desc" id="ocr-zero-bloat-note"></p>
        </div>

        <!-- TAB 2: SPLIT-VIEW REVIEW & CORRECTION STUDIO -->
        <div class="ocr-pane hidden" data-ocr-pane="review">
          <div class="ocr-review-toolbar">
            <div class="ocr-rev-left">
              <button type="button" class="chip-sm" id="ocr-rev-prev">‹</button>
              <span class="range-val" id="ocr-rev-page-lbl">0 / 0</span>
              <button type="button" class="chip-sm" id="ocr-rev-next">›</button>
              <button type="button" class="chip-sm" id="ocr-rev-lowconf"></button>
              <button type="button" class="chip-sm" id="ocr-rev-norm-fa"></button>
              <button type="button" class="chip-sm" id="ocr-rev-add-blk"></button>
            </div>
            <div class="ocr-rev-right">
              <button type="button" class="chip-sm" id="ocr-exp-copy"></button>
              <button type="button" class="chip-sm" id="ocr-exp-md">Markdown</button>
              <button type="button" class="chip-sm" id="ocr-exp-docx">Word (OMML)</button>
              <button type="button" class="btn-primary" id="ocr-exp-pdf"></button>
            </div>
          </div>

          <div class="ocr-split-body" id="ocr-split-body">
            <div class="ocr-preview-col">
              <div class="ocr-img-stage" id="ocr-img-stage">
                <img id="ocr-stage-img" alt="Scanned page" />
                <div class="ocr-box-layer" id="ocr-box-layer"></div>
              </div>
            </div>
            <div class="ocr-blocks-col" id="ocr-blocks-col"></div>
          </div>
        </div>

        <!-- TAB 3: ON-DEMAND MODELS & LOCAL BRIDGE -->
        <div class="ocr-pane hidden" data-ocr-pane="models">
          <div class="ocr-models-list" id="ocr-models-list"></div>

          <div class="pro-card">
            <div class="pro-card-title" id="ocr-lbl-offline-import"></div>
            <p class="modal-desc" id="ocr-offline-hint"></p>
            <div class="pro-row">
              <button type="button" class="btn-ghost" id="ocr-btn-import-files"></button>
              <input type="file" id="ocr-offline-input" multiple hidden />
              <span class="modal-desc" id="ocr-storage-total"></span>
            </div>
          </div>

          <div class="pro-card">
            <div class="pro-card-title" id="ocr-lbl-bridge"></div>
            <p class="modal-desc" id="ocr-bridge-desc"></p>
            <label class="check-row"><input type="checkbox" id="ocr-bridge-enabled" /> <span id="ocr-lbl-bridge-on"></span></label>
            <div class="pro-grid-2">
              <select id="ocr-bridge-provider" class="text-input">
                <option value="ollama">Ollama (localhost:11434)</option>
                <option value="openai">llama.cpp / OpenAI (localhost:8080)</option>
              </select>
              <input type="text" id="ocr-bridge-endpoint" class="text-input" dir="ltr" placeholder="http://127.0.0.1:11434" />
            </div>
            <div class="pro-row">
              <input type="text" id="ocr-bridge-model" class="text-input" dir="ltr" placeholder="qwen2.5vl:3b" />
              <button type="button" class="btn-ghost" id="ocr-btn-test-bridge"></button>
              <button type="button" class="btn-primary" id="ocr-btn-save-bridge"></button>
            </div>
            <div class="modal-desc" id="ocr-bridge-status"></div>
          </div>
        </div>
      </div>
    `;

    // Populate localized text
    modal.querySelector('#ocr-title').textContent = ot.title;
    modal.querySelector('#ocr-hw-badge').textContent = ot.hwBadge(hw.ramGb, hw.cores, hw.isLowEnd);
    modal.querySelector('#ocr-tab-run').textContent = ot.tabRun;
    modal.querySelector('#ocr-tab-review').textContent = ot.tabReview;
    modal.querySelector('#ocr-tab-models').textContent = ot.tabModels;
    modal.querySelector('#ocr-lbl-source').textContent = ot.sourceLabel;
    modal.querySelector('#ocr-src-cur').textContent = ot.sourceCurrentPage;
    modal.querySelector('#ocr-src-all').textContent = ot.sourceAllPages(this.store.pages.length);
    modal.querySelector('#ocr-src-imgs').textContent = ot.sourceImages;
    modal.querySelector('#ocr-btn-pick-imgs').textContent = ot.pickImages;
    modal.querySelector('#ocr-lbl-lang').textContent = ot.langLabel;
    modal.querySelector('#ocr-opt-faen').textContent = ot.langFaEn;
    modal.querySelector('#ocr-opt-fa').textContent = ot.langFa;
    modal.querySelector('#ocr-opt-en').textContent = ot.langEn;
    modal.querySelector('#ocr-lbl-automath').textContent = ot.autoMathLabel;
    modal.querySelector('#ocr-btn-start').textContent = ot.startBtn;
    modal.querySelector('#ocr-btn-cancel-run').textContent = tr.cancel;
    modal.querySelector('#ocr-zero-bloat-note').textContent = ot.zeroBloatNote;
    modal.querySelector('#ocr-rev-lowconf').textContent = ot.nextLowConf;
    modal.querySelector('#ocr-rev-norm-fa').textContent = ot.normalizeFa;
    modal.querySelector('#ocr-rev-add-blk').textContent = ot.addBlock;
    modal.querySelector('#ocr-exp-copy').textContent = ot.copyAll;
    modal.querySelector('#ocr-exp-pdf').textContent = ot.exportSearchablePdf;
    modal.querySelector('#ocr-lbl-offline-import').textContent = ot.offlineImportTitle;
    modal.querySelector('#ocr-offline-hint').textContent = ot.offlineImportHint;
    modal.querySelector('#ocr-btn-import-files').textContent = ot.offlineImportBtn;
    modal.querySelector('#ocr-lbl-bridge').textContent = ot.bridgeTitle;
    modal.querySelector('#ocr-bridge-desc').textContent = ot.bridgeDesc;
    modal.querySelector('#ocr-lbl-bridge-on').textContent = ot.bridgeEnable;
    modal.querySelector('#ocr-btn-test-bridge').textContent = ot.bridgeTest;
    modal.querySelector('#ocr-btn-save-bridge').textContent = tr.apply;

    // Tab switching
    const switchTab = (tab) => {
      modal.querySelectorAll('[data-ocr-tab]').forEach((b) => b.classList.toggle('active', b.dataset.ocrTab === tab));
      modal.querySelectorAll('[data-ocr-pane]').forEach((p) => p.classList.toggle('hidden', p.dataset.ocrPane !== tab));
      if (tab === 'models') this._renderModelsPane(modal);
      if (tab === 'review') this._renderReviewPane(modal);
    };
    modal.querySelectorAll('[data-ocr-tab]').forEach((b) => {
      b.addEventListener('click', () => switchTab(b.dataset.ocrTab));
    });

    // Source radio toggle
    let pickedImages = [];
    const imgInput = modal.querySelector('#ocr-img-files');
    const imgPickRow = modal.querySelector('#ocr-img-pick-row');
    const pickedCount = modal.querySelector('#ocr-picked-count');
    modal.querySelectorAll('input[name="ocr-src"]').forEach((rad) => {
      rad.addEventListener('change', () => {
        imgPickRow.classList.toggle('hidden', rad.value !== 'images' || !rad.checked);
      });
    });
    modal.querySelector('#ocr-btn-pick-imgs').addEventListener('click', () => imgInput.click());
    imgInput.addEventListener('change', () => {
      pickedImages = [...(imgInput.files || [])];
      pickedCount.textContent = ot.pickedImagesCount(pickedImages.length);
    });

    // Start OCR Run
    const startBtn = modal.querySelector('#ocr-btn-start');
    const cancelRunBtn = modal.querySelector('#ocr-btn-cancel-run');
    const progWrap = modal.querySelector('#ocr-run-progress');
    const progFill = modal.querySelector('#ocr-run-fill');
    const progMeta = modal.querySelector('#ocr-run-meta');

    cancelRunBtn.addEventListener('click', () => {
      if (this._abort) this._abort.abort();
    });

    startBtn.addEventListener('click', async () => {
      const bridgeOn = Boolean(this.ocrManager.bridgeConfig?.enabled);
      const packReady = await this.ocrManager.isPackReady('ppocr-fa-en');
      if (!bridgeOn && !packReady) {
        this.toast(ot.downloadModelFirst, 'err');
        switchTab('models');
        return;
      }

      const srcMode = modal.querySelector('input[name="ocr-src"]:checked')?.value || 'current';
      const lang = modal.querySelector('#ocr-lang-select').value || 'fa+en';
      const autoMath = modal.querySelector('#ocr-auto-math').checked;
      const mathReady = autoMath && (bridgeOn || (await this.ocrManager.isPackReady('texo-math')));

      this._abort = new AbortController();
      startBtn.disabled = true;
      cancelRunBtn.classList.remove('hidden');
      progWrap.classList.remove('hidden');
      progFill.style.width = '4%';

      try {
        const hwProf = this.ocrManager.getHardwareProfile();
        const ocrPages = [];
        this._pageImageCache.clear();

        if (srcMode === 'images') {
          if (!pickedImages.length) {
            throw new Error(ot.noImagesSelected);
          }
          this._sourcePdfForExport = null;
          for (let i = 0; i < pickedImages.length; i++) {
            if (this._abort.signal.aborted) break;
            progMeta.textContent = ot.processingPage(i + 1, pickedImages.length);
            progFill.style.width = `${Math.round(((i + 0.2) / pickedImages.length) * 100)}%`;
            const { imageData, dataUrl, widthPt, heightPt } = await decodeImageFileToRgba(pickedImages[i], hwProf.maxImageDim);
            const res = await this.ocrManager.recognizePageImage(imageData, {
              lang,
              base64Png: bridgeOn ? dataUrl : null,
              signal: this._abort.signal,
            });
            const blocks = await this._maybeRefineMathBlocks(res.blocks, imageData, mathReady, bridgeOn);
            this._pageImageCache.set(i, { imageData, dataUrl });
            ocrPages.push({ pageIndex: i, width: widthPt, height: heightPt, imageDataUrl: dataUrl, blocks });
          }
        } else {
          if (!this.store.pages.length) throw new Error(ot.noPdfOpen);
          const pageIndices = srcMode === 'all'
            ? this.store.pages.map((_, idx) => idx)
            : [Math.max(0, (this.renderer.currentPage || 1) - 1)];
          this._sourcePdfForExport = srcMode === 'all' ? await this.getWorkingPdfBytes() : null;

          for (let k = 0; k < pageIndices.length; k++) {
            if (this._abort.signal.aborted) break;
            const pIdx = pageIndices[k];
            progMeta.textContent = ot.processingPage(k + 1, pageIndices.length);
            progFill.style.width = `${Math.round(((k + 0.2) / pageIndices.length) * 100)}%`;
            const rendered = await this.renderer.renderPageForOcr(pIdx, { maxDim: hwProf.maxImageDim });
            if (!rendered) continue;
            const res = await this.ocrManager.recognizePageImage(rendered.imageData, {
              lang,
              base64Png: bridgeOn ? rendered.dataUrl : null,
              signal: this._abort.signal,
            });
            const blocks = await this._maybeRefineMathBlocks(res.blocks, rendered.imageData, mathReady, bridgeOn);
            this._pageImageCache.set(k, { imageData: rendered.imageData, dataUrl: rendered.dataUrl });
            ocrPages.push({
              pageIndex: pIdx,
              width: rendered.widthPt,
              height: rendered.heightPt,
              imageDataUrl: rendered.dataUrl,
              blocks,
            });
          }
        }

        if (ocrPages.length) {
          this.ocrDoc = createOcrDocument({
            title: this.getFileName?.() || 'OCR Document',
            pages: ocrPages,
            engine: bridgeOn ? 'local-bridge' : 'ppocr',
          });
          this.activePageIdx = 0;
          this.selectedBlockId = null;
          progFill.style.width = '100%';
          this.toast(ot.doneToast(ocrPages.reduce((s, p) => s + p.blocks.length, 0)), 'ok');
          switchTab('review');
        }
      } catch (err) {
        if (!this._abort?.signal?.aborted) {
          this.toast(err?.message || 'OCR failed', 'err');
        }
      } finally {
        this._abort = null;
        startBtn.disabled = false;
        cancelRunBtn.classList.add('hidden');
        progWrap.classList.add('hidden');
      }
    });

    // Review toolbar controls
    modal.querySelector('#ocr-rev-prev').addEventListener('click', () => {
      if (this.activePageIdx > 0) {
        this.activePageIdx--;
        this.selectedBlockId = null;
        this._renderReviewPane(modal);
      }
    });
    modal.querySelector('#ocr-rev-next').addEventListener('click', () => {
      if (this.ocrDoc && this.activePageIdx < this.ocrDoc.pages.length - 1) {
        this.activePageIdx++;
        this.selectedBlockId = null;
        this._renderReviewPane(modal);
      }
    });
    modal.querySelector('#ocr-rev-lowconf').addEventListener('click', () => {
      const page = this.ocrDoc?.pages?.[this.activePageIdx];
      if (!page) return;
      const low = page.blocks.filter((b) => b.confidence < 0.8);
      if (!low.length) {
        this.toast(ot.noLowConf, 'ok');
        return;
      }
      const curIdx = low.findIndex((b) => b.id === this.selectedBlockId);
      const next = low[(curIdx + 1) % low.length];
      this.selectedBlockId = next.id;
      this._renderReviewPane(modal);
    });
    modal.querySelector('#ocr-rev-norm-fa').addEventListener('click', () => {
      const page = this.ocrDoc?.pages?.[this.activePageIdx];
      if (!page) return;
      for (const b of page.blocks) {
        if (b.type !== 'math') b.text = normalizePersianText(b.text);
      }
      this._renderReviewPane(modal);
      this.toast(ot.normalizedToast, 'ok');
    });
    modal.querySelector('#ocr-rev-add-blk').addEventListener('click', () => {
      const page = this.ocrDoc?.pages?.[this.activePageIdx];
      if (!page) return;
      const blk = createOcrBlock({ type: 'text', bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.06 }, text: '', confidence: 1 });
      page.blocks.push(blk);
      this.selectedBlockId = blk.id;
      this._renderReviewPane(modal);
    });

    // 3-Way Exports + Copy
    modal.querySelector('#ocr-exp-copy').addEventListener('click', async () => {
      if (!this.ocrDoc) return;
      const pages = ocrDocToStructuredPages(this.ocrDoc);
      const txt = pages.map((blks) => blks.map((b) => (b.type === 'math' ? `$$${b.latex}$$` : b.text)).join('\n')).join('\n\n---\n\n');
      try {
        await navigator.clipboard.writeText(txt);
        this.toast(ot.copiedToast, 'ok');
      } catch {}
    });
    modal.querySelector('#ocr-exp-md').addEventListener('click', () => {
      if (!this.ocrDoc) return;
      const pages = ocrDocToStructuredPages(this.ocrDoc);
      const out = buildMarkdownBytes(pages, this.ocrDoc.title || 'OCR');
      const name = `${(this.getFileName?.() || 'ocr').replace(/\.pdf$/i, '')}-ocr.md`;
      this.triggerDownload(out, name, 'text/markdown');
      this.toast(tr.toasts.exportedMd, 'ok');
    });
    modal.querySelector('#ocr-exp-docx').addEventListener('click', () => {
      if (!this.ocrDoc) return;
      const pages = ocrDocToStructuredPages(this.ocrDoc);
      const out = buildDocxBytes(pages, this.ocrDoc.title || 'OCR');
      const name = `${(this.getFileName?.() || 'ocr').replace(/\.pdf$/i, '')}-ocr.docx`;
      this.triggerDownload(out, name, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      this.toast(tr.toasts.exportedDocx, 'ok');
    });
    modal.querySelector('#ocr-exp-pdf').addEventListener('click', async () => {
      if (!this.ocrDoc) return;
      const btn = modal.querySelector('#ocr-exp-pdf');
      btn.disabled = true;
      try {
        const fontBytes = await readCachedModelFile('ppocr-fa-en', 'font_fa');
        const pdfBytes = await buildSearchablePdf({
          ocrDoc: this.ocrDoc,
          sourcePdfBytes: this._sourcePdfForExport,
          fontBytes,
        });
        const name = `${(this.getFileName?.() || 'document').replace(/\.pdf$/i, '')}-searchable.pdf`;
        this.triggerDownload(pdfBytes, name, 'application/pdf');
        this.toast(ot.exportedPdfToast, 'ok');
      } catch (err) {
        this.toast(err?.message || 'PDF export failed', 'err');
      } finally {
        btn.disabled = false;
      }
    });

    // Offline file import
    const offInput = modal.querySelector('#ocr-offline-input');
    modal.querySelector('#ocr-btn-import-files').addEventListener('click', () => offInput.click());
    offInput.addEventListener('change', async () => {
      const res = await this.ocrManager.importOfflineFiles(offInput.files);
      offInput.value = '';
      if (res.imported.length) {
        this.toast(ot.importedCountToast(res.imported.length), 'ok');
      }
      if (res.unmatched.length) {
        this.toast(`${ot.unmatchedFiles}: ${res.unmatched.join(', ')}`, 'err');
      }
      await this._renderModelsPane(modal);
    });

    // Local AI Bridge settings
    const bEn = modal.querySelector('#ocr-bridge-enabled');
    const bProv = modal.querySelector('#ocr-bridge-provider');
    const bEp = modal.querySelector('#ocr-bridge-endpoint');
    const bMod = modal.querySelector('#ocr-bridge-model');
    const bStatus = modal.querySelector('#ocr-bridge-status');
    const cfg = this.ocrManager.bridgeConfig;
    bEn.checked = Boolean(cfg.enabled);
    bProv.value = cfg.provider || 'ollama';
    bEp.value = cfg.endpoint || 'http://127.0.0.1:11434';
    bMod.value = cfg.model || 'qwen2.5vl:3b';

    bProv.addEventListener('change', () => {
      if (bProv.value === 'openai' && bEp.value.includes('11434')) bEp.value = 'http://127.0.0.1:8080';
      if (bProv.value === 'ollama' && bEp.value.includes('8080')) bEp.value = 'http://127.0.0.1:11434';
    });

    modal.querySelector('#ocr-btn-test-bridge').addEventListener('click', async () => {
      bStatus.textContent = ot.testingBridge;
      try {
        const res = await this.ocrManager.testBridge({
          provider: bProv.value,
          endpoint: bEp.value.trim(),
          model: bMod.value.trim(),
        });
        bStatus.textContent = `${ot.bridgeConnected} (${res.models.slice(0, 4).join(', ') || 'OK'})`;
        if (res.models.length && !bMod.value.trim()) bMod.value = res.models[0];
      } catch (err) {
        bStatus.textContent = `${ot.bridgeFailed}: ${err.message}`;
      }
    });

    modal.querySelector('#ocr-btn-save-bridge').addEventListener('click', async () => {
      await this.ocrManager.saveBridgeConfig({
        enabled: bEn.checked,
        provider: bProv.value,
        endpoint: bEp.value.trim(),
        model: bMod.value.trim(),
      });
      this.toast(ot.bridgeSavedToast, 'ok');
    });

    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target.closest('[data-act="close"]')) {
        this.close();
      }
    });

    document.body.appendChild(modal);
    this.modal = modal;
    switchTab(initialTab);
  }

  async _maybeRefineMathBlocks(blocks, imageData, mathReady, bridgeOn) {
    if (!mathReady || !blocks?.length) return blocks;
    const out = [];
    for (const b of blocks) {
      if (b.type === 'math') {
        try {
          const crop = cropImageDataClient(imageData, b.bbox);
          const mRes = await this.ocrManager.recognizeMathImage(crop.imageData, {
            base64Png: bridgeOn ? crop.dataUrl : null,
          });
          if (mRes?.latex) {
            out.push({ ...b, latex: mRes.latex, text: mRes.latex, confidence: Math.max(b.confidence, mRes.confidence || 0.85) });
            continue;
          }
        } catch {}
      }
      out.push(b);
    }
    return out;
  }

  async _renderModelsPane(modal) {
    const tr = this.getLabels();
    const ot = tr.ocr;
    const list = modal.querySelector('#ocr-models-list');
    const storageLbl = modal.querySelector('#ocr-storage-total');
    if (!list) return;

    const statuses = await this.ocrManager.getModelsStatus();
    const totalBytes = Object.values(statuses).reduce((s, st) => s + (st.cachedBytes || 0), 0);
    storageLbl.textContent = `${ot.storageUsed}: ${fmtSizeMB(totalBytes)}`;

    list.textContent = '';
    const packs = [
      { id: 'ppocr-fa-en', title: ot.packOcrTitle, desc: ot.packOcrDesc },
      { id: 'texo-math', title: ot.packMathTitle, desc: ot.packMathDesc },
    ];

    for (const spec of packs) {
      const pack = MODEL_PACKS[spec.id];
      const st = statuses[spec.id];
      const rt = statuses['ort-runtime'];
      const ready = Boolean(st?.installed && rt?.installed);

      const card = document.createElement('div');
      card.className = 'pro-card ocr-model-card';
      card.innerHTML = `
        <div class="ocr-model-head">
          <div>
            <div class="pro-card-title">${spec.title}</div>
            <div class="modal-desc">${spec.desc}</div>
          </div>
          <span class="badge-pill ${ready ? 'ok' : ''}">${ready ? ot.installedBadge : `~${pack.approxSizeMB} MB`}</span>
        </div>
        <div class="progress-track hidden"><div class="progress-fill" style="width:0%"></div></div>
        <div class="progress-meta hidden"></div>
        <div class="ocr-model-actions"></div>
      `;

      const progWrap = card.querySelector('.progress-track');
      const progFill = card.querySelector('.progress-fill');
      const progMeta = card.querySelector('.progress-meta');
      const acts = card.querySelector('.ocr-model-actions');

      if (!ready) {
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'btn-primary';
        dlBtn.textContent = ot.downloadPackBtn;
        let aborter = null;
        dlBtn.addEventListener('click', async () => {
          if (aborter) {
            aborter.abort();
            return;
          }
          aborter = new AbortController();
          dlBtn.textContent = tr.cancel;
          progWrap.classList.remove('hidden');
          progMeta.classList.remove('hidden');
          try {
            await this.ocrManager.downloadPack(spec.id, {
              signal: aborter.signal,
              onProgress: (p) => {
                progFill.style.width = `${p.percent}%`;
                progMeta.textContent = `${p.filename} — ${p.percent}% (${fmtSizeMB(p.loadedBytes)} / ${fmtSizeMB(Math.max(p.totalBytes, p.loadedBytes))})`;
              },
            });
            this.toast(ot.packDownloadedToast, 'ok');
          } catch (err) {
            if (!aborter.signal.aborted) this.toast(err?.message || 'Download error', 'err');
          } finally {
            aborter = null;
            await this._renderModelsPane(modal);
          }
        });
        acts.appendChild(dlBtn);
      } else {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-danger';
        delBtn.textContent = `${ot.deleteCacheBtn} (${fmtSizeMB(st.cachedBytes)})`;
        delBtn.addEventListener('click', async () => {
          await this.ocrManager.deletePack(spec.id);
          this.toast(ot.cacheDeletedToast, 'ok');
          await this._renderModelsPane(modal);
        });
        acts.appendChild(delBtn);
      }

      list.appendChild(card);
    }
  }

  _renderReviewPane(modal) {
    const tr = this.getLabels();
    const ot = tr.ocr;
    const stageImg = modal.querySelector('#ocr-stage-img');
    const boxLayer = modal.querySelector('#ocr-box-layer');
    const blocksCol = modal.querySelector('#ocr-blocks-col');
    const pageLbl = modal.querySelector('#ocr-rev-page-lbl');

    boxLayer.textContent = '';
    blocksCol.textContent = '';

    const pages = this.ocrDoc?.pages || [];
    if (!pages.length) {
      pageLbl.textContent = '0 / 0';
      stageImg.removeAttribute('src');
      const empty = document.createElement('div');
      empty.className = 'report-box';
      empty.textContent = ot.emptyReview;
      blocksCol.appendChild(empty);
      return;
    }

    const page = pages[Math.max(0, Math.min(pages.length - 1, this.activePageIdx))];
    pageLbl.textContent = `${this.activePageIdx + 1} / ${pages.length}`;
    if (page.imageDataUrl) stageImg.src = page.imageDataUrl;
    else stageImg.removeAttribute('src');

    // Render visual confidence boxes on left image
    for (const blk of page.blocks) {
      const box = document.createElement('div');
      const isLow = blk.confidence < 0.8;
      box.className = `ocr-bbox${isLow ? ' low-conf' : ''}${blk.type === 'math' ? ' math-box' : ''}${blk.id === this.selectedBlockId ? ' active' : ''}`;
      box.style.left = `${blk.bbox.x * 100}%`;
      box.style.top = `${blk.bbox.y * 100}%`;
      box.style.width = `${blk.bbox.w * 100}%`;
      box.style.height = `${blk.bbox.h * 100}%`;
      box.title = `${Math.round(blk.confidence * 100)}%`;
      box.addEventListener('click', () => {
        this.selectedBlockId = blk.id;
        this._renderReviewPane(modal);
        const cardEl = blocksCol.querySelector(`[data-blk-id="${blk.id}"]`);
        cardEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
      boxLayer.appendChild(box);
    }

    // Render editable block cards on right
    for (let idx = 0; idx < page.blocks.length; idx++) {
      const blk = page.blocks[idx];
      const card = document.createElement('div');
      card.className = `ocr-block-card${blk.id === this.selectedBlockId ? ' active' : ''}${blk.confidence < 0.8 ? ' low-conf' : ''}`;
      card.dataset.blkId = blk.id;

      const topRow = document.createElement('div');
      topRow.className = 'ocr-blk-head';

      const confPill = document.createElement('span');
      confPill.className = `ocr-conf-pill${blk.confidence < 0.8 ? ' warn' : ' ok'}`;
      confPill.textContent = `${Math.round(blk.confidence * 100)}%`;

      const typeSel = document.createElement('select');
      typeSel.className = 'subbar-select';
      typeSel.innerHTML = `<option value="text">${ot.blkText}</option><option value="math">${ot.blkMath}</option><option value="heading">${ot.blkHeading}</option>`;
      typeSel.value = blk.type;
      typeSel.addEventListener('change', () => {
        blk.type = typeSel.value;
        if (blk.type === 'math' && !blk.latex) blk.latex = blk.text;
        this._renderReviewPane(modal);
      });

      const dirBtn = document.createElement('button');
      dirBtn.type = 'button';
      dirBtn.className = 'chip-sm';
      dirBtn.textContent = blk.dir === 'rtl' ? 'RTL' : 'LTR';
      dirBtn.addEventListener('click', () => {
        blk.dir = blk.dir === 'rtl' ? 'ltr' : 'rtl';
        this._renderReviewPane(modal);
      });

      const flipRtlBtn = document.createElement('button');
      flipRtlBtn.type = 'button';
      flipRtlBtn.className = 'chip-sm';
      flipRtlBtn.textContent = '⇄';
      flipRtlBtn.title = ot.fixRtlOrder;
      flipRtlBtn.addEventListener('click', () => {
        blk.text = fixVisualRtlOrder(blk.text);
        this._renderReviewPane(modal);
      });

      const reMathBtn = document.createElement('button');
      reMathBtn.type = 'button';
      reMathBtn.className = 'chip-sm';
      reMathBtn.textContent = 'Σ';
      reMathBtn.title = ot.reOcrAsMath;
      reMathBtn.addEventListener('click', async () => {
        const imgEntry = this._pageImageCache.get(this.activePageIdx);
        if (!imgEntry?.imageData) return;
        const ready = this.ocrManager.bridgeConfig?.enabled || (await this.ocrManager.isPackReady('texo-math'));
        if (!ready) {
          this.toast(ot.downloadMathFirst, 'err');
          return;
        }
        reMathBtn.disabled = true;
        try {
          const crop = cropImageDataClient(imgEntry.imageData, blk.bbox);
          const res = await this.ocrManager.recognizeMathImage(crop.imageData, {
            base64Png: this.ocrManager.bridgeConfig?.enabled ? crop.dataUrl : null,
          });
          if (res?.latex) {
            blk.type = 'math';
            blk.latex = res.latex;
            blk.text = res.latex;
            blk.dir = 'ltr';
            blk.confidence = res.confidence || 0.9;
            this._renderReviewPane(modal);
          }
        } catch (err) {
          this.toast(err?.message || 'Math OCR error', 'err');
        } finally {
          reMathBtn.disabled = false;
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'chip-sm danger';
      delBtn.textContent = '×';
      delBtn.addEventListener('click', () => {
        page.blocks.splice(idx, 1);
        this._renderReviewPane(modal);
      });

      topRow.append(confPill, typeSel, dirBtn, flipRtlBtn, reMathBtn, delBtn);

      let mathPrev = null;
      const ta = document.createElement('textarea');
      ta.className = 'ocr-blk-editor';
      ta.rows = blk.type === 'math' ? 2 : 3;
      ta.dir = blk.type === 'math' ? 'ltr' : blk.dir;
      ta.value = blk.type === 'math' ? (blk.latex || blk.text) : blk.text;
      ta.addEventListener('focus', () => {
        if (this.selectedBlockId !== blk.id) {
          this.selectedBlockId = blk.id;
          boxLayer.querySelectorAll('.ocr-bbox').forEach((el, bi) => el.classList.toggle('active', page.blocks[bi]?.id === blk.id));
        }
      });
      ta.addEventListener('input', () => {
        if (blk.type === 'math') {
          blk.latex = ta.value;
          blk.text = ta.value;
          if (mathPrev) renderMathPreviewEl(mathPrev, ta.value);
        } else {
          blk.text = ta.value;
        }
      });

      card.append(topRow, ta);

      if (blk.type === 'math') {
        mathPrev = document.createElement('div');
        mathPrev.className = 'ocr-math-preview';
        renderMathPreviewEl(mathPrev, blk.latex || blk.text);
        card.appendChild(mathPrev);

        if (this.onInsertMathLatex) {
          const insBtn = document.createElement('button');
          insBtn.type = 'button';
          insBtn.className = 'chip-sm';
          insBtn.textContent = ot.openInMathPad;
          insBtn.addEventListener('click', () => {
            const latex = blk.latex || blk.text;
            this.close();
            this.onInsertMathLatex(latex);
          });
          card.appendChild(insBtn);
        }
      }

      blocksCol.appendChild(card);
    }
  }

  close() {
    if (this._abort) {
      this._abort.abort();
      this._abort = null;
    }
    if (this.modal) {
      this.modal.remove();
      this.modal = null;
    }
  }
}

function renderMathPreviewEl(container, latex) {
  container.textContent = '';
  const clean = String(latex || '').trim();
  if (!clean) return;
  try {
    const mml = temml.renderToString(clean, { displayMode: true, xml: true, throwOnError: false });
    const doc = new DOMParser().parseFromString(mml, 'application/xml');
    if (doc.documentElement && !doc.querySelector('parsererror')) {
      container.appendChild(document.importNode(doc.documentElement, true));
    } else {
      container.textContent = clean;
    }
  } catch {
    container.textContent = clean;
  }
}

function cropImageDataClient(imageData, bbox) {
  const sx = Math.max(0, Math.floor(bbox.x * imageData.width));
  const sy = Math.max(0, Math.floor(bbox.y * imageData.height));
  const sw = Math.max(4, Math.min(imageData.width - sx, Math.ceil(bbox.w * imageData.width)));
  const sh = Math.max(4, Math.min(imageData.height - sy, Math.ceil(bbox.h * imageData.height)));
  const full = document.createElement('canvas');
  full.width = imageData.width;
  full.height = imageData.height;
  full.getContext('2d').putImageData(imageData, 0, 0);
  const c = document.createElement('canvas');
  c.width = sw;
  c.height = sh;
  const ctx = c.getContext('2d');
  ctx.drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh);
  const out = { imageData: ctx.getImageData(0, 0, sw, sh), dataUrl: c.toDataURL('image/png') };
  full.width = 0; full.height = 0;
  c.width = 0; c.height = 0;
  return out;
}

async function decodeImageFileToRgba(file, maxDim = 1400) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = url;
    });
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    const imageData = ctx.getImageData(0, 0, w, h);
    const dataUrl = c.toDataURL('image/jpeg', 0.88);
    c.width = 0; c.height = 0;
    const widthPt = 595.28;
    const heightPt = Math.round(widthPt * (h / Math.max(1, w)));
    return { imageData, dataUrl, widthPt, heightPt };
  } finally {
    URL.revokeObjectURL(url);
  }
}
