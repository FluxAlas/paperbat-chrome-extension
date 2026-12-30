// VirtualPageManager — zero-lag 60fps PDF.js Web Worker renderer with IntersectionObserver virtualization,
// strict LRU canvas cache, concurrency-limited render queue, immediate off-screen task cancellation,
// GPU-composited smooth zoom, and dedicated Low-End Device Mode for pre-2012 hardware.

import * as pdfjsLib from 'pdfjs-dist';
import { buildTemplatePdfBytes } from './paperTemplates.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('pdf.worker.min.mjs');

export const PERF_PROFILES = {
  standard: {
    maxCacheSize: 7,
    maxDpr: 2,
    maxCanvasSide: 4096,
    maxCanvasPixels: 12_000_000,
    rootMargin: '800px 0px',
    scrollDebounceMs: 30,
    zoomSettleMs: 120,
    maxConcurrentRenders: 2,
    lazyTextLayer: false,
    scrollBehavior: 'smooth',
  },
  low: {
    maxCacheSize: 3,
    maxDpr: 1,
    maxCanvasSide: 1600,
    maxCanvasPixels: 4_000_000,
    rootMargin: '150px 0px',
    scrollDebounceMs: 55,
    zoomSettleMs: 260,
    maxConcurrentRenders: 1,
    lazyTextLayer: true,
    scrollBehavior: 'auto',
  },
};

async function readPageMetasBatched(pdfDoc, sourceDocIndex, batchSize = 16) {
  const numPages = pdfDoc.numPages;
  const pages = new Array(numPages);
  for (let start = 1; start <= numPages; start += batchSize) {
    const end = Math.min(numPages, start + batchSize - 1);
    const chunk = [];
    for (let i = start; i <= end; i++) {
      chunk.push(
        pdfDoc.getPage(i).then((page) => {
          const vp = page.getViewport({ scale: 1 });
          pages[i - 1] = {
            sourceDocIndex,
            sourcePageIndex: i - 1,
            rotation: 0,
            isBlank: false,
            widthPt: vp.width,
            heightPt: vp.height,
          };
        })
      );
    }
    await Promise.all(chunk);
  }
  return pages;
}

export class VirtualPageManager {
  constructor({
    scrollContainer,
    pagesContainer,
    store,
    onPageChange,
    onBeforeRebuildSlots,
    onSlotReady,
    onPageVisible,
    onPageEvict,
    onScaleChange,
    onZoomCommit,
    onRenderError,
    lowEndMode = false,
  }) {
    this.scrollContainer = scrollContainer;
    this.pagesContainer = pagesContainer;
    this.store = store;
    this.onPageChange = onPageChange || (() => {});
    this.onBeforeRebuildSlots = onBeforeRebuildSlots || (() => {});
    this.onSlotReady = onSlotReady || (() => {});
    this.onPageVisible = onPageVisible || (() => {});
    this.onPageEvict = onPageEvict || (() => {});
    this.onScaleChange = onScaleChange || (() => {});
    this.onZoomCommit = onZoomCommit || (() => {});
    this.onRenderError = onRenderError || (() => {});

    this.lowEndMode = Boolean(lowEndMode);
    this.profile = this.lowEndMode ? PERF_PROFILES.low : PERF_PROFILES.standard;
    this.suspendTextLayer = false;

    this.sourceDocs = []; // Array<PDFDocumentProxy>
    this.sourceBuffers = []; // Array<Uint8Array>
    this._templateSourceCache = new Map(); // templateKey -> sourceDocIndex
    this.slots = new Map(); // pageId -> slot state
    this.visibleIds = new Set();
    this.lru = []; // pageId ordered oldest -> newest
    this.activeTasks = new Map(); // pageId -> RenderTask
    this.inFlightPages = new Map(); // pageId -> Symbol render token
    this.pendingQueue = []; // prioritized pageIds waiting for a concurrency slot
    this.renderQueueTimer = null;
    this.zoomSettleTimer = null;
    this.textLayerIdleTimer = null;
    this.scrollRaf = null;

    this.scale = 1.0;
    this.renderScale = 1.0;
    this.currentPage = 1;
    this.observer = null;
    this._onScroll = this._handleScroll.bind(this);
    this.scrollContainer.addEventListener('scroll', this._onScroll, { passive: true });
  }

  setLowEndMode(enabled) {
    const next = Boolean(enabled);
    if (next === this.lowEndMode) return;
    this.lowEndMode = next;
    this.profile = next ? PERF_PROFILES.low : PERF_PROFILES.standard;
    clearTimeout(this.textLayerIdleTimer);

    // Rebuild IntersectionObserver with the new rootMargin without recreating page slots
    if (this.slots.size > 0) {
      this._createObserver();
      for (const slot of this.slots.values()) {
        this.observer.observe(slot.el);
      }
      // Trim excess cached pages immediately to reclaim GPU/RAM
      this._trimLruToLimit();
      // Re-render visible pages at the new DPR / pixel budget
      for (const pageId of this.visibleIds) {
        const slot = this.slots.get(pageId);
        if (slot) slot.renderedScale = null;
      }
      this._scheduleVisibleRender(0);
    }
  }

