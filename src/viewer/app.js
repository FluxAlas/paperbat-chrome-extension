import { t as getStrings } from '../i18n/strings.js';
import { NativeBridge, base64ToBytes } from '../native/bridge.js';
import { AnnotationStore } from './annotationStore.js';
import { VirtualPageManager } from './virtualRenderer.js';
import { EditorOverlayManager } from './editorOverlay.js';
import { savePdf } from './pdfSaver.js';
import { OrganizeView } from './organizeView.js';
import { SignatureModal } from './signatureModal.js';
import { FindController } from './findController.js';

const STAMP_PRESETS = [
  { text: 'APPROVED', color: '#16a34a' },
  { text: 'CONFIDENTIAL', color: '#e11d48' },
  { text: 'DRAFT', color: '#d97706' },
  { text: 'تأیید شد', color: '#16a34a' },
  { text: 'محرمانه', color: '#e11d48' },
  { text: 'پیش‌نویس', color: '#d97706' },
];

class PaperbatViewerApp {
  constructor() {
    this.lang = 'fa';
    this.theme = 'dark';
    this.paperInvert = false;
    this.stabilizerEnabled = true;
    this.stabilizerStrength = 'medium';
    this.eraserMode = 'partial';
    this.eraserSize = 16;
    this.sourceUrl = '';
    this.fileName = 'document.pdf';
    this.rawBytes = null;
    this.nativeStatus = null;

    this.bridge = new NativeBridge();
    this.store = new AnnotationStore();
    this.scrollContainer = document.getElementById('pdf-scroll-container');
    this.pagesContainer = document.getElementById('pdf-pages');

    this.overlay = new EditorOverlayManager({
      store: this.store,
      scrollContainer: this.scrollContainer,
      getLabels: () => getStrings(this.lang),
      onSelectChange: () => {},
    });

    this.renderer = new VirtualPageManager({
      scrollContainer: this.scrollContainer,
      pagesContainer: this.pagesContainer,
      store: this.store,
      onPageChange: (cur, total) => this._onPageChange(cur, total),
      onSlotReady: (pageId, overlayEl) => this.overlay.registerSlot(pageId, overlayEl),
      onRenderError: (err) => this.toast(err?.message || getStrings(this.lang).toasts.renderError, 'err'),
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
        this.overlay.clearSlots();
        this.renderer.rebuildSlots();
        this._renderThumbnails();
        this._updatePageInfo();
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
    });

    this.signatureModal = new SignatureModal({
      nativeBridge: this.bridge,
      getLabels: () => getStrings(this.lang),
      onPick: (dataUrl, aspect) => {
        this.overlay.setPendingImage(dataUrl, aspect, true);
        this._syncToolButtons('image');
      },
    });

    this.store.onChange((reason) => {
      document.getElementById('dirty-dot').classList.toggle('hidden', !this.store.isDirty);
      document.getElementById('btn-undo').disabled = !this.store.canUndo();
      document.getElementById('btn-redo').disabled = !this.store.canRedo();
      if (reason === 'undo' || reason === 'redo') {
        this.overlay.clearSlots();
        this.renderer.rebuildSlots();
        this._renderThumbnails();
      }
      this._renderCommentsPanel();
    });
  }

