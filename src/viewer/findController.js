// Asynchronous, non-blocking page-by-page PDF text search controller.

export class FindController {
  constructor({ renderer, store, onStatus }) {
    this.renderer = renderer;
    this.store = store;
    this.onStatus = onStatus || (() => {});
    this.query = '';
    this.matches = []; // Array<{ pageNumber, index }>
    this.activeIdx = -1;
    this.searchRunId = 0;
    this.textCache = new Map(); // pageId -> string
  }

  clearCache() {
    this.textCache.clear();
  }

  clearHighlights() {
    document.querySelectorAll('.pdf-page-slot.find-hit').forEach((el) => el.classList.remove('find-hit'));
  }

  async search(query) {
    const q = String(query || '').trim().toLowerCase();
    this.query = q;
    this.matches = [];
    this.activeIdx = -1;
    const runId = ++this.searchRunId;
    this.clearHighlights();

    if (!q) {
      this.onStatus({ query: '', count: 0, active: 0 });
      return;
    }

    for (let i = 0; i < this.store.pages.length; i++) {
      if (this.searchRunId !== runId) return;
      const pageEntry = this.store.pages[i];
      if (pageEntry.isBlank) continue;

      let text = this.textCache.get(pageEntry.id);
      if (text === undefined) {
        try {
          const pdfPage = await this.renderer.getSourcePage(pageEntry);
          if (!pdfPage) continue;
          const content = await pdfPage.getTextContent();
          text = content.items.map((it) => it.str || '').join(' ').toLowerCase();
          this.textCache.set(pageEntry.id, text);
        } catch {
          text = '';
        }
      }

      let pos = 0;
      while ((pos = text.indexOf(q, pos)) !== -1) {
        this.matches.push({ pageNumber: i + 1, pageId: pageEntry.id, pos });
        pos += q.length;
      }

      if (i % 4 === 3) {
        await new Promise((r) => setTimeout(r, 0)); // Yield to keep 60fps UI responsive
      }
    }

    if (this.searchRunId !== runId) return;
    if (this.matches.length > 0) {
      this.activeIdx = 0;
      this._focusMatch();
    }
    this.onStatus({ query: q, count: this.matches.length, active: this.activeIdx >= 0 ? this.activeIdx + 1 : 0 });
  }

  next() {
    if (!this.matches.length) return;
    this.activeIdx = (this.activeIdx + 1) % this.matches.length;
    this._focusMatch();
    this.onStatus({ query: this.query, count: this.matches.length, active: this.activeIdx + 1 });
  }

  prev() {
    if (!this.matches.length) return;
    this.activeIdx = (this.activeIdx - 1 + this.matches.length) % this.matches.length;
    this._focusMatch();
    this.onStatus({ query: this.query, count: this.matches.length, active: this.activeIdx + 1 });
  }

  _focusMatch() {
    this.clearHighlights();
    const match = this.matches[this.activeIdx];
    if (!match) return;
    this.renderer.jumpToPage(match.pageNumber);
    const slot = document.querySelector(`.pdf-page-slot[data-page-id="${match.pageId}"]`);
    if (slot) slot.classList.add('find-hit');
  }
}
