// Pure-JS document & annotation state store with normalized 0..1 coordinates, O(1) page lookup,
// and O(1) structural-sharing delta Undo/Redo (zero full-document JSON deep clones per stroke).
// Intentionally free of DOM and pdfjs-dist imports so it runs identically in browser and Node unit tests.

function makeId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function cloneAnnotationShallow(ann) {
  if (!ann || typeof ann !== 'object') return ann;
  const copy = { ...ann };
  if (Array.isArray(ann.points)) {
    copy.points = ann.points.map((p) => (typeof p.p === 'number' ? { x: p.x, y: p.y, p: p.p } : { x: p.x, y: p.y }));
  }
  if (Array.isArray(ann.rects)) {
    copy.rects = ann.rects.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h }));
  }
  return copy;
}

function normalizeRotation(deg) {
  const r = Math.round((Number(deg) || 0) / 90) * 90;
  return ((r % 360) + 360) % 360;
}

function clonePageEntry(p) {
  return {
    ...p,
    template: p.template ? { ...p.template } : null,
  };
}

function cloneBookmarkTree(nodes) {
  if (!Array.isArray(nodes)) return [];
  return nodes.map((n) => ({
    id: n.id || makeId('bm'),
    title: String(n.title ?? ''),
    targetPageId: n.targetPageId ?? null,
    destYNorm: typeof n.destYNorm === 'number' && Number.isFinite(n.destYNorm) ? n.destYNorm : null,
    collapsed: Boolean(n.collapsed),
    bold: Boolean(n.bold),
    italic: Boolean(n.italic),
    color: Array.isArray(n.color) && n.color.length === 3 ? n.color.slice() : null,
    url: n.url || null,
    children: cloneBookmarkTree(n.children || []),
  }));
}

function findBookmarkLocation(nodes, targetId, parent = null) {
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].id === targetId) return { list: nodes, index: i, node: nodes[i], parent };
    const found = findBookmarkLocation(nodes[i].children, targetId, nodes[i]);
    if (found) return found;
  }
  return null;
}

function isDescendantBookmark(rootNode, candidateId) {
  if (!rootNode || !Array.isArray(rootNode.children)) return false;
  for (const child of rootNode.children) {
    if (child.id === candidateId || isDescendantBookmark(child, candidateId)) return true;
  }
  return false;
}

// Filters bookmark tree against a surviving pageId Set, promoting surviving children
// when a parent chapter-cover page is removed or excluded.
function filterBookmarksForPages(nodes, keepPageIds) {
  const out = [];
  for (const n of nodes || []) {
    const keptChildren = filterBookmarksForPages(n.children || [], keepPageIds);
    const keepSelf = n.targetPageId ? keepPageIds.has(n.targetPageId) : Boolean(n.url);
    if (keepSelf) {
      out.push({ ...n, children: keptChildren });
    } else if (keptChildren.length) {
      out.push(...keptChildren);
    }
  }
  return out;
}

export class AnnotationStore {
  constructor(maxHistory = 120) {
    this.maxHistory = maxHistory;
    this.pages = [];
    this._pageMap = new Map(); // pageId -> { page, index }
    this.annotationsByPage = {};
    this.bookmarks = [];
    this.formValues = {};
    this.metadata = { title: '', author: '', subject: '', keywords: '' };
    this.undoStack = [];
    this.redoStack = [];
    this._revSeq = 0;
    this._currentRev = 0;
    this._savedRev = 0;
    this.isDirty = false;
    this._listeners = new Set();
    this._activeTx = null; // { pageId, beforeList }
  }

  _rebuildPageMap() {
    this._pageMap.clear();
    for (let i = 0; i < this.pages.length; i++) {
      this._pageMap.set(this.pages[i].id, { page: this.pages[i], index: i });
    }
  }

  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit(reason = 'change', meta = null) {
    for (const fn of this._listeners) {
      fn(reason, meta);
    }
  }