  async init() {
    const stored = await chrome.storage.local.get({
      theme: 'dark',
      lang: 'fa',
      paperInvert: false,
      stabilizerEnabled: true,
      stabilizerStrength: 'medium',
      eraserMode: 'partial',
      eraserSize: 16,
    });
    this.theme = stored.theme || 'dark';
    this.lang = stored.lang || 'fa';
    this.paperInvert = Boolean(stored.paperInvert);
    this.stabilizerEnabled = stored.stabilizerEnabled !== false;
    this.stabilizerStrength = stored.stabilizerStrength || 'medium';
    this.eraserMode = stored.eraserMode === 'stroke' ? 'stroke' : 'partial';
    this.eraserSize = Number(stored.eraserSize) || 16;

    this.overlay.setStabilizer(this.stabilizerEnabled, this.stabilizerStrength);
    this.overlay.setEraserMode(this.eraserMode);
    this.overlay.setEraserRadius(this.eraserSize);

    this._applyThemeAndLang();
    this._syncInkControls();
    this._bindUI();
    this._bindShortcuts();
    this._bindDragDropAndPaste();
    this._checkNativeHost();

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
        if (updated) this._applyThemeAndLang();
      });
    }

    const params = new URLSearchParams(window.location.search);
    const fileUrl = params.get('file');
    if (fileUrl) {
      this.sourceUrl = fileUrl;
      this.fileName = decodeURIComponent(fileUrl.split('/').pop()?.split('?')[0]?.split('#')[0] || 'document.pdf');
      if (!this.fileName.toLowerCase().endsWith('.pdf')) this.fileName += '.pdf';
      await this._loadFromUrl(fileUrl);
    }
  }

  async _checkNativeHost() {
    const pill = document.getElementById('native-pill');
    const note = document.getElementById('pro-offline-note');
    const tr = getStrings(this.lang);
    const status = await this.bridge.ping();
    this.nativeStatus = status;
    if (status?.ok && status.cliAvailable) {
      pill.textContent = tr.nativeConnected;
      pill.className = 'host-pill ok';
      note.classList.add('hidden');
    } else {
      pill.textContent = tr.nativeOffline;
      pill.className = 'host-pill offline';
      note.textContent = tr.proNeedHost;
      note.classList.remove('hidden');
    }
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

    document.getElementById('btn-fit-width').textContent = tr.fitWidth;
    document.getElementById('btn-fit-page').textContent = tr.fitPage;
    document.getElementById('btn-save').textContent = tr.save;
    document.getElementById('btn-desktop').textContent = tr.openDesktop;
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
    document.getElementById('lbl-pro-ocr').textContent = tr.proOcr;
    document.getElementById('pro-ocr-lang').placeholder = tr.proOcrLangPlaceholder;
    document.getElementById('btn-pro-ocr').textContent = tr.proOcrRun;
    document.getElementById('lbl-pro-protect').textContent = tr.proProtect;
    document.getElementById('pro-protect-pass').placeholder = tr.proProtectPlaceholder;
    document.getElementById('btn-pro-protect').textContent = tr.proProtectRun;
    document.getElementById('btn-pro-unlock').textContent = tr.proUnlockRun;
    document.getElementById('lbl-pro-wm').textContent = tr.proWatermark;
    document.getElementById('pro-wm-text').placeholder = tr.proWatermarkText;
    document.getElementById('btn-pro-wm').textContent = tr.proWatermarkRun;
    document.getElementById('lbl-pro-bates').textContent = tr.proBates;
    document.getElementById('pro-bates-prefix').placeholder = tr.proBatesPrefix;
    document.getElementById('pro-bates-header').placeholder = tr.proBatesHeader;
    document.getElementById('pro-bates-footer').placeholder = tr.proBatesFooter;
    document.getElementById('lbl-bates-pn').textContent = tr.proBatesPageNums;
    document.getElementById('btn-pro-bates').textContent = tr.proBatesRun;
    document.getElementById('lbl-pro-sanitize').textContent = tr.proSummary;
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

    // Ink stabilizer & dual-mode eraser labels
    document.getElementById('lbl-ink-colors').textContent = tr.ink.inkColors;
    document.getElementById('lbl-stabilizer').textContent = tr.ink.stabilizer;
    document.getElementById('btn-stabilizer-toggle').title = tr.ink.stabilizerTip;
    document.getElementById('lbl-stabilizer-state').textContent = this.stabilizerEnabled ? tr.ink.stabOn : tr.ink.stabOff;
    document.getElementById('opt-stab-low').textContent = tr.ink.stabLow;
    document.getElementById('opt-stab-med').textContent = tr.ink.stabMed;
    document.getElementById('opt-stab-strong').textContent = tr.ink.stabStrong;
    document.getElementById('lbl-eraser-mode').textContent = tr.ink.eraserMode;
    document.getElementById('btn-eraser-partial').textContent = tr.ink.eraserPartial;
    document.getElementById('btn-eraser-partial').title = tr.ink.eraserPartialTip;
    document.getElementById('btn-eraser-stroke').textContent = tr.ink.eraserStroke;
    document.getElementById('btn-eraser-stroke').title = tr.ink.eraserStrokeTip;
    document.getElementById('lbl-eraser-size').textContent = tr.ink.eraserSize;

    // Localize icon tooltips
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
      'btn-invert': tips.invert,
      'btn-theme': tips.theme,
      'btn-print': tips.print,
      'btn-save': tips.save,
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
    this._renderCommentsPanel();
    if (this.store.pages.length) this._populateProperties();

    if (this.nativeStatus) {
      const pill = document.getElementById('native-pill');
      const note = document.getElementById('pro-offline-note');
      pill.textContent = this.nativeStatus.ok && this.nativeStatus.cliAvailable ? tr.nativeConnected : tr.nativeOffline;
      note.textContent = tr.proNeedHost;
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
        // Fallback via background service worker (has host_permissions for cross-origin URLs)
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

  async loadBytes(bytes, name = this.fileName, password = undefined) {
    this._setLoading(true);
    document.getElementById('error-banner').classList.add('hidden');
    this.rawBytes = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
    this.fileName = name;
    document.getElementById('file-name').textContent = name;
    document.title = `${name} — Paperbat Studio`;

    try {
      this.overlay.clearSlots();
      await this.renderer.openBuffer(this.rawBytes, {
        password,
        onPassword: (updatePassword, reason) => {
          this._promptPassword(reason === 2).then((pw) => {
            if (pw !== null) updatePassword(pw);
          });
        },
      });
      document.getElementById('welcome-screen').classList.add('hidden');
      this.scrollContainer.classList.remove('hidden');
      this.finder.clearCache();

      // Default to comfortable Fit Width on initial load
      const fit = Math.min(1.35, this.renderer.computeFitWidthScale());
      this.renderer.setScale(fit, true);
      this._updateZoomLabel();
      this._updatePageInfo();
      this._populateProperties();
      this._renderThumbnails();
      this._renderBookmarks();
      this._renderCommentsPanel();
    } catch (err) {
      this.toast(`${getStrings(this.lang).loadError}: ${err.message}`, 'err');
    } finally {
      this._setLoading(false);
    }
  }

  async _getWorkingPdfBytes() {
    if (!this.renderer.sourceBuffers.length) return null;
    if (!this.store.isDirty && this.renderer.sourceBuffers.length === 1) {
      return this.renderer.sourceBuffers[0];
    }
    return await savePdf({ sourcePdfBuffers: this.renderer.sourceBuffers, store: this.store });
  }

  async _saveAndDownload() {
    if (!this.renderer.sourceBuffers.length) return;
    const btn = document.getElementById('btn-save');
    const tr = getStrings(this.lang);
    btn.textContent = tr.saving;
    btn.disabled = true;
    try {
      const out = await savePdf({ sourcePdfBuffers: this.renderer.sourceBuffers, store: this.store });
      this._triggerDownload(out, this.fileName, 'application/pdf');
      this.store.markSaved();
      this.toast(tr.savedToast, 'ok');
    } catch (err) {
      this.toast(err.message, 'err');
    } finally {
      btn.textContent = tr.save;
      btn.disabled = false;
    }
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
    const subbar = document.getElementById('ink-subbar');
    const drawGroup = document.getElementById('draw-subcontrols');
    const eraserGroup = document.getElementById('eraser-subcontrols');
    const isDraw = tool === 'draw';
    const isEraser = tool === 'eraser';
    subbar.classList.toggle('hidden', !isDraw && !isEraser);
    drawGroup.classList.toggle('hidden', !isDraw);
    eraserGroup.classList.toggle('hidden', !isEraser);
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

    document.querySelectorAll('#eraser-mode-switch .mode-opt').forEach((btn) => {
      const active = btn.dataset.eraserMode === this.eraserMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    document.getElementById('eraser-size').value = String(this.eraserSize);

    document.querySelectorAll('#ink-swatches .ink-swatch').forEach((sw) => {
      sw.classList.toggle('active', sw.dataset.inkColor.toLowerCase() === this.overlay.color.toLowerCase());
    });
  }

  _bindUI() {
    const fileInput = document.getElementById('file-open-input');
    const imageInput = document.getElementById('image-insert-input');

    const pickFile = () => fileInput.click();
    document.getElementById('btn-open-file').addEventListener('click', pickFile);
    document.getElementById('btn-welcome-open').addEventListener('click', pickFile);
    document.getElementById('btn-err-pick').addEventListener('click', pickFile);

    fileInput.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      const buf = new Uint8Array(await f.arrayBuffer());
      this.sourceUrl = '';
      await this.loadBytes(buf, f.name);
      fileInput.value = '';
    });

    imageInput.addEventListener('change', async () => {
      const f = imageInput.files?.[0];
      if (!f) return;
      await this._loadImageForPlacement(f);
      imageInput.value = '';
    });

    // Sidebars
    document.getElementById('btn-toggle-left').addEventListener('click', () => {
      document.getElementById('left-sidebar').classList.toggle('collapsed');
    });
    document.getElementById('btn-toggle-right').addEventListener('click', () => {
      document.getElementById('right-sidebar').classList.toggle('collapsed');
    });

    document.querySelectorAll('[data-left-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.leftTab;
        document.querySelectorAll('[data-left-tab]').forEach((b) => b.classList.toggle('active', b === btn));
        ['thumbs', 'bookmarks', 'preflight'].forEach((id) => {
          document.getElementById(`lpane-${id}`).classList.toggle('hidden', id !== tab);
        });
      });
    });

    document.querySelectorAll('[data-right-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.rightTab;
        document.querySelectorAll('[data-right-tab]').forEach((b) => b.classList.toggle('active', b === btn));
        ['pro', 'comments', 'props'].forEach((id) => {
          document.getElementById(`rpane-${id}`).classList.toggle('hidden', id !== tab);
        });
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
      this.renderer.setScale(this.renderer.computeFitWidthScale());
      this._updateZoomLabel();
    });
    document.getElementById('btn-fit-page').addEventListener('click', () => {
      this.renderer.setScale(this.renderer.computeFitPageScale());
      this._updateZoomLabel();
    });

    // Smooth Ctrl+Wheel zoom (10% discrete steps like Paperbat Studio)
    this.scrollContainer.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.1 : -0.1;
      this.renderer.setScale(this.renderer.scale + delta);
      this._updateZoomLabel();
    }, { passive: false });

    // Topbar toggles & actions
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
    document.getElementById('btn-save').addEventListener('click', () => this._saveAndDownload());
    document.getElementById('btn-print').addEventListener('click', () => window.print());
    document.getElementById('btn-desktop').addEventListener('click', () => this._openInDesktop());
    document.getElementById('btn-cmd-palette').addEventListener('click', () => this._openCommandPalette());

    const bypass = async () => {
      if (!this.sourceUrl) return;
      await chrome.runtime.sendMessage({ type: 'BYPASS_URL', url: this.sourceUrl });
      window.location.replace(this.sourceUrl);
    };
    document.getElementById('btn-bypass').addEventListener('click', bypass);
    document.getElementById('btn-err-bypass').addEventListener('click', bypass);

    // Editor Tools
    document.querySelectorAll('.tool-btn[data-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tool = btn.dataset.tool;
        this.overlay.setTool(tool);
        this._syncToolButtons(tool);
      });
    });

    document.getElementById('tool-color').addEventListener('input', (e) => {
      this.overlay.setColor(e.target.value);
      this._syncInkControls();
    });
    document.getElementById('tool-stroke').addEventListener('change', (e) => this.overlay.setStrokeWidth(Number(e.target.value)));
    document.getElementById('tool-font-size').addEventListener('change', (e) => { this.overlay.fontSize = Number(e.target.value) || 15; });

    // Pen Stabilizer & Dual-Mode Eraser sub-bar controls
    document.querySelectorAll('#ink-swatches .ink-swatch').forEach((sw) => {
      sw.addEventListener('click', () => {
        const col = sw.dataset.inkColor;
        this.overlay.setColor(col);
        document.getElementById('tool-color').value = col;
        this._syncInkControls();
      });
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
      await chrome.storage.local.set({ stabilizerStrength: this.stabilizerStrength });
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
      this.eraserSize = Number(e.target.value) || 16;
      this.overlay.setEraserRadius(this.eraserSize);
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
    document.getElementById('btn-rot-cw').addEventListener('click', () => this._rotateCurrent(90));
    document.getElementById('btn-rot-ccw').addEventListener('click', () => this._rotateCurrent(-90));

    document.getElementById('btn-tool-signature').addEventListener('click', () => this.signatureModal.open());
    document.getElementById('btn-tool-image').addEventListener('click', () => imageInput.click());
    document.getElementById('btn-tool-stamp').addEventListener('click', () => this._openStampModal());
    document.getElementById('btn-tool-organize').addEventListener('click', () => {
      if (this.store.pages.length) this.organizeView.open();
    });

    // Find bar
    const findBar = document.getElementById('find-bar');
    const findInput = document.getElementById('find-input');
    const openFind = () => {
      findBar.classList.remove('hidden');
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

    // Paperbat Pro Tools (Native CLI)
    this._bindProTools();
  }

  _bindProTools() {
    const runNative = async (fn) => {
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
      runNative(async (bytes) => {
        const preset = document.getElementById('pro-compress-preset').value;
        const res = await this.bridge.compress(bytes, preset);
        const pct = res.originalSize > 0
          ? Math.round((1 - res.newSize / res.originalSize) * 100)
          : 0;
        await this.loadBytes(res.bytes, this.fileName);
        this.toast(`${fmtBytes(res.originalSize)} → ${fmtBytes(res.newSize)} (${pct >= 0 ? '-' : '+'}${Math.abs(pct)}%)`, 'ok');
      })
    );

    document.getElementById('btn-pro-docx').addEventListener('click', () =>
      runNative(async (bytes) => {
        const res = await this.bridge.exportDocx(bytes);
        this._triggerDownload(res.bytes, replaceExt(this.fileName, '.docx'), res.mimeType);
        this.toast(getStrings(this.lang).toasts.exportedDocx, 'ok');
      })
    );

    document.getElementById('btn-pro-md').addEventListener('click', () =>
      runNative(async (bytes) => {
        const res = await this.bridge.exportMd(bytes);
        this._triggerDownload(res.bytes, replaceExt(this.fileName, '.md'), res.mimeType);
        this.toast(getStrings(this.lang).toasts.exportedMd, 'ok');
      })
    );

    document.getElementById('btn-pro-html').addEventListener('click', () =>
      runNative(async (bytes) => {
        const res = await this.bridge.exportHtml(bytes);
        this._triggerDownload(res.bytes, replaceExt(this.fileName, '.html'), res.mimeType);
        this.toast(getStrings(this.lang).toasts.exportedHtml, 'ok');
      })
    );

    document.getElementById('btn-pro-ocr').addEventListener('click', () =>
      runNative(async (bytes) => {
        const lang = document.getElementById('pro-ocr-lang').value.trim() || 'auto';
        const dpi = Number(document.getElementById('pro-ocr-dpi').value) || 220;
        const res = await this.bridge.ocr(bytes, { lang, dpi });
        await this.loadBytes(res.bytes, this.fileName);
        this.toast(getStrings(this.lang).toasts.ocrDone, 'ok');
      })
    );

    document.getElementById('btn-pro-protect').addEventListener('click', () =>
      runNative(async (bytes) => {
        const pw = document.getElementById('pro-protect-pass').value;
        if (!pw) {
          this.toast(getStrings(this.lang).toasts.enterPassword, 'err');
          return;
        }
        const locked = await this.bridge.protect(bytes, pw);
        this._triggerDownload(locked, `protected-${this.fileName}`, 'application/pdf');
        document.getElementById('pro-protect-pass').value = '';
        this.toast(getStrings(this.lang).toasts.protected, 'ok');
      })
    );

    document.getElementById('btn-pro-unlock').addEventListener('click', () =>
      runNative(async (bytes) => {
        const pw = document.getElementById('pro-protect-pass').value;
        if (!pw) {
          this.toast(getStrings(this.lang).toasts.enterPassword, 'err');
          return;
        }
        const unlocked = await this.bridge.unlock(bytes, pw);
        await this.loadBytes(unlocked, this.fileName);
        document.getElementById('pro-protect-pass').value = '';
        this.toast(getStrings(this.lang).toasts.unlocked, 'ok');
      })
    );

    document.getElementById('btn-pro-wm').addEventListener('click', () =>
      runNative(async (bytes) => {
        const text = document.getElementById('pro-wm-text').value.trim();
        if (!text) return;
        const out = await this.bridge.watermark(bytes, { text });
        await this.loadBytes(out, this.fileName);
        this.toast(getStrings(this.lang).toasts.watermarkDone, 'ok');
      })
    );

    document.getElementById('btn-pro-bates').addEventListener('click', () =>
      runNative(async (bytes) => {
        const out = await this.bridge.bates(bytes, {
          prefix: document.getElementById('pro-bates-prefix').value.trim(),
          header: document.getElementById('pro-bates-header').value.trim(),
          footer: document.getElementById('pro-bates-footer').value.trim(),
          pageNumbers: document.getElementById('pro-bates-pagenums').checked,
        });
        await this.loadBytes(out, this.fileName);
        this.toast(getStrings(this.lang).toasts.batesDone, 'ok');
      })
    );

    document.getElementById('btn-pro-sanitize').addEventListener('click', () =>
      runNative(async (bytes) => {
        const res = await this.bridge.sanitize(bytes);
        await this.loadBytes(res.bytes, this.fileName);
        this.toast(getStrings(this.lang).toasts.sanitized, 'ok');
      })
    );

    document.getElementById('btn-pro-summary').addEventListener('click', () =>
      runNative(async (bytes) => {
        const data = await this.bridge.summary(bytes, 5);
        const box = document.getElementById('summary-output');
        if (typeof data === 'string') {
          box.textContent = data;
        } else if (data?.key_points || data?.points) {
          const pts = data.key_points || data.points;
          box.textContent = [
            data.word_count ? getStrings(this.lang).proSummaryWords(data.word_count) : '',
            ...pts.map((p, i) => `${i + 1}. ${p}`),
          ].filter(Boolean).join('\n\n');
        } else {
          box.textContent = JSON.stringify(data, null, 2);
        }
      })
    );

    document.getElementById('btn-run-preflight').addEventListener('click', () =>
      runNative(async (bytes) => {
        const report = await this.bridge.preflight(bytes);
        const box = document.getElementById('preflight-output');
        box.textContent = '';
        if (typeof report?.score === 'number') {
          const scoreEl = document.createElement('div');
          scoreEl.className = 'score-pill';
          scoreEl.textContent = `${report.score} / 100`;
          box.appendChild(scoreEl);
        }
        const pre = document.createElement('div');
        const issues = report?.issues || report?.findings || [];
        if (Array.isArray(issues) && issues.length) {
          pre.textContent = issues.map((it) => `• [${it.severity || 'info'}] ${it.message || it.title || JSON.stringify(it)}`).join('\n');
        } else {
          pre.textContent = JSON.stringify(report, null, 2);
        }
        box.appendChild(pre);
      })
    );
  }

  async _openInDesktop() {
    const bytes = await this._getWorkingPdfBytes();
    if (!bytes) return;
    try {
      await this.bridge.openDesktop(bytes, this.fileName);
      this.toast(getStrings(this.lang).toasts.desktopLaunched, 'ok');
    } catch (err) {
      this.toast(err.message, 'err');
    }
  }

  _rotateCurrent(delta) {
    const page = this.store.pages[this.renderer.currentPage - 1];
    if (!page) return;
    this.store.rotatePages([page.id], delta);
    this.overlay.clearSlots();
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
        document.getElementById('file-open-input').click();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        this._saveAndDownload();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        document.getElementById('btn-find').click();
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

      const k = e.key.toLowerCase();
      const map = { v: 'select', h: 'hand', u: 'highlight', t: 'text', s: 'note', d: 'draw', e: 'eraser', r: 'redact' };
      if (map[k]) {
        this.overlay.setTool(map[k]);
        this._syncToolButtons(map[k]);
      } else if (e.key === '[' || e.key === ']') {
        const step = e.key === ']' ? 1 : -1;
        if (this.overlay.tool === 'eraser') {
          const sizes = [8, 16, 28, 44];
          const curIdx = Math.max(0, sizes.indexOf(this.eraserSize));
          this.eraserSize = sizes[Math.max(0, Math.min(sizes.length - 1, curIdx + step))];
          this.overlay.setEraserRadius(this.eraserSize);
          this._syncInkControls();
        } else if (this.overlay.tool === 'draw') {
          const widths = [1, 1.8, 2.5, 4, 6];
          let curIdx = widths.findIndex((w) => Math.abs(w - this.overlay.strokeWidth) < 0.2);
          if (curIdx < 0) curIdx = 2;
          const nextW = widths[Math.max(0, Math.min(widths.length - 1, curIdx + step))];
          this.overlay.setStrokeWidth(nextW);
          document.getElementById('tool-stroke').value = String(nextW);
        }
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        this.overlay.deleteSelected();
      } else if (e.key === 'Escape') {
        this.overlay.setTool('select');
        this._syncToolButtons('select');
        this.overlay.clearSelection();
        document.getElementById('cmd-modal').classList.add('hidden');
        document.getElementById('stamp-modal').classList.add('hidden');
      } else if (e.key === 'F11') {
        e.preventDefault();
        if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
        else document.exitFullscreen().catch(() => {});
      }
    });
  }

  _bindDragDropAndPaste() {
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', async (e) => {
      e.preventDefault();
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      if (f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')) {
        const buf = new Uint8Array(await f.arrayBuffer());
        this.sourceUrl = '';
        await this.loadBytes(buf, f.name);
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
      { label: tr.openFile, kbd: 'Ctrl+O', run: () => document.getElementById('file-open-input').click() },
      { label: tr.save, kbd: 'Ctrl+S', run: () => this._saveAndDownload() },
      { label: tr.tools.organize, kbd: '', run: () => this.organizeView.open() },
      { label: tr.tools.draw, kbd: 'D', run: () => { this.overlay.setTool('draw'); this._syncToolButtons('draw'); } },
      { label: tr.ink.cmdEraserPartial, kbd: 'E', run: () => { this.eraserMode = 'partial'; this.overlay.setEraserMode('partial'); this.overlay.setTool('eraser'); this._syncToolButtons('eraser'); this._syncInkControls(); } },
      { label: tr.ink.cmdEraserStroke, kbd: 'E', run: () => { this.eraserMode = 'stroke'; this.overlay.setEraserMode('stroke'); this.overlay.setTool('eraser'); this._syncToolButtons('eraser'); this._syncInkControls(); } },
      { label: tr.ink.cmdToggleStabilizer, kbd: '', run: () => document.getElementById('btn-stabilizer-toggle').click() },
      { label: tr.tools.signature, kbd: '', run: () => this.signatureModal.open() },
      { label: tr.tools.find, kbd: 'Ctrl+F', run: () => document.getElementById('btn-find').click() },
      { label: tr.proCompress, kbd: 'CLI', run: () => document.getElementById('btn-pro-compress').click() },
      { label: tr.proExportDocx, kbd: 'CLI', run: () => document.getElementById('btn-pro-docx').click() },
      { label: tr.proPreflightRun, kbd: 'CLI', run: () => document.getElementById('btn-run-preflight').click() },
      { label: tr.openDesktop, kbd: 'App', run: () => this._openInDesktop() },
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

  _renderThumbnails() {
    const container = document.getElementById('lpane-thumbs');
    container.textContent = '';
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
      { root: container.parentElement, rootMargin: '250px' }
    );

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
      item.append(canvas, lbl);
      item.addEventListener('click', () => this.renderer.jumpToPage(idx + 1));
      container.appendChild(item);
      io.observe(item);
    });
  }

  async _renderBookmarks() {
    const container = document.getElementById('lpane-bookmarks');
    container.textContent = '';
    const outline = await this.renderer.getOutline();
    if (!outline.length) {
      const empty = document.createElement('div');
      empty.className = 'report-box';
      empty.textContent = getStrings(this.lang).noBookmarks;
      container.appendChild(empty);
      return;
    }

    const walk = (items, depth) => {
      for (const it of items) {
        const row = document.createElement('div');
        row.className = 'bookmark-item';
        row.style.paddingInlineStart = `${8 + depth * 14}px`;
        row.textContent = it.title || getStrings(this.lang).untitledBookmark;
        row.addEventListener('click', async () => {
          const pNum = await this.renderer.resolveDestPageNumber(it.dest);
          if (pNum) this.renderer.jumpToPage(pNum);
        });
        container.appendChild(row);
        if (it.items?.length) walk(it.items, depth + 1);
      }
    };
    walk(outline, 0);
  }

  _renderCommentsPanel() {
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

    for (const { pageId, pageNumber, annotation } of all) {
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
      container.appendChild(card);
    }
  }

  _populateProperties() {
    document.getElementById('prop-title').value = this.store.metadata.title || '';
    document.getElementById('prop-author').value = this.store.metadata.author || '';
    document.getElementById('prop-subject').value = this.store.metadata.subject || '';
    document.getElementById('prop-keywords').value = this.store.metadata.keywords || '';
    const tr = getStrings(this.lang);
    document.getElementById('prop-stats').textContent = `${tr.propsPages}: ${this.store.pages.length} · ${tr.propsSize}: ${fmtBytes(this.rawBytes?.length || 0)}`;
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

  _setLoading(on) {
    const bar = document.getElementById('loading-bar');
    document.getElementById('loading-text').textContent = getStrings(this.lang).loading;
    bar.classList.toggle('hidden', !on);
  }

  toast(message, kind = 'ok') {
    const stack = document.getElementById('toast-stack');
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => el.remove(), 3600);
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

const app = new PaperbatViewerApp();
app.init();
