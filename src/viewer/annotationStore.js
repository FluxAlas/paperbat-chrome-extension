// Pure-JS document & annotation state store with normalized 0..1 coordinates and Undo/Redo history.
// Intentionally free of DOM and pdfjs-dist imports so it runs identically in browser and Node unit tests.

function makeId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function normalizeRotation(deg) {
  const r = Math.round((Number(deg) || 0) / 90) * 90;
  return ((r % 360) + 360) % 360;
}

export class AnnotationStore {
  constructor(maxHistory = 80) {
    this.maxHistory = maxHistory;
    this.pages = [];
    this.annotationsByPage = {};
    this.formValues = {};
    this.metadata = { title: '', author: '', subject: '', keywords: '' };
    this.undoStack = [];
    this.redoStack = [];
    this.isDirty = false;
    this._listeners = new Set();
  }

  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit(reason = 'change') {
    for (const fn of this._listeners) {
      fn(reason);
    }
  }

  _snapshot() {
    return deepClone({
      pages: this.pages,
      annotationsByPage: this.annotationsByPage,
      formValues: this.formValues,
      metadata: this.metadata,
    });
  }

  _restore(snap) {
    this.pages = deepClone(snap.pages);
    this.annotationsByPage = deepClone(snap.annotationsByPage);
    this.formValues = deepClone(snap.formValues);
    this.metadata = deepClone(snap.metadata);
  }

  pushSnapshot() {
    this.undoStack.push(this._snapshot());
    if (this.undoStack.length > this.maxHistory) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0;
  }

  canUndo() {
    return this.undoStack.length > 0;
  }

  canRedo() {
    return this.redoStack.length > 0;
  }

  undo() {
    if (!this.canUndo()) return false;
    this.redoStack.push(this._snapshot());
    this._restore(this.undoStack.pop());
    this.isDirty = true;
    this._emit('undo');
    return true;
  }

  redo() {
    if (!this.canRedo()) return false;
    this.undoStack.push(this._snapshot());
    this._restore(this.redoStack.pop());
    this.isDirty = true;
    this._emit('redo');
    return true;
  }

  markSaved() {
    this.isDirty = false;
    this._emit('saved');
  }

  loadDocument(pages, metadata = {}) {
    this.pages = pages.map((p, idx) => ({
      id: p.id || makeId(`pg${idx + 1}`),
      sourceDocIndex: p.sourceDocIndex ?? 0,
      sourcePageIndex: p.sourcePageIndex ?? idx,
      rotation: normalizeRotation(p.rotation ?? 0),
      isBlank: Boolean(p.isBlank),
      widthPt: Number(p.widthPt) || 595.28,
      heightPt: Number(p.heightPt) || 841.89,
    }));
    this.annotationsByPage = {};
    this.formValues = {};
    this.metadata = {
      title: metadata.title || '',
      author: metadata.author || '',
      subject: metadata.subject || '',
      keywords: metadata.keywords || '',
    };
    this.undoStack = [];
    this.redoStack = [];
    this.isDirty = false;
    this._emit('load');
  }

  restoreEditableAnnotations(pagesData) {
    if (!Array.isArray(pagesData)) return 0;
    let total = 0;
    for (let i = 0; i < pagesData.length; i++) {
      const entry = pagesData[i];
      const idx = typeof entry?.pageIndex === 'number' ? entry.pageIndex : i;
      const page = this.pages[idx];
      if (!page || !Array.isArray(entry?.annotations) || !entry.annotations.length) continue;
      this.annotationsByPage[page.id] = entry.annotations.map((ann) => ({
        ...deepClone(ann),
        id: ann.id || makeId('ann'),
      }));
      total += entry.annotations.length;
    }
    this.undoStack = [];
    this.redoStack = [];
    this.isDirty = false;
    this._emit('restore');
    return total;
  }