  setSuspendTextLayer(suspended) {
    const next = Boolean(suspended);
    if (next === this.suspendTextLayer) return;
    this.suspendTextLayer = next;
    if (!next && this.profile.lazyTextLayer) {
      this._scheduleLazyTextLayer();
    }
  }

  async openBuffer(bytes, { password, onPassword } = {}) {
    const copy = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
    const loadingTask = pdfjsLib.getDocument({
      data: copy.slice(), // pdf.js transfers/detaches buffer to worker
      password,
      cMapUrl: chrome.runtime.getURL('cmaps/'),
      cMapPacked: true,
      standardFontDataUrl: chrome.runtime.getURL('standard_fonts/'),
      isEvalSupported: false,
    });
    if (onPassword) {
      loadingTask.onPassword = onPassword;
    }
    const pdfDoc = await loadingTask.promise;
    const metaResp = await pdfDoc.getMetadata().catch(() => ({ info: {} }));
    const info = metaResp?.info || {};

    this.destroyDocs();
    this.sourceDocs = [pdfDoc];
    this.sourceBuffers = [copy];

    const pages = await readPageMetasBatched(pdfDoc, 0, 16);

    this.store.loadDocument(pages, {
      title: info.Title || '',
      author: info.Author || '',
      subject: info.Subject || '',
      keywords: info.Keywords || '',
    });

    // Hydrate hierarchical ISO 32000-1 /Outlines into AnnotationStore bound to stable pageIds
    const outlineTree = await this.extractOutlineForPages(pdfDoc, this.store.pages);
    if (outlineTree.length) {
      this.store.loadBookmarks(outlineTree);
    }

    this.renderScale = this.scale;
    this.rebuildSlots();
    this.scrollContainer.scrollTop = 0;
    this.currentPage = 1;
    this.onPageChange(1, this.store.pages.length);
    return { pdfDoc, info };
  }

  async ensureTemplateSourceDoc({ kind = 'blank', widthPt = 595.28, heightPt = 841.89, paperColor = 'white' } = {}) {
    const key = `${kind}:${Math.round(widthPt * 10)}x${Math.round(heightPt * 10)}:${paperColor}`;
    if (this._templateSourceCache.has(key)) {
      return {
        sourceDocIndex: this._templateSourceCache.get(key),
        sourcePageIndex: 0,
        rotation: 0,
        isBlank: false,
        widthPt,
        heightPt,
        template: { kind, paperColor },
      };
    }
    const bytes = await buildTemplatePdfBytes({ kind, widthPt, heightPt, paperColor });
    const copy = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
    const doc = await pdfjsLib.getDocument({
      data: copy.slice(),
      cMapUrl: chrome.runtime.getURL('cmaps/'),
      cMapPacked: true,
      standardFontDataUrl: chrome.runtime.getURL('standard_fonts/'),
      isEvalSupported: false,
    }).promise;
    const docIndex = this.sourceDocs.length;
    this.sourceDocs.push(doc);
    this.sourceBuffers.push(copy);
    this._templateSourceCache.set(key, docIndex);
    return {
      sourceDocIndex: docIndex,
      sourcePageIndex: 0,
      rotation: 0,
      isBlank: false,
      widthPt,
      heightPt,
      template: { kind, paperColor },
    };
  }

  async addSourceBuffer(bytes) {
    const copy = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
    const doc = await pdfjsLib.getDocument({
      data: copy.slice(),
      cMapUrl: chrome.runtime.getURL('cmaps/'),
      cMapPacked: true,
      standardFontDataUrl: chrome.runtime.getURL('standard_fonts/'),
      isEvalSupported: false,
    }).promise;
    const docIndex = this.sourceDocs.length;
    this.sourceDocs.push(doc);
    this.sourceBuffers.push(copy);

    const newPages = await readPageMetasBatched(doc, docIndex, 16);
    const created = this.store.appendSourcePages(newPages);
    const mergedBookmarks = await this.extractOutlineForPages(doc, created);
    if (mergedBookmarks.length) {
      this.store.loadBookmarks([...this.store.bookmarks, ...mergedBookmarks]);
    }
    this.rebuildSlots();
    return newPages.length;
  }