  _pushCommand(cmd) {
    cmd._beforeRev = this._currentRev;
    cmd._afterRev = ++this._revSeq;
    this._currentRev = cmd._afterRev;
    this.undoStack.push(cmd);
    if (this.undoStack.length > this.maxHistory) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0;
    this.isDirty = true;
  }

  // Shallow structural-sharing snapshot (never JSON-stringifies strokes or base64 images)
  _shallowSnapshot() {
    const annsCopy = {};
    for (const [pid, list] of Object.entries(this.annotationsByPage)) {
      annsCopy[pid] = list ? list.slice() : [];
    }
    return {
      kind: 'snapshot',
      pages: this.pages.map(clonePageEntry),
      annotationsByPage: annsCopy,
      bookmarks: cloneBookmarkTree(this.bookmarks),
      formValues: { ...this.formValues },
      metadata: { ...this.metadata },
    };
  }

  _restoreShallowSnapshot(snap) {
    this.pages = snap.pages.map(clonePageEntry);
    this._rebuildPageMap();
    const nextAnns = {};
    for (const [pid, list] of Object.entries(snap.annotationsByPage)) {
      nextAnns[pid] = list ? list.slice() : [];
    }
    this.annotationsByPage = nextAnns;
    this.bookmarks = cloneBookmarkTree(snap.bookmarks);
    this.formValues = { ...snap.formValues };
    this.metadata = { ...snap.metadata };
  }

  pushSnapshot() {
    if (this._activeTx) this.commitPageTransaction();
    this._pushCommand(this._shallowSnapshot());
  }

  // Multi-frame gesture transaction (for continuous erasing, dragging, resizing):
  // captures only the page's initial array reference and commits 1 compact page-list command on finish.
  beginPageTransaction(pageId) {
    if (!this.getPage(pageId)) return false;
    if (this._activeTx && this._activeTx.pageId === pageId) return true;
    if (this._activeTx) this.commitPageTransaction();
    const beforeList = (this.annotationsByPage[pageId] || []).slice();
    this._activeTx = { pageId, beforeList, touched: false };
    return true;
  }

  commitPageTransaction(pageId) {
    if (!this._activeTx || (pageId && this._activeTx.pageId !== pageId)) return false;
    const tx = this._activeTx;
    this._activeTx = null;
    if (!tx.touched) return false;
    const afterList = (this.annotationsByPage[tx.pageId] || []).slice();
    this._pushCommand({
      kind: 'page-anns',
      pageId: tx.pageId,
      before: tx.beforeList,
      after: afterList,
    });
    this._emit('annotation', { scope: 'annotation', pageId: tx.pageId });
    return true;
  }

  cancelPageTransaction() {
    if (!this._activeTx) return;
    const tx = this._activeTx;
    this._activeTx = null;
    if (tx.touched) {
      this.annotationsByPage[tx.pageId] = tx.beforeList.slice();
      this.isDirty = this._currentRev !== this._savedRev;
      this._emit('annotation', { scope: 'annotation', pageId: tx.pageId });
    }
  }

  canUndo() {
    return this.undoStack.length > 0;
  }

  canRedo() {
    return this.redoStack.length > 0;
  }

