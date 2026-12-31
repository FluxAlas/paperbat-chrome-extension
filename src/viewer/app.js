import { t as getStrings } from '../i18n/strings.js';
import { AnnotationStore } from './annotationStore.js';
import { VirtualPageManager } from './virtualRenderer.js';
import { EditorOverlayManager } from './editorOverlay.js';
import { savePdf, extractEditableStateFromPdf } from './pdfSaver.js';
import {
  rememberFileHandle,
  recallFileHandle,
  forgetFileHandle,
  ensureReadWritePermission,
  verifyFileHandleExists,
  writeBytesToFileHandle,
  canonicalizeLocalFileUrl,
  sanitizeSuggestedFilename,
  computeBufferFingerprint,
  computeFileFingerprint,
  fingerprintsMatch,
  addTrustedDir,
  listTrustedDirs,
  removeTrustedDir,
  resolveFileInTrustedDirs,
} from './fileHandleStore.js';
import { OrganizeView } from './organizeView.js';
import { PageInsertModal } from './pageInsertModal.js';
import { buildTemplatePdfBytes } from './paperTemplates.js';
import { SignatureModal } from './signatureModal.js';
import { FindController } from './findController.js';
import {
  buildDocxBytes,
  buildMarkdownBytes,
  buildHtmlBytes,
  buildPlainTextBytes,
  applyWatermarkPdf,
  applyBatesPdf,
  sanitizePdfBytes,
  compressPdfBytes,
  runPreflightAudit,
  generateExtractiveSummary,
} from './localProTools.js';
import {
  loadToolbarConfig,
  saveToolbarConfig,
  applyToolbarConfigToDom,
  createDefaultToolbarConfig,
} from './toolbarConfig.js';
import { CustomizeToolbarModal } from './customizeToolbarModal.js';
import { OcrManager } from './ocr/ocrManager.js';
import { OcrStudioModal } from './ocr/reviewModal.js';
import { createOcrDocument } from './ocr/ocrSchema.js';
import { MathPadModal } from './mathPadModal.js';

const STAMP_PRESETS = [
  { text: 'APPROVED', color: '#16a34a' },
  { text: 'CONFIDENTIAL', color: '#e11d48' },
  { text: 'DRAFT', color: '#d97706' },
  { text: 'تأیید شد', color: '#16a34a' },
  { text: 'محرمانه', color: '#e11d48' },
  { text: 'پیش‌نویس', color: '#d97706' },
];

const STAB_PREF_VERSION = 2;