  async extractOutlineForPages(pdfDoc, targetPages) {
    if (!pdfDoc || !Array.isArray(targetPages) || !targetPages.length) return [];
    let rawOutline;
    try {
      rawOutline = (await pdfDoc.getOutline()) || [];
    } catch {
      return [];
    }
    if (!rawOutline.length) return [];

    const refIndexCache = new Map();
    const visited = new WeakSet();
    let seq = 1;

    const resolveItemTarget = async (item) => {
      try {
        if (!item?.dest) return { targetPageId: null, destYNorm: null };
        const explicit = typeof item.dest === 'string'
          ? await pdfDoc.getDestination(item.dest)
          : item.dest;
        if (!Array.isArray(explicit) || !explicit[0]) return { targetPageId: null, destYNorm: null };
        const ref = explicit[0];
        const refKey = typeof ref === 'object' && ref !== null && 'num' in ref
          ? `${ref.num}_${ref.gen || 0}`
          : null;
        let idx;
        if (refKey && refIndexCache.has(refKey)) {
          idx = refIndexCache.get(refKey);
        } else {
          idx = await pdfDoc.getPageIndex(ref);
          if (refKey) refIndexCache.set(refKey, idx);
        }
        const page = targetPages[idx];
        if (!page) return { targetPageId: null, destYNorm: null };

        let destYNorm = null;
        const fitName = explicit[1]?.name || '';
        const rawTop = fitName === 'XYZ' ? explicit[3] : (fitName === 'FitH' || fitName === 'FitBH' ? explicit[2] : null);
        if (typeof rawTop === 'number' && Number.isFinite(rawTop) && page.heightPt > 0) {
          destYNorm = Math.max(0, Math.min(1, 1 - rawTop / page.heightPt));
        }
        return { targetPageId: page.id, destYNorm };
      } catch {
        return { targetPageId: null, destYNorm: null };
      }
    };

    const convertLevel = async (items) => {
      const safeItems = [];
      for (const it of items) {
        if (!it || typeof it !== 'object' || visited.has(it)) continue;
        visited.add(it);
        safeItems.push(it);
      }
      const results = new Array(safeItems.length);
      const BATCH = 32;
      for (let start = 0; start < safeItems.length; start += BATCH) {
        const chunk = safeItems.slice(start, start + BATCH);
        const resolved = await Promise.all(chunk.map(async (it) => {
          const { targetPageId, destYNorm } = await resolveItemTarget(it);
          const safeUrl = typeof it.url === 'string' && /^https?:\/\//i.test(it.url) ? it.url : null;
          const color = it.color && it.color.length === 3
            ? [it.color[0] / 255, it.color[1] / 255, it.color[2] / 255]
            : null;
          const children = Array.isArray(it.items) && it.items.length ? await convertLevel(it.items) : [];
          return {
            id: `bm-${Date.now().toString(36)}-${seq++}`,
            title: String(it.title || '').trim() || '(Untitled)',
            targetPageId,
            destYNorm,
            collapsed: typeof it.count === 'number' && it.count < 0,
            bold: Boolean(it.bold),
            italic: Boolean(it.italic),
            color,
            url: targetPageId ? null : safeUrl,
            children,
          };
        }));
        for (let i = 0; i < resolved.length; i++) results[start + i] = resolved[i];
      }
      return results.filter((n) => n && (n.targetPageId || n.url || n.children.length));
    };

    return await convertLevel(rawOutline);
  }

  async getOutline() {
    if (!this.sourceDocs[0]) return [];
    try {
      return (await this.sourceDocs[0].getOutline()) || [];
    } catch {
      return [];
    }
  }

  async resolveDestPageNumber(dest) {
    const doc = this.sourceDocs[0];
    if (!doc || !dest) return null;
    try {
      let explicit = dest;
      if (typeof dest === 'string') {
        explicit = await doc.getDestination(dest);
      }
      if (Array.isArray(explicit) && explicit[0]) {
        const idx = await doc.getPageIndex(explicit[0]);
        return idx + 1;
      }
    } catch {
      return null;
    }
    return null;
  }

  getSourcePage(pageEntry) {
    if (pageEntry.isBlank || pageEntry.sourceDocIndex < 0) return null;
    const doc = this.sourceDocs[pageEntry.sourceDocIndex];
    if (!doc) return null;
    return doc.getPage(pageEntry.sourcePageIndex + 1);
  }

  computeFitWidthScale() {
    const first = this.store.pages[0];
    if (!first) return 1.0;
    const { widthPt } = this.store.getEffectiveDimensions(first);
    const avail = Math.max(320, this.scrollContainer.clientWidth - 48);
    return Math.max(0.3, Math.min(3.0, avail / (widthPt * (96 / 72))));
  }

  computeFitPageScale() {
    const first = this.store.pages[this.currentPage - 1] || this.store.pages[0];
    if (!first) return 1.0;
    const { widthPt, heightPt } = this.store.getEffectiveDimensions(first);
    const availW = Math.max(320, this.scrollContainer.clientWidth - 48);
    const availH = Math.max(320, this.scrollContainer.clientHeight - 48);
    const pxW = widthPt * (96 / 72);
    const pxH = heightPt * (96 / 72);
    return Math.max(0.3, Math.min(3.0, Math.min(availW / pxW, availH / pxH)));
  }

  setScale(newScale, immediate = false) {
    const clamped = Math.max(0.3, Math.min(4.0, Number(newScale) || 1.0));
    if (Math.abs(clamped - this.scale) < 0.002 && !immediate) return;

    const oldScrollH = this.scrollContainer.scrollHeight;
    const scrollRatio = oldScrollH > 0 ? this.scrollContainer.scrollTop / oldScrollH : 0;

    this.scale = clamped;
    this.onScaleChange(this.scale);

    // Instant GPU-composited visual scaling applied ONLY to visible pages (avoids 500 compositor layers!)
    const ratio = this.scale / (this.renderScale || 1);
    const pages = this.store.pages;
    let totalHeightEst = 80; // padding top+bottom
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      const slot = this.slots.get(page.id);
      if (!slot) continue;
      const { widthPt, heightPt } = this.store.getEffectiveDimensions(page);
      const cssW = Math.round(widthPt * (96 / 72) * this.scale);
      const cssH = Math.round(heightPt * (96 / 72) * this.scale);
      slot.el.style.width = `${cssW}px`;
      slot.el.style.height = `${cssH}px`;
      slot.cssW = cssW;
      slot.cssH = cssH;
      totalHeightEst += cssH + 18;
      if (this.visibleIds.has(page.id)) {
        slot.inner.style.transform = `scale(${ratio})`;
        slot.inner.style.transformOrigin = '0 0';
      } else if (slot.inner.style.transform) {
        slot.inner.style.transform = '';
      }
    }

