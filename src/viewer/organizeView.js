// Full-screen Organize Pages grid with lazy thumbnails, drag reorder, multi-select,
// rotate, duplicate, delete, insert blank, merge PDF, and extract selected.

export class OrganizeView {
  constructor({ store, renderer, getLabels, onApplyChanges, onMergeFile, onExtractPages, onRequestInsertPage, onWarnLastPage }) {
    this.store = store;
    this.renderer = renderer;
    this.getLabels = getLabels;
    this.onApplyChanges = onApplyChanges;
    this.onMergeFile = onMergeFile;
    this.onExtractPages = onExtractPages;
    this.onRequestInsertPage = onRequestInsertPage || null;
    this.onWarnLastPage = onWarnLastPage || (() => {});
    this.selectedIds = new Set();
    this.dragFromIndex = -1;
    this.modal = null;
    this._io = null;
    this._onEsc = null;
  }

  open() {
    if (this.modal) this.close();
    const t = this.getLabels();
    this.selectedIds.clear();

    const modal = document.createElement('div');
    modal.className = 'modal-backdrop organize-backdrop';
    modal.innerHTML = `
      <div class="organize-shell">
        <div class="organize-header">
          <div class="organize-title"></div>
          <div class="organize-actions">
            <button type="button" class="btn-ghost" data-act="select-all"></button>
            <button type="button" class="btn-ghost" data-act="rot-ccw"></button>
            <button type="button" class="btn-ghost" data-act="rot-cw"></button>
            <button type="button" class="btn-ghost" data-act="dup"></button>
            <button type="button" class="btn-ghost" data-act="blank"></button>
            <button type="button" class="btn-ghost" data-act="merge"></button>
            <button type="button" class="btn-ghost" data-act="extract"></button>
            <button type="button" class="btn-danger" data-act="del"></button>
            <button type="button" class="btn-primary" data-act="close"></button>
          </div>
        </div>
        <div class="organize-hint"></div>
        <div class="organize-grid"></div>
      </div>
    `;

    modal.querySelector('.organize-title').textContent = t.orgTitle;
    modal.querySelector('.organize-hint').textContent = t.orgHint;
    modal.querySelector('[data-act="select-all"]').textContent = t.orgSelectAll;
    modal.querySelector('[data-act="rot-ccw"]').textContent = t.orgRotateCCW;
    modal.querySelector('[data-act="rot-cw"]').textContent = t.orgRotateCW;
    modal.querySelector('[data-act="dup"]').textContent = t.orgDuplicate;
    modal.querySelector('[data-act="blank"]').textContent = t.orgInsertBlank;
    modal.querySelector('[data-act="merge"]').textContent = t.orgMerge;
    modal.querySelector('[data-act="extract"]').textContent = t.orgExtract;
    modal.querySelector('[data-act="del"]').textContent = t.orgDelete;
    modal.querySelector('[data-act="close"]').textContent = t.done;

    const mergeInput = document.createElement('input');
    mergeInput.type = 'file';
    mergeInput.accept = 'application/pdf,.pdf';
    mergeInput.hidden = true;
    mergeInput.addEventListener('change', async () => {
      const f = mergeInput.files?.[0];
      if (f) {
        await this.onMergeFile(f);
        this._renderGrid(modal.querySelector('.organize-grid'));
      }
      mergeInput.value = '';
    });
    modal.appendChild(mergeInput);

    modal.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      const targets = this.selectedIds.size ? [...this.selectedIds] : this.store.pages.map((p) => p.id);

      if (act === 'select-all') {
        if (this.selectedIds.size === this.store.pages.length) this.selectedIds.clear();
        else this.store.pages.forEach((p) => this.selectedIds.add(p.id));
        this._syncSelection(modal);
      } else if (act === 'rot-cw') {
        this.store.rotatePages(targets, 90);
        this._renderGrid(modal.querySelector('.organize-grid'));
      } else if (act === 'rot-ccw') {
        this.store.rotatePages(targets, -90);
        this._renderGrid(modal.querySelector('.organize-grid'));
      } else if (act === 'dup') {
        if (this.selectedIds.size) {
          this.store.duplicatePages([...this.selectedIds]);
          this._renderGrid(modal.querySelector('.organize-grid'));
        }
      } else if (act === 'blank') {
        const after = [...this.selectedIds].pop() || this.store.pages[this.store.pages.length - 1]?.id;
        if (this.onRequestInsertPage) {
          this.onRequestInsertPage(after, () => {
            if (this.modal) this._renderGrid(this.modal.querySelector('.organize-grid'));
          });
        } else {
          this.store.insertBlankAfter(after);
          this._renderGrid(modal.querySelector('.organize-grid'));
        }
      } else if (act === 'merge') {
        mergeInput.click();
      } else if (act === 'extract') {
        if (this.selectedIds.size) await this.onExtractPages([...this.selectedIds]);
      } else if (act === 'del') {
        if (this.selectedIds.size) {
          if (this.selectedIds.size >= this.store.pages.length) {
            this.onWarnLastPage();
            return;
          }
          this.store.deletePages([...this.selectedIds]);
          this.selectedIds.clear();
          this._renderGrid(modal.querySelector('.organize-grid'));
        }
      } else if (act === 'close') {
        this.close();
      }
    });

    this._onEsc = (e) => {
      if (e.key === 'Escape' && !document.getElementById('page-insert-modal')) {
        e.stopPropagation();
        this.close();
      }
    };
    window.addEventListener('keydown', this._onEsc, true);
    document.body.appendChild(modal);
    this.modal = modal;
    this._renderGrid(modal.querySelector('.organize-grid'));
  }

  _syncSelection(modal) {
    modal.querySelectorAll('.org-card').forEach((card) => {
      card.classList.toggle('selected', this.selectedIds.has(card.dataset.pageId));
    });
  }

  _renderGrid(grid) {
    if (this._io) {
      this._io.disconnect();
      this._io = null;
    }
    const t = this.getLabels();
    grid.textContent = '';

    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const card = entry.target;
          io.unobserve(card);
          const page = this.store.getPage(card.dataset.pageId);
          const canvas = card.querySelector('canvas');
          if (page && canvas) {
            this.renderer.renderThumbnailToCanvas(page, canvas, 150).catch(() => {});
          }
        }
      },
      { root: grid, rootMargin: '300px' }
    );
    this._io = io;

    this.store.pages.forEach((page, idx) => {
      const card = document.createElement('div');
      card.className = `org-card${this.selectedIds.has(page.id) ? ' selected' : ''}`;
      card.dataset.pageId = page.id;
      card.draggable = true;

      const canvas = document.createElement('canvas');
      canvas.className = 'org-thumb';
      const label = document.createElement('div');
      label.className = 'org-label';
      label.textContent = t.orgPageLabel(idx + 1);

      card.append(canvas, label);
      card.addEventListener('click', () => {
        if (this.selectedIds.has(page.id)) this.selectedIds.delete(page.id);
        else this.selectedIds.add(page.id);
        card.classList.toggle('selected');
      });

      card.addEventListener('dragstart', (e) => {
        this.dragFromIndex = idx;
        card.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
      });
      card.addEventListener('dragend', () => {
        card.classList.remove('dragging');
        this.dragFromIndex = -1;
      });
      card.addEventListener('dragover', (e) => {
        e.preventDefault();
        card.classList.add('drag-over');
      });
      card.addEventListener('dragleave', () => card.classList.remove('drag-over'));
      card.addEventListener('drop', (e) => {
        e.preventDefault();
        card.classList.remove('drag-over');
        if (this.dragFromIndex >= 0 && this.dragFromIndex !== idx) {
          this.store.reorderPage(this.dragFromIndex, idx);
          this._renderGrid(grid);
        }
        this.dragFromIndex = -1;
      });

      grid.appendChild(card);
      io.observe(card);
    });
  }

  close() {
    if (this._io) {
      this._io.disconnect();
      this._io = null;
    }
    if (this._onEsc) {
      window.removeEventListener('keydown', this._onEsc, true);
      this._onEsc = null;
    }
    if (this.modal) {
      this.modal.remove();
      this.modal = null;
      this.onApplyChanges();
    }
  }
}