  _applyCommand(cmd, isUndo) {
    if (cmd.kind === 'ann-add') {
      const list = this.annotationsByPage[cmd.pageId] || (this.annotationsByPage[cmd.pageId] = []);
      if (isUndo) {
        const idx = list.findIndex((a) => a.id === cmd.ann.id);
        if (idx >= 0) list.splice(idx, 1);
      } else {
        const pos = Math.max(0, Math.min(list.length, cmd.index));
        list.splice(pos, 0, cmd.ann);
      }
      return { scope: 'annotation', pageId: cmd.pageId };
    }

    if (cmd.kind === 'ann-delete') {
      const list = this.annotationsByPage[cmd.pageId] || (this.annotationsByPage[cmd.pageId] = []);
      if (isUndo) {
        const pos = Math.max(0, Math.min(list.length, cmd.index));
        list.splice(pos, 0, cmd.ann);
      } else {
        const idx = list.findIndex((a) => a.id === cmd.ann.id);
        if (idx >= 0) list.splice(idx, 1);
      }
      return { scope: 'annotation', pageId: cmd.pageId };
    }

    if (cmd.kind === 'ann-update') {
      const list = this.annotationsByPage[cmd.pageId];
      if (list) {
        const target = isUndo ? cmd.before : cmd.after;
        const idx = list.findIndex((a) => a.id === target.id);
        if (idx >= 0) list[idx] = target;
      }
      return { scope: 'annotation', pageId: cmd.pageId };
    }

    if (cmd.kind === 'page-anns') {
      this.annotationsByPage[cmd.pageId] = (isUndo ? cmd.before : cmd.after).slice();
      return { scope: 'annotation', pageId: cmd.pageId };
    }

    if (cmd.kind === 'bookmarks') {
      this.bookmarks = cloneBookmarkTree(isUndo ? cmd.before : cmd.after);
      return { scope: 'bookmarks' };
    }

    if (cmd.kind === 'meta') {
      this.metadata = { ...(isUndo ? cmd.before : cmd.after) };
      return { scope: 'metadata' };
    }

    if (cmd.kind === 'snapshot') {
      // Legacy snapshot command (e.g. from external pushSnapshot + mutate)
      const currentSnap = this._shallowSnapshot();
      currentSnap._beforeRev = cmd._beforeRev;
      currentSnap._afterRev = cmd._afterRev;
      this._restoreShallowSnapshot(cmd);
      return { scope: 'pages', reverseCmd: currentSnap };
    }

    return { scope: 'pages' };
  }

  undo() {
    if (this._activeTx) this.commitPageTransaction();
    if (!this.canUndo()) return false;
    const cmd = this.undoStack.pop();
    const res = this._applyCommand(cmd, true);
    this.redoStack.push(res.reverseCmd || cmd);
    this._currentRev = typeof cmd._beforeRev === 'number' ? cmd._beforeRev : 0;
    this.isDirty = this._currentRev !== this._savedRev;
    this._emit('undo', { scope: res.scope, pageId: res.pageId || null });
    return true;
  }

  redo() {
    if (this._activeTx) this.commitPageTransaction();
    if (!this.canRedo()) return false;
    const cmd = this.redoStack.pop();
    const res = this._applyCommand(cmd, false);
    this.undoStack.push(res.reverseCmd || cmd);
    this._currentRev = typeof cmd._afterRev === 'number' ? cmd._afterRev : ++this._revSeq;
    this.isDirty = this._currentRev !== this._savedRev;
    this._emit('redo', { scope: res.scope, pageId: res.pageId || null });
    return true;
  }

  markSaved(savedRev = this._currentRev) {
    this._savedRev = typeof savedRev === 'number' ? savedRev : this._currentRev;
    this.isDirty = this._currentRev !== this._savedRev;
    this._emit('saved', { scope: 'saved' });
  }

  markDirty() {
    this._currentRev = ++this._revSeq;
    this.isDirty = true;
    this._emit('dirty', { scope: 'dirty' });
  }

  loadDocument(pages, metadata = {}, bookmarks = []) {
    this._activeTx = null;
    this.pages = pages.map((p, idx) => ({
      id: p.id || makeId(`pg${idx + 1}`),
      sourceDocIndex: p.sourceDocIndex ?? 0,
      sourcePageIndex: p.sourcePageIndex ?? idx,
      rotation: normalizeRotation(p.rotation ?? 0),
      isBlank: Boolean(p.isBlank),
      widthPt: Number(p.widthPt) || 595.28,
      heightPt: Number(p.heightPt) || 841.89,
      template: p.template ? { ...p.template } : null,
    }));
    this._rebuildPageMap();
    this.annotationsByPage = {};
    this.bookmarks = cloneBookmarkTree(bookmarks);
    this.formValues = {};
    this.metadata = {
      title: metadata.title || '',
      author: metadata.author || '',
      subject: metadata.subject || '',
      keywords: metadata.keywords || '',
    };
    this.undoStack = [];
    this.redoStack = [];
    this._savedRev = this._currentRev;
    this.isDirty = false;
    this._emit('load', { scope: 'pages' });
  }

