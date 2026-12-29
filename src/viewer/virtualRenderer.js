// VirtualPageManager — zero-lag 60fps PDF.js Web Worker renderer with IntersectionObserver virtualization,
// strict LRU canvas cache (max 7 pages), immediate off-screen task cancellation, and GPU-composited smooth zoom.

import * as pdfjsLib from 'pdfjs-dist';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('pdf.worker.min.mjs');

const MAX_CACHE_SIZE = 7;
const MAX_CANVAS_SIDE = 4096;
const SCROLL_DEBOUNCE_MS = 30;
const ZOOM_SETTLE_MS = 120;

export class VirtualPageManager {
  constructor({ scrollContainer, pagesContainer, store, onPageChange, onSlotReady, onRenderError }) {
    this.scrollContainer = scrollContainer;
    this.pagesContainer = pagesContainer;
    this.store = store;
    this.onPageChange = onPageChange || (() => {});
    this.onSlotReady = onSlotReady || (() => {});
    this.onRenderError = onRenderError || (() => {});

    this.sourceDocs = []; // Array<PDFDocumentProxy>
    this.sourceBuffers = []; // Array<Uint8Array>
    this.slots = new Map(); // pageId -> { el, canvas, textLayer, overlay, formLayer, widthPx, heightPx }
    this.visibleIds = new Set();
    this.lru = []; // pageId ordered oldest -> newest
    this.activeTasks = new Map(); // pageId -> RenderTask
    this.renderQueueTimer = null;
    this.zoomSettleTimer = null;
    this.scrollRaf = null;

    this.scale = 1.0;
    this.renderScale = 1.0;
    this.currentPage = 1;
    this.observer = null;
    this._onScroll = this._handleScroll.bind(this);
    this.scrollContainer.addEventListener('scroll', this._onScroll, { passive: true });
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

    const pages = [];
    for (let i = 1; i <= pdfDoc.numPages; i++) {
      const page = await pdfDoc.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      pages.push({
        sourceDocIndex: 0,
        sourcePageIndex: i - 1,
        rotation: 0,
        isBlank: false,
        widthPt: vp.width,
        heightPt: vp.height,
      });
    }

    this.store.loadDocument(pages, {
      title: info.Title || '',
      author: info.Author || '',
      subject: info.Subject || '',
      keywords: info.Keywords || '',
    });

    this.renderScale = this.scale;
    this.rebuildSlots();
    this.scrollContainer.scrollTop = 0;
    this.currentPage = 1;
    this.onPageChange(1, this.store.pages.length);
    return { pdfDoc, info };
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

    const newPages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      newPages.push({
        sourceDocIndex: docIndex,
        sourcePageIndex: i - 1,
        rotation: 0,
        isBlank: false,
        widthPt: vp.width,
        heightPt: vp.height,
      });
    }
    this.store.appendSourcePages(newPages);
    this.rebuildSlots();
    return newPages.length;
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

    const scrollRatio = this.scrollContainer.scrollHeight > 0
      ? this.scrollContainer.scrollTop / this.scrollContainer.scrollHeight
      : 0;

    this.scale = clamped;

    // Instant GPU-composited visual scaling (zero lag during rapid wheel/button zoom)
    const ratio = this.scale / (this.renderScale || 1);
    for (const [pageId, slot] of this.slots) {
      const page = this.store.getPage(pageId);
      if (!page) continue;
      const { widthPt, heightPt } = this.store.getEffectiveDimensions(page);
      const cssW = Math.round(widthPt * (96 / 72) * this.scale);
      const cssH = Math.round(heightPt * (96 / 72) * this.scale);
      slot.el.style.width = `${cssW}px`;
      slot.el.style.height = `${cssH}px`;
      slot.inner.style.transform = `scale(${ratio})`;
      slot.inner.style.transformOrigin = '0 0';
    }

    if (this.scrollContainer.scrollHeight > 0) {
      this.scrollContainer.scrollTop = scrollRatio * this.scrollContainer.scrollHeight;
    }