function base64ToBytes(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function extractFilenameFromUrl(fileUrl) {
  const raw = String(fileUrl || '').split('/').pop()?.split('?')[0]?.split('#')[0] || 'document.pdf';
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch {
    name = raw;
  }
  if (!name.toLowerCase().endsWith('.pdf')) name += '.pdf';
  return name;
}

class AlasPdfViewerApp {
  constructor() {
    this.lang = 'en';
    this.theme = 'dark';
    this.paperInvert = false;
    this.lowEndMode = false;
    this.focusMode = false;
    this._enteredNativeFullscreen = false;
    this.stabilizerEnabled = true;
    this.stabilizerStrength = 'very_low';
    this.pressureEnabled = true;
    this.pressureSensitivity = 50;
    this.strokeWidth = 2.5;
    this.drawColor = '#1473e6';
    this.highlightColor = '#fde047';
    this.highlightOpacity = 0.35;
    this.highlightWidth = 16;
    this.highlightHorizontal = false;
    this.eraserMode = 'partial';
    this.eraserSize = 16;
    this.sourceUrl = '';
    this.fileName = 'document.pdf';
    this.fileHandle = null;
    this._originFingerprint = null;
    this.rawByteLength = 0;

    this._thumbObserver = null;
    this._thumbsDirty = false;
    this._bookmarksDirty = false;
    this._commentsDirty = false;
    this._commentsTimer = null;
    this._isSaving = false;
    this._pendingOrganizeRefresh = null;
    this._editingBookmarkId = null;
    this._commitBookmarkRenameFn = null;
    this.toolbarConfig = createDefaultToolbarConfig();
    this._activePopover = null;
    this._propsPopoverOpen = false;
    this._activeShapeTool = 'ellipse';
    this._lastScrollY = 0;

    this.store = new AnnotationStore();
    this.scrollContainer = document.getElementById('pdf-scroll-container');
    this.pagesContainer = document.getElementById('pdf-pages');

    this.ocrManager = new OcrManager({ getLowEndMode: () => this.lowEndMode });

    this.overlay = new EditorOverlayManager({
      store: this.store,
      scrollContainer: this.scrollContainer,
      getLabels: () => getStrings(this.lang),
      onSelectChange: () => {},
      onEditMath: (pageId, ann) => this.mathPadModal.open({ editTarget: { pageId, ann } }),
      onOcrRegion: (pageId, rectNorm) => this._runRegionOcr(pageId, rectNorm),
    });

    this.renderer = new VirtualPageManager({
      scrollContainer: this.scrollContainer,
      pagesContainer: this.pagesContainer,
      store: this.store,
      onPageChange: (cur, total) => this._onPageChange(cur, total),
      onBeforeRebuildSlots: () => {
        this.overlay.clearSelection();
        this.overlay.clearSlots();
      },
      onSlotReady: (pageId, overlayEl) => this.overlay.registerSlot(pageId, overlayEl),
      onPageVisible: (pageId) => this.overlay.ensurePageRendered(pageId),
      onPageEvict: (pageId) => this.overlay.evictPageCanvas(pageId),
      onScaleChange: (scale) => this.overlay.setScale(scale),
      onZoomCommit: (scale) => this.overlay.onZoomCommit(scale),
      onRenderError: (err) => this.toast(err?.message || getStrings(this.lang).toasts.renderError, 'err'),
      lowEndMode: this.lowEndMode,
    });

    this.finder = new FindController({
      renderer: this.renderer,
      store: this.store,
      onStatus: (s) => this._updateFindStatus(s),
    });

    this.organizeView = new OrganizeView({
      store: this.store,
      renderer: this.renderer,
      getLabels: () => getStrings(this.lang),
      onApplyChanges: () => {
        this._pendingOrganizeRefresh = null;
        this._syncAfterPageStructureChange();
      },
      onMergeFile: async (file) => {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const added = await this.renderer.addSourceBuffer(bytes);
        this.toast(getStrings(this.lang).toasts.mergedPages(added), 'ok');
      },
      onExtractPages: async (pageIds) => {
        const subStore = this.store.extractSubsetStore(pageIds);
        const out = await savePdf({ sourcePdfBuffers: this.renderer.sourceBuffers, store: subStore });
        this._triggerDownload(out, `extracted-${this.fileName}`, 'application/pdf');
        this.toast(getStrings(this.lang).savedToast, 'ok');
      },
      onRequestInsertPage: (afterPageId, onDone) => {
        this._pendingOrganizeRefresh = onDone;
        this.pageInsertModal.open({ defaultPosition: 'after', anchorPageId: afterPageId });
      },
      onWarnLastPage: () => this.toast(getStrings(this.lang).pages.cannotDeleteLastToast, 'err'),
    });

    this.pageInsertModal = new PageInsertModal({
      getLabels: () => getStrings(this.lang),
      getCurrentPageInfo: (anchorPageId = null) => {
        const idx = anchorPageId ? this.store.getPageIndex(anchorPageId) : (this.renderer.currentPage - 1);
        const safeIdx = idx >= 0 ? idx : Math.max(0, this.renderer.currentPage - 1);
        const p = this.store.pages[safeIdx] || this.store.pages[0];
        const dims = p ? this.store.getEffectiveDimensions(p) : { widthPt: 595.28, heightPt: 841.89 };
        return {
          pageId: p?.id || null,
          pageNumber: safeIdx + 1,
          widthPt: dims.widthPt,
          heightPt: dims.heightPt,
        };
      },
      onInsert: async (spec) => {
        await this._handlePageInsert(spec);
      },
      onCancel: () => {
        this._pendingOrganizeRefresh = null;
      },
    });

    this.signatureModal = new SignatureModal({
      getLabels: () => getStrings(this.lang),
      onPick: (dataUrl, aspect) => {
        this.overlay.setPendingImage(dataUrl, aspect, true);
        this._syncToolButtons('image');
      },
    });

    this.customizeModal = new CustomizeToolbarModal({
      getConfig: () => this.toolbarConfig,
      onChange: async (nextCfg) => {
        this.toolbarConfig = await saveToolbarConfig(nextCfg);
        this._applyToolbarConfig();
      },
      getLabels: () => getStrings(this.lang),
      toast: (msg, kind) => this.toast(msg, kind),
    });

    this.ocrModal = new OcrStudioModal({
      ocrManager: this.ocrManager,
      renderer: this.renderer,
      store: this.store,
      getLabels: () => getStrings(this.lang),
      getFileName: () => this.fileName,
      getWorkingPdfBytes: () => this._getWorkingPdfBytes(),
      triggerDownload: (b, n, m) => this._triggerDownload(b, n, m),
      onLoadSearchablePdf: (b, n) => this._confirmUnsavedChanges(() => {
        this.sourceUrl = '';
        return this.loadBytes(b, n);
      }),
      onInsertMathLatex: (latex) => this.mathPadModal.open({ initialLatex: latex }),
      toast: (msg, kind) => this.toast(msg, kind),
    });

    this.mathPadModal = new MathPadModal({
      ocrManager: this.ocrManager,
      getLabels: () => getStrings(this.lang),
      getInkSettings: () => ({
        stabilizerEnabled: this.stabilizerEnabled,
        stabilizerStrength: this.stabilizerStrength,
        pressureEnabled: this.pressureEnabled,
        pressureSensitivity: this.pressureSensitivity,
        lowEndMode: this.lowEndMode,
      }),
      onPlace: (mathSpec) => {
        this.overlay.setPendingMath(mathSpec);
        this._syncToolButtons('math-place');
        this.toast(getStrings(this.lang).mathPad.clickToPlaceToast, 'ok');
      },
      onUpdateExisting: (pageId, annId, mathSpec) => {
        const page = this.store.getPage(pageId);
        const dims = page ? this.store.getEffectiveDimensions(page) : { widthPt: 595.28, heightPt: 841.89 };
        let w = Math.max(0.04, (mathSpec.widthPt || 140) / (dims.widthPt || 595.28));
        let h = Math.max(0.02, (mathSpec.heightPt || 44) / (dims.heightPt || 841.89));
        const fit = Math.min(1, 0.86 / w, 0.65 / h);
        w *= fit;
        h *= fit;
        this.store.updateAnnotation(pageId, annId, {
          latex: mathSpec.latex,
          color: mathSpec.color,
          fontSize: mathSpec.fontSize,
          transparentBg: mathSpec.transparentBg,
          bgColor: mathSpec.bgColor,
          dataUrl: mathSpec.dataUrl,
          w,
          h,
        });
        this.overlay.renderPage(pageId);
        this.toast(getStrings(this.lang).mathPad.updatedToast, 'ok');
      },
      onOpenModels: () => this.ocrModal.open({ initialTab: 'models' }),
      toast: (msg, kind) => this.toast(msg, kind),
    });

    this.store.onChange((reason, meta) => {
      document.getElementById('dirty-dot').classList.toggle('hidden', !this.store.isDirty);
      document.getElementById('btn-undo').disabled = !this.store.canUndo();
      document.getElementById('btn-redo').disabled = !this.store.canRedo();
      if (reason === 'undo' || reason === 'redo') {
        this._editingBookmarkId = null;
        this._commitBookmarkRenameFn = null;
        this.overlay.clearSelection();
        if (meta?.scope === 'annotation' && meta.pageId) {
          this.overlay.renderPage(meta.pageId);
        } else if (meta?.scope === 'metadata') {
          this._populateProperties();
        } else if (meta?.scope === 'bookmarks') {
          this._renderBookmarks();
        } else {
          this._syncAfterPageStructureChange();
        }
      } else if (reason === 'bookmarks' || meta?.scope === 'bookmarks') {
        this._renderBookmarks();
        return;
      }
      this._markCommentsDirty();
    });
  }

  async init() {
    const stored = await chrome.storage.local.get({
      theme: 'dark',
      lang: 'en',
      paperInvert: false,
      lowEndMode: false,
      stabilizerEnabled: true,
      stabilizerStrength: 'very_low',
      stabilizerPrefVersion: 0,
      pressureEnabled: true,
      pressureSensitivity: 50,
      strokeWidth: 2.5,
      drawColor: '#1473e6',
      highlightColor: '#fde047',
      highlightOpacity: 0.35,
      highlightWidth: 16,
      highlightHorizontal: false,
      eraserMode: 'partial',
      eraserSize: 16,
    });
    this.theme = stored.theme || 'dark';
    this.lang = stored.lang || 'en';
    this.paperInvert = Boolean(stored.paperInvert);
    this.lowEndMode = Boolean(stored.lowEndMode);
    this.stabilizerEnabled = stored.stabilizerEnabled !== false;
    // Upgrade legacy default ('medium') once to new 'very_low' default so Persian handwriting teeth stay crisp
    if (stored.stabilizerPrefVersion < STAB_PREF_VERSION) {
      this.stabilizerStrength = 'very_low';
      await chrome.storage.local.set({
        stabilizerStrength: 'very_low',
        stabilizerPrefVersion: STAB_PREF_VERSION,
      });
    } else {
      this.stabilizerStrength = stored.stabilizerStrength || 'very_low';
    }
    this.strokeWidth = Math.max(0.4, Math.min(14, Number(stored.strokeWidth) || 2.5));
    this.pressureEnabled = stored.pressureEnabled !== false;
    this.pressureSensitivity = Math.max(10, Math.min(100, Number(stored.pressureSensitivity) || 50));
    this.drawColor = stored.drawColor || '#1473e6';
    this.highlightColor = stored.highlightColor || '#fde047';
    this.highlightOpacity = Math.max(0.1, Math.min(0.85, Number(stored.highlightOpacity) || 0.35));
    this.highlightWidth = Math.max(6, Math.min(40, Number(stored.highlightWidth) || 16));
    this.highlightHorizontal = Boolean(stored.highlightHorizontal);
    this.eraserMode = stored.eraserMode === 'stroke' ? 'stroke' : 'partial';
    this.eraserSize = Math.max(1, Math.min(60, Number(stored.eraserSize) || 16));

    this.overlay.setColor(this.drawColor);
    this.overlay.setStrokeWidth(this.strokeWidth);
    this.overlay.setHighlightColor(this.highlightColor);
    this.overlay.setHighlightOpacity(this.highlightOpacity);
    this.overlay.setHighlightWidth(this.highlightWidth);
    this.overlay.setHighlightHorizontal(this.highlightHorizontal);
    this.overlay.setStabilizer(this.stabilizerEnabled, this.stabilizerStrength);
    this.overlay.setPressure(this.pressureEnabled, this.pressureSensitivity);
    this.overlay.setEraserMode(this.eraserMode);
    this.overlay.setEraserRadius(this.eraserSize);

    this.toolbarConfig = await loadToolbarConfig();
    this._applyPerformanceMode();
    this._applyToolbarConfig();
    this._applyThemeAndLang();
    this._syncInkControls();
    this._bindUI();
    this._bindShortcuts();
    this._bindDragDropAndPaste();

    window.addEventListener('beforeunload', (e) => {
      if (!this._hasUnsavedChanges()) return;
      e.preventDefault();
      e.returnValue = '';
    });

    if (chrome.storage?.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        let updated = false;
        if (changes.theme && changes.theme.newValue && changes.theme.newValue !== this.theme) {
          this.theme = changes.theme.newValue;
          updated = true;
        }
        if (changes.lang && changes.lang.newValue && changes.lang.newValue !== this.lang) {
          this.lang = changes.lang.newValue;
          updated = true;
        }
        if (changes.paperInvert && Boolean(changes.paperInvert.newValue) !== this.paperInvert) {
          this.paperInvert = Boolean(changes.paperInvert.newValue);
          updated = true;
        }
        if (changes.lowEndMode && Boolean(changes.lowEndMode.newValue) !== this.lowEndMode) {
          this.lowEndMode = Boolean(changes.lowEndMode.newValue);
          this._applyPerformanceMode();
        }
        if (updated) this._applyThemeAndLang();
      });
    }

    const params = new URLSearchParams(window.location.search);
    const fileUrl = params.get('file');
    if (fileUrl) {
      this.sourceUrl = fileUrl;
      this.fileName = extractFilenameFromUrl(fileUrl);
      await this._loadFromUrl(fileUrl);
    }
  }

  _applyPerformanceMode() {
    if (this.lowEndMode) {
      document.documentElement.dataset.perf = 'low';
    } else {
      delete document.documentElement.dataset.perf;
    }
    const btn = document.getElementById('btn-low-end');
    if (btn) {
      btn.classList.toggle('active', this.lowEndMode);
      btn.setAttribute('aria-pressed', String(this.lowEndMode));
    }
    const liteDot = document.getElementById('overflow-lite-dot');
    if (liteDot) liteDot.classList.toggle('hidden', !this.lowEndMode);
    applyToolbarConfigToDom(document.getElementById('app'), this.toolbarConfig, this.lowEndMode);
    this.renderer.setLowEndMode(this.lowEndMode);
    this.overlay.setLowEndMode(this.lowEndMode);
  }

  _applyToolbarConfig() {
    const root = document.getElementById('app');
    applyToolbarConfigToDom(root, this.toolbarConfig, this.lowEndMode);

    const editBtn = document.getElementById('btn-edit-toggle');
    if (editBtn) {
      editBtn.classList.toggle('active', Boolean(this.toolbarConfig.editBarOpen));
      editBtn.setAttribute('aria-pressed', String(Boolean(this.toolbarConfig.editBarOpen)));
    }

    const fTbBtn = document.getElementById('btn-focus-tb-toggle');
    if (fTbBtn) {
      const show = Boolean(this.toolbarConfig.focusShowToolbar);
      fTbBtn.classList.toggle('active', show);
      fTbBtn.setAttribute('aria-pressed', String(show));
    }
    const fPos = this.toolbarConfig.focusToolbarPos || 'top';
    document.querySelectorAll('[data-focus-pos]').forEach((b) => {
      const active = b.dataset.focusPos === fPos;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });

    // Reparent pinnable topbar actions cleanly between #topbar-pinned-slot and their menu homes
    const pinnedSlot = document.getElementById('topbar-pinned-slot');
    const overflowSlot = document.getElementById('overflow-items-slot');
    const savePop = document.getElementById('save-popover');
    if (pinnedSlot && overflowSlot && savePop) {
      const pinnedSet = new Set(this.toolbarConfig.pinnedTopbar || []);
      const pinNodes = document.querySelectorAll('[data-pin]');
      pinNodes.forEach((node) => {
        const pinId = node.dataset.pin;
        if (pinnedSet.has(pinId)) {
          pinnedSlot.appendChild(node);
        } else if (pinId === 'save-copy' || pinId === 'print') {
          savePop.insertBefore(node, savePop.querySelector('.pop-sep'));
        } else {
          overflowSlot.appendChild(node);
        }
      });
    }

    // Show/hide edit toolbar slots per Layer 3 config
    const hiddenTools = new Set(this.toolbarConfig.hiddenTools || []);
    document.querySelectorAll('[data-tool-slot]').forEach((el) => {
      el.classList.toggle('hidden', hiddenTools.has(el.dataset.toolSlot));
    });

    this._renderQuickPenSlots();
    this._syncToolButtons(this.overlay.tool || 'select');
  }

  _renderQuickPenSlots() {
    const wrap = document.getElementById('quick-pen-slots');
    if (!wrap) return;
    wrap.textContent = '';
    const slots = this.toolbarConfig.penSlots || [];
    const curTool = this.overlay.tool;
    slots.forEach((slot, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isHl = slot.tool === 'highlight';
      const isMatch =
        curTool === slot.tool &&
        (isHl
          ? this.highlightColor.toLowerCase() === slot.color.toLowerCase() && Math.abs(this.highlightWidth - slot.width) < 1
          : this.drawColor.toLowerCase() === slot.color.toLowerCase() && Math.abs(this.strokeWidth - slot.width) < 0.25);
      btn.className = `quick-pen-btn${isHl ? ' is-hl' : ''}${isMatch ? ' active' : ''}`;
      btn.title = `${slot.label} (${slot.width}pt) — Right-click to save current pen`;
      const core = document.createElement('span');
      core.className = 'quick-pen-core';
      const dotSz = isHl ? 13 : Math.max(6, Math.min(14, Math.round(5 + slot.width * 1.1)));
      core.style.width = `${dotSz}px`;
      core.style.height = isHl ? '8px' : `${dotSz}px`;
      core.style.background = slot.color;
      core.style.opacity = isHl ? String(Math.max(0.55, slot.opacity)) : '1';
      btn.appendChild(core);

      btn.addEventListener('click', async () => {
        if (isHl) {
          this.highlightColor = slot.color;
          this.highlightWidth = slot.width;
          this.highlightOpacity = slot.opacity;
          this.overlay.setHighlightColor(slot.color);
          this.overlay.setHighlightWidth(slot.width);
          this.overlay.setHighlightOpacity(slot.opacity);
          this.overlay.setTool('highlight');
          this._syncToolButtons('highlight');
        } else {
          this.drawColor = slot.color;
          this.strokeWidth = slot.width;
          this.overlay.setColor(slot.color);
          this.overlay.setStrokeWidth(slot.width);
          this.overlay.setTool('draw');
          this._syncToolButtons('draw');
        }
        this._syncInkControls();
        this._renderQuickPenSlots();
      });

      btn.addEventListener('contextmenu', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const isCurrentHl = this.overlay.tool === 'highlight';
        const nextSlots = [...this.toolbarConfig.penSlots];
        nextSlots[idx] = {
          ...slot,
          tool: isCurrentHl ? 'highlight' : 'draw',
          color: isCurrentHl ? this.highlightColor : this.drawColor,
          width: isCurrentHl ? this.highlightWidth : this.strokeWidth,
          opacity: isCurrentHl ? this.highlightOpacity : 1.0,
        };
        this.toolbarConfig = await saveToolbarConfig({ ...this.toolbarConfig, penSlots: nextSlots });
        this._renderQuickPenSlots();
      });

      wrap.appendChild(btn);
    });
  }

  _closeAllPopovers(exceptId = null) {
    document.querySelectorAll('.studio-popover').forEach((pop) => {
      if (pop.id !== exceptId) pop.classList.add('hidden');
    });
    document.querySelectorAll('[aria-haspopup="true"]').forEach((btn) => {
      if (exceptId && btn.dataset.controls === exceptId) return;
      btn.setAttribute('aria-expanded', 'false');
    });
    if (exceptId !== 'ink-subbar' && this.toolbarConfig.propsMode === 'popover') {
      this._propsPopoverOpen = false;
      document.getElementById('ink-subbar')?.classList.add('hidden');
      document.getElementById('btn-active-props')?.classList.remove('open');
    }
    if (!exceptId) this._activePopover = null;
  }

  _togglePopover(popoverId, triggerBtn) {
    const pop = document.getElementById(popoverId);
    if (!pop) return;
    const willOpen = pop.classList.contains('hidden');
    this._closeAllPopovers(willOpen ? popoverId : null);
    pop.classList.toggle('hidden', !willOpen);
    if (triggerBtn) triggerBtn.setAttribute('aria-expanded', String(willOpen));
    this._activePopover = willOpen ? popoverId : null;
  }

  _applyThemeAndLang() {
    const tr = getStrings(this.lang);
    const tips = tr.tooltips;
    document.documentElement.lang = this.lang;
    document.documentElement.dir = tr.dir;
    document.documentElement.dataset.theme = this.theme;
    // Keep PDF viewport strictly LTR so PDF.js canvas glyph coordinates are never mirrored
    this.scrollContainer.dir = 'ltr';
    this.pagesContainer.dir = 'ltr';
    this.scrollContainer.classList.toggle('paper-invert', this.paperInvert);

    document.querySelectorAll('#lang-switch .lang-opt').forEach((btn) => {
      const active = btn.dataset.lang === this.lang;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    document.getElementById('lang-switch').setAttribute('aria-label', tr.langSwitchAria);

    const setTxt = (id, val) => { const el = document.getElementById(id); if (el && val !== undefined) el.textContent = val; };
    setTxt('lbl-low-end', tr.lowEndLabel);
    setTxt('lbl-exit-focus', tr.focusExitFullscreen);
    setTxt('lbl-focus-tb-toggle', tr.focusToggleToolbar);
    const hideTbBtn = document.getElementById('btn-editbar-focus-hide');
    if (hideTbBtn) hideTbBtn.title = tr.focusHideToolbar;
    const exitFsBtn = document.getElementById('btn-editbar-exit-focus');
    if (exitFsBtn) exitFsBtn.title = tr.focusExitFullscreen;
    const focusTbBtn = document.getElementById('btn-focus-tb-toggle');
    if (focusTbBtn) focusTbBtn.title = tr.focusShowToolbarOpt;
    const posTitleMap = { top: tr.focusPosTop, left: tr.focusPosLeft, right: tr.focusPosRight };
    document.querySelectorAll('[data-focus-pos]').forEach((b) => {
      if (posTitleMap[b.dataset.focusPos]) b.title = posTitleMap[b.dataset.focusPos];
    });
    setTxt('btn-fit-width', tr.fitWidth);
    setTxt('btn-fit-page', tr.fitPage);
    setTxt('btn-save', tr.save);
    setTxt('lbl-save-copy', tr.saveCopy);
    setTxt('lbl-print', tr.print);
    setTxt('lbl-open-file', tr.openFile);
    setTxt('lbl-theme', tr.theme);
    setTxt('lbl-invert', tr.invert);
    setTxt('lbl-cmd-palette', tr.commandPalette);
    setTxt('lbl-bypass', tr.bypassChrome);
    setTxt('lbl-customize-toolbar', tips.customizeToolbar);
    setTxt('lbl-ocr-studio-open', tr.ocr.openStudioBtn);
    setTxt('lbl-ocr-models-open', tr.ocr.manageModelsBtn);
    setTxt('lbl-pro-ocr', tr.ocr.cardTitle);
    setTxt('lbl-pro-ocr-desc', tr.ocr.cardDesc);
    setTxt('btn-pro-ocr-studio', tr.ocr.openStudioBtn);
    setTxt('btn-pro-ocr-region', tr.ocr.regionSnipBtn);
    setTxt('btn-pro-math-pad', tr.tools.math);
    setTxt('btn-pro-ocr-models', tr.ocr.manageModelsBtn);
    setTxt('lbl-insert-page', tr.pages.insertPageMenu);
    setTxt('lbl-add-bookmark-menu', tr.bookmarks.addCurrentMenu);
    setTxt('lbl-delete-current-page', tr.pages.deleteCurrentMenu);
    setTxt('lbl-trusted-folders', tr.saveFlow.trustedFoldersBtn);
    setTxt('btn-welcome-new-notebook', tr.pages.newNotebookBtn);
    setTxt('btn-welcome-ocr', tr.tools.ocr);
    setTxt('unsaved-title', tr.unsavedModal.title);
    setTxt('unsaved-body', tr.unsavedModal.body);
    setTxt('unsaved-cancel', tr.cancel);
    setTxt('unsaved-discard', tr.unsavedModal.discard);
    setTxt('unsaved-save', tr.unsavedModal.saveAndContinue);
    setTxt('tf-title', tr.saveFlow.trustedFoldersTitle);
    setTxt('tf-desc', tr.saveFlow.trustedFoldersDesc);
    setTxt('tf-done', tr.done);
    setTxt('tf-add', tr.saveFlow.addFolderBtn);
    document.getElementById('dirty-dot').title = tr.unsaved;
    document.getElementById('btn-err-pick').textContent = tr.openFile;
    document.getElementById('btn-err-bypass').textContent = tr.bypassChrome;
    document.getElementById('welcome-title').textContent = tr.welcomeTitle;
    document.getElementById('welcome-sub').textContent = tr.welcomeSub;
    document.getElementById('btn-welcome-open').textContent = tr.openFile;
    document.getElementById('welcome-hint').textContent = tr.dropHint;
    document.getElementById('welcome-tip').textContent = tr.fileAccessTip;
    document.getElementById('find-input').placeholder = tr.searchPlaceholder;
    document.getElementById('ltab-thumbs').textContent = tr.leftTabs.thumbs;
    document.getElementById('ltab-bookmarks').textContent = tr.leftTabs.bookmarks;
    document.getElementById('ltab-preflight').textContent = tr.leftTabs.preflight;
    document.getElementById('rtab-pro').textContent = tr.rightTabs.pro;
    document.getElementById('rtab-comments').textContent = tr.rightTabs.comments;
    document.getElementById('rtab-props').textContent = tr.rightTabs.props;
    document.getElementById('btn-run-preflight').textContent = tr.proPreflightRun;
    document.getElementById('lbl-pro-compress').textContent = tr.proCompress;
    document.getElementById('btn-pro-compress').textContent = tr.proCompressRun;
    document.getElementById('opt-light').textContent = tr.proPresetLight;
    document.getElementById('opt-balanced').textContent = tr.proPresetBalanced;
    document.getElementById('opt-extreme').textContent = tr.proPresetExtreme;
    document.getElementById('lbl-pro-export').textContent = tr.proExport;
    document.getElementById('btn-pro-docx').textContent = tr.proExportDocx;
    document.getElementById('btn-pro-md').textContent = tr.proExportMd;
    document.getElementById('btn-pro-html').textContent = tr.proExportHtml;
    document.getElementById('btn-pro-txt').textContent = tr.proExportTxt;
    document.getElementById('lbl-pro-wm').textContent = tr.proWatermark;
    document.getElementById('pro-wm-text').placeholder = tr.proWatermarkText;
    document.getElementById('btn-pro-wm').textContent = tr.proWatermarkRun;
    document.getElementById('lbl-pro-bates').textContent = tr.proBates;
    document.getElementById('pro-bates-prefix').placeholder = tr.proBatesPrefix;
    document.getElementById('pro-bates-header').placeholder = tr.proBatesHeader;
    document.getElementById('pro-bates-footer').placeholder = tr.proBatesFooter;
    document.getElementById('lbl-bates-pn').textContent = tr.proBatesPageNums;
    document.getElementById('btn-pro-bates').textContent = tr.proBatesRun;
    document.getElementById('lbl-pro-sanitize').textContent = tr.proSanitize;
    document.getElementById('btn-pro-sanitize').textContent = tr.proSanitizeRun;
    document.getElementById('btn-pro-summary').textContent = tr.proSummaryRun;
    document.getElementById('lbl-prop-title').textContent = tr.propsTitle;
    document.getElementById('lbl-prop-author').textContent = tr.propsAuthor;
    document.getElementById('lbl-prop-subject').textContent = tr.propsSubject;
    document.getElementById('lbl-prop-keywords').textContent = tr.propsKeywords;
    document.getElementById('btn-props-apply').textContent = tr.propsApply;
    document.getElementById('pw-title').textContent = tr.passwordTitle;
    document.getElementById('pw-prompt').textContent = tr.passwordPrompt;
    document.getElementById('pw-input').placeholder = tr.passwordPlaceholder;
    document.getElementById('pw-cancel').textContent = tr.cancel;
    document.getElementById('pw-submit').textContent = tr.open;
    document.getElementById('stamp-title').textContent = tr.stampTitle;
    document.getElementById('stamp-custom-text').placeholder = tr.stampCustomPlaceholder;
    document.getElementById('stamp-apply').textContent = tr.stampApply;
    document.getElementById('cmd-input').placeholder = tr.cmdPlaceholder;

    // 5-level Pen Stabilizer, Freehand Highlighter & Dual-mode Eraser labels
    document.getElementById('lbl-ink-colors').textContent = tr.ink.inkColors;
    document.getElementById('lbl-pen-size').textContent = tr.ink.penSize;
    document.getElementById('lbl-stabilizer').textContent = tr.ink.stabilizer;
    document.getElementById('btn-stabilizer-toggle').title = tr.ink.stabilizerTip;
    document.getElementById('lbl-stabilizer-state').textContent = this.stabilizerEnabled ? tr.ink.stabOn : tr.ink.stabOff;
    document.getElementById('opt-stab-vlow').textContent = tr.ink.stabVeryLow;
    document.getElementById('opt-stab-low').textContent = tr.ink.stabLow;
    document.getElementById('opt-stab-med').textContent = tr.ink.stabMed;
    document.getElementById('opt-stab-high').textContent = tr.ink.stabHigh;
    document.getElementById('opt-stab-vhigh').textContent = tr.ink.stabVeryHigh;
    document.getElementById('lbl-pressure').textContent = tr.ink.pressure;
    document.getElementById('btn-pressure-toggle').title = tr.ink.pressureTip;
    document.getElementById('lbl-pressure-state').textContent = this.pressureEnabled ? tr.ink.stabOn : tr.ink.stabOff;
    document.getElementById('btn-pres-25').title = tr.ink.presSubtleTip;
    document.getElementById('btn-pres-50').title = tr.ink.presNaturalTip;
    document.getElementById('btn-pres-72').title = tr.ink.presFountainTip;
    document.getElementById('btn-pres-92').title = tr.ink.presCalligraphyTip;
    this._syncPressureHint();
    document.getElementById('lbl-hl-colors').textContent = tr.ink.hlColors;
    document.getElementById('lbl-hl-opacity').textContent = tr.ink.hlOpacity;
    document.getElementById('lbl-hl-width').textContent = tr.ink.hlWidth;
    document.getElementById('lbl-hl-horizontal').textContent = tr.ink.hlHorizontal;
    document.getElementById('btn-hl-horizontal-toggle').title = tr.ink.hlHorizontalTip;
    document.getElementById('lbl-hl-horizontal-state').textContent = this.highlightHorizontal ? tr.ink.stabOn : tr.ink.stabOff;
    document.getElementById('highlight-subcontrols').title = tr.ink.hlTip;
    document.getElementById('lbl-eraser-mode').textContent = tr.ink.eraserMode;
    document.getElementById('btn-eraser-partial').textContent = tr.ink.eraserPartial;
    document.getElementById('btn-eraser-partial').title = tr.ink.eraserPartialTip;
    document.getElementById('btn-eraser-stroke').textContent = tr.ink.eraserStroke;
    document.getElementById('btn-eraser-stroke').title = tr.ink.eraserStrokeTip;
    document.getElementById('lbl-eraser-size').textContent = tr.ink.eraserSize;

    // Tooltips
    const titleMap = {
      'btn-toggle-left': tips.toggleLeft,
      'btn-toggle-right': tips.toggleRight,
      'btn-open-file': tips.openFile,
      'btn-prev-page': tips.prevPage,
      'btn-next-page': tips.nextPage,
      'page-input': tips.pageInput,
      'btn-zoom-out': tips.zoomOut,
      'btn-zoom-in': tips.zoomIn,
      'btn-find': tips.find,
      'btn-low-end': tips.lowEnd,
      'btn-focus-mode': tips.focusMode,
      'btn-invert': tips.invert,
      'btn-theme': tips.theme,
      'btn-print': tips.print,
      'btn-save': tips.save,
      'btn-save-copy': tips.saveCopy,
      'btn-cmd-palette': tips.cmdPalette,
      'btn-bypass': tips.bypass,
      'btn-undo': tips.undo,
      'btn-redo': tips.redo,
      'btn-rot-ccw': tips.rotateCCW,
      'btn-rot-cw': tips.rotateCW,
      'tool-color': tips.color,
      'tool-stroke': tips.stroke,
      'tool-font-size': tips.fontSize,
      'btn-tool-rect': tips.rect,
      'btn-tool-ellipse': tips.ellipse,
      'btn-tool-line': tips.line,
      'btn-tool-arrow': tips.arrow,
      'btn-edit-toggle': tips.editToggle,
      'btn-overflow-menu': tips.overflow,
      'btn-save-menu': tips.saveMenu,
      'btn-zoom-menu': tips.zoomMenu,
      'btn-tool-math': tips.math,
      'btn-tool-ocr-region': tips['ocr-region'],
      'btn-ocr-menu': tips.ocrStudio,
      'btn-shapes-primary': tips.shapes,
      'btn-insert-menu': tips.insert,
      'btn-active-props': tips.activeProps,
      'find-close': tips.close,
    };
    for (const [id, tip] of Object.entries(titleMap)) {
      const el = document.getElementById(id);
      if (el && tip) el.title = tip;
    }

    document.querySelectorAll('.tool-btn[data-tool]').forEach((btn) => {
      const key = btn.dataset.tool;
      if (tips[key]) btn.title = tips[key];
    });

    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const [group, key] = el.dataset.i18n.split('.');
      if (tr[group]?.[key]) el.textContent = tr[group][key];
    });

    this.overlay.updateLabels();
    this._syncSaveStatusIndicator();
    this._markCommentsDirty();
    if (this.store.pages.length) {
      this._populateProperties();
      this._renderBookmarks();
      if (this._isThumbsVisible()) this._renderThumbnails();
    }
  }

  async _loadFromUrl(url) {
    this._setLoading(true);
    document.getElementById('error-banner').classList.add('hidden');
    try {
      let bytes;
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        bytes = new Uint8Array(await res.arrayBuffer());
      } catch {
        const resp = await chrome.runtime.sendMessage({ type: 'FETCH_PDF', url });
        if (!resp?.ok) throw new Error(resp?.error || 'Could not fetch PDF');
        bytes = base64ToBytes(resp.dataBase64);
      }
      await this.loadBytes(bytes, this.fileName);
    } catch (err) {
      this._setLoading(false);
      document.getElementById('welcome-screen').classList.add('hidden');
      document.getElementById('error-message').textContent = `${getStrings(this.lang).loadError}: ${err.message}`;
      document.getElementById('error-banner').classList.remove('hidden');
    }
  }

  async loadBytes(bytes, name = this.fileName, password = undefined, { fileHandle = null, preserveSourceUrl = false, preserveOriginFingerprint = false, markDirty = false } = {}) {
    this._setLoading(true);
    document.getElementById('error-banner').classList.add('hidden');
    const incoming = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const prevState = {
      rawByteLength: this.rawByteLength,
      fileName: this.fileName,
      fileHandle: this.fileHandle,
      sourceUrl: this.sourceUrl,
      originFp: this._originFingerprint,
    };

    try {
      const extracted = await extractEditableStateFromPdf(incoming);
      const baseBytes = extracted.cleanBytes;

      await this.renderer.openBuffer(baseBytes, {
        password,
        onPassword: (updatePassword, reason) => {
          this._promptPassword(reason === 2).then((pw) => {
            if (pw !== null) updatePassword(pw);
          });
        },
      });

      this._editingBookmarkId = null;
      this._commitBookmarkRenameFn = null;

      this.rawByteLength = incoming.byteLength;
      this.fileName = name;
      this.fileHandle = fileHandle || null;
      if (!preserveSourceUrl && this.sourceUrl) {
        const curInfo = canonicalizeLocalFileUrl(this.sourceUrl);
        if (curInfo && curInfo.fileName.toLowerCase() !== String(name).normalize('NFC').toLowerCase()) {
          this.sourceUrl = '';
        }
      }
      if (!preserveOriginFingerprint) {
        this._originFingerprint = await computeBufferFingerprint(incoming).catch(() => null);
      }
      if (!this.fileHandle && this.sourceUrl) {
        const urlInfo = canonicalizeLocalFileUrl(this.sourceUrl);
        if (urlInfo) {
          this.fileHandle = await recallFileHandle(urlInfo.key);
        }
      }
      this._syncSaveStatusIndicator();
      document.getElementById('file-name').textContent = name;
      document.title = `${name} — AlasPDF`;

      // Restore persisted paper tone (`template`) metadata onto pages so Dark Slate never flips in Night PDF mode
      if (extracted.hasEditableState && Array.isArray(extracted.pages)) {
        for (let i = 0; i < extracted.pages.length && i < this.store.pages.length; i++) {
          const tpl = extracted.pages[i]?.template;
          if (tpl && tpl.paperColor) {
            this.store.pages[i].template = { ...tpl };
            const slotEl = this.renderer.slots.get(this.store.pages[i].id)?.el;
            if (slotEl) slotEl.dataset.paperTone = tpl.paperColor;
          }
        }
      }

      let restoredCount = 0;
      if (extracted.hasEditableState) {
        restoredCount = this.store.restoreEditableAnnotations(extracted.pages);
      }
      if (markDirty) {
        this.store.markDirty();
      }

      document.getElementById('welcome-screen').classList.add('hidden');
      this.scrollContainer.classList.remove('hidden');
      this.finder.clearCache();

      const fit = Math.min(1.35, this.renderer.computeFitWidthScale());
      this.renderer.setScale(fit, true);
      if (restoredCount > 0) {
        this.overlay.renderAll();
        this.toast(getStrings(this.lang).restoredEditableToast(restoredCount), 'ok');
      }
      this._updateZoomLabel();
      this._updatePageInfo();
      this._populateProperties();
      this._renderThumbnails();
      this._renderBookmarks();
      this._markCommentsDirty();
    } catch (err) {
      // Restore prior header/handle metadata cleanly on cancelled password or corrupt PDF
      this.rawByteLength = prevState.rawByteLength;
      this.fileName = prevState.fileName;
      this.fileHandle = prevState.fileHandle;
      this.sourceUrl = prevState.sourceUrl;
      this._originFingerprint = prevState.originFp;
      this._syncSaveStatusIndicator();
      this.toast(`${getStrings(this.lang).loadError}: ${err.message}`, 'err');
    } finally {
      this._setLoading(false);
    }
  }

  _hasAnyAnnotations() {
    return Object.values(this.store.annotationsByPage || {}).some((list) => Array.isArray(list) && list.length > 0);
  }

  async _getWorkingPdfBytes() {
    if (!this.renderer.sourceBuffers.length) return null;
    if (!this.store.isDirty && !this._hasAnyAnnotations() && this.renderer.sourceBuffers.length === 1) {
      return this.renderer.sourceBuffers[0];
    }
    return await savePdf({ sourcePdfBuffers: this.renderer.sourceBuffers, store: this.store, editable: false });
  }

  _makeCopyFileName() {
    const base = String(this.fileName || 'document.pdf');
    if (/\.pdf$/i.test(base)) {
      return base.replace(/\.pdf$/i, '-copy.pdf');
    }
    return `${base}-copy.pdf`;
  }

  _hasUnsavedChanges() {
    return this.store.pages.length > 0 && (this.store.isDirty || this.overlay.hasActiveEditorWithDraft());
  }

  _syncSaveStatusIndicator() {
    const saveBtn = document.getElementById('btn-save');
    if (!saveBtn) return;
    const tr = getStrings(this.lang);
    saveBtn.title = this.fileHandle ? tr.saveFlow.overwriteReadyTip : tr.saveFlow.pickPathTip;
    saveBtn.classList.toggle('save-linked', Boolean(this.fileHandle));
  }

  _isAnyModalOpen() {
    if (
      this.mathPadModal.modal ||
      this.pageInsertModal.modal ||
      this.organizeView.modal ||
      this.customizeModal.modal ||
      this.ocrModal.modal ||
      this.signatureModal.modal
    ) {
      return true;
    }
    for (const id of ['password-modal', 'stamp-modal', 'cmd-modal', 'unsaved-modal', 'trusted-folders-modal']) {
      const el = document.getElementById(id);
      if (el && !el.classList.contains('hidden')) return true;
    }
    return false;
  }

  _confirmUnsavedChanges(onProceed, { isPickerAction = false } = {}) {
    if (!this._hasUnsavedChanges()) {
      onProceed();
      return;
    }
    const modal = document.getElementById('unsaved-modal');
    if (!modal) {
      onProceed();
      return;
    }
    const closeBtn = document.getElementById('unsaved-close');
    const cancelBtn = document.getElementById('unsaved-cancel');
    const discardBtn = document.getElementById('unsaved-discard');
    const saveBtn = document.getElementById('unsaved-save');
    const tr = getStrings(this.lang);
    const setBusy = (busy) => {
      closeBtn.disabled = busy;
      cancelBtn.disabled = busy;
      discardBtn.disabled = busy;
      saveBtn.disabled = busy;
      saveBtn.textContent = busy ? tr.saving : tr.unsavedModal.saveAndContinue;
    };
    setBusy(false);
    const close = () => modal.classList.add('hidden');
    closeBtn.onclick = close;
    cancelBtn.onclick = close;
    discardBtn.onclick = () => {
      close();
      onProceed();
    };
    saveBtn.onclick = async () => {
      setBusy(true);
      try {
        const saved = await this._saveEditableInPlace();
        if (saved) {
          close();
          if (isPickerAction) {
            // Avoid expired transient user activation blocking showOpenFilePicker after async save
            this.toast(tr.saveFlow.savedClickOpenToast, 'ok', {
              actionLabel: tr.saveFlow.openAgainBtn,
              durationMs: 7000,
              onAction: () => onProceed(),
            });
          } else {
            onProceed();
          }
        }
      } finally {
        setBusy(false);
      }
    };
    modal.classList.remove('hidden');
  }

  // Inverted Two-Phase Default Save (Ctrl+S):
  // Phase 1 (inside hot user gesture, BEFORE `await savePdf`) acquires, authorizes, and verifies
  // that the backing file still exists (and matches origin fingerprint!) — zero File Explorer popup on overwrite!
  // Phase 2 serializes the editable PDF and atomically writes bytes using captured `saveRev`.
  async _saveEditableInPlace() {
    if (!this.store.pages.length || this._isSaving) return false;
    this._isSaving = true;
    this.overlay.commitActiveEditor();
    if (typeof this._commitBookmarkRenameFn === 'function') this._commitBookmarkRenameFn();

    const btn = document.getElementById('btn-save');
    const copyBtn = document.getElementById('btn-save-copy');
    const tr = getStrings(this.lang);
    const urlInfo = canonicalizeLocalFileUrl(this.sourceUrl);
    const saveRev = this.store._currentRev;

    btn.disabled = true;
    copyBtn.disabled = true;
    try {
      let targetHandle = null;
      let fileWasDeleted = false;
      let startInHandle = null;
      let pickedViaDialog = false;
      let resolvedDirHandle = null;

      if (!this.fileHandle && urlInfo) {
        this.fileHandle = await recallFileHandle(urlInfo.key);
      }

      if (this.fileHandle) {
        const permOk = await ensureReadWritePermission(this.fileHandle);
        if (!permOk) {
          this.toast(tr.saveFlow.permissionDenied, 'err');
          return false;
        }
        const check = await verifyFileHandleExists(this.fileHandle);
        if (check.exists) {
          // Guard against silently clobbering external disk modifications
          if (this._originFingerprint && check.file) {
            const diskFp = await computeFileFingerprint(check.file).catch(() => null);
            if (diskFp && !fingerprintsMatch(diskFp, this._originFingerprint)) {
              const proceed = typeof window.confirm === 'function'
                ? window.confirm(tr.saveFlow.externalChangeConfirm)
                : false;
              if (!proceed) return false;
            }
          }
          targetHandle = this.fileHandle;
        } else {
          if (urlInfo) await forgetFileHandle(urlInfo.key);
          this.fileHandle = null;
          this._syncSaveStatusIndicator();
          fileWasDeleted = true;
          this.toast(tr.saveFlow.fileDeletedFallback, 'err');
        }
      }

      if (!targetHandle && urlInfo && !fileWasDeleted) {
        const dirMatch = await resolveFileInTrustedDirs(urlInfo, this._originFingerprint, null, { promptPermission: true });
        if (dirMatch.status === 'matched') {
          const permOk = await ensureReadWritePermission(dirMatch.handle);
          if (permOk) {
            targetHandle = dirMatch.handle;
            resolvedDirHandle = dirMatch.dirHandle;
          }
        } else if (dirMatch.status === 'conflict') {
          this.toast(tr.saveFlow.fingerprintConflict, 'err');
        } else if (dirMatch.status === 'missing') {
          fileWasDeleted = true;
          startInHandle = dirMatch.parentDirHandle || dirMatch.dirHandle || null;
          this.toast(tr.saveFlow.fileDeletedFallback, 'err');
        }
      }

      let useDownloadFallback = false;
      if (!targetHandle) {
        if (typeof window.showSaveFilePicker === 'function') {
          try {
            targetHandle = await window.showSaveFilePicker({
              id: 'alaspdf-save',
              suggestedName: sanitizeSuggestedFilename(this.fileName),
              startIn: startInHandle || 'documents',
              types: [{ description: 'PDF Document', accept: { 'application/pdf': ['.pdf'] } }],
            });
            pickedViaDialog = true;
          } catch (err) {
            if (err && err.name === 'AbortError') return false;
            throw err;
          }
        } else {
          useDownloadFallback = true;
        }
      }

      btn.textContent = tr.saving;
      const out = await savePdf({
        sourcePdfBuffers: this.renderer.sourceBuffers,
        store: this.store,
        editable: true,
      });
      if (!out || out.byteLength < 100) {
        throw new Error('Generated PDF buffer is empty or invalid');
      }

      if (useDownloadFallback) {
        this._triggerDownload(out, sanitizeSuggestedFilename(this.fileName), 'application/pdf');
        this.rawByteLength = out.byteLength;
        this._originFingerprint = await computeBufferFingerprint(out).catch(() => null);
        this.store.markSaved(saveRev);
        this._populateProperties();
        this.toast(tr.saveFlow.pickerUnavailable, 'ok');
        return true;
      }

      try {
        await writeBytesToFileHandle(targetHandle, out);
      } catch (err) {
        if (err && err.name === 'NotFoundError') {
          if (urlInfo) await forgetFileHandle(urlInfo.key);
          this.fileHandle = null;
          this._syncSaveStatusIndicator();
          this.toast(tr.saveFlow.fileDeletedFallback, 'err');
          return false;
        }
        throw err;
      }

      this.fileHandle = targetHandle;
      this.rawByteLength = out.byteLength;
      this._originFingerprint = await computeBufferFingerprint(out).catch(() => null);

      const savedName = targetHandle.name || this.fileName;
      const matchesSourceName = Boolean(
        urlInfo && (urlInfo.isWindowsDrive
          ? savedName.normalize('NFC').toLowerCase() === urlInfo.fileName.toLowerCase()
          : savedName.normalize('NFC') === urlInfo.fileName)
      );
      if (matchesSourceName && !pickedViaDialog) {
        await rememberFileHandle(urlInfo.key, targetHandle);
      } else if (matchesSourceName && pickedViaDialog && !fileWasDeleted) {
        await rememberFileHandle(urlInfo.key, targetHandle);
      } else if (!matchesSourceName) {
        this.fileName = savedName;
        this.sourceUrl = '';
        document.getElementById('file-name').textContent = this.fileName;
        document.title = `${this.fileName} — AlasPDF`;
      }

      this.store.markSaved(saveRev);
      this._syncSaveStatusIndicator();
      this._populateProperties();

      if (pickedViaDialog && urlInfo && matchesSourceName && !resolvedDirHandle && typeof window.showDirectoryPicker === 'function') {
        this.toast(tr.saveFlow.linkFolderHint, 'ok', {
          actionLabel: tr.saveFlow.linkFolderBtn,
          durationMs: 7000,
          onAction: async () => {
            try {
              const dir = await window.showDirectoryPicker({
                id: 'alaspdf-workspace',
                mode: 'readwrite',
                startIn: targetHandle,
              });
              await addTrustedDir(dir, urlInfo.segments.slice(0, -1));
              this.toast(tr.saveFlow.folderAddedToast, 'ok');
            } catch (err) {
              if (err && err.name !== 'AbortError') {
                this.toast(tr.saveFlow.folderDeniedErr, 'err');
              }
            }
          },
        });
      } else if (!pickedViaDialog) {
        this.toast(tr.saveFlow.savedDirectToast, 'ok');
      } else if (!matchesSourceName) {
        this.toast(tr.saveFlow.renameSavedToast(savedName), 'ok');
      } else {
        this.toast(tr.savedEditableToast, 'ok');
      }
      return true;
    } catch (err) {
      this.toast(err?.message || 'Save failed', 'err');
      return false;
    } finally {
      this._isSaving = false;
      btn.textContent = tr.save;
      btn.disabled = false;
      copyBtn.disabled = false;
      this._syncSaveStatusIndicator();
    }
  }

  async _saveAsNewCopy() {
    if (!this.store.pages.length || this._isSaving) return false;
    this._isSaving = true;
    this.overlay.commitActiveEditor();
    if (typeof this._commitBookmarkRenameFn === 'function') this._commitBookmarkRenameFn();

    const btn = document.getElementById('btn-save');
    const copyBtn = document.getElementById('btn-save-copy');
    const copyLbl = document.getElementById('lbl-save-copy');
    const tr = getStrings(this.lang);
    btn.disabled = true;
    copyBtn.disabled = true;
    try {
      const copyName = sanitizeSuggestedFilename(this._makeCopyFileName());
      let targetHandle = null;
      if (typeof window.showSaveFilePicker === 'function') {
        try {
          targetHandle = await window.showSaveFilePicker({
            id: 'alaspdf-save-copy',
            suggestedName: copyName,
            types: [{ description: 'PDF Document', accept: { 'application/pdf': ['.pdf'] } }],
          });
        } catch (err) {
          if (err && err.name === 'AbortError') return false;
          throw err;
        }
      }

      if (copyLbl) copyLbl.textContent = tr.saving;
      const out = await savePdf({
        sourcePdfBuffers: this.renderer.sourceBuffers,
        store: this.store,
        editable: false,
      });

      if (targetHandle) {
        await writeBytesToFileHandle(targetHandle, out);
      } else {
        this._triggerDownload(out, copyName, 'application/pdf');
      }
      this.toast(tr.savedCopyToast, 'ok');
      return true;
    } catch (err) {
      this.toast(err?.message || 'Save copy failed', 'err');
      return false;
    } finally {
      this._isSaving = false;
      if (copyLbl) copyLbl.textContent = tr.saveCopy;
      btn.disabled = false;
      copyBtn.disabled = false;
    }
  }

  async _pickLocalPdfFile() {
    this._confirmUnsavedChanges(async () => {
      if (typeof window.showOpenFilePicker === 'function') {
        try {
          const [handle] = await window.showOpenFilePicker({
            multiple: false,
            types: [{ description: 'PDF Document', accept: { 'application/pdf': ['.pdf'] } }],
          });
          if (!handle) return;
          const f = await handle.getFile();
          const buf = new Uint8Array(await f.arrayBuffer());
          this.sourceUrl = '';
          await this.loadBytes(buf, f.name, undefined, { fileHandle: handle });
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }
      document.getElementById('file-open-input').click();
    }, { isPickerAction: true });
  }

  _triggerDownload(bytes, filename, mime = 'application/pdf') {
    const blob = new Blob([bytes], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  _syncToolButtons(tool) {
    document.querySelectorAll('.tool-btn[data-tool]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tool === tool);
    });
    document.querySelectorAll('[data-focus-tool]').forEach((b) => {
      b.classList.toggle('active', b.dataset.focusTool === tool);
    });
    const isShape = ['rect', 'ellipse', 'line', 'arrow'].includes(tool);
    if (isShape) this._activeShapeTool = tool;
    document.getElementById('btn-shapes-primary')?.classList.toggle('active', isShape);

    const subbar = document.getElementById('ink-subbar');
    const drawGroup = document.getElementById('draw-subcontrols');
    const hlGroup = document.getElementById('highlight-subcontrols');
    const eraserGroup = document.getElementById('eraser-subcontrols');
    const textGroup = document.getElementById('text-subcontrols');
    const isDraw = tool === 'draw' || isShape || tool === 'underline' || tool === 'strikeout';
    const isHl = tool === 'highlight';
    const isEraser = tool === 'eraser';
    const isText = tool === 'text';
    const hasSubcontrols = isDraw || isHl || isEraser || isText;

    drawGroup.classList.toggle('hidden', !isDraw);
    hlGroup.classList.toggle('hidden', !isHl);
    eraserGroup.classList.toggle('hidden', !isEraser);
    if (textGroup) textGroup.classList.toggle('hidden', !isText);

    if (this.toolbarConfig.propsMode === 'docked') {
      subbar.classList.toggle('hidden', !hasSubcontrols);
    } else {
      subbar.classList.toggle('hidden', !hasSubcontrols || !this._propsPopoverOpen);
    }

    const propsBtn = document.getElementById('btn-active-props');
    if (propsBtn) {
      propsBtn.classList.toggle('hidden', !hasSubcontrols);
      propsBtn.classList.toggle('open', hasSubcontrols && !subbar.classList.contains('hidden'));
    }

    document.getElementById('tool-color').value = isHl ? this.highlightColor : this.drawColor;
    this._updateActivePropsSummary(tool);
    this._renderQuickPenSlots();
    this.renderer.setSuspendTextLayer(tool !== 'select');
  }

  _updateActivePropsSummary(tool = this.overlay.tool) {
    const dot = document.getElementById('active-props-dot');
    const summary = document.getElementById('active-props-summary');
    const drawInd = document.getElementById('draw-color-indicator');
    const hlInd = document.getElementById('hl-color-indicator');
    if (drawInd) drawInd.style.background = this.drawColor;
    if (hlInd) hlInd.style.background = this.highlightColor;
    if (!dot || !summary) return;
    if (tool === 'highlight') {
      dot.style.background = this.highlightColor;
      summary.textContent = `${this.highlightWidth}pt · ${Math.round(this.highlightOpacity * 100)}%${this.highlightHorizontal ? ' · ━' : ''}`;
    } else if (tool === 'eraser') {
      dot.style.background = this.eraserMode === 'stroke' ? '#f59e0b' : '#e11d48';
      summary.textContent = `${this.eraserSize.toFixed(1)}pt`;
    } else if (tool === 'text') {
      dot.style.background = this.drawColor;
      summary.textContent = `${this.overlay.fontSize || 15}pt`;
    } else {
      dot.style.background = this.drawColor;
      summary.textContent = `${this.strokeWidth.toFixed(1)}pt`;
    }
  }

  _syncInkControls() {
    const tr = getStrings(this.lang);
    const stabBtn = document.getElementById('btn-stabilizer-toggle');
    stabBtn.classList.toggle('active', this.stabilizerEnabled);
    stabBtn.setAttribute('aria-pressed', String(this.stabilizerEnabled));
    document.getElementById('lbl-stabilizer-state').textContent = this.stabilizerEnabled ? tr.ink.stabOn : tr.ink.stabOff;

    const stabSel = document.getElementById('stabilizer-strength');
    stabSel.value = this.stabilizerStrength;
    stabSel.disabled = !this.stabilizerEnabled;

    // Sync Pen Pressure Sensitivity toggle, slider, and recommended sweet-spot dots
    const presBtn = document.getElementById('btn-pressure-toggle');
    presBtn.classList.toggle('active', this.pressureEnabled);
    presBtn.setAttribute('aria-pressed', String(this.pressureEnabled));
    document.getElementById('lbl-pressure-state').textContent = this.pressureEnabled ? tr.ink.stabOn : tr.ink.stabOff;
    const presSlider = document.getElementById('pressure-sensitivity-slider');
    presSlider.value = String(this.pressureSensitivity);
    presSlider.disabled = !this.pressureEnabled;
    document.getElementById('pressure-slider-box').classList.toggle('disabled', !this.pressureEnabled);
    document.getElementById('pressure-sensitivity-val').textContent = `${Math.round(this.pressureSensitivity)}%`;
    document.querySelectorAll('#pressure-spots .pressure-spot').forEach((dot) => {
      const targetVal = Number(dot.dataset.pressureVal);
      const isMatch = Math.abs(this.pressureSensitivity - targetVal) <= 2;
      dot.classList.toggle('active', isMatch);
      dot.setAttribute('aria-pressed', String(isMatch));
    });
    this._syncPressureHint();

    // Sync fine-grained pen width slider & dropdown
    document.getElementById('draw-width-slider').value = String(this.strokeWidth);
    document.getElementById('draw-width-val').textContent = `${this.strokeWidth.toFixed(1)}pt`;
    const strokeSel = document.getElementById('tool-stroke');
    const prevCustom = strokeSel.querySelector('option[data-custom-width="true"]');
    const matchingOpt = [...strokeSel.options].find(
      (o) => o.dataset.customWidth !== 'true' && Math.abs(Number(o.value) - this.strokeWidth) < 0.05
    );
    if (matchingOpt) {
      if (prevCustom) prevCustom.remove();
      strokeSel.value = matchingOpt.value;
    } else {
      const opt = prevCustom || document.createElement('option');
      opt.dataset.customWidth = 'true';
      opt.value = this.strokeWidth.toFixed(1);
      opt.textContent = `${this.strokeWidth.toFixed(1)}pt`;
      if (!prevCustom) strokeSel.appendChild(opt);
      strokeSel.value = opt.value;
    }

    // Sync highlighter controls
    document.getElementById('hl-opacity').value = String(this.highlightOpacity);
    document.getElementById('hl-opacity-val').textContent = `${Math.round(this.highlightOpacity * 100)}%`;
    document.getElementById('hl-width').value = String(this.highlightWidth);
    const hlHorizBtn = document.getElementById('btn-hl-horizontal-toggle');
    hlHorizBtn.classList.toggle('active', this.highlightHorizontal);
    hlHorizBtn.setAttribute('aria-pressed', String(this.highlightHorizontal));
    document.getElementById('lbl-hl-horizontal-state').textContent = this.highlightHorizontal ? tr.ink.stabOn : tr.ink.stabOff;
    document.querySelectorAll('#hl-swatches .ink-swatch').forEach((sw) => {
      sw.classList.toggle('active', sw.dataset.hlColor.toLowerCase() === this.highlightColor.toLowerCase());
    });

    document.querySelectorAll('#eraser-mode-switch .mode-opt').forEach((btn) => {
      const active = btn.dataset.eraserMode === this.eraserMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    // Sync fine-grained eraser size slider & preset dropdown
    document.getElementById('eraser-size-slider').value = String(this.eraserSize);
    document.getElementById('eraser-size-val').textContent = `${this.eraserSize.toFixed(1)}pt`;
    const eraserSel = document.getElementById('eraser-size');
    const prevCustomEraser = eraserSel.querySelector('option[data-custom-eraser="true"]');
    const matchingEraserOpt = [...eraserSel.options].find(
      (o) => o.dataset.customEraser !== 'true' && Math.abs(Number(o.value) - this.eraserSize) < 0.05
    );
    if (matchingEraserOpt) {
      if (prevCustomEraser) prevCustomEraser.remove();
      eraserSel.value = matchingEraserOpt.value;
    } else {
      const opt = prevCustomEraser || document.createElement('option');
      opt.dataset.customEraser = 'true';
      opt.value = this.eraserSize.toFixed(1);
      opt.textContent = `${this.eraserSize.toFixed(1)}pt`;
      if (!prevCustomEraser) eraserSel.appendChild(opt);
      eraserSel.value = opt.value;
    }

    document.querySelectorAll('#ink-swatches .ink-swatch').forEach((sw) => {
      sw.classList.toggle('active', sw.dataset.inkColor.toLowerCase() === this.drawColor.toLowerCase());
    });
    this._updateActivePropsSummary(this.overlay.tool);
    this._renderQuickPenSlots();
  }

  _syncPressureHint() {
    const el = document.getElementById('pressure-preset-hint');
    if (!el) return;
    const tr = getStrings(this.lang).ink;
    if (!this.pressureEnabled) {
      el.textContent = tr.stabOff;
      return;
    }
    const v = this.pressureSensitivity;
    if (Math.abs(v - 25) <= 2) el.textContent = tr.presSubtle;
    else if (Math.abs(v - 50) <= 2) el.textContent = tr.presNatural;
    else if (Math.abs(v - 72) <= 2) el.textContent = tr.presFountain;
    else if (Math.abs(v - 92) <= 2) el.textContent = tr.presCalligraphy;
    else el.textContent = tr.presCustom;
  }

  _bindUI() {
    const fileInput = document.getElementById('file-open-input');
    const imageInput = document.getElementById('image-insert-input');

    const pickFile = () => { this._closeAllPopovers(); this._pickLocalPdfFile(); };
    document.getElementById('btn-open-file').addEventListener('click', pickFile);
    document.getElementById('btn-welcome-open').addEventListener('click', pickFile);
    document.getElementById('btn-err-pick').addEventListener('click', pickFile);
    document.getElementById('file-pill')?.addEventListener('click', pickFile);
    document.getElementById('brand-open-trigger')?.addEventListener('click', pickFile);
    document.getElementById('btn-welcome-ocr')?.addEventListener('click', () => this.ocrModal.open({ initialTab: 'run' }));
    document.getElementById('btn-welcome-new-notebook')?.addEventListener('click', () => {
      this.pageInsertModal.open({ isNewNotebook: true });
    });
    document.getElementById('btn-insert-page')?.addEventListener('click', () => {
      this._closeAllPopovers();
      if (!this.store.pages.length) this.pageInsertModal.open({ isNewNotebook: true });
      else this.pageInsertModal.open({ defaultPosition: 'after' });
    });
    document.getElementById('btn-delete-current-page')?.addEventListener('click', () => {
      this._closeAllPopovers();
      const cur = this.store.pages[this.renderer.currentPage - 1];
      if (cur) this._deletePage(cur.id);
    });
    document.getElementById('btn-add-bookmark-menu')?.addEventListener('click', () => {
      this._closeAllPopovers();
      this._quickAddBookmarkForCurrentPage();
    });
    document.getElementById('btn-trusted-folders')?.addEventListener('click', () => {
      this._closeAllPopovers();
      this._openTrustedFoldersModal();
    });

    // Edit bar toggle pill + Anchored Popovers + Right-click Customize Toolbar
    document.getElementById('btn-edit-toggle')?.addEventListener('click', async () => {
      this.toolbarConfig = await saveToolbarConfig({
        ...this.toolbarConfig,
        editBarOpen: !this.toolbarConfig.editBarOpen,
      });
      this._applyToolbarConfig();
    });

    const wirePopover = (btnId, popId) => {
      const btn = document.getElementById(btnId);
      if (!btn) return;
      btn.dataset.controls = popId;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._togglePopover(popId, btn);
      });
    };
    wirePopover('btn-zoom-menu', 'zoom-popover');
    wirePopover('btn-save-menu', 'save-popover');
    wirePopover('btn-overflow-menu', 'overflow-popover');
    wirePopover('btn-ocr-menu', 'ocr-popover');
    wirePopover('btn-shapes-menu', 'shapes-popover');
    wirePopover('btn-insert-menu', 'insert-popover');

    document.getElementById('btn-active-props')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.toolbarConfig.propsMode === 'docked') {
        const sub = document.getElementById('ink-subbar');
        sub?.classList.toggle('hidden');
        return;
      }
      this._propsPopoverOpen = !this._propsPopoverOpen;
      if (this._propsPopoverOpen) this._closeAllPopovers('ink-subbar');
      this._syncToolButtons(this.overlay.tool);
    });

    document.querySelectorAll('[data-zoom-preset]').forEach((b) => {
      b.addEventListener('click', () => {
        const z = Number(b.dataset.zoomPreset) || 1;
        this.renderer.setScale(z);
        this._updateZoomLabel();
        this._closeAllPopovers();
      });
    });

    document.getElementById('btn-shapes-primary')?.addEventListener('click', () => {
      this.overlay.setTool(this._activeShapeTool || 'ellipse');
      this._syncToolButtons(this._activeShapeTool || 'ellipse');
      this._closeAllPopovers();
    });

    document.getElementById('btn-customize-toolbar')?.addEventListener('click', () => {
      this._closeAllPopovers();
      this.customizeModal.open();
    });

    const openMathPad = () => {
      this._closeAllPopovers();
      this.mathPadModal.open();
    };
    document.getElementById('btn-tool-math')?.addEventListener('click', openMathPad);
    document.getElementById('btn-menu-math')?.addEventListener('click', openMathPad);
    document.getElementById('btn-pro-math-pad')?.addEventListener('click', openMathPad);
    document.getElementById('btn-focus-math')?.addEventListener('click', openMathPad);

    const openOcrStudio = (tab = 'run') => {
      this._closeAllPopovers();
      this.ocrModal.open({ initialTab: tab });
    };
    document.getElementById('btn-menu-ocr')?.addEventListener('click', () => openOcrStudio('run'));
    document.getElementById('btn-ocr-studio-open')?.addEventListener('click', () => openOcrStudio('run'));
    document.getElementById('btn-ocr-models-open')?.addEventListener('click', () => openOcrStudio('models'));
    document.getElementById('btn-pro-ocr-studio')?.addEventListener('click', () => openOcrStudio('run'));
    document.getElementById('btn-pro-ocr-models')?.addEventListener('click', () => openOcrStudio('models'));
    document.getElementById('btn-pro-ocr-region')?.addEventListener('click', () => {
      this.overlay.setTool('ocr-region');
      this._syncToolButtons('ocr-region');
    });

    // Right-click on chrome opens Customize Toolbar
    for (const barId of ['topbar', 'editbar']) {
      document.getElementById(barId)?.addEventListener('contextmenu', (e) => {
        if (e.target.closest('#quick-pen-slots') || e.target.closest('input')) return;
        e.preventDefault();
        this.customizeModal.open();
      });
    }

    // Close popovers when clicking outside
    document.addEventListener('pointerdown', (e) => {
      if (
        e.target.closest('.popover-anchor') ||
        e.target.closest('#ink-subbar') ||
        e.target.closest('#btn-active-props') ||
        e.target.closest('.tool-btn[data-tool]')
      ) return;
      this._closeAllPopovers();
    });

    // Optional Auto-Hide editbar on scroll down (Layer 2 setting)
    this.scrollContainer.addEventListener('scroll', () => {
      if (!this.toolbarConfig.autoHide) return;
      const curY = this.scrollContainer.scrollTop;
      const root = document.getElementById('app');
      if (curY > this._lastScrollY + 28 && curY > 80) {
        root.classList.add('scroll-hide-bars');
      } else if (curY < this._lastScrollY - 12 || curY <= 40) {
        root.classList.remove('scroll-hide-bars');
      }
      this._lastScrollY = curY;
    }, { passive: true });

    fileInput.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      fileInput.value = '';
      if (!f) return;
      const buf = new Uint8Array(await f.arrayBuffer());
      this._confirmUnsavedChanges(async () => {
        this.sourceUrl = '';
        await this.loadBytes(buf, f.name);
      });
    });

    imageInput.addEventListener('change', async () => {
      const f = imageInput.files?.[0];
      if (!f) return;
      await this._loadImageForPlacement(f);
      imageInput.value = '';
    });

    // Sidebars (collapsed by default on open; toggle button mirrors open state cleanly)
    document.getElementById('btn-toggle-left').addEventListener('click', (e) => {
      const collapsed = document.getElementById('left-sidebar').classList.toggle('collapsed');
      e.currentTarget.classList.toggle('active', !collapsed);
      if (!collapsed && this._thumbsDirty) this._renderThumbnails();
    });
    document.getElementById('btn-toggle-right').addEventListener('click', (e) => {
      const collapsed = document.getElementById('right-sidebar').classList.toggle('collapsed');
      e.currentTarget.classList.toggle('active', !collapsed);
      if (!collapsed && this._commentsDirty && this._isCommentsVisible()) this._renderCommentsPanel();
    });

    document.querySelectorAll('[data-left-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.leftTab;
        document.querySelectorAll('[data-left-tab]').forEach((b) => b.classList.toggle('active', b === btn));
        ['thumbs', 'bookmarks', 'preflight'].forEach((id) => {
          document.getElementById(`lpane-${id}`).classList.toggle('hidden', id !== tab);
        });
        if (tab === 'thumbs' && this._thumbsDirty) this._renderThumbnails();
        if (tab === 'bookmarks' && this._bookmarksDirty) this._renderBookmarks();
      });
    });

    document.querySelectorAll('[data-right-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.rightTab;
        document.querySelectorAll('[data-right-tab]').forEach((b) => b.classList.toggle('active', b === btn));
        ['pro', 'comments', 'props'].forEach((id) => {
          document.getElementById(`rpane-${id}`).classList.toggle('hidden', id !== tab);
        });
        if (tab === 'comments' && this._commentsDirty) this._renderCommentsPanel();
      });
    });

    // Navigation & Zoom
    document.getElementById('btn-prev-page').addEventListener('click', () => this.renderer.jumpToPage(this.renderer.currentPage - 1));
    document.getElementById('btn-next-page').addEventListener('click', () => this.renderer.jumpToPage(this.renderer.currentPage + 1));
    document.getElementById('page-input').addEventListener('change', (e) => {
      const n = parseInt(e.target.value, 10);
      if (Number.isFinite(n)) this.renderer.jumpToPage(n);
    });

    document.getElementById('btn-zoom-in').addEventListener('click', () => {
      this.renderer.setScale(this.renderer.scale + 0.15);
      this._updateZoomLabel();
    });
    document.getElementById('btn-zoom-out').addEventListener('click', () => {
      this.renderer.setScale(this.renderer.scale - 0.15);
      this._updateZoomLabel();
    });
    document.getElementById('btn-fit-width').addEventListener('click', () => {
      this._closeAllPopovers();
      this.renderer.setScale(this.renderer.computeFitWidthScale());
      this._updateZoomLabel();
    });
    document.getElementById('btn-fit-page').addEventListener('click', () => {
      this._closeAllPopovers();
      this.renderer.setScale(this.renderer.computeFitPageScale());
      this._updateZoomLabel();
    });

    this.scrollContainer.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.1 : -0.1;
      this.renderer.setScale(this.renderer.scale + delta);
      this._updateZoomLabel();
    }, { passive: false });

    // Topbar toggles & actions
    document.getElementById('btn-low-end').addEventListener('click', async () => {
      this.lowEndMode = !this.lowEndMode;
      await chrome.storage.local.set({ lowEndMode: this.lowEndMode });
      this._applyPerformanceMode();
      const tr = getStrings(this.lang);
      this.toast(this.lowEndMode ? tr.lowEndOnToast : tr.lowEndOffToast, 'ok');
    });
    document.getElementById('btn-focus-mode').addEventListener('click', () => this._setFocusMode(!this.focusMode));
    document.getElementById('btn-exit-focus').addEventListener('click', () => this._setFocusMode(false));
    document.getElementById('btn-focus-tb-toggle')?.addEventListener('click', () => {
      this._setFocusToolbarVisible(!this.toolbarConfig.focusShowToolbar);
    });
    document.getElementById('btn-editbar-focus-hide')?.addEventListener('click', () => {
      this._setFocusToolbarVisible(false);
    });
    document.getElementById('btn-editbar-exit-focus')?.addEventListener('click', () => {
      this._setFocusMode(false);
    });
    document.querySelectorAll('[data-focus-pos]').forEach((btn) => {
      btn.addEventListener('click', () => this._setFocusToolbarPos(btn.dataset.focusPos));
    });
    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement && this._enteredNativeFullscreen && this.focusMode) {
        this._enteredNativeFullscreen = false;
        this._setFocusMode(false);
      }
    });
    document.querySelectorAll('[data-focus-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tool = btn.dataset.focusTool;
        this.overlay.setTool(tool);
        this._syncToolButtons(tool);
      });
    });
    document.getElementById('btn-focus-undo').addEventListener('click', () => this.store.undo());
    document.getElementById('btn-focus-save').addEventListener('click', () => this._saveEditableInPlace());
    document.getElementById('btn-theme').addEventListener('click', async () => {
      this.theme = this.theme === 'dark' ? 'light' : 'dark';
      await chrome.storage.local.set({ theme: this.theme });
      this._applyThemeAndLang();
    });
    document.getElementById('btn-invert').addEventListener('click', async () => {
      this.paperInvert = !this.paperInvert;
      await chrome.storage.local.set({ paperInvert: this.paperInvert });
      this.scrollContainer.classList.toggle('paper-invert', this.paperInvert);
    });
    document.querySelectorAll('#lang-switch .lang-opt').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const nextLang = btn.dataset.lang === 'en' ? 'en' : 'fa';
        if (this.lang === nextLang) return;
        this.lang = nextLang;
        await chrome.storage.local.set({ lang: this.lang });
        this._applyThemeAndLang();
        await this._renderBookmarks();
      });
    });
    document.getElementById('btn-save').addEventListener('click', () => this._saveEditableInPlace());
    document.getElementById('btn-save-copy').addEventListener('click', () => { this._closeAllPopovers(); this._saveAsNewCopy(); });
    document.getElementById('btn-print').addEventListener('click', () => { this._closeAllPopovers(); window.print(); });
    document.getElementById('btn-cmd-palette').addEventListener('click', () => { this._closeAllPopovers(); this._openCommandPalette(); });

    const bypass = () => {
      this._closeAllPopovers();
      this._confirmUnsavedChanges(async () => {
        if (this.sourceUrl) {
          const resp = await chrome.runtime.sendMessage({ type: 'BYPASS_URL', url: this.sourceUrl }).catch(() => null);
          if (!resp?.navigated) {
            window.location.replace(this.sourceUrl);
          }
          return;
        }
        if (this.renderer.sourceBuffers.length) {
          const blob = new Blob([this.renderer.sourceBuffers[0]], { type: 'application/pdf' });
          const blobUrl = URL.createObjectURL(blob);
          window.open(blobUrl, '_blank', 'noopener');
        }
      });
    };
    document.getElementById('btn-bypass').addEventListener('click', bypass);
    document.getElementById('btn-err-bypass').addEventListener('click', bypass);

    // Editor Tools
    document.querySelectorAll('.tool-btn[data-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tool = btn.dataset.tool;
        const alreadyActive = this.overlay.tool === tool;
        this.overlay.setTool(tool);
        if (alreadyActive && this.toolbarConfig.propsMode === 'popover' && ['draw', 'highlight', 'eraser', 'text'].includes(tool)) {
          this._propsPopoverOpen = !this._propsPopoverOpen;
        } else {
          this._propsPopoverOpen = false;
        }
        this._closeAllPopovers(this._propsPopoverOpen ? 'ink-subbar' : null);
        this._syncToolButtons(tool);
      });
    });

    document.getElementById('tool-color').addEventListener('input', async (e) => {
      const val = e.target.value;
      if (this.overlay.tool === 'highlight') {
        this.highlightColor = val;
        this.overlay.setHighlightColor(val);
        await chrome.storage.local.set({ highlightColor: val });
      } else {
        this.drawColor = val;
        this.overlay.setColor(val);
        await chrome.storage.local.set({ drawColor: val });
      }
      this._syncInkControls();
    });
    document.getElementById('tool-stroke').addEventListener('change', async (e) => {
      this.strokeWidth = Math.max(0.4, Math.min(14, Number(e.target.value) || 2.5));
      this.overlay.setStrokeWidth(this.strokeWidth);
      await chrome.storage.local.set({ strokeWidth: this.strokeWidth });
      this._syncInkControls();
    });
    document.getElementById('draw-width-slider').addEventListener('input', (e) => {
      this.strokeWidth = Math.max(0.4, Math.min(14, Number(e.target.value) || 2.5));
      this.overlay.setStrokeWidth(this.strokeWidth);
      this._syncInkControls();
    });
    document.getElementById('draw-width-slider').addEventListener('change', async () => {
      await chrome.storage.local.set({ strokeWidth: this.strokeWidth });
    });
    document.getElementById('tool-font-size').addEventListener('change', (e) => { this.overlay.fontSize = Number(e.target.value) || 15; });

    // Pen Stabilizer, Freehand Highlighter & Dual-Mode Eraser sub-bar controls
    document.querySelectorAll('#ink-swatches .ink-swatch').forEach((sw) => {
      sw.addEventListener('click', async () => {
        const col = sw.dataset.inkColor;
        this.drawColor = col;
        this.overlay.setColor(col);
        document.getElementById('tool-color').value = col;
        await chrome.storage.local.set({ drawColor: col });
        this._syncInkControls();
      });
    });

    document.querySelectorAll('#hl-swatches .ink-swatch').forEach((sw) => {
      sw.addEventListener('click', async () => {
        const col = sw.dataset.hlColor;
        this.highlightColor = col;
        this.overlay.setHighlightColor(col);
        document.getElementById('tool-color').value = col;
        await chrome.storage.local.set({ highlightColor: col });
        this._syncInkControls();
      });
    });

    document.getElementById('hl-opacity').addEventListener('input', (e) => {
      this.highlightOpacity = Math.max(0.1, Math.min(0.85, Number(e.target.value) || 0.35));
      this.overlay.setHighlightOpacity(this.highlightOpacity);
      this._syncInkControls();
    });
    document.getElementById('hl-opacity').addEventListener('change', async () => {
      await chrome.storage.local.set({ highlightOpacity: this.highlightOpacity });
    });

    document.getElementById('hl-width').addEventListener('change', async (e) => {
      this.highlightWidth = Math.max(6, Math.min(40, Number(e.target.value) || 16));
      this.overlay.setHighlightWidth(this.highlightWidth);
      await chrome.storage.local.set({ highlightWidth: this.highlightWidth });
      this._syncInkControls();
    });

    document.getElementById('btn-hl-horizontal-toggle').addEventListener('click', async () => {
      this.highlightHorizontal = !this.highlightHorizontal;
      this.overlay.setHighlightHorizontal(this.highlightHorizontal);
      await chrome.storage.local.set({ highlightHorizontal: this.highlightHorizontal });
      this._syncInkControls();
    });

    document.getElementById('btn-hl-quick-eraser').addEventListener('click', () => {
      this.overlay.setTool('eraser');
      this._syncToolButtons('eraser');
    });

    document.getElementById('btn-stabilizer-toggle').addEventListener('click', async () => {
      this.stabilizerEnabled = !this.stabilizerEnabled;
      this.overlay.setStabilizer(this.stabilizerEnabled, this.stabilizerStrength);
      await chrome.storage.local.set({ stabilizerEnabled: this.stabilizerEnabled });
      this._syncInkControls();
    });

    document.getElementById('stabilizer-strength').addEventListener('change', async (e) => {
      this.stabilizerStrength = e.target.value;
      this.overlay.setStabilizer(this.stabilizerEnabled, this.stabilizerStrength);
      await chrome.storage.local.set({
        stabilizerStrength: this.stabilizerStrength,
        stabilizerPrefVersion: STAB_PREF_VERSION,
      });
    });

    document.getElementById('btn-pressure-toggle').addEventListener('click', async () => {
      this.pressureEnabled = !this.pressureEnabled;
      this.overlay.setPressure(this.pressureEnabled, this.pressureSensitivity);
      await chrome.storage.local.set({ pressureEnabled: this.pressureEnabled });
      this._syncInkControls();
    });

    document.getElementById('pressure-sensitivity-slider').addEventListener('input', (e) => {
      this.pressureSensitivity = Math.max(10, Math.min(100, Number(e.target.value) || 50));
      this.overlay.setPressure(this.pressureEnabled, this.pressureSensitivity);
      this._syncInkControls();
    });
    document.getElementById('pressure-sensitivity-slider').addEventListener('change', async () => {
      await chrome.storage.local.set({ pressureSensitivity: this.pressureSensitivity });
    });

    document.querySelectorAll('#pressure-spots .pressure-spot').forEach((dot) => {
      dot.addEventListener('click', async () => {
        const val = Number(dot.dataset.pressureVal);
        if (!Number.isFinite(val)) return;
        this.pressureEnabled = true;
        this.pressureSensitivity = val;
        this.overlay.setPressure(true, val);
        await chrome.storage.local.set({ pressureEnabled: true, pressureSensitivity: val });
        this._syncInkControls();
      });
    });

    document.querySelectorAll('#eraser-mode-switch .mode-opt').forEach((btn) => {
      btn.addEventListener('click', async () => {
        this.eraserMode = btn.dataset.eraserMode === 'stroke' ? 'stroke' : 'partial';
        this.overlay.setEraserMode(this.eraserMode);
        await chrome.storage.local.set({ eraserMode: this.eraserMode });
        this._syncInkControls();
      });
    });

    document.getElementById('eraser-size').addEventListener('change', async (e) => {
      this.eraserSize = Math.max(1, Math.min(60, Number(e.target.value) || 16));
      this.overlay.setEraserRadius(this.eraserSize);
      await chrome.storage.local.set({ eraserSize: this.eraserSize });
      this._syncInkControls();
    });
    document.getElementById('eraser-size-slider').addEventListener('input', (e) => {
      this.eraserSize = Math.max(1, Math.min(60, Number(e.target.value) || 16));
      this.overlay.setEraserRadius(this.eraserSize);
      this._syncInkControls();
    });
    document.getElementById('eraser-size-slider').addEventListener('change', async () => {
      await chrome.storage.local.set({ eraserSize: this.eraserSize });
    });

    document.getElementById('btn-quick-eraser').addEventListener('click', () => {
      this.overlay.setTool('eraser');
      this._syncToolButtons('eraser');
    });

    document.getElementById('btn-quick-draw').addEventListener('click', () => {
      this.overlay.setTool('draw');
      this._syncToolButtons('draw');
    });

    document.getElementById('btn-undo').addEventListener('click', () => this.store.undo());
    document.getElementById('btn-redo').addEventListener('click', () => this.store.redo());
    document.getElementById('btn-rot-cw').addEventListener('click', () => { this._closeAllPopovers(); this._rotateCurrent(90); });
    document.getElementById('btn-rot-ccw').addEventListener('click', () => { this._closeAllPopovers(); this._rotateCurrent(-90); });

    document.getElementById('btn-tool-signature').addEventListener('click', () => this.signatureModal.open());
    document.getElementById('btn-tool-image').addEventListener('click', () => { this._closeAllPopovers(); imageInput.click(); });
    document.getElementById('btn-tool-stamp').addEventListener('click', () => { this._closeAllPopovers(); this._openStampModal(); });
    document.getElementById('btn-tool-organize').addEventListener('click', () => {
      this._closeAllPopovers();
      if (this.store.pages.length) this.organizeView.open();
    });

    // Find bar
    const findBar = document.getElementById('find-bar');
    const findInput = document.getElementById('find-input');
    const openFind = () => {
      findBar.classList.remove('hidden');
      this.renderer.ensureVisibleTextLayers(false);
      findInput.focus();
      findInput.select();
    };
    document.getElementById('btn-find').addEventListener('click', openFind);
    document.getElementById('find-close').addEventListener('click', () => {
      findBar.classList.add('hidden');
      this.finder.clearHighlights();
    });
    let findTimer = null;
    findInput.addEventListener('input', () => {
      clearTimeout(findTimer);
      findTimer = setTimeout(() => this.finder.search(findInput.value), 180);
    });
    findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) this.finder.prev();
        else this.finder.next();
      } else if (e.key === 'Escape') {
        findBar.classList.add('hidden');
        this.finder.clearHighlights();
      }
    });
    document.getElementById('find-prev').addEventListener('click', () => this.finder.prev());
    document.getElementById('find-next').addEventListener('click', () => this.finder.next());

    // Properties
    document.getElementById('btn-props-apply').addEventListener('click', () => {
      this.store.updateMetadata({
        title: document.getElementById('prop-title').value,
        author: document.getElementById('prop-author').value,
        subject: document.getElementById('prop-subject').value,
        keywords: document.getElementById('prop-keywords').value,
      });
      this.toast(getStrings(this.lang).toasts.propsSaved, 'ok');
    });

    this._bindStandaloneProTools();
  }

  _bindStandaloneProTools() {
    const runTool = async (fn) => {
      const bytes = await this._getWorkingPdfBytes();
      if (!bytes) return;
      this._setLoading(true);
      try {
        await fn(bytes);
      } catch (err) {
        this.toast(err.message, 'err');
      } finally {
        this._setLoading(false);
      }
    };

    document.getElementById('btn-pro-compress').addEventListener('click', () =>
      runTool(async (bytes) => {
        const preset = document.getElementById('pro-compress-preset').value;
        const res = await compressPdfBytes(bytes, {
          preset,
          renderPageToJpeg: preset === 'light'
            ? null
            : (idx, dpi, q) => this.renderer.renderPageToJpegBytes(idx, dpi, q),
        });
        const pct = res.originalSize > 0
          ? Math.round((1 - res.newSize / res.originalSize) * 100)
          : 0;
        await this.loadBytes(res.bytes, this.fileName, undefined, { fileHandle: this.fileHandle, preserveSourceUrl: true, preserveOriginFingerprint: true, markDirty: true });
        this.toast(`${fmtBytes(res.originalSize)} → ${fmtBytes(res.newSize)} (${pct >= 0 ? '-' : '+'}${Math.abs(pct)}%)`, 'ok');
      })
    );

    document.getElementById('btn-pro-docx').addEventListener('click', () =>
      runTool(async () => {
        const texts = await this.renderer.extractAllPageTexts();
        const out = buildDocxBytes(texts, this.store.metadata.title || this.fileName);
        this._triggerDownload(out, replaceExt(this.fileName, '.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        this.toast(getStrings(this.lang).toasts.exportedDocx, 'ok');
      })
    );

    document.getElementById('btn-pro-md').addEventListener('click', () =>
      runTool(async () => {
        const texts = await this.renderer.extractAllPageTexts();
        const out = buildMarkdownBytes(texts, this.store.metadata.title || this.fileName);
        this._triggerDownload(out, replaceExt(this.fileName, '.md'), 'text/markdown');
        this.toast(getStrings(this.lang).toasts.exportedMd, 'ok');
      })
    );

    document.getElementById('btn-pro-html').addEventListener('click', () =>
      runTool(async () => {
        const texts = await this.renderer.extractAllPageTexts();
        const out = buildHtmlBytes(texts, this.store.metadata.title || this.fileName);
        this._triggerDownload(out, replaceExt(this.fileName, '.html'), 'text/html');
        this.toast(getStrings(this.lang).toasts.exportedHtml, 'ok');
      })
    );

    document.getElementById('btn-pro-txt').addEventListener('click', () =>
      runTool(async () => {
        const texts = await this.renderer.extractAllPageTexts();
        const out = buildPlainTextBytes(texts);
        this._triggerDownload(out, replaceExt(this.fileName, '.txt'), 'text/plain');
        this.toast(getStrings(this.lang).toasts.exportedTxt, 'ok');
      })
    );

    document.getElementById('btn-pro-wm').addEventListener('click', () =>
      runTool(async (bytes) => {
        const text = document.getElementById('pro-wm-text').value.trim();
        if (!text) return;
        const out = await applyWatermarkPdf(bytes, { text });
        await this.loadBytes(out, this.fileName, undefined, { fileHandle: this.fileHandle, preserveSourceUrl: true, preserveOriginFingerprint: true, markDirty: true });
        this.toast(getStrings(this.lang).toasts.watermarkDone, 'ok');
      })
    );

    document.getElementById('btn-pro-bates').addEventListener('click', () =>
      runTool(async (bytes) => {
        const out = await applyBatesPdf(bytes, {
          prefix: document.getElementById('pro-bates-prefix').value.trim(),
          header: document.getElementById('pro-bates-header').value.trim(),
          footer: document.getElementById('pro-bates-footer').value.trim(),
          pageNumbers: document.getElementById('pro-bates-pagenums').checked,
        });
        await this.loadBytes(out, this.fileName, undefined, { fileHandle: this.fileHandle, preserveSourceUrl: true, preserveOriginFingerprint: true, markDirty: true });
        this.toast(getStrings(this.lang).toasts.batesDone, 'ok');
      })
    );

    document.getElementById('btn-pro-sanitize').addEventListener('click', () =>
      runTool(async (bytes) => {
        const res = await sanitizePdfBytes(bytes);
        await this.loadBytes(res.bytes, this.fileName, undefined, { fileHandle: this.fileHandle, preserveSourceUrl: true, preserveOriginFingerprint: true, markDirty: true });
        this.toast(getStrings(this.lang).toasts.sanitized, 'ok');
      })
    );

    document.getElementById('btn-pro-summary').addEventListener('click', () =>
      runTool(async () => {
        const texts = await this.renderer.extractAllPageTexts();
        const summary = generateExtractiveSummary(texts, 5);
        const box = document.getElementById('summary-output');
        box.textContent = [
          getStrings(this.lang).proSummaryWords(summary.wordCount, summary.readingMinutes),
          ...summary.points.map((p, i) => `${i + 1}. ${p}`),
        ].join('\n\n');
      })
    );

    document.getElementById('btn-run-preflight').addEventListener('click', () =>
      runTool(async (bytes) => {
        const report = await runPreflightAudit(bytes);
        const box = document.getElementById('preflight-output');
        box.textContent = '';
        const scoreEl = document.createElement('div');
        scoreEl.className = 'score-pill';
        scoreEl.textContent = `${report.score} / 100`;
        box.appendChild(scoreEl);
        const pre = document.createElement('div');
        pre.textContent = report.issues.map((it) => `• [${it.severity}] ${it.message}`).join('\n');
        box.appendChild(pre);
      })
    );
  }

  _rotateCurrent(delta) {
    const page = this.store.pages[this.renderer.currentPage - 1];
    if (!page) return;
    this.store.rotatePages([page.id], delta);
    this.renderer.rebuildSlots();
    this._renderThumbnails();
  }

  _bindShortcuts() {
    window.addEventListener('keydown', (e) => {
      const tag = document.activeElement?.tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        this._openCommandPalette();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        this._pickLocalPdfFile();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (e.shiftKey) this._saveAsNewCopy();
        else this._saveEditableInPlace();
        return;
      }
      // Never leak viewer shortcuts, Undo, Delete, or Escape behind open modals!
      if (this._isAnyModalOpen()) {
        if (e.key === 'Escape') {
          document.getElementById('cmd-modal').classList.add('hidden');
          document.getElementById('stamp-modal').classList.add('hidden');
          document.getElementById('unsaved-modal')?.classList.add('hidden');
          document.getElementById('trusted-folders-modal')?.classList.add('hidden');
          if (!document.getElementById('password-modal')?.classList.contains('hidden')) {
            document.getElementById('pw-cancel')?.click();
          }
          this.customizeModal.close();
          this.ocrModal.close();
          this.signatureModal.close();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        document.getElementById('btn-find').click();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd' && !inInput && this.overlay.hasSelection()) {
        e.preventDefault();
        this.overlay.duplicateSelected();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !inInput) {
        e.preventDefault();
        if (e.shiftKey) this.store.redo();
        else this.store.undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y' && !inInput) {
        e.preventDefault();
        this.store.redo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        this.renderer.setScale(this.renderer.scale + 0.15);
        this._updateZoomLabel();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        e.preventDefault();
        this.renderer.setScale(this.renderer.scale - 0.15);
        this._updateZoomLabel();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === '0') {
        e.preventDefault();
        this.renderer.setScale(this.renderer.computeFitPageScale());
        this._updateZoomLabel();
        return;
      }

      if (inInput) return;

      // Arrow keys nudge selected ink/objects cleanly
      if (this.overlay.hasSelection() && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault();
        const step = e.shiftKey ? 12 : 3;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        this.overlay.nudgeSelected(dx, dy);
        return;
      }

      const k = e.key.toLowerCase();
      const map = {
        v: 'select',
        g: 'select-region',
        h: 'hand',
        u: 'highlight',
        t: 'text',
        s: 'note',
        d: 'draw',
        e: 'eraser',
        r: 'redact',
        o: 'ocr-region',
      };
      if (map[k]) {
        if (!this.toolbarConfig.editBarOpen && map[k] !== 'select' && map[k] !== 'hand') {
          this.toolbarConfig = { ...this.toolbarConfig, editBarOpen: true };
          this._applyToolbarConfig();
        }
        this.overlay.setTool(map[k]);
        this._syncToolButtons(map[k]);
      } else if (k === 'm') {
        e.preventDefault();
        this.mathPadModal.open();
      } else if (k === 'f') {
        e.preventDefault();
        this._setFocusMode(!this.focusMode);
      } else if (e.key === '[' || e.key === ']') {
        const step = e.key === ']' ? 1 : -1;
        if (this.overlay.tool === 'eraser') {
          const sizes = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 44, 60];
          let curIdx = sizes.findIndex((s) => s >= this.eraserSize - 0.1);
          if (curIdx < 0) curIdx = sizes.length - 1;
          this.eraserSize = sizes[Math.max(0, Math.min(sizes.length - 1, curIdx + step))];
          this.overlay.setEraserRadius(this.eraserSize);
          this._syncInkControls();
        } else if (this.overlay.tool === 'highlight') {
          const hWidths = [6, 8, 10, 12, 16, 20, 24, 30, 40];
          const curIdx = Math.max(0, hWidths.indexOf(this.highlightWidth));
          this.highlightWidth = hWidths[Math.max(0, Math.min(hWidths.length - 1, curIdx + step))];
          this.overlay.setHighlightWidth(this.highlightWidth);
          this._syncInkControls();
        } else if (this.overlay.tool === 'draw') {
          const widths = [0.4, 0.6, 0.8, 1, 1.2, 1.5, 1.8, 2, 2.5, 3, 3.5, 4, 5, 6, 8, 10, 12, 14];
          let curIdx = widths.findIndex((w) => w >= this.strokeWidth - 0.05);
          if (curIdx < 0) curIdx = widths.length - 1;
          this.strokeWidth = widths[Math.max(0, Math.min(widths.length - 1, curIdx + step))];
          this.overlay.setStrokeWidth(this.strokeWidth);
          this._syncInkControls();
        }
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        this.overlay.deleteSelected();
      } else if (e.key === 'Escape') {
        this._closeAllPopovers();
        this.overlay.setTool('select');
        this._syncToolButtons('select');
        this.overlay.clearSelection();
        document.getElementById('cmd-modal').classList.add('hidden');
        document.getElementById('stamp-modal').classList.add('hidden');
        document.getElementById('unsaved-modal')?.classList.add('hidden');
        document.getElementById('trusted-folders-modal')?.classList.add('hidden');
        this.pageInsertModal.close();
        this.customizeModal.close();
        this.mathPadModal.close();
        this.ocrModal.close();
      } else if (e.key === 'F11') {
        e.preventDefault();
        this._setFocusMode(!this.focusMode);
      }
    });
  }

  _bindDragDropAndPaste() {
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', async (e) => {
      e.preventDefault();
      const firstItem = e.dataTransfer?.items?.[0];
      const handlePromise = firstItem && typeof firstItem.getAsFileSystemHandle === 'function'
        ? firstItem.getAsFileSystemHandle().catch(() => null)
        : Promise.resolve(null);
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      if (f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')) {
        const [buf, droppedHandle] = await Promise.all([
          f.arrayBuffer().then((ab) => new Uint8Array(ab)),
          handlePromise,
        ]);
        const fileHandle = droppedHandle && droppedHandle.kind === 'file' ? droppedHandle : null;
        this._confirmUnsavedChanges(async () => {
          this.sourceUrl = '';
          await this.loadBytes(buf, f.name, undefined, { fileHandle });
        });
      } else if (f.type.startsWith('image/')) {
        await this._pasteImageOntoCurrentPage(f);
      }
    });

    window.addEventListener('paste', async (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (blob) {
            e.preventDefault();
            await this._pasteImageOntoCurrentPage(blob);
          }
          break;
        }
      }
    });
  }

  async _loadImageForPlacement(file) {
    const { dataUrl, aspect } = await readImageFile(file);
    this.overlay.setPendingImage(dataUrl, aspect, false);
    this._syncToolButtons('image');
  }

  async _pasteImageOntoCurrentPage(file) {
    const page = this.store.pages[this.renderer.currentPage - 1];
    if (!page) return;
    const { dataUrl, aspect } = await readImageFile(file);
    const w = 0.34;
    const h = Math.min(0.6, w * aspect);
    this.store.addAnnotation(page.id, {
      type: 'image',
      x: 0.33,
      y: 0.25,
      w,
      h,
      dataUrl,
    });
    this.overlay.renderPage(page.id);
    this.toast(getStrings(this.lang).pasteImageToast, 'ok');
  }

  _openStampModal() {
    const modal = document.getElementById('stamp-modal');
    const presets = document.getElementById('stamp-presets');
    presets.textContent = '';
    for (const st of STAMP_PRESETS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'stamp-chip';
      b.textContent = st.text;
      b.style.color = st.color;
      b.style.borderColor = st.color;
      b.addEventListener('click', () => {
        this.overlay.setPendingStamp(st.text, st.color);
        this._syncToolButtons('stamp');
        modal.classList.add('hidden');
      });
      presets.appendChild(b);
    }
    document.getElementById('stamp-close').onclick = () => modal.classList.add('hidden');
    document.getElementById('stamp-apply').onclick = () => {
      const txt = document.getElementById('stamp-custom-text').value.trim();
      const col = document.getElementById('stamp-custom-color').value;
      if (txt) {
        this.overlay.setPendingStamp(txt, col);
        this._syncToolButtons('stamp');
        modal.classList.add('hidden');
      }
    };
    modal.classList.remove('hidden');
  }

  _openCommandPalette() {
    const tr = getStrings(this.lang);
    const modal = document.getElementById('cmd-modal');
    const input = document.getElementById('cmd-input');
    const list = document.getElementById('cmd-list');

    const commands = [
      { label: tr.openFile, kbd: 'Ctrl+O', run: () => this._pickLocalPdfFile() },
      { label: tr.save, kbd: 'Ctrl+S', run: () => this._saveEditableInPlace() },
      { label: tr.saveCopy, kbd: 'Ctrl+Shift+S', run: () => this._saveAsNewCopy() },
      { label: tr.pages.insertPageMenu, kbd: '', run: () => this.pageInsertModal.open({ isNewNotebook: !this.store.pages.length }) },
      { label: tr.pages.deleteCurrentMenu, kbd: '', run: () => { const p = this.store.pages[this.renderer.currentPage - 1]; if (p) this._deletePage(p.id); } },
      { label: tr.bookmarks.addCurrentMenu, kbd: '', run: () => this._quickAddBookmarkForCurrentPage() },
      { label: tr.saveFlow.trustedFoldersBtn, kbd: '', run: () => this._openTrustedFoldersModal() },
      { label: tr.tools.organize, kbd: '', run: () => this.organizeView.open() },
      { label: tr.ink.cmdSelectRegion, kbd: 'G', run: () => { this.overlay.setTool('select-region'); this._syncToolButtons('select-region'); } },
      { label: tr.tools.draw, kbd: 'D', run: () => { this.overlay.setTool('draw'); this._syncToolButtons('draw'); } },
      { label: tr.tools.math, kbd: 'M', run: () => this.mathPadModal.open() },
      { label: tr.tools.ocr, kbd: '', run: () => this.ocrModal.open({ initialTab: 'run' }) },
      { label: tr.tools['ocr-region'], kbd: 'O', run: () => { this.overlay.setTool('ocr-region'); this._syncToolButtons('ocr-region'); } },
      { label: tr.ocr.manageModelsBtn, kbd: '', run: () => this.ocrModal.open({ initialTab: 'models' }) },
      { label: tr.customize.title, kbd: '', run: () => this.customizeModal.open() },
      { label: tr.ink.cmdEraserPartial, kbd: 'E', run: () => { this.eraserMode = 'partial'; this.overlay.setEraserMode('partial'); this.overlay.setTool('eraser'); this._syncToolButtons('eraser'); this._syncInkControls(); } },
      { label: tr.ink.cmdEraserStroke, kbd: 'E', run: () => { this.eraserMode = 'stroke'; this.overlay.setEraserMode('stroke'); this.overlay.setTool('eraser'); this._syncToolButtons('eraser'); this._syncInkControls(); } },
      { label: tr.ink.cmdToggleStabilizer, kbd: '', run: () => document.getElementById('btn-stabilizer-toggle').click() },
      { label: tr.ink.cmdToggleHlHorizontal, kbd: '', run: () => document.getElementById('btn-hl-horizontal-toggle').click() },
      { label: tr.ink.cmdTogglePressure, kbd: '', run: () => document.getElementById('btn-pressure-toggle').click() },
      { label: tr.ink.cmdToggleFocus, kbd: 'F', run: () => this._setFocusMode(!this.focusMode) },
      { label: tr.ink.cmdToggleFocusToolbar, kbd: '', run: () => this._setFocusToolbarVisible(!this.toolbarConfig.focusShowToolbar) },
      { label: tr.ink.cmdFocusPosTop, kbd: '', run: () => this._setFocusToolbarPos('top') },
      { label: tr.ink.cmdFocusPosLeft, kbd: '', run: () => this._setFocusToolbarPos('left') },
      { label: tr.ink.cmdFocusPosRight, kbd: '', run: () => this._setFocusToolbarPos('right') },
      { label: tr.ink.cmdToggleLowEnd, kbd: '', run: () => document.getElementById('btn-low-end').click() },
      { label: tr.tools.signature, kbd: '', run: () => this.signatureModal.open() },
      { label: tr.tools.find, kbd: 'Ctrl+F', run: () => document.getElementById('btn-find').click() },
      { label: tr.proCompress, kbd: '', run: () => document.getElementById('btn-pro-compress').click() },
      { label: tr.proExportDocx, kbd: '', run: () => document.getElementById('btn-pro-docx').click() },
      { label: tr.proPreflightRun, kbd: '', run: () => document.getElementById('btn-run-preflight').click() },
      { label: tr.invert, kbd: '', run: () => document.getElementById('btn-invert').click() },
      { label: tr.print, kbd: 'Ctrl+P', run: () => window.print() },
    ];

    const render = (q) => {
      list.textContent = '';
      const low = q.trim().toLowerCase();
      for (const c of commands.filter((x) => !low || x.label.toLowerCase().includes(low))) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'cmd-item';
        const span = document.createElement('span');
        span.textContent = c.label;
        const kbd = document.createElement('span');
        kbd.className = 'cmd-kbd';
        kbd.textContent = c.kbd;
        b.append(span, kbd);
        b.addEventListener('click', () => {
          modal.classList.add('hidden');
          c.run();
        });
        list.appendChild(b);
      }
    };

    input.value = '';
    render('');
    input.oninput = () => render(input.value);
    modal.onclick = (e) => { if (e.target === modal) modal.classList.add('hidden'); };
    modal.classList.remove('hidden');
    input.focus();
  }

  _promptPassword(isRetry = false) {
    return new Promise((resolve) => {
      const modal = document.getElementById('password-modal');
      const input = document.getElementById('pw-input');
      const errEl = document.getElementById('pw-error');
      errEl.textContent = getStrings(this.lang).passwordWrong;
      errEl.classList.toggle('hidden', !isRetry);
      input.value = '';
      modal.classList.remove('hidden');
      input.focus();

      const finish = (val) => {
        modal.classList.add('hidden');
        resolve(val);
      };
      document.getElementById('pw-cancel').onclick = () => finish(null);
      document.getElementById('pw-submit').onclick = () => finish(input.value);
      input.onkeydown = (e) => { if (e.key === 'Enter') finish(input.value); };
    });
  }

  async _handlePageInsert({ kind, paperColor, widthPt, heightPt, position, anchorPageId, count, isNewNotebook }) {
    const tr = getStrings(this.lang);
    const n = Math.max(1, Math.min(20, Number(count) || 1));

    if (isNewNotebook || !this.store.pages.length) {
      const tplSpec = await this.renderer.ensureTemplateSourceDoc({ kind, widthPt, heightPt, paperColor });
      const firstBytes = this.renderer.sourceBuffers[tplSpec.sourceDocIndex];
      this.sourceUrl = '';
      await this.loadBytes(firstBytes, 'Notebook.pdf', undefined, { markDirty: true });
      if (this.store.pages[0]) {
        this.store.pages[0].template = { kind, paperColor };
        const slotEl = this.renderer.slots.get(this.store.pages[0].id)?.el;
        if (slotEl) slotEl.dataset.paperTone = paperColor;
      }
      if (n > 1) {
        const cachedSpec = await this.renderer.ensureTemplateSourceDoc({ kind, widthPt, heightPt, paperColor });
        const extras = Array.from({ length: n - 1 }, () => ({ ...cachedSpec }));
        this.store.insertPagesAt(1, extras);
        this._syncAfterPageStructureChange({ focusPageId: this.store.pages[0]?.id });
      }
      this.toast(tr.pages.insertedToast(n), 'ok');
      return;
    }

    const tplSpec = await this.renderer.ensureTemplateSourceDoc({ kind, widthPt, heightPt, paperColor });
    let insertIdx = this.store.pages.length;
    if (position === 'start') {
      insertIdx = 0;
    } else if (position === 'end') {
      insertIdx = this.store.pages.length;
    } else {
      const anchorIdx = anchorPageId ? this.store.getPageIndex(anchorPageId) : (this.renderer.currentPage - 1);
      const safeAnchor = anchorIdx >= 0 ? anchorIdx : Math.max(0, this.store.pages.length - 1);
      insertIdx = position === 'before' ? safeAnchor : safeAnchor + 1;
    }

    const specs = Array.from({ length: n }, () => ({ ...tplSpec }));
    const inserted = this.store.insertPagesAt(insertIdx, specs);
    if (this._pendingOrganizeRefresh && this.organizeView.modal) {
      const cb = this._pendingOrganizeRefresh;
      this._pendingOrganizeRefresh = null;
      cb();
    } else {
      this._pendingOrganizeRefresh = null;
      this._syncAfterPageStructureChange({ focusPageId: inserted[0]?.id });
    }
    this.toast(tr.pages.insertedToast(n), 'ok');
  }

  _deletePage(pageId) {
    const tr = getStrings(this.lang);
    const idx = this.store.getPageIndex(pageId);
    if (idx < 0) return;
    if (this.store.pages.length <= 1) {
      this.toast(tr.pages.cannotDeleteLastToast, 'err');
      return;
    }
    this.store.deletePages([pageId]);
    this._syncAfterPageStructureChange({ fallbackIndex: Math.min(this.store.pages.length - 1, Math.max(0, idx - 1)) });
    this.toast(tr.pages.deletedToast(idx + 1), 'ok');
  }

  _syncAfterPageStructureChange({ focusPageId = null, fallbackIndex = null } = {}) {
    this.renderer.rebuildSlots();
    const clampedIdx = Math.max(0, Math.min(this.store.pages.length - 1, fallbackIndex ?? (this.renderer.currentPage - 1)));
    const focusIdx = focusPageId ? this.store.getPageIndex(focusPageId) : -1;
    if (focusIdx >= 0) {
      this.renderer.jumpToPage(focusIdx + 1);
    } else if (this.store.pages.length) {
      this.renderer.currentPage = clampedIdx + 1;
      this._onPageChange(this.renderer.currentPage, this.store.pages.length);
    }
    this._updatePageInfo();
    this._populateProperties();
    this._renderThumbnails();
    this._renderBookmarks();
    this.finder.clearCache();
  }

  _quickAddBookmarkForCurrentPage() {
    const tr = getStrings(this.lang);
    const curPageNum = this.renderer.currentPage || 1;
    const page = this.store.pages[curPageNum - 1];
    if (!page) return;
    const node = this.store.addBookmark({
      title: tr.bookmarks.defaultTitle(curPageNum),
      targetPageId: page.id,
    });
    if (node) {
      const left = document.getElementById('left-sidebar');
      left?.classList.remove('collapsed');
      document.getElementById('btn-toggle-left')?.classList.add('active');
      document.querySelector('[data-left-tab="bookmarks"]')?.click();
      this._editingBookmarkId = node.id;
      this._renderBookmarks();
      this.toast(tr.bookmarks.addedToast(curPageNum), 'ok');
    }
  }

  async _openTrustedFoldersModal() {
    const modal = document.getElementById('trusted-folders-modal');
    if (!modal) return;
    const tr = getStrings(this.lang).saveFlow;
    const listEl = document.getElementById('tf-list');

    const renderList = async () => {
      listEl.textContent = '';
      const dirs = await listTrustedDirs();
      if (!dirs.length) {
        const empty = document.createElement('div');
        empty.className = 'report-box';
        empty.textContent = tr.emptyFolders;
        listEl.appendChild(empty);
        return;
      }
      for (const rec of dirs) {
        const row = document.createElement('div');
        row.className = 'tf-row';
        const name = document.createElement('span');
        name.className = 'tf-name';
        name.textContent = `📁 ${rec.nameNfc || rec.handle?.name || 'Folder'}`;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'btn-danger';
        rm.textContent = tr.removeBtn;
        rm.addEventListener('click', async () => {
          await removeTrustedDir(rec.id);
          this.toast(tr.folderRemovedToast, 'ok');
          await renderList();
        });
        row.append(name, rm);
        listEl.appendChild(row);
      }
    };

    document.getElementById('tf-close').onclick = () => modal.classList.add('hidden');
    document.getElementById('tf-done').onclick = () => modal.classList.add('hidden');
    document.getElementById('tf-add').onclick = async () => {
      if (typeof window.showDirectoryPicker !== 'function') {
        this.toast(tr.folderDeniedErr, 'err');
        return;
      }
      try {
        const dir = await window.showDirectoryPicker({
          id: 'alaspdf-workspace',
          mode: 'readwrite',
        });
        await addTrustedDir(dir);
        this.toast(tr.folderAddedToast, 'ok');
        await renderList();
      } catch (err) {
        if (err && err.name !== 'AbortError') {
          this.toast(tr.folderDeniedErr, 'err');
        }
      }
    };
    modal.onclick = (e) => { if (e.target === modal) modal.classList.add('hidden'); };
    modal.classList.remove('hidden');
    await renderList();
  }

  _isThumbsVisible() {
    const left = document.getElementById('left-sidebar');
    const pane = document.getElementById('lpane-thumbs');
    return Boolean(left && pane && !left.classList.contains('collapsed') && !pane.classList.contains('hidden'));
  }

  _renderThumbnails() {
    if (this._thumbObserver) {
      this._thumbObserver.disconnect();
      this._thumbObserver = null;
    }
    const container = document.getElementById('lpane-thumbs');
    if (!this._isThumbsVisible()) {
      this._thumbsDirty = true;
      return;
    }
    this._thumbsDirty = false;
    const tr = getStrings(this.lang);
    container.textContent = '';

    const topBar = document.createElement('div');
    topBar.className = 'sidebar-action-bar';
    const addPageBtn = document.createElement('button');
    addPageBtn.type = 'button';
    addPageBtn.className = 'btn-primary full sm-btn';
    addPageBtn.textContent = `+ ${tr.pages.insertPageMenu}`;
    addPageBtn.addEventListener('click', () => {
      this.pageInsertModal.open({ defaultPosition: 'after', isNewNotebook: !this.store.pages.length });
    });
    topBar.appendChild(addPageBtn);
    container.appendChild(topBar);

    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const item = entry.target;
          io.unobserve(item);
          const page = this.store.getPage(item.dataset.pageId);
          const canvas = item.querySelector('canvas');
          if (page && canvas) this.renderer.renderThumbnailToCanvas(page, canvas, 136).catch(() => {});
        }
      },
      { root: container.parentElement, rootMargin: this.lowEndMode ? '80px' : '250px' }
    );
    this._thumbObserver = io;

    const onlyOne = this.store.pages.length <= 1;
    const frag = document.createDocumentFragment();
    this.store.pages.forEach((page, idx) => {
      const item = document.createElement('div');
      item.className = `thumb-item${idx + 1 === this.renderer.currentPage ? ' active' : ''}`;
      item.dataset.pageId = page.id;
      item.dataset.pageNumber = String(idx + 1);
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 160;
      const lbl = document.createElement('div');
      lbl.className = 'thumb-label';
      lbl.textContent = String(idx + 1);

      const quickActs = document.createElement('div');
      quickActs.className = 'thumb-quick-acts';
      const insBtn = document.createElement('button');
      insBtn.type = 'button';
      insBtn.className = 'thumb-act-btn';
      insBtn.title = tr.pages.insertAfterShort;
      insBtn.textContent = '+';
      insBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.pageInsertModal.open({ defaultPosition: 'after', anchorPageId: page.id });
      });
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'thumb-act-btn danger';
      delBtn.title = tr.pages.deletePageShort;
      delBtn.textContent = '×';
      delBtn.disabled = onlyOne;
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._deletePage(page.id);
      });
      quickActs.append(insBtn, delBtn);

      item.append(quickActs, canvas, lbl);
      item.addEventListener('click', () => this.renderer.jumpToPage(idx + 1));
      frag.appendChild(item);
      io.observe(item);
    });
    container.appendChild(frag);
  }

  _isBookmarksVisible() {
    const left = document.getElementById('left-sidebar');
    const pane = document.getElementById('lpane-bookmarks');
    return Boolean(left && pane && !left.classList.contains('collapsed') && !pane.classList.contains('hidden'));
  }

  _renderBookmarks() {
    const container = document.getElementById('lpane-bookmarks');
    if (!container) return;
    if (!this._isBookmarksVisible()) {
      this._bookmarksDirty = true;
      return;
    }
    this._bookmarksDirty = false;
    this._commitBookmarkRenameFn = null;
    const tr = getStrings(this.lang);
    const bt = tr.bookmarks;
    container.textContent = '';

    const curPageNum = this.renderer.currentPage || 1;
    const topBar = document.createElement('div');
    topBar.className = 'sidebar-action-bar';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn-primary full sm-btn';
    addBtn.textContent = bt.addBtn(curPageNum);
    addBtn.disabled = !this.store.pages.length;
    addBtn.addEventListener('click', () => this._quickAddBookmarkForCurrentPage());
    topBar.appendChild(addBtn);
    container.appendChild(topBar);

    const bookmarks = this.store.bookmarks || [];
    if (!bookmarks.length) {
      const empty = document.createElement('div');
      empty.className = 'report-box';
      empty.textContent = tr.noBookmarks;
      container.appendChild(empty);
      return;
    }

    const walk = (items, depth, parentId = null) => {
      for (let idx = 0; idx < items.length; idx++) {
        const it = items[idx];
        const row = document.createElement('div');
        row.className = 'bookmark-item';
        row.style.paddingInlineStart = `${6 + depth * 12}px`;

        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = `bm-toggle${it.children.length ? '' : ' leaf'}`;
        toggle.textContent = it.children.length ? (it.collapsed ? '▸' : '▾') : '·';
        toggle.addEventListener('click', (e) => {
          e.stopPropagation();
          this.store.toggleBookmarkCollapsed(it.id);
        });

        const pageIdx = it.targetPageId ? this.store.getPageIndex(it.targetPageId) : -1;
        const pageNum = pageIdx >= 0 ? pageIdx + 1 : null;

        if (this._editingBookmarkId === it.id) {
          const input = document.createElement('input');
          input.type = 'text';
          input.className = 'bm-rename-input';
          input.dir = 'auto';
          input.value = it.title;
          let finished = false;
          const finish = (save) => {
            if (finished) return;
            finished = true;
            this._editingBookmarkId = null;
            this._commitBookmarkRenameFn = null;
            if (save) {
              const nextTitle = input.value.trim();
              if (nextTitle && nextTitle !== it.title) {
                this.store.renameBookmark(it.id, nextTitle);
                this.toast(bt.renamedToast, 'ok');
                return; // store listener already calls _renderBookmarks()
              }
            }
            this._renderBookmarks();
          };
          this._commitBookmarkRenameFn = () => finish(true);
          input.addEventListener('keydown', (e) => {
            if (e.isComposing) return;
            if (!e.ctrlKey && !e.metaKey) e.stopPropagation();
            if (e.key === 'Enter') { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
          });
          input.addEventListener('blur', () => finish(true));
          row.append(toggle, input);
          container.appendChild(row);
          setTimeout(() => { input.focus(); input.select(); }, 0);
        } else {
          const titleSpan = document.createElement('span');
          titleSpan.className = 'bm-title';
          titleSpan.dir = 'auto';
          titleSpan.textContent = it.title || tr.untitledBookmark;
          titleSpan.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            this._editingBookmarkId = it.id;
            this._renderBookmarks();
          });

          const badge = document.createElement('span');
          badge.className = 'bm-page-badge';
          badge.textContent = pageNum ? bt.pageBadge(pageNum) : '';

          const acts = document.createElement('div');
          acts.className = 'bm-acts';
          const upBtn = document.createElement('button');
          upBtn.type = 'button';
          upBtn.className = 'bm-act-btn';
          upBtn.title = bt.moveUpTip;
          upBtn.textContent = '↑';
          upBtn.disabled = idx === 0;
          upBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (idx > 0) this.store.moveBookmark(it.id, parentId, idx - 1);
          });
          const downBtn = document.createElement('button');
          downBtn.type = 'button';
          downBtn.className = 'bm-act-btn';
          downBtn.title = bt.moveDownTip;
          downBtn.textContent = '↓';
          downBtn.disabled = idx === items.length - 1;
          downBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (idx < items.length - 1) this.store.moveBookmark(it.id, parentId, idx + 1);
          });
          const addChildBtn = document.createElement('button');
          addChildBtn.type = 'button';
          addChildBtn.className = 'bm-act-btn';
          addChildBtn.title = bt.addChildTip;
          addChildBtn.textContent = '+';
          addChildBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const cur = this.store.pages[this.renderer.currentPage - 1];
            const tgt = cur?.id || it.targetPageId;
            if (!tgt) return;
            const child = this.store.addBookmark({
              title: bt.childDefaultTitle,
              targetPageId: tgt,
              parentId: it.id,
            });
            if (child) {
              this._editingBookmarkId = child.id;
              this._renderBookmarks();
            }
          });
          const renBtn = document.createElement('button');
          renBtn.type = 'button';
          renBtn.className = 'bm-act-btn';
          renBtn.title = bt.renameTip;
          renBtn.textContent = '✎';
          renBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._editingBookmarkId = it.id;
            this._renderBookmarks();
          });
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'bm-act-btn danger';
          delBtn.title = bt.deleteTip;
          delBtn.textContent = '×';
          delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.store.deleteBookmark(it.id);
            this.toast(bt.deletedToast, 'ok');
          });
          acts.append(upBtn, downBtn, addChildBtn, renBtn, delBtn);

          row.append(toggle, titleSpan, badge, acts);
          row.addEventListener('click', () => {
            if (pageNum) {
              this.renderer.jumpToPage(pageNum, it.destYNorm);
            } else if (it.url) {
              window.open(it.url, '_blank', 'noopener,noreferrer');
            }
          });
          container.appendChild(row);
        }

        if (it.children.length && !it.collapsed) {
          walk(it.children, depth + 1, it.id);
        }
      }
    };
    walk(bookmarks, 0, null);
  }

  _isCommentsVisible() {
    const right = document.getElementById('right-sidebar');
    const pane = document.getElementById('rpane-comments');
    return Boolean(right && pane && !right.classList.contains('collapsed') && !pane.classList.contains('hidden'));
  }

  _markCommentsDirty() {
    this._commentsDirty = true;
    if (!this._isCommentsVisible()) return;
    clearTimeout(this._commentsTimer);
    this._commentsTimer = setTimeout(() => {
      if (this._commentsDirty && this._isCommentsVisible()) {
        this._renderCommentsPanel();
      }
    }, 100);
  }

  _renderCommentsPanel() {
    this._commentsDirty = false;
    const container = document.getElementById('rpane-comments');
    const tr = getStrings(this.lang);
    container.textContent = '';
    const all = this.store.getAllAnnotations();
    if (!all.length) {
      const empty = document.createElement('div');
      empty.className = 'report-box';
      empty.textContent = tr.noComments;
      container.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    const inkByPage = new Map();

    for (const entry of all) {
      const { pageId, pageNumber, annotation } = entry;
      // Aggregate freehand pen/highlighter strokes per page (prevents 2,000+ DOM cards on dense ink pages!)
      if (annotation.type === 'draw') {
        const cur = inkByPage.get(pageId);
        if (cur) cur.count += 1;
        else inkByPage.set(pageId, { pageId, pageNumber, count: 1 });
        continue;
      }

      const card = document.createElement('div');
      card.className = 'comment-card';
      const meta = document.createElement('div');
      meta.className = 'comment-meta';
      const typeLabel = tr.tools[annotation.type] || annotation.type.toUpperCase();
      meta.textContent = `${typeLabel} · ${tr.commentPage(pageNumber)}`;
      const body = document.createElement('div');
      body.className = 'comment-text';
      body.textContent = annotation.text || `[${typeLabel}]`;

      const actions = document.createElement('div');
      actions.className = 'comment-actions';
      const doneBtn = document.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = 'btn-ghost';
      doneBtn.textContent = annotation.done ? '✓' : tr.commentsDone;
      doneBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.store.updateAnnotation(pageId, annotation.id, { done: !annotation.done });
        this.overlay.renderPage(pageId);
      });
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-danger';
      delBtn.textContent = tr.delete;
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.store.deleteAnnotation(pageId, annotation.id);
        this.overlay.renderPage(pageId);
      });
      actions.append(doneBtn, delBtn);

      card.append(meta, body, actions);
      card.addEventListener('click', () => this.renderer.jumpToPage(pageNumber));
      frag.appendChild(card);
    }

    for (const { pageId, pageNumber, count } of inkByPage.values()) {
      const card = document.createElement('div');
      card.className = 'comment-card';
      const meta = document.createElement('div');
      meta.className = 'comment-meta';
      meta.textContent = `${tr.tools.draw} · ${tr.commentPage(pageNumber)}`;
      const body = document.createElement('div');
      body.className = 'comment-text';
      body.textContent = tr.ink.inkSummaryCard(count);
      const actions = document.createElement('div');
      actions.className = 'comment-actions';
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-danger';
      delBtn.textContent = tr.clear;
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const remaining = this.store.getAnnotations(pageId).filter((a) => a.type !== 'draw');
        this.store.replacePageAnnotations(pageId, remaining, true);
        this.overlay.renderPage(pageId);
      });
      actions.append(delBtn);
      card.append(meta, body, actions);
      card.addEventListener('click', () => this.renderer.jumpToPage(pageNumber));
      frag.appendChild(card);
    }

    container.appendChild(frag);
  }

  _populateProperties() {
    document.getElementById('prop-title').value = this.store.metadata.title || '';
    document.getElementById('prop-author').value = this.store.metadata.author || '';
    document.getElementById('prop-subject').value = this.store.metadata.subject || '';
    document.getElementById('prop-keywords').value = this.store.metadata.keywords || '';
    const tr = getStrings(this.lang);
    document.getElementById('prop-stats').textContent = `${tr.propsPages}: ${this.store.pages.length} · ${tr.propsSize}: ${fmtBytes(this.rawByteLength || 0)}`;
  }

  _onPageChange(cur, total) {
    document.getElementById('page-input').value = String(cur);
    document.getElementById('page-total').textContent = String(total);
    document.querySelectorAll('.thumb-item').forEach((el) => {
      el.classList.toggle('active', Number(el.dataset.pageNumber) === cur);
    });
  }

  _updatePageInfo() {
    document.getElementById('page-total').textContent = String(this.store.pages.length);
    document.getElementById('page-input').max = String(Math.max(1, this.store.pages.length));
  }

  _updateZoomLabel() {
    document.getElementById('zoom-label').textContent = `${Math.round(this.renderer.scale * 100)}%`;
  }

  _updateFindStatus({ query, count, active }) {
    const tr = getStrings(this.lang);
    const el = document.getElementById('find-count');
    if (!query) el.textContent = '';
    else if (!count) el.textContent = tr.noMatches;
    else el.textContent = tr.matchCount(active, count);
  }

  _setFocusMode(enabled) {
    const next = Boolean(enabled);
    if (next === this.focusMode) return;
    this.focusMode = next;
    const root = document.getElementById('app');
    root.classList.toggle('focus-mode', next);
    const btn = document.getElementById('btn-focus-mode');
    if (btn) {
      btn.classList.toggle('active', next);
      btn.setAttribute('aria-pressed', String(next));
    }
    if (next) {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen()
          .then(() => { this._enteredNativeFullscreen = true; })
          .catch(() => { this._enteredNativeFullscreen = false; });
      }
      this.toast(getStrings(this.lang).focusEnteredToast, 'ok');
    } else {
      this._enteredNativeFullscreen = false;
      if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      }
    }
  }

  async _setFocusToolbarVisible(visible) {
    this.toolbarConfig = await saveToolbarConfig({
      ...this.toolbarConfig,
      focusShowToolbar: Boolean(visible),
    });
    this._applyToolbarConfig();
  }

  async _setFocusToolbarPos(pos) {
    if (!['top', 'left', 'right'].includes(pos)) return;
    this.toolbarConfig = await saveToolbarConfig({
      ...this.toolbarConfig,
      focusToolbarPos: pos,
      focusShowToolbar: true,
    });
    this._applyToolbarConfig();
  }

  async _runRegionOcr(pageId, rectNorm) {
    const tr = getStrings(this.lang);
    const bridgeOn = Boolean(this.ocrManager.bridgeConfig?.enabled);
    const readyPack = bridgeOn ? 'local-bridge' : await this.ocrManager.resolveReadyPack('ocr');
    if (!readyPack) {
      this.toast(tr.ocr.downloadModelFirst, 'err');
      this.ocrModal.open({ initialTab: 'models' });
      return;
    }

    const pageIdx = this.store.getPageIndex(pageId);
    if (pageIdx < 0) return;

    this._setLoading(true);
    try {
      const hw = this.ocrManager.getHardwareProfile();
      const rendered = await this.renderer.renderPageForOcr(pageIdx, { maxDim: hw.maxImageDim, cropNorm: rectNorm });
      if (!rendered) return;
      const res = await this.ocrManager.recognizePageImage(rendered.imageData, {
        lang: 'fa+en',
        base64Png: bridgeOn ? rendered.dataUrl : null,
      });
      const ocrDoc = createOcrDocument({
        title: `${this.fileName} (Region)`,
        pages: [{
          pageIndex: pageIdx,
          width: rendered.widthPt,
          height: rendered.heightPt,
          imageDataUrl: rendered.dataUrl,
          blocks: res.blocks || [],
        }],
        engine: res.engine,
      });
      const imgMap = new Map([[0, { imageData: rendered.imageData, dataUrl: rendered.dataUrl }]]);
      this.toast(tr.ocr.regionDoneToast, 'ok');
      this.overlay.setTool('select');
      this._syncToolButtons('select');
      await this.ocrModal.open({ initialTab: 'review', preloadedDoc: ocrDoc, pageImages: imgMap });
    } catch (err) {
      this.toast(err?.message || 'Region OCR failed', 'err');
    } finally {
      this._setLoading(false);
    }
  }

  _setLoading(on) {
    const bar = document.getElementById('loading-bar');
    document.getElementById('loading-text').textContent = getStrings(this.lang).loading;
    bar.classList.toggle('hidden', !on);
  }

  toast(message, kind = 'ok', { actionLabel = null, onAction = null, durationMs = 3600 } = {}) {
    const stack = document.getElementById('toast-stack');
    if (!stack) return;
    // Cap visible toasts at 3 and avoid duplicate spam
    while (stack.children.length >= 3) stack.firstElementChild.remove();
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    const span = document.createElement('span');
    span.dir = 'auto';
    span.textContent = message;
    el.appendChild(span);
    if (actionLabel && typeof onAction === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action-btn';
      btn.textContent = actionLabel;
      btn.addEventListener('click', async () => {
        el.remove();
        await onAction();
      });
      el.appendChild(btn);
    }
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'toast-close-btn';
    dismiss.textContent = '×';
    dismiss.setAttribute('aria-label', 'Dismiss');
    dismiss.addEventListener('click', () => el.remove());
    el.appendChild(dismiss);
    stack.appendChild(el);
    setTimeout(() => el.remove(), durationMs);
  }
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function replaceExt(name, ext) {
  return name.replace(/\.pdf$/i, '') + ext;
}

function readImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result);
      const img = new Image();
      img.onload = () => resolve({ dataUrl, aspect: img.height / Math.max(1, img.width) });
      img.onerror = reject;
      img.src = dataUrl;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

const app = new AlasPdfViewerApp();
app.init();