  loadBookmarks(tree) {
    this.bookmarks = cloneBookmarkTree(tree);
    this._emit('bookmarks', { scope: 'bookmarks' });
  }

  addBookmark({ title, targetPageId, parentId = null, destYNorm = null, index = null }) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle || !targetPageId || !this.getPage(targetPageId)) return null;
    const before = cloneBookmarkTree(this.bookmarks);
    const node = {
      id: makeId('bm'),
      title: cleanTitle,
      targetPageId,
      destYNorm: typeof destYNorm === 'number' && Number.isFinite(destYNorm) ? Math.max(0, Math.min(1, destYNorm)) : null,
      collapsed: false,
      bold: false,
      italic: false,
      color: null,
      url: null,
      children: [],
    };
    let targetList = this.bookmarks;
    if (parentId) {
      const parentLoc = findBookmarkLocation(this.bookmarks, parentId);
      if (parentLoc) {
        parentLoc.node.collapsed = false;
        targetList = parentLoc.node.children;
      }
    }
    if (typeof index === 'number' && index >= 0 && index <= targetList.length) {
      targetList.splice(index, 0, node);
    } else {
      targetList.push(node);
    }
    this._pushCommand({ kind: 'bookmarks', before, after: cloneBookmarkTree(this.bookmarks) });
    this._emit('bookmarks', { scope: 'bookmarks' });
    return node;
  }

  renameBookmark(bookmarkId, newTitle) {
    const clean = String(newTitle || '').trim();
    if (!clean) return false;
    const loc = findBookmarkLocation(this.bookmarks, bookmarkId);
    if (!loc || loc.node.title === clean) return false;
    const before = cloneBookmarkTree(this.bookmarks);
    loc.node.title = clean;
    this._pushCommand({ kind: 'bookmarks', before, after: cloneBookmarkTree(this.bookmarks) });
    this._emit('bookmarks', { scope: 'bookmarks' });
    return true;
  }

  deleteBookmark(bookmarkId) {
    const loc = findBookmarkLocation(this.bookmarks, bookmarkId);
    if (!loc) return false;
    const before = cloneBookmarkTree(this.bookmarks);
    loc.list.splice(loc.index, 1);
    this._pushCommand({ kind: 'bookmarks', before, after: cloneBookmarkTree(this.bookmarks) });
    this._emit('bookmarks', { scope: 'bookmarks' });
    return true;
  }

  toggleBookmarkCollapsed(bookmarkId) {
    const loc = findBookmarkLocation(this.bookmarks, bookmarkId);
    if (!loc || !loc.node.children.length) return false;
    loc.node.collapsed = !loc.node.collapsed;
    // Pure UI state toggle: never dirties document or pushes undo
    this._emit('bookmarks', { scope: 'bookmarks' });
    return true;
  }

  moveBookmark(bookmarkId, newParentId = null, index = null) {
    const src = findBookmarkLocation(this.bookmarks, bookmarkId);
    if (!src) return false;
    if (newParentId === bookmarkId || isDescendantBookmark(src.node, newParentId)) return false;
    const before = cloneBookmarkTree(this.bookmarks);
    const [moved] = src.list.splice(src.index, 1);
    let destList = this.bookmarks;
    if (newParentId) {
      const parentLoc = findBookmarkLocation(this.bookmarks, newParentId);
      if (parentLoc) {
        parentLoc.node.collapsed = false;
        destList = parentLoc.node.children;
      }
    }
    const pos = typeof index === 'number' ? Math.max(0, Math.min(destList.length, index)) : destList.length;
    destList.splice(pos, 0, moved);
    this._pushCommand({ kind: 'bookmarks', before, after: cloneBookmarkTree(this.bookmarks) });
    this._emit('bookmarks', { scope: 'bookmarks' });
    return true;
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
        ...cloneAnnotationShallow(ann),
        id: ann.id || makeId('ann'),
      }));
      total += entry.annotations.length;
    }
    this.undoStack = [];
    this.redoStack = [];
    this._savedRev = this._currentRev;
    this.isDirty = false;
    this._emit('restore', { scope: 'restore' });
    return total;
  }

  appendSourcePages(newPages, appendedBookmarks = []) {
    if (!Array.isArray(newPages) || !newPages.length) return [];
    this.pushSnapshot();
    const created = [];
    for (const p of newPages) {
      const entry = {
        id: p.id || makeId('pg'),
        sourceDocIndex: p.sourceDocIndex,
        sourcePageIndex: p.sourcePageIndex,
        rotation: normalizeRotation(p.rotation ?? 0),
        isBlank: Boolean(p.isBlank),
        widthPt: Number(p.widthPt) || 595.28,
        heightPt: Number(p.heightPt) || 841.89,
        template: p.template ? { ...p.template } : null,
      };
      this.pages.push(entry);
      created.push(entry);
    }
    if (Array.isArray(appendedBookmarks) && appendedBookmarks.length) {
      this.bookmarks.push(...cloneBookmarkTree(appendedBookmarks));
    }
    this._rebuildPageMap();
    this._emit('pages', { scope: 'pages' });
    return created;
  }

  getPage(pageId) {
    return this._pageMap.get(pageId)?.page || null;
  }

  getPageIndex(pageId) {
    const entry = this._pageMap.get(pageId);
    return entry ? entry.index : -1;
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
    for (let pageIdx = 0; pageIdx < this.pages.length; pageIdx++) {
      const page = this.pages[pageIdx];
      const list = this.annotationsByPage[page.id];
      if (!list || !list.length) continue;
      for (let i = 0; i < list.length; i++) {
        out.push({ pageId: page.id, pageNumber: pageIdx + 1, annotation: list[i] });
      }
    }
    return out;
  }

  addAnnotation(pageId, annotation, recordHistory = true) {
    if (!this.getPage(pageId)) return null;
    const ann = {
      ...cloneAnnotationShallow(annotation),
      id: annotation.id || makeId('ann'),
      createdAt: annotation.createdAt || Date.now(),
      done: Boolean(annotation.done),
    };
    if (!this.annotationsByPage[pageId]) {
      this.annotationsByPage[pageId] = [];
    }
    const list = this.annotationsByPage[pageId];
    const index = list.length;
    list.push(ann);
    if (recordHistory) {
      this._pushCommand({ kind: 'ann-add', pageId, index, ann });
    }
    this.isDirty = true;
    this._emit('annotation', { scope: 'annotation', pageId, op: 'add', ann });
    return ann;
  }

  updateAnnotation(pageId, annId, patch, recordHistory = true) {
    const list = this.annotationsByPage[pageId];
    if (!list) return null;
    const idx = list.findIndex((a) => a.id === annId);
    if (idx < 0) return null;
    const before = list[idx];
    const after = { ...before, ...cloneAnnotationShallow(patch), id: annId };
    list[idx] = after;
    if (recordHistory) {
      this._pushCommand({ kind: 'ann-update', pageId, before, after });
    }
    this.isDirty = true;
    this._emit('annotation', { scope: 'annotation', pageId, op: 'update', ann: after });
    return after;
  }

  deleteAnnotation(pageId, annId) {
    const list = this.annotationsByPage[pageId];
    if (!list) return false;
    const idx = list.findIndex((a) => a.id === annId);
    if (idx < 0) return false;
    const [removed] = list.splice(idx, 1);
    this._pushCommand({ kind: 'ann-delete', pageId, index: idx, ann: removed });
    this.isDirty = true;
    this._emit('annotation', { scope: 'annotation', pageId, op: 'delete', ann: removed });
    return true;
  }

  replacePageAnnotations(pageId, nextAnnotations, recordHistory = true, silent = false) {
    if (!this.getPage(pageId)) return false;
    const before = (this.annotationsByPage[pageId] || []).slice();
    const after = Array.isArray(nextAnnotations) ? nextAnnotations.slice() : [];
    if (recordHistory) {
      this._pushCommand({ kind: 'page-anns', pageId, before, after });
    } else if (this._activeTx && this._activeTx.pageId === pageId) {
      this._activeTx.touched = true;
    }
    this.annotationsByPage[pageId] = after;
    this.isDirty = true;
    if (!silent) {
      this._emit('annotation', { scope: 'annotation', pageId, op: 'replace' });
    }
    return true;
  }

  deleteAnnotationsBatch(pageId, annIds) {
    const idSet = new Set(annIds);
    const list = this.annotationsByPage[pageId];
    if (!list || !idSet.size) return false;
    const remaining = list.filter((a) => !idSet.has(a.id));
    if (remaining.length === list.length) return false;
    this._pushCommand({ kind: 'page-anns', pageId, before: list.slice(), after: remaining.slice() });
    this.annotationsByPage[pageId] = remaining;
    this.isDirty = true;
    this._emit('annotation', { scope: 'annotation', pageId, op: 'batch-delete' });
    return true;
  }

  updateAnnotationsBatch(pageId, annIds, transformFn, recordHistory = true, silent = false) {
    const idSet = new Set(annIds);
    const list = this.annotationsByPage[pageId];
    if (!list || !idSet.size) return false;
    const before = recordHistory ? list.slice() : null;
    const after = list.map((ann) => (idSet.has(ann.id) ? transformFn(ann) : ann));
    if (recordHistory) {
      this._pushCommand({ kind: 'page-anns', pageId, before, after: after.slice() });
    } else if (this._activeTx && this._activeTx.pageId === pageId) {
      this._activeTx.touched = true;
    }
    this.annotationsByPage[pageId] = after;
    this.isDirty = true;
    if (!silent) {
      this._emit('annotation', { scope: 'annotation', pageId, op: 'batch-update' });
    }
    return true;
  }

  duplicateAnnotationsBatch(pageId, annIds, dx = 0.02, dy = 0.02, translateFn = null) {
    const idSet = new Set(annIds);
    const list = this.annotationsByPage[pageId];
    if (!list || !idSet.size) return [];
    const before = list.slice();
    const newIds = [];
    const additions = [];
    for (const ann of list) {
      if (!idSet.has(ann.id)) continue;
      const cloned = translateFn ? translateFn(ann, dx, dy) : cloneAnnotationShallow(ann);
      cloned.id = makeId('ann');
      cloned.createdAt = Date.now();
      newIds.push(cloned.id);
      additions.push(cloned);
    }
    const after = [...list, ...additions];
    this._pushCommand({ kind: 'page-anns', pageId, before, after: after.slice() });
    this.annotationsByPage[pageId] = after;
    this.isDirty = true;
    this._emit('annotation', { scope: 'annotation', pageId, op: 'batch-duplicate' });
    return newIds;
  }

  setFormValue(fieldName, value) {
    if (this.formValues[fieldName] === value) return;
    this.formValues[fieldName] = value;
    this._currentRev = ++this._revSeq;
    this.isDirty = true;
    this._emit('form', { scope: 'form' });
  }

  updateMetadata(patch) {
    const before = { ...this.metadata };
    const after = { ...this.metadata, ...patch };
    const changed = Object.keys(after).some((k) => after[k] !== before[k]);
    if (!changed) return;
    this._pushCommand({ kind: 'meta', before, after });
    this.metadata = after;
    this._emit('metadata', { scope: 'metadata' });
  }

  rotatePages(pageIds, deltaDeg) {
    const normDelta = normalizeRotation(deltaDeg);
    if (normDelta === 0) return;
    const idSet = new Set(pageIds);
    const matching = this.pages.filter((p) => idSet.has(p.id));
    if (!matching.length) return;
    this.pushSnapshot();
    for (const page of matching) {
      page.rotation = normalizeRotation(page.rotation + normDelta);
    }
    this._emit('pages', { scope: 'pages' });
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
    const keepIds = new Set(remaining.map((p) => p.id));
    // Promote surviving child bookmarks up one level instead of wiping an entire chapter subtree
    this.bookmarks = filterBookmarksForPages(this.bookmarks, keepIds);
    this._rebuildPageMap();
    this._emit('pages', { scope: 'pages' });
    return true;
  }

  duplicatePages(pageIds) {
    const idSet = new Set(pageIds);
    if (!idSet.size) return;
    const hasAny = this.pages.some((p) => idSet.has(p.id));
    if (!hasAny) return;
    this.pushSnapshot();
    const next = [];
    for (const page of this.pages) {
      next.push(page);
      if (idSet.has(page.id)) {
        const cloneId = makeId('pg');
        next.push({ ...clonePageEntry(page), id: cloneId });
        if (this.annotationsByPage[page.id]) {
          this.annotationsByPage[cloneId] = this.annotationsByPage[page.id].map((a) => ({
            ...cloneAnnotationShallow(a),
            id: makeId('ann'),
          }));
        }
      }
    }
    this.pages = next;
    this._rebuildPageMap();
    this._emit('pages', { scope: 'pages' });
  }

  insertPagesAt(index, pageSpecs) {
    if (!Array.isArray(pageSpecs) || !pageSpecs.length) return [];
    this.pushSnapshot();
    const pos = Math.max(0, Math.min(this.pages.length, Number(index) || 0));
    const inserted = pageSpecs.map((spec) => ({
      id: spec.id || makeId('tpl'),
      sourceDocIndex: spec.sourceDocIndex ?? -1,
      sourcePageIndex: spec.sourcePageIndex ?? -1,
      rotation: normalizeRotation(spec.rotation ?? 0),
      isBlank: spec.isBlank !== undefined ? Boolean(spec.isBlank) : true,
      widthPt: Number(spec.widthPt) || 595.28,
      heightPt: Number(spec.heightPt) || 841.89,
      template: spec.template ? { ...spec.template } : null,
    }));
    this.pages.splice(pos, 0, ...inserted);
    this._rebuildPageMap();
    this._emit('pages', { scope: 'pages' });
    return inserted;
  }

  insertBlankAfter(afterPageId, widthPt = 595.28, heightPt = 841.89, template = null) {
    const idx = afterPageId ? this.getPageIndex(afterPageId) : -1;
    const targetIdx = idx >= 0 ? idx + 1 : this.pages.length;
    const [created] = this.insertPagesAt(targetIdx, [{
      sourceDocIndex: -1,
      sourcePageIndex: -1,
      rotation: 0,
      isBlank: true,
      widthPt,
      heightPt,
      template: template ? { ...template } : null,
    }]);
    return created;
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
    this._rebuildPageMap();
    this._emit('pages', { scope: 'pages' });
    return true;
  }

  extractSubsetStore(pageIds) {
    const idSet = new Set(pageIds);
    const sub = new AnnotationStore();
    sub.pages = this.pages.filter((p) => idSet.has(p.id)).map(clonePageEntry);
    sub._rebuildPageMap();
    for (const p of sub.pages) {
      if (this.annotationsByPage[p.id]) {
        sub.annotationsByPage[p.id] = this.annotationsByPage[p.id].map(cloneAnnotationShallow);
      }
    }
    sub.bookmarks = filterBookmarksForPages(cloneBookmarkTree(this.bookmarks), idSet);
    sub.formValues = { ...this.formValues };
    sub.metadata = { ...this.metadata };
    return sub;
  }
}