    clearTimeout(this.zoomSettleTimer);
    if (immediate) {
      this._commitZoomRender();
    } else {
      this.zoomSettleTimer = setTimeout(() => this._commitZoomRender(), ZOOM_SETTLE_MS);
    }
  }

  _commitZoomRender() {
    this.renderScale = this.scale;
    this.cancelAllTasks();
    for (const slot of this.slots.values()) {
      const w = parseFloat(slot.el.style.width) || 600;
      const h = parseFloat(slot.el.style.height) || 800;
      slot.inner.style.width = `${w}px`;
      slot.inner.style.height = `${h}px`;
      slot.inner.style.transform = '';
      slot.renderedScale = null;
    }
    this.lru = [];
    this._scheduleVisibleRender(0);
  }

  rebuildSlots() {
    this.cancelAllTasks();
    if (this.observer) {
      this.observer.disconnect();
    }
    this.slots.clear();
    this.visibleIds.clear();
    this.lru = [];
    this.pagesContainer.textContent = '';

    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const pageId = entry.target.dataset.pageId;
          if (!pageId) continue;
          if (entry.isIntersecting) {
            this.visibleIds.add(pageId);
          } else {
            this.visibleIds.delete(pageId);
            this._cancelTask(pageId);
          }
        }
        this._scheduleVisibleRender(SCROLL_DEBOUNCE_MS);
      },
      {
        root: this.scrollContainer,
        rootMargin: '800px 0px',
        threshold: 0.01,
      }
    );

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
        renderedScale: null,
        renderedRotation: page.rotation,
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
      // Prioritize pages closest to currentPage first
      const ordered = [...this.visibleIds].sort((a, b) => {
        const ia = this.store.getPageIndex(a);
        const ib = this.store.getPageIndex(b);
        return Math.abs(ia + 1 - this.currentPage) - Math.abs(ib + 1 - this.currentPage);
      });
      for (const pageId of ordered.slice(0, MAX_CACHE_SIZE)) {
        const slot = this.slots.get(pageId);
        const page = this.store.getPage(pageId);
        if (!slot || !page) continue;
        if (slot.renderedScale === this.renderScale && slot.renderedRotation === page.rotation) {
          this._touchLru(pageId);
          continue;
        }
        if (!this.activeTasks.has(pageId)) {
          this._renderPage(pageId);
        }
      }
    }, delayMs);
  }

  _touchLru(pageId) {
    const idx = this.lru.indexOf(pageId);
    if (idx >= 0) this.lru.splice(idx, 1);
    this.lru.push(pageId);
    while (this.lru.length > MAX_CACHE_SIZE) {
      const evictId = this.lru.shift();
      if (this.visibleIds.has(evictId) && this.lru.length <= MAX_CACHE_SIZE) {
        // Prefer evicting an off-screen page first
        const offIdx = this.lru.findIndex((id) => !this.visibleIds.has(id));
        if (offIdx >= 0) {
          const [offId] = this.lru.splice(offIdx, 1);
          this.lru.unshift(evictId);
          this._evictPage(offId);
          continue;
        }
      }
      this._evictPage(evictId);
    }
  }

  _evictPage(pageId) {
    this._cancelTask(pageId);
    const slot = this.slots.get(pageId);
    if (!slot) return;
    slot.canvas.width = 0;
    slot.canvas.height = 0;
    slot.textLayer.textContent = '';
    slot.renderedScale = null;
    slot.pageBadge.style.display = '';
  }

  _cancelTask(pageId) {
    const task = this.activeTasks.get(pageId);
    if (task) {
      try {
        task.cancel();
      } catch {
        // Ignore cancellation race
      }
      this.activeTasks.delete(pageId);
    }
  }

  cancelAllTasks() {
    for (const pageId of [...this.activeTasks.keys()]) {
      this._cancelTask(pageId);
    }
  }

  async _renderPage(pageId) {
    const slot = this.slots.get(pageId);
    const pageEntry = this.store.getPage(pageId);
    if (!slot || !pageEntry) return;

    const targetScale = this.renderScale;
    if (pageEntry.isBlank) {
      slot.canvas.width = 0;
      slot.canvas.height = 0;
      slot.textLayer.textContent = '';
      slot.formLayer.textContent = '';
      slot.pageBadge.style.display = 'none';
      slot.renderedScale = targetScale;
      slot.renderedRotation = pageEntry.rotation;
      slot.inner.style.background = '#ffffff';
      this._touchLru(pageId);
      return;
    }

    try {
      const pdfPage = await this.getSourcePage(pageEntry);
      if (!pdfPage || !this.visibleIds.has(pageId) || this.renderScale !== targetScale) return;

      const cssScale = targetScale * (96 / 72);
      const viewport = pdfPage.getViewport({ scale: cssScale, rotation: (pdfPage.rotate + pageEntry.rotation) % 360 });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const maxDimScale = Math.min(MAX_CANVAS_SIDE / Math.max(1, viewport.width), MAX_CANVAS_SIDE / Math.max(1, viewport.height));
      const outputScale = Math.max(1, Math.min(dpr, maxDimScale));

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

      const renderTask = pdfPage.render({
        canvasContext: ctx,
        viewport,
        transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null,
      });
      this.activeTasks.set(pageId, renderTask);
      await renderTask.promise;
      this.activeTasks.delete(pageId);

      if (this.renderScale !== targetScale) return;
      slot.pageBadge.style.display = 'none';
      slot.renderedScale = targetScale;
      slot.renderedRotation = pageEntry.rotation;
      this._touchLru(pageId);

      // Render selectable text layer (non-blocking)
      slot.textLayer.textContent = '';
      slot.textLayer.style.width = `${Math.floor(viewport.width)}px`;
      slot.textLayer.style.height = `${Math.floor(viewport.height)}px`;
      const textContent = await pdfPage.getTextContent();
      if (this.visibleIds.has(pageId) && this.renderScale === targetScale) {
        const textLayer = new pdfjsLib.TextLayer({
          textContentSource: textContent,
          container: slot.textLayer,
          viewport,
        });
        await textLayer.render().catch(() => {});
      }

      // Render AcroForm inputs overlay
      await this._renderFormFields(pdfPage, viewport, slot.formLayer);
    } catch (err) {
      this.activeTasks.delete(pageId);
      if (err && err.name === 'RenderingCancelledException') return;
      this.onRenderError(err);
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

  _handleScroll() {
    if (this.scrollRaf) return;
    this.scrollRaf = requestAnimationFrame(() => {
      this.scrollRaf = null;
      const containerRect = this.scrollContainer.getBoundingClientRect();
      const midY = containerRect.top + containerRect.height * 0.38;
      let bestPage = this.currentPage;
      let bestDist = Infinity;

      this.store.pages.forEach((p, idx) => {
        const slot = this.slots.get(p.id);
        if (!slot) return;
        const r = slot.el.getBoundingClientRect();
        const center = (r.top + r.bottom) * 0.5;
        const dist = Math.abs(center - midY);
        if (dist < bestDist) {
          bestDist = dist;
          bestPage = idx + 1;
        }
      });

      if (bestPage !== this.currentPage) {
        this.currentPage = bestPage;
        this.onPageChange(bestPage, this.store.pages.length);
      }
    });
  }

  jumpToPage(pageNumber) {
    const idx = Math.max(0, Math.min(this.store.pages.length - 1, pageNumber - 1));
    const page = this.store.pages[idx];
    if (!page) return;
    const slot = this.slots.get(page.id);
    if (slot) {
      slot.el.scrollIntoView({ behavior: 'smooth', block: 'start' });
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
    const scale = targetWidth / unscaled.width;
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
        let parts = [];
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
    if (!pageEntry || pageEntry.isBlank) return null;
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
  }

  destroy() {
    this.scrollContainer.removeEventListener('scroll', this._onScroll);
    if (this.observer) this.observer.disconnect();
    this.destroyDocs();
  }
}
