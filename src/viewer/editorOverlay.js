// Interactive SVG + DOM annotation overlay wired to AnnotationStore.
// Supports WYSIWYG PDF-point SVG vector rendering, coalesced stylus capture, single-tap vector dots,
// toggleable stylus stabilizer, dual-mode geometric vector eraser (partial area & whole stroke),
// hardware stylus eraser tail, select/drag/resize/delete, hand pan, markup, text, notes, shapes,
// redaction, stamps, signatures, and images.

import {
  DEFAULT_PAGE_W,
  DEFAULT_PAGE_H,
  isStrokeDot,
  dotCenter,
  StrokeStabilizer,
  buildSvgPathD,
  eraseStrokes,
} from './inkEngine.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

export class EditorOverlayManager {
  constructor({ store, scrollContainer, getLabels, onSelectChange, onNeedSignature, onStampPick }) {
    this.store = store;
    this.scrollContainer = scrollContainer;
    this.getLabels = getLabels || (() => ({}));
    this.onSelectChange = onSelectChange || (() => {});
    this.onNeedSignature = onNeedSignature || (() => {});
    this.onStampPick = onStampPick || (() => {});

    this.tool = 'select';
    this.color = '#1473e6';
    this.strokeWidth = 2.5;
    this.fontSize = 15;
    this.bold = false;
    this.italic = false;
    this.stabilizerEnabled = true;
    this.stabilizerStrength = 'medium';
    this.eraserMode = 'partial'; // 'partial' (area/pixel) | 'stroke' (whole vector like Edge)
    this.eraserRadius = 16; // PDF points

    this.pendingStamp = { text: 'APPROVED', color: '#16a34a' };
    this.pendingImage = null; // { dataUrl, aspectRatio, isSignature }

    this.selected = null; // { pageId, annId }
    this.overlays = new Map(); // pageId -> overlay HTMLElement
    this._handPan = null;
    this._selectionPopup = null;
    this._eraserCursor = null;

    this._initHandPan();
    this._initSelectionPopup();
    this._initEraserCursor();
  }

  _getPageDims(pageId) {
    const page = this.store.getPage(pageId);
    if (!page) return { vw: DEFAULT_PAGE_W, vh: DEFAULT_PAGE_H };
    const { widthPt, heightPt } = this.store.getEffectiveDimensions(page);
    return { vw: widthPt || DEFAULT_PAGE_W, vh: heightPt || DEFAULT_PAGE_H };
  }

  setTool(tool) {
    this.tool = tool;
    this.scrollContainer.dataset.tool = tool;
    if (tool !== 'select') {
      this.clearSelection();
    }
    if (tool !== 'eraser') {
      this._hideEraserCursor();
    }
    for (const overlay of this.overlays.values()) {
      overlay.dataset.tool = tool;
    }
  }

  setColor(color) {
    this.color = color;
    if (this.selected) {
      this.store.updateAnnotation(this.selected.pageId, this.selected.annId, { color });
      this.renderPage(this.selected.pageId);
    }
  }

  setStrokeWidth(w) {
    this.strokeWidth = Math.max(0.5, Number(w) || 2.5);
  }

  setStabilizer(enabled, strength = this.stabilizerStrength) {
    this.stabilizerEnabled = Boolean(enabled);
    if (strength) this.stabilizerStrength = strength;
  }

  setEraserMode(mode) {
    this.eraserMode = mode === 'stroke' ? 'stroke' : 'partial';
    if (this._eraserCursor) {
      this._eraserCursor.dataset.mode = this.eraserMode;
    }
  }

  setEraserRadius(radiusPt) {
    this.eraserRadius = Math.max(4, Math.min(80, Number(radiusPt) || 16));
  }

  setPendingImage(dataUrl, aspectRatio = 0.35, isSignature = false) {
    this.pendingImage = { dataUrl, aspectRatio, isSignature };
    this.setTool('image');
  }

  setPendingStamp(text, color = '#e11d48') {
    this.pendingStamp = { text, color };
    this.setTool('stamp');
  }