    if (oldScrollH > 0 && totalHeightEst > 0) {
      this.scrollContainer.scrollTop = scrollRatio * totalHeightEst;
    }

    clearTimeout(this.zoomSettleTimer);
    if (immediate) {
      this._commitZoomRender();
    } else {
      this.zoomSettleTimer = setTimeout(() => this._commitZoomRender(), this.profile.zoomSettleMs);
    }
  }

  _commitZoomRender() {
    this.renderScale = this.scale;
    this.cancelAllTasks();
    for (const slot of this.slots.values()) {
      const w = slot.cssW || parseFloat(slot.el.style.width) || 600;
      const h = slot.cssH || parseFloat(slot.el.style.height) || 800;
      slot.inner.style.width = `${w}px`;
      slot.inner.style.height = `${h}px`;
      slot.inner.style.transform = '';
      slot.renderedScale = null;
      slot.textLayerRendered = false;
    }
    this.lru = [];
    this.onZoomCommit(this.renderScale);
    this._scheduleVisibleRender(0);
  }

  _createObserver() {
    if (this.observer) {
      this.observer.disconnect();
    }
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const pageId = entry.target.dataset.pageId;
          if (!pageId) continue;
          if (entry.isIntersecting) {
            this.visibleIds.add(pageId);
            this.onPageVisible(pageId);
          } else {
            this.visibleIds.delete(pageId);
            this._cancelTask(pageId);
          }
        }
        this._scheduleVisibleRender(this.profile.scrollDebounceMs);
      },
      {
        root: this.scrollContainer,
        rootMargin: this.profile.rootMargin,
        threshold: 0.01,
      }
    );
  }

  rebuildSlots() {
    this.cancelAllTasks();
    this._createObserver();
    this.onBeforeRebuildSlots();
    this.slots.clear();
    this.visibleIds.clear();
    this.lru = [];
    this.pagesContainer.textContent = '';

    const frag = document.createDocumentFragment();
    this.store.pages.forEach((page, idx) => {
      const { widthPt, heightPt } = this.store.getEffectiveDimensions(page);
      const cssW = Math.round(widthPt * (96 / 72) * this.renderScale);
      const cssH = Math.round(heightPt * (96 / 72) * this.renderScale);

      const el = document.createElement('div');
      el.className = 'pdf-page-slot';
      el.dir = 'ltr';
      el.dataset.pageId = page.id;
      el.dataset.pageNumber = String(idx + 1);
      el.dataset.paperTone = page.template?.paperColor || 'light';
      el.style.width = `${cssW}px`;
      el.style.height = `${cssH}px`;

      const inner = document.createElement('div');
      inner.className = 'pdf-page-inner';
      inner.dir = 'ltr';
      inner.style.width = `${cssW}px`;
      inner.style.height = `${cssH}px`;

      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-canvas';
      canvas.dir = 'ltr';

      const textLayer = document.createElement('div');
      textLayer.className = 'textLayer';
      textLayer.dir = 'ltr';

      const formLayer = document.createElement('div');
      formLayer.className = 'pdf-form-layer';

      const overlay = document.createElement('div');
      overlay.className = 'pdf-annot-overlay';
      overlay.dataset.pageId = page.id;

      const pageBadge = document.createElement('div');
      pageBadge.className = 'pdf-page-placeholder';
      pageBadge.textContent = String(idx + 1);

      inner.append(pageBadge, canvas, textLayer, formLayer, overlay);
      el.appendChild(inner);
      frag.appendChild(el);

      this.slots.set(page.id, {
        el,
        inner,
        canvas,
        textLayer,
        formLayer,
        overlay,
        pageBadge,
        cssW,
        cssH,
        renderedScale: null,
        renderedRotation: page.rotation,
        textLayerRendered: false,
      });

      this.observer.observe(el);
      this.onSlotReady(page.id, overlay, formLayer);
    });

    this.pagesContainer.appendChild(frag);
    this._scheduleVisibleRender(0);
  }

  _scheduleVisibleRender(delayMs) {
    clearTimeout(this.renderQueueTimer);
    this.renderQueueTimer = setTimeout(() => {
      const ordered = [...this.visibleIds].sort((a, b) => {
        const ia = this.store.getPageIndex(a);
        const ib = this.store.getPageIndex(b);
        return Math.abs(ia + 1 - this.currentPage) - Math.abs(ib + 1 - this.currentPage);
      });
      const limit = this.profile.maxCacheSize;
      const queue = [];
      for (const pageId of ordered.slice(0, limit)) {
        const slot = this.slots.get(pageId);
        const page = this.store.getPage(pageId);
        if (!slot || !page) continue;
        if (slot.renderedScale === this.renderScale && slot.renderedRotation === page.rotation) {
          this._touchLru(pageId);
          continue;
        }
        if (!this.inFlightPages.has(pageId)) {
          queue.push(pageId);
        }
      }
      this.pendingQueue = queue;
      this._pumpRenderQueue();
    }, delayMs);
  }

  _pumpRenderQueue() {
    while (this.inFlightPages.size < this.profile.maxConcurrentRenders && this.pendingQueue.length > 0) {
      const pageId = this.pendingQueue.shift();
      if (!this.visibleIds.has(pageId) || this.inFlightPages.has(pageId)) continue;
      this._renderPage(pageId);
    }
  }

  _trimLruToLimit() {
    const limit = this.profile.maxCacheSize;
    while (this.lru.length > limit) {
      const offIdx = this.lru.findIndex((id) => !this.visibleIds.has(id));
      if (offIdx >= 0) {
        const [offId] = this.lru.splice(offIdx, 1);
        this._evictPage(offId);
      } else {
        const evictId = this.lru.shift();
        this._evictPage(evictId);
      }
    }
  }

  _touchLru(pageId) {
    const idx = this.lru.indexOf(pageId);
    if (idx >= 0) this.lru.splice(idx, 1);
    this.lru.push(pageId);
    this._trimLruToLimit();
  }

  _evictPage(pageId) {
    this._cancelTask(pageId);
    const slot = this.slots.get(pageId);
    if (!slot) return;
    slot.canvas.width = 0;
    slot.canvas.height = 0;
    slot.textLayer.textContent = '';
    slot.formLayer.textContent = '';
    slot.renderedScale = null;
    slot.textLayerRendered = false;
    slot.pageBadge.style.display = '';
    this.onPageEvict(pageId);
  }

  _cancelTask(pageId) {
    const qIdx = this.pendingQueue.indexOf(pageId);
    if (qIdx >= 0) this.pendingQueue.splice(qIdx, 1);
    const task = this.activeTasks.get(pageId);
    if (task) {
      try {
        task.cancel();
      } catch {
        // Ignore cancellation race
      }
      this.activeTasks.delete(pageId);
    }
    this.inFlightPages.delete(pageId);
  }

  cancelAllTasks() {
    this.pendingQueue.length = 0;
    clearTimeout(this.textLayerIdleTimer);
    for (const pageId of [...this.activeTasks.keys()]) {
      this._cancelTask(pageId);
    }
    this.inFlightPages.clear();
  }

  async _renderPage(pageId) {
    const slot = this.slots.get(pageId);
    const pageEntry = this.store.getPage(pageId);
    if (!slot || !pageEntry) return;

    const renderToken = Symbol('render');
    this.inFlightPages.set(pageId, renderToken);
    const targetScale = this.renderScale;
    let renderTask = null;

    try {
      if (pageEntry.isBlank) {
        slot.canvas.width = 0;
        slot.canvas.height = 0;
        slot.textLayer.textContent = '';
        slot.formLayer.textContent = '';
        slot.pageBadge.style.display = 'none';
        slot.renderedScale = targetScale;
        slot.renderedRotation = pageEntry.rotation;
        slot.textLayerRendered = true;
        slot.inner.style.background = '#ffffff';
        this._touchLru(pageId);
        this.onPageVisible(pageId);
        return;
      }

      const pdfPage = await this.getSourcePage(pageEntry);
      if (!pdfPage || !this.visibleIds.has(pageId) || this.renderScale !== targetScale || this.inFlightPages.get(pageId) !== renderToken) return;

      const cssScale = targetScale * (96 / 72);
      const viewport = pdfPage.getViewport({ scale: cssScale, rotation: (pdfPage.rotate + pageEntry.rotation) % 360 });
      const dpr = Math.min(window.devicePixelRatio || 1, this.profile.maxDpr);
      const maxDimScale = Math.min(
        this.profile.maxCanvasSide / Math.max(1, viewport.width),
        this.profile.maxCanvasSide / Math.max(1, viewport.height)
      );
      const maxAreaScale = Math.sqrt(
        this.profile.maxCanvasPixels / Math.max(1, viewport.width * viewport.height)
      );
      const outputScale = Math.max(0.25, Math.min(dpr, maxDimScale, maxAreaScale));

      slot.canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
      slot.canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
      slot.canvas.style.width = `${Math.floor(viewport.width)}px`;
      slot.canvas.style.height = `${Math.floor(viewport.height)}px`;
      slot.inner.style.setProperty('--scale-factor', String(cssScale));

      const ctx = slot.canvas.getContext('2d', { alpha: false });
      ctx.direction = 'ltr';
      ctx.textAlign = 'left';
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, slot.canvas.width, slot.canvas.height);

      renderTask = pdfPage.render({
        canvasContext: ctx,
        viewport,
        transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null,
      });
      this.activeTasks.set(pageId, renderTask);
      await renderTask.promise;
      if (this.activeTasks.get(pageId) === renderTask) {
        this.activeTasks.delete(pageId);
      }

      if (this.renderScale !== targetScale || this.inFlightPages.get(pageId) !== renderToken) return;
      slot.pageBadge.style.display = 'none';
      slot.renderedScale = targetScale;
      slot.renderedRotation = pageEntry.rotation;
      slot.textLayerRendered = false;
      this._touchLru(pageId);
      this.onPageVisible(pageId);

      // Selectable TextLayer: immediate in standard mode, idle-deferred for current page in Low-End Mode
      slot.textLayer.textContent = '';
      slot.textLayer.style.width = `${Math.floor(viewport.width)}px`;
      slot.textLayer.style.height = `${Math.floor(viewport.height)}px`;
      if (!this.profile.lazyTextLayer) {
        await this._renderTextLayerForSlot(pdfPage, viewport, pageId, slot, targetScale);
      } else if (!this.suspendTextLayer) {
        this._scheduleLazyTextLayer();
      }

      // Render AcroForm inputs overlay
      await this._renderFormFields(pdfPage, viewport, slot.formLayer);
    } catch (err) {
      if (renderTask && this.activeTasks.get(pageId) === renderTask) {
        this.activeTasks.delete(pageId);
      }
      if (err && err.name === 'RenderingCancelledException') return;
      this.onRenderError(err);
    } finally {
      if (this.inFlightPages.get(pageId) === renderToken) {
        this.inFlightPages.delete(pageId);
      }
      this._pumpRenderQueue();
    }
  }

  async _renderTextLayerForSlot(pdfPage, viewport, pageId, slot, targetScale) {
    try {
      const textContent = await pdfPage.getTextContent();
      if (this.visibleIds.has(pageId) && this.renderScale === targetScale && !slot.textLayerRendered) {
        slot.textLayer.textContent = '';
        const textLayer = new pdfjsLib.TextLayer({
          textContentSource: textContent,
          container: slot.textLayer,
          viewport,
        });
        await textLayer.render().catch(() => {});
        slot.textLayerRendered = true;
      }
    } catch {
      // Non-fatal
    }
  }

  _scheduleLazyTextLayer() {
    clearTimeout(this.textLayerIdleTimer);
    if (this.suspendTextLayer) return;
    this.textLayerIdleTimer = setTimeout(() => {
      this.ensureVisibleTextLayers(true);
    }, 240);
  }

  async ensureVisibleTextLayers(currentPageOnly = false) {
    const targetScale = this.renderScale;
    const candidates = currentPageOnly
      ? [this.store.pages[this.currentPage - 1]?.id].filter(Boolean)
      : [...this.visibleIds];
    for (const pageId of candidates) {
      const slot = this.slots.get(pageId);
      const pageEntry = this.store.getPage(pageId);
      if (!slot || !pageEntry || pageEntry.isBlank || slot.textLayerRendered) continue;
      if (slot.renderedScale !== targetScale || !this.visibleIds.has(pageId)) continue;
      const pdfPage = await this.getSourcePage(pageEntry);
      if (!pdfPage || this.renderScale !== targetScale) return;
      const cssScale = targetScale * (96 / 72);
      const viewport = pdfPage.getViewport({ scale: cssScale, rotation: (pdfPage.rotate + pageEntry.rotation) % 360 });
      await this._renderTextLayerForSlot(pdfPage, viewport, pageId, slot, targetScale);
    }
  }

  async _renderFormFields(pdfPage, viewport, container) {
    container.textContent = '';
    try {
      const annots = await pdfPage.getAnnotations({ intent: 'display' });
      const widgets = annots.filter((a) => a.subtype === 'Widget' && a.fieldName);
      for (const w of widgets) {
        if (!w.rect) continue;
        const rect = viewport.convertToViewportRectangle(w.rect);
        const left = Math.min(rect[0], rect[2]);
        const top = Math.min(rect[1], rect[3]);
        const width = Math.abs(rect[2] - rect[0]);
        const height = Math.abs(rect[3] - rect[1]);
        if (width < 4 || height < 4) continue;

        const fieldType = w.fieldType;
        if (fieldType === 'Tx') {
          const input = w.multiLine ? document.createElement('textarea') : document.createElement('input');
          input.className = 'pdf-form-field';
          if (!w.multiLine) input.type = 'text';
          input.value = w.fieldName in this.store.formValues
            ? String(this.store.formValues[w.fieldName] || '')
            : String(w.fieldValue || '');
          input.readOnly = Boolean(w.readOnly);
          input.style.left = `${left}px`;
          input.style.top = `${top}px`;
          input.style.width = `${width}px`;
          input.style.height = `${height}px`;
          input.addEventListener('input', () => this.store.setFormValue(w.fieldName, input.value));
          container.appendChild(input);
        } else if (fieldType === 'Btn' && w.checkBox) {
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.className = 'pdf-form-checkbox';
          cb.checked = w.fieldName in this.store.formValues
            ? Boolean(this.store.formValues[w.fieldName])
            : Boolean(w.fieldValue && w.fieldValue !== 'Off');
          cb.disabled = Boolean(w.readOnly);
          cb.style.left = `${left}px`;
          cb.style.top = `${top}px`;
          cb.style.width = `${width}px`;
          cb.style.height = `${height}px`;
          cb.addEventListener('change', () => this.store.setFormValue(w.fieldName, cb.checked));
          container.appendChild(cb);
        } else if (fieldType === 'Ch' && Array.isArray(w.options)) {
          const sel = document.createElement('select');
          sel.className = 'pdf-form-field';
          sel.disabled = Boolean(w.readOnly);
          for (const opt of w.options) {
            const o = document.createElement('option');
            o.value = opt.exportValue || opt.displayValue || '';
            o.textContent = opt.displayValue || opt.exportValue || '';
            sel.appendChild(o);
          }
          sel.value = w.fieldName in this.store.formValues
            ? String(this.store.formValues[w.fieldName] || '')
            : String(w.fieldValue || '');
          sel.style.left = `${left}px`;
          sel.style.top = `${top}px`;
          sel.style.width = `${width}px`;
          sel.style.height = `${height}px`;
          sel.addEventListener('change', () => this.store.setFormValue(w.fieldName, sel.value));
          container.appendChild(sel);
        }
      }
    } catch {
      // Non-fatal: some PDFs contain malformed widget dicts
    }
  }

  // O(visibleIds) scroll tracker (never queries 500 off-screen page rects per scroll frame!)
  _handleScroll() {
    if (this.profile.lazyTextLayer) {
      clearTimeout(this.textLayerIdleTimer);
    }
    if (this.scrollRaf) return;
    this.scrollRaf = requestAnimationFrame(() => {
      this.scrollRaf = null;
      const containerRect = this.scrollContainer.getBoundingClientRect();
      const midY = containerRect.top + containerRect.height * 0.38;
      let bestPage = this.currentPage;
      let bestDist = Infinity;

      const scanIds = this.visibleIds.size > 0
        ? this.visibleIds
        : this.store.pages.map((p) => p.id);

      for (const pageId of scanIds) {
        const slot = this.slots.get(pageId);
        if (!slot) continue;
        const r = slot.el.getBoundingClientRect();
        const center = (r.top + r.bottom) * 0.5;
        const dist = Math.abs(center - midY);
        if (dist < bestDist) {
          bestDist = dist;
          const idx = this.store.getPageIndex(pageId);
          if (idx >= 0) bestPage = idx + 1;
        }
      }

      if (bestPage !== this.currentPage) {
        this.currentPage = bestPage;
        this.onPageChange(bestPage, this.store.pages.length);
      }
      if (this.profile.lazyTextLayer && !this.suspendTextLayer) {
        this._scheduleLazyTextLayer();
      }
    });
  }

  jumpToPage(pageNumber, yNorm = null) {
    const idx = Math.max(0, Math.min(this.store.pages.length - 1, pageNumber - 1));
    const page = this.store.pages[idx];
    if (!page) return;
    const slot = this.slots.get(page.id);
    if (slot) {
      if (typeof yNorm === 'number' && Number.isFinite(yNorm) && yNorm > 0.02) {
        const targetTop = slot.el.offsetTop + Math.max(0, Math.min(0.95, yNorm)) * slot.el.offsetHeight - 16;
        this.scrollContainer.scrollTo({ top: targetTop, behavior: this.profile.scrollBehavior });
      } else {
        slot.el.scrollIntoView({ behavior: this.profile.scrollBehavior, block: 'start' });
      }
      this.currentPage = idx + 1;
      this.onPageChange(this.currentPage, this.store.pages.length);
    }
  }

  async renderThumbnailToCanvas(pageEntry, canvas, targetWidth = 140) {
    if (pageEntry.isBlank) {
      canvas.width = targetWidth;
      canvas.height = Math.round(targetWidth * (pageEntry.heightPt / pageEntry.widthPt));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const pdfPage = await this.getSourcePage(pageEntry);
    if (!pdfPage) return;
    const unscaled = pdfPage.getViewport({ scale: 1, rotation: (pdfPage.rotate + pageEntry.rotation) % 360 });
    const effWidth = this.lowEndMode ? Math.min(targetWidth, 104) : targetWidth;
    const scale = effWidth / unscaled.width;
    const vp = pdfPage.getViewport({ scale, rotation: (pdfPage.rotate + pageEntry.rotation) % 360 });
    canvas.dir = 'ltr';
    canvas.width = Math.max(1, Math.floor(vp.width));
    canvas.height = Math.max(1, Math.floor(vp.height));
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.direction = 'ltr';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;
  }

  async extractAllPageTexts() {
    const out = [];
    for (const pageEntry of this.store.pages) {
      if (pageEntry.isBlank) {
        out.push('');
        continue;
      }
      try {
        const pdfPage = await this.getSourcePage(pageEntry);
        if (!pdfPage) {
          out.push('');
          continue;
        }
        const content = await pdfPage.getTextContent();
        let lineY = null;
        const parts = [];
        for (const item of content.items) {
          if (!item || typeof item.str !== 'string') continue;
          const y = item.transform ? Math.round(item.transform[5]) : null;
          if (lineY !== null && y !== null && Math.abs(y - lineY) > 4) {
            parts.push('\n');
          } else if (parts.length && !parts[parts.length - 1].endsWith('\n') && !parts[parts.length - 1].endsWith(' ')) {
            parts.push(' ');
          }
          parts.push(item.str);
          if (y !== null) lineY = y;
        }
        out.push(parts.join('').trim());
      } catch {
        out.push('');
      }
    }
    return out;
  }

  async renderPageToJpegBytes(pageIndex, dpi = 140, quality = 0.72) {
    const pageEntry = this.store.pages[pageIndex];
    if (!pageEntry) return null;
    if (pageEntry.isBlank) {
      const dims = this.store.getEffectiveDimensions(pageEntry);
      const scale = dpi / 72;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.min(2800, Math.floor(dims.widthPt * scale)));
      canvas.height = Math.max(1, Math.min(2800, Math.floor(dims.heightPt * scale)));
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
      canvas.width = 0;
      canvas.height = 0;
      return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
    }
    const pdfPage = await this.getSourcePage(pageEntry);
    if (!pdfPage) return null;
    const scale = dpi / 72;
    const vp = pdfPage.getViewport({ scale, rotation: (pdfPage.rotate + pageEntry.rotation) % 360 });
    const canvas = document.createElement('canvas');
    canvas.dir = 'ltr';
    canvas.width = Math.max(1, Math.min(2800, Math.floor(vp.width)));
    canvas.height = Math.max(1, Math.min(2800, Math.floor(vp.height)));
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.direction = 'ltr';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const drawScale = canvas.width / vp.width;
    await pdfPage.render({
      canvasContext: ctx,
      viewport: vp,
      transform: drawScale !== 1 ? [drawScale, 0, 0, drawScale, 0, 0] : null,
    }).promise;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    canvas.width = 0;
    canvas.height = 0;
    if (!blob) return null;
    return new Uint8Array(await blob.arrayBuffer());
  }

  /**
   * Renders a PDF page (or normalized crop rect) to raw RGBA ImageData + PNG dataUrl for Local OCR.
   * Respects hardware `maxDim` cap so low-end PCs stay well within RAM limits.
   */
  async renderPageForOcr(pageIndex, { maxDim = 1400, cropNorm = null } = {}) {
    const pageEntry = this.store.pages[pageIndex];
    if (!pageEntry) return null;
    const { widthPt, heightPt } = this.store.getEffectiveDimensions(pageEntry);

    if (pageEntry.isBlank) {
      const w = 800;
      const h = Math.round(w * (heightPt / Math.max(1, widthPt)));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      const imageData = ctx.getImageData(0, 0, w, h);
      const dataUrl = c.toDataURL('image/png');
      c.width = 0;
      c.height = 0;
      return { imageData, dataUrl, widthPt, heightPt };
    }

    const pdfPage = await this.getSourcePage(pageEntry);
    if (!pdfPage) return null;
    const rot = (pdfPage.rotate + pageEntry.rotation) % 360;
    const vp1 = pdfPage.getViewport({ scale: 1, rotation: rot });
    const targetScale = Math.max(1.2, Math.min(3.0, maxDim / Math.max(vp1.width, vp1.height)));
    const vp = pdfPage.getViewport({ scale: targetScale, rotation: rot });

    const canvas = document.createElement('canvas');
    canvas.dir = 'ltr';
    canvas.width = Math.max(1, Math.floor(vp.width));
    canvas.height = Math.max(1, Math.floor(vp.height));
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.direction = 'ltr';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;

    let imageData;
    let dataUrl;
    if (cropNorm && cropNorm.w > 0.005 && cropNorm.h > 0.005) {
      const sx = Math.max(0, Math.floor(cropNorm.x * canvas.width));
      const sy = Math.max(0, Math.floor(cropNorm.y * canvas.height));
      const sw = Math.max(1, Math.min(canvas.width - sx, Math.ceil(cropNorm.w * canvas.width)));
      const sh = Math.max(1, Math.min(canvas.height - sy, Math.ceil(cropNorm.h * canvas.height)));
      const cropCanvas = document.createElement('canvas');
      cropCanvas.width = sw;
      cropCanvas.height = sh;
      const cctx = cropCanvas.getContext('2d', { alpha: false });
      cctx.fillStyle = '#ffffff';
      cctx.fillRect(0, 0, sw, sh);
      cctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
      imageData = cctx.getImageData(0, 0, sw, sh);
      dataUrl = cropCanvas.toDataURL('image/png');
      cropCanvas.width = 0;
      cropCanvas.height = 0;
    } else {
      imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      dataUrl = canvas.toDataURL('image/jpeg', 0.86);
    }

    canvas.width = 0;
    canvas.height = 0;
    return { imageData, dataUrl, widthPt, heightPt };
  }

  destroyDocs() {
    this.cancelAllTasks();
    for (const doc of this.sourceDocs) {
      try {
        doc.destroy();
      } catch {
        // Ignore
      }
    }
    this.sourceDocs = [];
    this.sourceBuffers = [];
    this._templateSourceCache.clear();
  }

  destroy() {
    clearTimeout(this.renderQueueTimer);
    clearTimeout(this.zoomSettleTimer);
    clearTimeout(this.textLayerIdleTimer);
    if (this.scrollRaf) {
      cancelAnimationFrame(this.scrollRaf);
      this.scrollRaf = null;
    }
    this.scrollContainer.removeEventListener('scroll', this._onScroll);
    if (this.observer) this.observer.disconnect();
    this.destroyDocs();
  }
}
