// Interactive SVG + DOM annotation overlay wired to AnnotationStore.
// Features:
// - WYSIWYG PDF-point SVG rendering (1:1 with saved PDF)
// - Coalesced 120-240Hz stylus capture, single-tap vector dots, 5-level stabilizer (default very_low)
// - Xournal++-style Select Region tool: drag-box multi-selection, group drag/move, resize, recolor, duplicate, delete & arrow nudge
// - Live true-shape SVG previews while drawing circle/ellipse (Shift = perfect circle), rect, line, arrow, highlight & redact
// - Dual-mode geometric vector eraser (partial area splitting & whole-stroke Edge-style) + hardware stylus eraser tail

import {
  DEFAULT_PAGE_W,
  DEFAULT_PAGE_H,
  isStrokeDot,
  dotCenter,
  StrokeStabilizer,
  buildSvgPathD,
  eraseStrokes,
  computeGroupBounds,
  findAnnotationsInRect,
  translateAnnotation,
  scaleAnnotationInGroup,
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
  constructor({ store, scrollContainer, getLabels, onSelectChange }) {
    this.store = store;
    this.scrollContainer = scrollContainer;
    this.getLabels = getLabels || (() => ({}));
    this.onSelectChange = onSelectChange || (() => {});

    this.tool = 'select';
    this.color = '#1473e6';
    this.strokeWidth = 2.5;
    this.highlightColor = '#fde047';
    this.highlightOpacity = 0.35;
    this.highlightWidth = 16;
    this.fontSize = 15;
    this.bold = false;
    this.italic = false;
    this.stabilizerEnabled = true;
    this.stabilizerStrength = 'very_low';
    this.eraserMode = 'partial';
    this.eraserRadius = 16;

    this.pendingStamp = { text: 'APPROVED', color: '#16a34a' };
    this.pendingImage = null;

    // Multi-object selection (Xournal++ style): { pageId, ids: Set<string> } | null
    this.selection = null;
    this.overlays = new Map();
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
    if (tool !== 'select' && tool !== 'select-region') {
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

    const isMultiSelected = this.selection && this.selection.pageId === pageId && this.selection.ids.size > 0;
    let hasSvg = false;

    for (const ann of anns) {
      const isSelected = this._isSelected(pageId, ann.id);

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
        const sw = Math.max(0.4, Number(ann.strokeWidth) || 2.5);
        const col = ann.color || '#1473e6';
        const op = typeof ann.opacity === 'number' ? ann.opacity : 1;
        const isHl = Boolean(ann.isHighlighter);
        const dot = Boolean(ann.isDot) || isStrokeDot(ann.points, vw, vh, sw);

        if (dot) {
          const c = dotCenter(ann.points);
          const hitCircle = svgEl('circle', {
            class: 'annot-svg-hit',
            cx: (c.x * vw).toFixed(2),
            cy: (c.y * vh).toFixed(2),
            r: Math.max(6, sw * 0.8).toFixed(2),
            fill: 'transparent',
            'pointer-events': 'all',
          });
          hitCircle.addEventListener('pointerdown', (e) => this._onAnnotSelect(e, pageId, ann));

          const circle = svgEl('circle', {
            ...(isHl ? { class: 'annot-highlighter-path' } : {}),
            cx: (c.x * vw).toFixed(2),
            cy: (c.y * vh).toFixed(2),
            r: Math.max(0.75, sw * 0.5).toFixed(2),
            fill: col,
            'fill-opacity': op,
            'pointer-events': 'none',
          });
          if (isSelected) {
            circle.setAttribute('stroke', '#1473e6');
            circle.setAttribute('stroke-width', '1.4');
          }
          svg.append(circle, hitCircle);
        } else {
          const d = buildSvgPathD(ann.points, vw, vh, Boolean(ann.smoothed));
          const hitPath = svgEl('path', {
            class: 'annot-svg-hit',
            d,
            fill: 'none',
            stroke: 'transparent',
            'stroke-width': Math.max(12, sw + 8),
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            'pointer-events': 'stroke',
          });
          hitPath.addEventListener('pointerdown', (e) => this._onAnnotSelect(e, pageId, ann));

          const path = svgEl('path', {
            ...(isHl ? { class: 'annot-highlighter-path' } : {}),
            d,
            fill: 'none',
            stroke: col,
            'stroke-opacity': op,
            'stroke-width': sw,
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            'pointer-events': 'none',
          });
          if (isSelected) {
            const halo = svgEl('path', {
              d,
              fill: 'none',
              stroke: '#1473e6',
              'stroke-opacity': 0.35,
              'stroke-width': sw + 4,
              'stroke-linecap': 'round',
              'stroke-linejoin': 'round',
              'pointer-events': 'none',
            });
            svg.append(halo, path, hitPath);
          } else {
            svg.append(path, hitPath);
          }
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
        node.classList.add('annot-svg-hit');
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
        if (isSelected && !isMultiSelected) this._appendDeleteHandle(el, pageId, ann.id);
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
        if (isSelected && !isMultiSelected) this._appendDeleteHandle(el, pageId, ann.id);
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
        if (isSelected && !isMultiSelected) this._appendDeleteHandle(el, pageId, ann.id);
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
        if (isSelected && !isMultiSelected) {
          this._appendResizeHandle(wrap, pageId, overlay, ann);
          this._appendDeleteHandle(wrap, pageId, ann.id);
        }
        overlay.appendChild(wrap);
      }
    }

    if (hasSvg) {
      overlay.prepend(svg);
    }

    // Render Xournal++-style interactive selection bounding box for selected stroke(s)/object(s)
    if (isMultiSelected) {
      const selectedAnns = anns.filter((a) => this.selection.ids.has(a.id));
      const needsGroupBox =
        selectedAnns.length > 1 ||
        selectedAnns.some((a) => a.type === 'draw' || a.type === 'shape' || a.type === 'highlight' || a.type === 'underline' || a.type === 'strikeout') ||
        this.tool === 'select-region';
      if (selectedAnns.length > 0 && needsGroupBox) {
        const box = computeGroupBounds(selectedAnns, vw, vh);
        if (box) this._renderGroupSelectionBox(pageId, overlay, box, selectedAnns.length);
      }
    }
  }

  _renderGroupSelectionBox(pageId, overlay, box, count) {
    const labels = this.getLabels();
    const el = document.createElement('div');
    el.className = 'selection-group-box';
    const w = Math.max(0.015, box.maxX - box.minX);
    const h = Math.max(0.015, box.maxY - box.minY);
    el.style.left = `${box.minX * 100}%`;
    el.style.top = `${box.minY * 100}%`;
    el.style.width = `${w * 100}%`;
    el.style.height = `${h * 100}%`;

    // Floating toolbar above selection box (count badge, Duplicate, Delete)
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

    // Drag body to move all selected strokes/annotations together (single Undo!)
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
      let didPush = false;

      const onMove = (ev) => {
        const rawDx = ev.clientX - startX;
        const rawDy = ev.clientY - startY;
        if (!didPush && Math.hypot(rawDx, rawDy) < 2) return;
        if (!didPush) {
          this.store.pushSnapshot();
          didPush = true;
        }
        // Clamp group delta so nothing clips off-page
        let dx = rawDx / rect.width;
        let dy = rawDy / rect.height;
        dx = Math.max(-box.minX, Math.min(1 - box.maxX, dx));
        dy = Math.max(-box.minY, Math.min(1 - box.maxY, dy));

        this.store.updateAnnotationsBatch(
          pageId,
          selIds,
          (ann) => translateAnnotation(origMap.get(ann.id) || ann, dx, dy),
          false
        );
        this.renderPage(pageId);
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });

    // Bottom-right scale handle for resizing selected strokes/group cleanly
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
      this.store.pushSnapshot();

      const onMove = (ev) => {
        const dx = (ev.clientX - startX) / rect.width;
        const dy = (ev.clientY - startY) / rect.height;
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
          false
        );
        this.renderPage(pageId);
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
    el.appendChild(resize);

    overlay.appendChild(el);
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

  _onAnnotDrag(e, pageId, overlay, ann) {
    if (this.tool !== 'select' && this.tool !== 'select-region') return;
    e.stopPropagation();
    this.selectIds(pageId, [ann.id]);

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
      if (this.tool === 'eraser' || ((this.tool === 'draw' || this.tool === 'highlight') && hwEraser)) {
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

      if (this.tool === 'select-region') {
        if (e.target !== overlay) return;
        e.preventDefault();
        this._handleRegionSelect(e, pageId, overlay, rect, nx, ny);
        return;
      }

      if (this.tool === 'eraser' || ((this.tool === 'draw' || this.tool === 'highlight') && isHardwareEraser)) {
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
        this.selectIds(pageId, [ann.id]);
        this.setTool('select');
        return;
      }

      if (this.tool === 'draw') {
        e.preventDefault();
        this._handleFreehand(e, pageId, overlay, rect, nx, ny, { isHighlighter: false });
        return;
      }

      if (this.tool === 'highlight') {
        e.preventDefault();
        this._handleFreehand(e, pageId, overlay, rect, nx, ny, { isHighlighter: true });
        return;
      }

      if (['underline', 'strikeout', 'rect', 'ellipse', 'line', 'arrow', 'redact'].includes(this.tool)) {
        e.preventDefault();
        this._handleDragBox(e, pageId, overlay, rect, nx, ny, this.tool);
      }
    });
  }

  _handleRegionSelect(startEvent, pageId, overlay, rect, startX, startY) {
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

      if (w < 0.005 && h < 0.005) {
        // Point click: test tiny hit box around click point
        const padX = 8 / vw;
        const padY = 8 / vh;
        const hits = findAnnotationsInRect(
          this.store.getAnnotations(pageId),
          { x: x - padX, y: y - padY, w: padX * 2, h: padY * 2 },
          vw,
          vh
        );
        this.selectIds(pageId, hits.length ? [hits[hits.length - 1]] : []);
      } else {
        const hits = findAnnotationsInRect(this.store.getAnnotations(pageId), { x, y, w, h }, vw, vh);
        this.selectIds(pageId, hits);
      }
    };

    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('pointerup', finish);
    overlay.addEventListener('pointercancel', finish);
  }

  _handleFreehand(startEvent, pageId, overlay, rect, startX, startY, { isHighlighter = false } = {}) {
    overlay.setPointerCapture(startEvent.pointerId);
    const { vw, vh } = this._getPageDims(pageId);
    const sw = isHighlighter
      ? Math.max(4, Number(this.highlightWidth) || 16)
      : Math.max(0.4, Number(this.strokeWidth) || 2.5);
    const col = isHighlighter ? this.highlightColor : this.color;
    const op = isHighlighter ? this.highlightOpacity : 1;

    const stabilizer = new StrokeStabilizer({
      enabled: isHighlighter ? true : this.stabilizerEnabled,
      strength: isHighlighter ? 'low' : this.stabilizerStrength,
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
      ...(isHighlighter ? { class: 'annot-highlighter-path' } : {}),
      cx: (startX * vw).toFixed(2),
      cy: (startY * vh).toFixed(2),
      r: Math.max(0.75, sw * 0.5).toFixed(2),
      fill: col,
      'fill-opacity': op,
    });
    const pathPreview = svgEl('path', {
      ...(isHighlighter ? { class: 'annot-highlighter-path' } : {}),
      d: '',
      fill: 'none',
      stroke: col,
      'stroke-opacity': op,
      'stroke-width': sw,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    });
    previewSvg.append(dotPreview, pathPreview);
    overlay.appendChild(previewSvg);

    let lastClientPt = { x: startX, y: startY };
    let shiftLocked = Boolean(startEvent.shiftKey && isHighlighter);

    const sampleEvent = (ev) => {
      const px = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      const pyRaw = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
      if (isHighlighter && ev.shiftKey) shiftLocked = true;
      const py = shiftLocked ? startY : pyRaw;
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
        const useSmooth = isHighlighter ? true : this.stabilizerEnabled;
        pathPreview.setAttribute('d', buildSvgPathD(stabilizer.points, vw, vh, useSmooth));
      }
    };

    const finish = (ev) => {
      overlay.removeEventListener('pointermove', onMove);
      overlay.removeEventListener('pointerup', finish);
      overlay.removeEventListener('pointercancel', finish);
      try { overlay.releasePointerCapture(startEvent.pointerId); } catch {}
      previewSvg.remove();

      if (ev && typeof ev.clientX === 'number') {
        const px = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
        const pyRaw = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
        lastClientPt = { x: px, y: shiftLocked ? startY : pyRaw };
      }

      const result = stabilizer.finish(lastClientPt);
      if (result.points.length >= 1) {
        this.store.addAnnotation(pageId, {
          type: 'draw',
          isHighlighter,
          color: col,
          opacity: op,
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
        if (this.selection && this.selection.pageId === pageId) {
          const alive = new Set(res.annotations.map((a) => a.id));
          for (const id of [...this.selection.ids]) {
            if (!alive.has(id)) this.selection.ids.delete(id);
          }
          if (!this.selection.ids.size) {
            this.selection = null;
            this.onSelectChange(null);
          }
        }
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

  // Live true-shape SVG preview (renders real <ellipse>, <line>, <arrow>, <rect>, etc. while dragging!)
  _handleDragBox(startEvent, pageId, overlay, rect, startX, startY, tool) {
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
          x2: ex,
          y2: ey,
          color: this.color,
          strokeWidth: sw,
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
        this.selectIds(pageId, [ann.id]);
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