  clearSelection() {
    this.selected = null;
    this.onSelectChange(null);
    for (const pageId of this.overlays.keys()) {
      this.renderPage(pageId);
    }
  }

  deleteSelected() {
    if (!this.selected) return false;
    const { pageId, annId } = this.selected;
    const ok = this.store.deleteAnnotation(pageId, annId);
    if (ok) {
      this.selected = null;
      this.onSelectChange(null);
      this.renderPage(pageId);
    }
    return ok;
  }

  registerSlot(pageId, overlayEl) {
    this.overlays.set(pageId, overlayEl);
    overlayEl.dataset.tool = this.tool;
    this._bindOverlayEvents(pageId, overlayEl);
    this.renderPage(pageId);
  }

  clearSlots() {
    this.overlays.clear();
  }

  renderAll() {
    for (const pageId of this.overlays.keys()) {
      this.renderPage(pageId);
    }
  }

  renderPage(pageId) {
    const overlay = this.overlays.get(pageId);
    if (!overlay) return;
    overlay.textContent = '';

    const anns = this.store.getAnnotations(pageId);
    if (!anns.length) return;

    const { vw, vh } = this._getPageDims(pageId);
    const svg = svgEl('svg', {
      class: 'annot-svg',
      viewBox: `0 0 ${vw} ${vh}`,
      preserveAspectRatio: 'none',
    });

    let hasSvg = false;
    for (const ann of anns) {
      const isSelected = this.selected && this.selected.pageId === pageId && this.selected.annId === ann.id;

      if (ann.type === 'highlight' || ann.type === 'underline' || ann.type === 'strikeout') {
        hasSvg = true;
        const rects = Array.isArray(ann.rects) && ann.rects.length ? ann.rects : [{ x: ann.x, y: ann.y, w: ann.w, h: ann.h }];
        for (const r of rects) {
          if (ann.type === 'highlight') {
            svg.appendChild(svgEl('rect', {
              x: r.x * vw,
              y: r.y * vh,
              width: r.w * vw,
              height: r.h * vh,
              fill: ann.color || '#f59e0b',
              'fill-opacity': ann.opacity ?? 0.35,
            }));
          } else {
            const y = (ann.type === 'underline' ? r.y + r.h : r.y + r.h * 0.5) * vh;
            svg.appendChild(svgEl('line', {
              x1: r.x * vw,
              y1: y,
              x2: (r.x + r.w) * vw,
              y2: y,
              stroke: ann.color || '#e11d48',
              'stroke-width': ann.strokeWidth || 1.6,
              'stroke-linecap': 'round',
            }));
          }
        }
        const first = rects[0];
        if (first) {
          const hit = document.createElement('div');
          hit.className = `annot-hit${isSelected ? ' selected' : ''}`;
          hit.style.left = `${first.x * 100}%`;
          hit.style.top = `${first.y * 100}%`;
          hit.style.width = `${first.w * 100}%`;
          hit.style.height = `${first.h * 100}%`;
          hit.addEventListener('pointerdown', (e) => this._onAnnotSelect(e, pageId, ann));
          overlay.appendChild(hit);
        }
      } else if (ann.type === 'draw' && Array.isArray(ann.points) && ann.points.length >= 1) {
        hasSvg = true;
        const sw = Math.max(0.5, Number(ann.strokeWidth) || 2.5);
        const col = ann.color || '#1473e6';
        const op = typeof ann.opacity === 'number' ? ann.opacity : 1;
        const dot = Boolean(ann.isDot) || isStrokeDot(ann.points, vw, vh, sw);

        if (dot) {
          const c = dotCenter(ann.points);
          const circle = svgEl('circle', {
            cx: (c.x * vw).toFixed(2),
            cy: (c.y * vh).toFixed(2),
            r: Math.max(0.75, sw * 0.5).toFixed(2),
            fill: col,
            'fill-opacity': op,
            'pointer-events': 'all',
          });
          if (isSelected) {
            circle.setAttribute('stroke', '#1473e6');
            circle.setAttribute('stroke-width', '1.2');
          }
          circle.style.cursor = 'pointer';
          circle.addEventListener('pointerdown', (e) => this._onAnnotSelect(e, pageId, ann));
          svg.appendChild(circle);
        } else {
          const d = buildSvgPathD(ann.points, vw, vh, Boolean(ann.smoothed));
          const path = svgEl('path', {
            d,
            fill: 'none',
            stroke: col,
            'stroke-opacity': op,
            'stroke-width': sw,
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            'pointer-events': 'stroke',
          });
          if (isSelected) {
            path.setAttribute('stroke-dasharray', `${sw * 2} ${sw}`);
          }
          path.style.cursor = 'pointer';
          path.addEventListener('pointerdown', (e) => this._onAnnotSelect(e, pageId, ann));
          svg.appendChild(path);
        }
      } else if (ann.type === 'shape') {
        hasSvg = true;
        const sw = Math.max(1, Number(ann.strokeWidth) || 2);
        const common = {
          stroke: ann.color || '#1473e6',
          'stroke-width': sw,
          fill: 'none',
          'pointer-events': 'visiblePainted',
        };
        let node;
        if (ann.shape === 'rect') {
          node = svgEl('rect', { ...common, x: ann.x * vw, y: ann.y * vh, width: ann.w * vw, height: ann.h * vh });
        } else if (ann.shape === 'ellipse') {
          node = svgEl('ellipse', {
            ...common,
            cx: (ann.x + ann.w * 0.5) * vw,
            cy: (ann.y + ann.h * 0.5) * vh,
            rx: ann.w * vw * 0.5,
            ry: ann.h * vh * 0.5,
          });
        } else {
          const x1 = (ann.x1 ?? ann.x) * vw;
          const y1 = (ann.y1 ?? ann.y) * vh;
          const x2 = (ann.x2 ?? (ann.x + ann.w)) * vw;
          const y2 = (ann.y2 ?? (ann.y + ann.h)) * vh;
          node = svgEl('line', { ...common, x1, y1, x2, y2, 'stroke-linecap': 'round' });
          if (ann.shape === 'arrow') {
            const ang = Math.atan2(y2 - y1, x2 - x1);
            const len = Math.max(8, sw * 4);
            svg.appendChild(svgEl('polyline', {
              points: `${x2 - len * Math.cos(ang - 0.52)},${y2 - len * Math.sin(ang - 0.52)} ${x2},${y2} ${x2 - len * Math.cos(ang + 0.52)},${y2 - len * Math.sin(ang + 0.52)}`,
              fill: 'none',
              stroke: ann.color || '#1473e6',
              'stroke-width': sw,
              'stroke-linecap': 'round',
              'stroke-linejoin': 'round',
            }));
          }
        }
        node.addEventListener('pointerdown', (e) => this._onAnnotSelect(e, pageId, ann));
        svg.appendChild(node);
      } else if (ann.type === 'redact') {
        const el = document.createElement('div');
        el.className = `annot-redact${isSelected ? ' selected' : ''}`;
        el.style.left = `${ann.x * 100}%`;
        el.style.top = `${ann.y * 100}%`;
        el.style.width = `${ann.w * 100}%`;
        el.style.height = `${ann.h * 100}%`;
        el.addEventListener('pointerdown', (e) => this._onAnnotDrag(e, pageId, overlay, ann));
        if (isSelected) this._appendDeleteHandle(el, pageId, ann.id);
        overlay.appendChild(el);
      } else if (ann.type === 'text') {
        const el = document.createElement('div');
        el.className = `annot-text${isSelected ? ' selected' : ''}`;
        el.style.left = `${ann.x * 100}%`;
        el.style.top = `${ann.y * 100}%`;
        el.style.fontSize = `${ann.fontSize || 15}px`;
        el.style.color = ann.color || '#141720';
        el.style.fontWeight = ann.bold ? '700' : '400';
        el.style.fontStyle = ann.italic ? 'italic' : 'normal';
        el.dir = ann.rtl || /[\u0600-\u06FF]/.test(ann.text || '') ? 'rtl' : 'ltr';
        el.textContent = ann.text || '';
        el.addEventListener('pointerdown', (e) => this._onAnnotDrag(e, pageId, overlay, ann));
        el.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          this._openInlineTextEditor(pageId, overlay, ann);
        });
        if (isSelected) this._appendDeleteHandle(el, pageId, ann.id);
        overlay.appendChild(el);
      } else if (ann.type === 'note') {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = `annot-note-pin${ann.done ? ' done' : ''}${isSelected ? ' selected' : ''}`;
        el.style.left = `${ann.x * 100}%`;
        el.style.top = `${ann.y * 100}%`;
        el.style.background = ann.color || '#f59e0b';
        el.title = ann.text || '';
        el.textContent = '✎';
        el.addEventListener('pointerdown', (e) => this._onAnnotDrag(e, pageId, overlay, ann));
        overlay.appendChild(el);
      } else if (ann.type === 'stamp') {
        const el = document.createElement('div');
        el.className = `annot-stamp${isSelected ? ' selected' : ''}`;
        el.style.left = `${ann.x * 100}%`;
        el.style.top = `${ann.y * 100}%`;
        el.style.width = `${(ann.w || 0.22) * 100}%`;
        el.style.height = `${(ann.h || 0.065) * 100}%`;
        el.style.color = ann.color || '#e11d48';
        el.style.borderColor = ann.color || '#e11d48';
        el.textContent = ann.text || 'APPROVED';
        el.addEventListener('pointerdown', (e) => this._onAnnotDrag(e, pageId, overlay, ann));
        if (isSelected) this._appendDeleteHandle(el, pageId, ann.id);
        overlay.appendChild(el);
      } else if ((ann.type === 'image' || ann.type === 'signature') && ann.dataUrl) {
        const wrap = document.createElement('div');
        wrap.className = `annot-image${isSelected ? ' selected' : ''}`;
        wrap.style.left = `${ann.x * 100}%`;
        wrap.style.top = `${ann.y * 100}%`;
        wrap.style.width = `${ann.w * 100}%`;
        wrap.style.height = `${ann.h * 100}%`;
        const img = document.createElement('img');
        img.src = ann.dataUrl;
        img.draggable = false;
        wrap.appendChild(img);
        wrap.addEventListener('pointerdown', (e) => this._onAnnotDrag(e, pageId, overlay, ann));
        if (isSelected) {
          this._appendResizeHandle(wrap, pageId, overlay, ann);
          this._appendDeleteHandle(wrap, pageId, ann.id);
        }
        overlay.appendChild(wrap);
      }
    }

    if (hasSvg) {
      overlay.prepend(svg);
    }
  }

  _appendDeleteHandle(parent, pageId, annId) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'annot-del-handle';
    btn.textContent = '×';
    btn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      this.store.deleteAnnotation(pageId, annId);
      this.selected = null;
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
      this.store.pushSnapshot();
      const onMove = (ev) => {
        const dx = (ev.clientX - startX) / rect.width;
        const newW = Math.max(0.04, Math.min(0.95 - ann.x, ann.w + dx));
        const newH = Math.max(0.02, (newW * rect.width) / aspect / rect.height);
        this.store.updateAnnotation(pageId, ann.id, { w: newW, h: newH }, false);
        this.renderPage(pageId);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
    parent.appendChild(handle);
  }

  _onAnnotSelect(e, pageId, ann) {
    if (this.tool !== 'select') return;
    e.stopPropagation();
    this.selected = { pageId, annId: ann.id };
    this.onSelectChange({ pageId, annotation: ann });
    this.renderAll();
  }

  _onAnnotDrag(e, pageId, overlay, ann) {
    if (this.tool !== 'select') return;
    e.stopPropagation();
    this.selected = { pageId, annId: ann.id };
    this.onSelectChange({ pageId, annotation: ann });
    this.renderPage(pageId);

    const rect = overlay.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = ann.x;
    const origY = ann.y;
    let moved = false;

    const onMove = (ev) => {
      const dx = (ev.clientX - startX) / rect.width;
      const dy = (ev.clientY - startY) / rect.height;
      if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 3) return;
      if (!moved) {
        this.store.pushSnapshot();
        moved = true;
      }
      const nx = Math.max(0, Math.min(0.96, origX + dx));
      const ny = Math.max(0, Math.min(0.96, origY + dy));
      this.store.updateAnnotation(pageId, ann.id, { x: nx, y: ny }, false);
      this.renderPage(pageId);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  _initEraserCursor() {
    const cursor = document.createElement('div');
    cursor.className = 'eraser-cursor hidden';
    cursor.dataset.mode = this.eraserMode;
    document.body.appendChild(cursor);
    this._eraserCursor = cursor;
  }

  _updateEraserCursor(e, pageId, overlay) {
    if (!this._eraserCursor) return;
    const rect = overlay.getBoundingClientRect();
    const { vw } = this._getPageDims(pageId);
    const pxPerPt = rect.width / Math.max(1, vw);
    const diameter = Math.max(8, this.eraserRadius * 2 * pxPerPt);
    this._eraserCursor.style.width = `${diameter}px`;
    this._eraserCursor.style.height = `${diameter}px`;
    this._eraserCursor.style.left = `${e.clientX}px`;
    this._eraserCursor.style.top = `${e.clientY}px`;
    this._eraserCursor.dataset.mode = this.eraserMode;
    this._eraserCursor.classList.remove('hidden');
  }

  _hideEraserCursor() {
    if (this._eraserCursor) this._eraserCursor.classList.add('hidden');
  }

  _bindOverlayEvents(pageId, overlay) {
    overlay.addEventListener('pointermove', (e) => {
      const hwEraser = e.pointerType === 'pen' && (e.buttons & 32);
      if (this.tool === 'eraser' || (this.tool === 'draw' && hwEraser)) {
        this._updateEraserCursor(e, pageId, overlay);
      }
    });
    overlay.addEventListener('pointerleave', () => {
      this._hideEraserCursor();
    });

    overlay.addEventListener('pointerdown', (e) => {
      if (this.tool === 'select' || this.tool === 'hand') {
        if (e.target === overlay) this.clearSelection();
        return;
      }

      const isHardwareEraser = e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32));
      if (e.button !== 0 && !isHardwareEraser) return;

      const rect = overlay.getBoundingClientRect();
      const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));

      if (this.tool === 'eraser' || (this.tool === 'draw' && isHardwareEraser)) {
        e.preventDefault();
        this._handleErase(e, pageId, overlay, rect, nx, ny);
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
        this.selected = { pageId, annId: ann.id };
        this.renderPage(pageId);
        this.setTool('select');
        return;
      }

      if (this.tool === 'draw') {
        e.preventDefault();
        this._handleFreehand(e, pageId, overlay, rect, nx, ny);
        return;
      }

      if (['highlight', 'underline', 'strikeout', 'rect', 'ellipse', 'line', 'arrow', 'redact'].includes(this.tool)) {
        e.preventDefault();
        this._handleDragBox(e, pageId, overlay, rect, nx, ny, this.tool);
      }
    });
  }

  _handleFreehand(startEvent, pageId, overlay, rect, startX, startY) {
    overlay.setPointerCapture(startEvent.pointerId);
    const { vw, vh } = this._getPageDims(pageId);
    const sw = Math.max(0.5, Number(this.strokeWidth) || 2.5);
    const stabilizer = new StrokeStabilizer({
      enabled: this.stabilizerEnabled,
      strength: this.stabilizerStrength,
      vw,
      vh,
      strokeWidth: sw,
    });
    stabilizer.start({ x: startX, y: startY });

    const previewSvg = svgEl('svg', {
      class: 'annot-svg preview',
      viewBox: `0 0 ${vw} ${vh}`,
      preserveAspectRatio: 'none',
    });
    const dotPreview = svgEl('circle', {
      cx: (startX * vw).toFixed(2),
      cy: (startY * vh).toFixed(2),
      r: Math.max(0.75, sw * 0.5).toFixed(2),
      fill: this.color,
    });
    const pathPreview = svgEl('path', {
      d: '',
      fill: 'none',
      stroke: this.color,
      'stroke-width': sw,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    });
    previewSvg.append(dotPreview, pathPreview);
    overlay.appendChild(previewSvg);

    let lastClientPt = { x: startX, y: startY };

    const sampleEvent = (ev) => {
      const px = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      const py = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
      lastClientPt = { x: px, y: py };
      return stabilizer.push(lastClientPt);
    };

    const onMove = (ev) => {
      const events = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : [ev];
      let dirty = false;
      for (const cev of (events.length ? events : [ev])) {
        if (sampleEvent(cev)) dirty = true;
      }
      if (dirty && stabilizer.points.length >= 2) {
        dotPreview.style.display = 'none';
        pathPreview.setAttribute('d', buildSvgPathD(stabilizer.points, vw, vh, this.stabilizerEnabled));
      }
    };

    const finish = (ev) => {
      overlay.removeEventListener('pointermove', onMove);
      overlay.removeEventListener('pointerup', finish);
      overlay.removeEventListener('pointercancel', finish);
      try { overlay.releasePointerCapture(startEvent.pointerId); } catch {}
      previewSvg.remove();

      if (ev && typeof ev.clientX === 'number') {
        lastClientPt = {
          x: Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)),
          y: Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height)),
        };
      }

      const result = stabilizer.finish(lastClientPt);
      if (result.points.length >= 1) {
        this.store.addAnnotation(pageId, {
          type: 'draw',
          color: this.color,
          strokeWidth: sw,
          points: result.points,
          isDot: result.isDot,
          smoothed: result.smoothed,
        });
        this.renderPage(pageId);
      }
    };

    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('pointerup', finish);
    overlay.addEventListener('pointercancel', finish);
  }

  _handleErase(startEvent, pageId, overlay, rect, startX, startY) {
    overlay.setPointerCapture(startEvent.pointerId);
    const { vw, vh } = this._getPageDims(pageId);
    let prevPt = { x: startX, y: startY };
    let didPushHistory = false;

    const applySegment = (fromPt, toPt) => {
      const current = this.store.getAnnotations(pageId);
      if (!current.length) return;
      const res = eraseStrokes(current, fromPt, toPt, this.eraserRadius, this.eraserMode, vw, vh);
      if (res.changed) {
        if (!didPushHistory) {
          this.store.pushSnapshot();
          didPushHistory = true;
        }
        this.store.replacePageAnnotations(pageId, res.annotations, false);
        this.renderPage(pageId);
      }
    };

    this._updateEraserCursor(startEvent, pageId, overlay);
    applySegment(prevPt, prevPt);

    const onMove = (ev) => {
      this._updateEraserCursor(ev, pageId, overlay);
      const events = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : [ev];
      for (const cev of (events.length ? events : [ev])) {
        const nextPt = {
          x: Math.max(0, Math.min(1, (cev.clientX - rect.left) / rect.width)),
          y: Math.max(0, Math.min(1, (cev.clientY - rect.top) / rect.height)),
        };
        applySegment(prevPt, nextPt);
        prevPt = nextPt;
      }
    };

    const finish = () => {
      overlay.removeEventListener('pointermove', onMove);
      overlay.removeEventListener('pointerup', finish);
      overlay.removeEventListener('pointercancel', finish);
      try { overlay.releasePointerCapture(startEvent.pointerId); } catch {}
      if (this.tool !== 'eraser') {
        this._hideEraserCursor();
      }
    };

    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('pointerup', finish);
    overlay.addEventListener('pointercancel', finish);
  }

  _handleDragBox(startEvent, pageId, overlay, rect, startX, startY, tool) {
    overlay.setPointerCapture(startEvent.pointerId);
    const preview = document.createElement('div');
    preview.className = 'annot-drag-preview';
    if (tool === 'redact') preview.style.background = 'rgba(0,0,0,0.85)';
    else if (tool === 'highlight') preview.style.background = this.color;
    else preview.style.border = `2px solid ${this.color}`;
    if (tool === 'highlight') preview.style.opacity = '0.35';
    overlay.appendChild(preview);

    let endX = startX;
    let endY = startY;

    const update = () => {
      preview.style.left = `${Math.min(startX, endX) * 100}%`;
      preview.style.top = `${Math.min(startY, endY) * 100}%`;
      preview.style.width = `${Math.abs(endX - startX) * 100}%`;
      preview.style.height = `${Math.abs(endY - startY) * 100}%`;
    };
    update();

    const onMove = (ev) => {
      endX = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      endY = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
      update();
    };

    const onUp = () => {
      overlay.removeEventListener('pointermove', onMove);
      overlay.removeEventListener('pointerup', onUp);
      overlay.removeEventListener('pointercancel', onUp);
      preview.remove();
      const x = Math.min(startX, endX);
      const y = Math.min(startY, endY);
      const w = Math.abs(endX - startX);
      const h = Math.abs(endY - startY);
      if (w < 0.008 && h < 0.008) return;

      if (tool === 'highlight' || tool === 'underline' || tool === 'strikeout') {
        this.store.addAnnotation(pageId, {
          type: tool,
          color: this.color,
          opacity: tool === 'highlight' ? 0.35 : 1,
          rects: [{ x, y, w, h }],
        });
      } else if (tool === 'redact') {
        this.store.addAnnotation(pageId, { type: 'redact', x, y, w, h, color: '#000000' });
      } else {
        this.store.addAnnotation(pageId, {
          type: 'shape',
          shape: tool,
          x,
          y,
          w,
          h,
          x1: startX,
          y1: startY,
          x2: endX,
          y2: endY,
          color: this.color,
          strokeWidth: this.strokeWidth,
        });
      }
      this.renderPage(pageId);
    };

    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('pointerup', onUp);
    overlay.addEventListener('pointercancel', onUp);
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
    const commit = () => {
      if (committed) return;
      committed = true;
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
        this.selected = { pageId, annId: ann.id };
        this.renderPage(pageId);
        this.setTool('select');
      }
    };

    ta.addEventListener('blur', commit);
    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        committed = true;
        ta.remove();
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
    const commit = () => {
      if (done) return;
      done = true;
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
    ta.addEventListener('blur', commit);
    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        done = true;
        ta.remove();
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
    const commit = () => {
      if (done) return;
      done = true;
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
    ta.addEventListener('blur', commit);
    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        done = true;
        ta.remove();
      } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault();
        commit();
      }
    });
  }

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
    });

    window.addEventListener('pointermove', (e) => {
      if (!this._handPan) return;
      this.scrollContainer.scrollLeft = this._handPan.left - (e.clientX - this._handPan.x);
      this.scrollContainer.scrollTop = this._handPan.top - (e.clientY - this._handPan.y);
    });

    window.addEventListener('pointerup', () => {
      if (!this._handPan) return;
      this._handPan = null;
      this.scrollContainer.classList.remove('panning');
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
      popup.style.top = `${Math.max(12, r.top - 42)}px`;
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

    const byPage = new Map();
    for (const r of clientRects) {
      const midX = r.left + r.width * 0.5;
      const midY = r.top + r.height * 0.5;
      const slot = [...document.querySelectorAll('.pdf-page-slot')].find((el) => {
        const sr = el.getBoundingClientRect();
        return midX >= sr.left && midX <= sr.right && midY >= sr.top && midY <= sr.bottom;
      });
      if (!slot) continue;
      const pageId = slot.dataset.pageId;
      const sr = slot.getBoundingClientRect();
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
      this.store.addAnnotation(pageId, {
        type,
        color,
        opacity: type === 'highlight' ? 0.35 : 1,
        rects,
      });
      this.renderPage(pageId);
    }
    sel.removeAllRanges();
  }
}