  appendSourcePages(newPages) {
    this.pushSnapshot();
    for (const p of newPages) {
      this.pages.push({
        id: makeId('pg'),
        sourceDocIndex: p.sourceDocIndex,
        sourcePageIndex: p.sourcePageIndex,
        rotation: normalizeRotation(p.rotation ?? 0),
        isBlank: Boolean(p.isBlank),
        widthPt: Number(p.widthPt) || 595.28,
        heightPt: Number(p.heightPt) || 841.89,
      });
    }
    this.isDirty = true;
    this._emit('pages');
  }

  getPage(pageId) {
    return this.pages.find((p) => p.id === pageId) || null;
  }

  getPageIndex(pageId) {
    return this.pages.findIndex((p) => p.id === pageId);
  }

  getEffectiveDimensions(page) {
    const rot = normalizeRotation(page.rotation);
    if (rot === 90 || rot === 270) {
      return { widthPt: page.heightPt, heightPt: page.widthPt };
    }
    return { widthPt: page.widthPt, heightPt: page.heightPt };
  }

  getAnnotations(pageId) {
    return this.annotationsByPage[pageId] || [];
  }

  getAllAnnotations() {
    const out = [];
    this.pages.forEach((page, pageIdx) => {
      const list = this.annotationsByPage[page.id] || [];
      for (const ann of list) {
        out.push({ pageId: page.id, pageNumber: pageIdx + 1, annotation: ann });
      }
    });
    return out;
  }

  addAnnotation(pageId, annotation, recordHistory = true) {
    if (!this.getPage(pageId)) return null;
    if (recordHistory) this.pushSnapshot();
    const ann = {
      ...deepClone(annotation),
      id: annotation.id || makeId('ann'),
      createdAt: annotation.createdAt || Date.now(),
      done: Boolean(annotation.done),
    };
    if (!this.annotationsByPage[pageId]) {
      this.annotationsByPage[pageId] = [];
    }
    this.annotationsByPage[pageId].push(ann);
    this.isDirty = true;
    this._emit('annotation');
    return ann;
  }

  updateAnnotation(pageId, annId, patch, recordHistory = true) {
    const list = this.annotationsByPage[pageId];
    if (!list) return null;
    const idx = list.findIndex((a) => a.id === annId);
    if (idx < 0) return null;
    if (recordHistory) this.pushSnapshot();
    list[idx] = { ...list[idx], ...deepClone(patch), id: annId };
    this.isDirty = true;
    this._emit('annotation');
    return list[idx];
  }

  deleteAnnotation(pageId, annId) {
    const list = this.annotationsByPage[pageId];
    if (!list) return false;
    const idx = list.findIndex((a) => a.id === annId);
    if (idx < 0) return false;
    this.pushSnapshot();
    list.splice(idx, 1);
    this.isDirty = true;
    this._emit('annotation');
    return true;
  }

  replacePageAnnotations(pageId, nextAnnotations, recordHistory = true) {
    if (!this.getPage(pageId)) return false;
    if (recordHistory) this.pushSnapshot();
    this.annotationsByPage[pageId] = deepClone(nextAnnotations);
    this.isDirty = true;
    this._emit('annotation');
    return true;
  }

  deleteAnnotationsBatch(pageId, annIds) {
    const idSet = new Set(annIds);
    const list = this.annotationsByPage[pageId];
    if (!list || !idSet.size) return false;
    const remaining = list.filter((a) => !idSet.has(a.id));
    if (remaining.length === list.length) return false;
    this.pushSnapshot();
    this.annotationsByPage[pageId] = remaining;
    this.isDirty = true;
    this._emit('annotation');
    return true;
  }

  updateAnnotationsBatch(pageId, annIds, transformFn, recordHistory = true) {
    const idSet = new Set(annIds);
    const list = this.annotationsByPage[pageId];
    if (!list || !idSet.size) return false;
    if (recordHistory) this.pushSnapshot();
    this.annotationsByPage[pageId] = list.map((ann) => (idSet.has(ann.id) ? transformFn(ann) : ann));
    this.isDirty = true;
    this._emit('annotation');
    return true;
  }

  duplicateAnnotationsBatch(pageId, annIds, dx = 0.02, dy = 0.02, translateFn = null) {
    const idSet = new Set(annIds);
    const list = this.annotationsByPage[pageId];
    if (!list || !idSet.size) return [];
    this.pushSnapshot();
    const newIds = [];
    const additions = [];
    for (const ann of list) {
      if (!idSet.has(ann.id)) continue;
      const cloned = translateFn ? translateFn(ann, dx, dy) : deepClone(ann);
      cloned.id = makeId('ann');
      cloned.createdAt = Date.now();
      newIds.push(cloned.id);
      additions.push(cloned);
    }
    this.annotationsByPage[pageId] = [...list, ...additions];
    this.isDirty = true;
    this._emit('annotation');
    return newIds;
  }

  setFormValue(fieldName, value) {
    this.formValues[fieldName] = value;
    this.isDirty = true;
    this._emit('form');
  }

  updateMetadata(patch) {
    this.pushSnapshot();
    this.metadata = { ...this.metadata, ...patch };
    this.isDirty = true;
    this._emit('metadata');
  }

  rotatePages(pageIds, deltaDeg) {
    const idSet = new Set(pageIds);
    if (!idSet.size) return;
    this.pushSnapshot();
    for (const page of this.pages) {
      if (idSet.has(page.id)) {
        page.rotation = normalizeRotation(page.rotation + deltaDeg);
      }
    }
    this.isDirty = true;
    this._emit('pages');
  }

  deletePages(pageIds) {
    const idSet = new Set(pageIds);
    const remaining = this.pages.filter((p) => !idSet.has(p.id));
    if (remaining.length === 0 || remaining.length === this.pages.length) return false;
    this.pushSnapshot();
    this.pages = remaining;
    for (const id of idSet) {
      delete this.annotationsByPage[id];
    }
    this.isDirty = true;
    this._emit('pages');
    return true;
  }

  duplicatePages(pageIds) {
    const idSet = new Set(pageIds);
    if (!idSet.size) return;
    this.pushSnapshot();
    const next = [];
    for (const page of this.pages) {
      next.push(page);
      if (idSet.has(page.id)) {
        const cloneId = makeId('pg');
        next.push({ ...deepClone(page), id: cloneId });
        if (this.annotationsByPage[page.id]) {
          this.annotationsByPage[cloneId] = deepClone(this.annotationsByPage[page.id]).map((a) => ({
            ...a,
            id: makeId('ann'),
          }));
        }
      }
    }
    this.pages = next;
    this.isDirty = true;
    this._emit('pages');
  }

  insertBlankAfter(afterPageId, widthPt = 595.28, heightPt = 841.89) {
    this.pushSnapshot();
    const blank = {
      id: makeId('blank'),
      sourceDocIndex: -1,
      sourcePageIndex: -1,
      rotation: 0,
      isBlank: true,
      widthPt,
      heightPt,
    };
    const idx = afterPageId ? this.getPageIndex(afterPageId) : -1;
    if (idx >= 0) {
      this.pages.splice(idx + 1, 0, blank);
    } else {
      this.pages.push(blank);
    }
    this.isDirty = true;
    this._emit('pages');
    return blank;
  }

  reorderPage(fromIndex, toIndex) {
    if (
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= this.pages.length ||
      toIndex >= this.pages.length ||
      fromIndex === toIndex
    ) {
      return false;
    }
    this.pushSnapshot();
    const [moved] = this.pages.splice(fromIndex, 1);
    this.pages.splice(toIndex, 0, moved);
    this.isDirty = true;
    this._emit('pages');
    return true;
  }

  extractSubsetStore(pageIds) {
    const idSet = new Set(pageIds);
    const sub = new AnnotationStore(1);
    sub.pages = deepClone(this.pages.filter((p) => idSet.has(p.id)));
    for (const p of sub.pages) {
      if (this.annotationsByPage[p.id]) {
        sub.annotationsByPage[p.id] = deepClone(this.annotationsByPage[p.id]);
      }
    }
    sub.formValues = deepClone(this.formValues);
    sub.metadata = deepClone(this.metadata);
    return sub;
  }
}
