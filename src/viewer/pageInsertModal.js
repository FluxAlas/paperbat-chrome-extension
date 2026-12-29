// Xournal++-style Page Insert Modal for AlasPDF (based on Paperbat).
// Shows crisp inline SVG previews for all 9 pure-vector stationery templates,
// plus Position (After/Before/Start/End), Paper Size, Paper Color (White/Cream/Dark Slate), and Count.

import { PAPER_TEMPLATES, PAPER_SIZES, PAPER_TONES } from './paperTemplates.js';

function makeTemplateSvgPreview(kind, toneHex, isDark) {
  const line = isDark ? '#3d4c63' : '#b8c8df';
  const major = isDark ? '#546987' : '#8ea6c9';
  const margin = isDark ? '#a85266' : '#e37b8c';
  const dot = isDark ? '#647999' : '#94a3b8';
  const staff = isDark ? '#7082a0' : '#64748b';

  let inner = '';
  if (kind === 'ruled') {
    for (let y = 16; y <= 76; y += 6) inner += `<line x1="0" y1="${y}" x2="64" y2="${y}" stroke="${line}" stroke-width="0.8"/>`;
    inner += `<line x1="0" y1="11" x2="64" y2="11" stroke="${major}" stroke-width="1"/>`;
    inner += `<line x1="12" y1="0" x2="12" y2="84" stroke="${margin}" stroke-width="1"/>`;
  } else if (kind === 'ruled-rtl') {
    for (let y = 18; y <= 76; y += 6.5) inner += `<line x1="0" y1="${y}" x2="64" y2="${y}" stroke="${line}" stroke-width="0.8"/>`;
    inner += `<line x1="0" y1="11" x2="64" y2="11" stroke="${major}" stroke-width="1"/><line x1="0" y1="13" x2="64" y2="13" stroke="${major}" stroke-width="0.7"/>`;
    inner += `<line x1="51" y1="0" x2="51" y2="84" stroke="${margin}" stroke-width="0.9"/><line x1="53" y1="0" x2="53" y2="84" stroke="${margin}" stroke-width="0.7"/>`;
  } else if (kind === 'narrow-ruled') {
    for (let y = 14; y <= 78; y += 4.3) inner += `<line x1="0" y1="${y}" x2="64" y2="${y}" stroke="${line}" stroke-width="0.65"/>`;
    inner += `<line x1="11" y1="0" x2="11" y2="84" stroke="${margin}" stroke-width="0.9"/>`;
  } else if (kind === 'grid') {
    for (let x = 6; x <= 58; x += 4.3) inner += `<line x1="${x}" y1="6" x2="${x}" y2="78" stroke="${(x - 6) % 17.2 < 1 ? major : line}" stroke-width="0.6"/>`;
    for (let y = 6; y <= 78; y += 4.3) inner += `<line x1="6" y1="${y}" x2="58" y2="${y}" stroke="${(y - 6) % 17.2 < 1 ? major : line}" stroke-width="0.6"/>`;
  } else if (kind === 'dotted') {
    for (let y = 10; y <= 74; y += 8) {
      for (let x = 8; x <= 56; x += 8) {
        inner += `<circle cx="${x}" cy="${y}" r="1.05" fill="${dot}"/>`;
      }
    }
  } else if (kind === 'isometric') {
    inner += `<g stroke="${line}" stroke-width="0.55">`;
    for (let x = 8; x <= 56; x += 8) inner += `<line x1="${x}" y1="6" x2="${x}" y2="78"/>`;
    for (let y = -18; y <= 102; y += 9.2) {
      inner += `<line x1="6" y1="${y}" x2="58" y2="${y + 30}"/>`;
      inner += `<line x1="6" y1="${y}" x2="58" y2="${y - 30}"/>`;
    }
    inner += `</g><rect x="6" y="6" width="52" height="72" fill="none" stroke="${major}" stroke-width="0.8"/>`;
  } else if (kind === 'cornell') {
    for (let y = 22; y <= 60; y += 6) inner += `<line x1="20" y1="${y}" x2="60" y2="${y}" stroke="${line}" stroke-width="0.75"/>`;
    for (let y = 71; y <= 78; y += 5) inner += `<line x1="5" y1="${y}" x2="60" y2="${y}" stroke="${line}" stroke-width="0.65"/>`;
    inner += `<line x1="0" y1="15" x2="64" y2="15" stroke="${margin}" stroke-width="1"/>`;
    inner += `<line x1="0" y1="65" x2="64" y2="65" stroke="${margin}" stroke-width="1"/>`;
    inner += `<line x1="20" y1="15" x2="20" y2="65" stroke="${margin}" stroke-width="1"/>`;
  } else if (kind === 'music') {
    for (let s = 0; s < 5; s++) {
      const sy = 10 + s * 15;
      for (let i = 0; i < 5; i++) {
        inner += `<line x1="5" y1="${sy + i * 2}" x2="59" y2="${sy + i * 2}" stroke="${staff}" stroke-width="0.55"/>`;
      }
      inner += `<line x1="5" y1="${sy}" x2="5" y2="${sy + 8}" stroke="${staff}" stroke-width="0.8"/>`;
      inner += `<line x1="59" y1="${sy}" x2="59" y2="${sy + 8}" stroke="${staff}" stroke-width="0.8"/>`;
    }
  }

  return `<svg class="tpl-thumb-svg" viewBox="0 0 64 84" width="64" height="84" aria-hidden="true"><rect x="0" y="0" width="64" height="84" rx="2" fill="${toneHex}"/>${inner}</svg>`;
}

export class PageInsertModal {
  constructor({ getLabels, getCurrentPageInfo, onInsert, onCancel }) {
    this.getLabels = getLabels;
    this.getCurrentPageInfo = getCurrentPageInfo;
    this.onInsert = onInsert;
    this.onCancel = onCancel || null;
    this.modal = null;
    this._selectedTemplate = 'ruled-rtl';
    this._selectedColor = 'white';
    this._selectedSize = 'match';
    this._selectedPos = 'after';
    this._isInserting = false;
  }

  open({ defaultPosition = 'after', anchorPageId = null, isNewNotebook = false } = {}) {
    if (this.modal) this.close();
    const tr = this.getLabels();
    const pt = tr.pages;
    const cur = this.getCurrentPageInfo(anchorPageId);
    const pos = isNewNotebook ? 'end' : (defaultPosition || this._selectedPos || 'after');

    const modal = document.createElement('div');
    modal.className = 'modal-backdrop';
    modal.id = 'page-insert-modal';
    modal.innerHTML = `
      <div class="modal-card page-insert-card">
        <div class="modal-header">
          <h3 id="pi-title"></h3>
          <button type="button" class="icon-close" data-act="close" aria-label="Close">×</button>
        </div>
        <div class="pi-body">
          <div class="pi-section-label" id="pi-lbl-template"></div>
          <div class="tpl-grid" id="pi-tpl-grid"></div>

          <div class="pi-controls-row${isNewNotebook ? ' is-new' : ''}">
            <div class="pi-field ${isNewNotebook ? 'hidden' : ''}">
              <label for="pi-position" id="pi-lbl-pos"></label>
              <select id="pi-position" class="text-input">
                <option value="after" id="pi-pos-after"></option>
                <option value="before" id="pi-pos-before"></option>
                <option value="start" id="pi-pos-start"></option>
                <option value="end" id="pi-pos-end"></option>
              </select>
            </div>
            <div class="pi-field">
              <label for="pi-size" id="pi-lbl-size"></label>
              <select id="pi-size" class="text-input">
                ${isNewNotebook ? '' : '<option value="match" id="pi-sz-match"></option>'}
                <option value="a4" id="pi-sz-a4">A4 (210×297 mm)</option>
                <option value="letter" id="pi-sz-letter">Letter (8.5×11 in)</option>
                <option value="a5" id="pi-sz-a5">A5 (148×210 mm)</option>
                <option value="slide" id="pi-sz-slide">16:9 Slide</option>
              </select>
            </div>
            <div class="pi-field pi-count-field">
              <label for="pi-count" id="pi-lbl-count"></label>
              <input type="number" id="pi-count" class="text-input" min="1" max="20" value="1" />
            </div>
          </div>

          <div class="pi-tone-row">
            <span class="pi-section-label" id="pi-lbl-color"></span>
            <div class="pi-tone-group" id="pi-tone-group"></div>
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn-ghost" data-act="close" id="pi-btn-cancel"></button>
          <button type="button" class="btn-primary" id="pi-btn-confirm"></button>
        </div>
      </div>
    `;

    modal.querySelector('#pi-title').textContent = isNewNotebook ? pt.newNotebookTitle : pt.insertTitle;
    modal.querySelector('#pi-lbl-template').textContent = pt.templateLabel;
    modal.querySelector('#pi-lbl-pos').textContent = pt.positionLabel;
    modal.querySelector('#pi-pos-after').textContent = pt.posAfter(cur.pageNumber);
    modal.querySelector('#pi-pos-before').textContent = pt.posBefore(cur.pageNumber);
    modal.querySelector('#pi-pos-start').textContent = pt.posStart;
    modal.querySelector('#pi-pos-end').textContent = pt.posEnd;
    modal.querySelector('#pi-lbl-size').textContent = pt.sizeLabel;
    const matchOpt = modal.querySelector('#pi-sz-match');
    if (matchOpt) matchOpt.textContent = pt.sizeMatch;
    modal.querySelector('#pi-sz-slide').textContent = pt.sizeSlide;
    modal.querySelector('#pi-lbl-count').textContent = pt.countLabel;
    modal.querySelector('#pi-lbl-color').textContent = pt.paperColorLabel;
    modal.querySelector('#pi-btn-cancel').textContent = tr.cancel;
    modal.querySelector('#pi-btn-confirm').textContent = isNewNotebook ? pt.createNotebookBtn : pt.insertBtn;

    const posSel = modal.querySelector('#pi-position');
    const sizeSel = modal.querySelector('#pi-size');
    const countInput = modal.querySelector('#pi-count');
    posSel.value = pos;
    sizeSel.value = isNewNotebook ? 'a4' : (this._selectedSize || 'match');

    let selectedTemplate = this._selectedTemplate || 'ruled-rtl';
    let selectedColor = this._selectedColor || 'white';

    const grid = modal.querySelector('#pi-tpl-grid');
    const renderCards = () => {
      const tone = PAPER_TONES[selectedColor] || PAPER_TONES.white;
      const isDark = tone.id === 'dark';
      grid.textContent = '';
      for (const tpl of PAPER_TEMPLATES) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `tpl-card${tpl.id === selectedTemplate ? ' active' : ''}`;
        btn.dataset.tpl = tpl.id;
        btn.innerHTML = `${makeTemplateSvgPreview(tpl.id, tone.hex, isDark)}<span class="tpl-card-name"></span>`;
        btn.querySelector('.tpl-card-name').textContent = pt.templates[tpl.id] || tpl.id;
        btn.addEventListener('click', () => {
          selectedTemplate = tpl.id;
          grid.querySelectorAll('.tpl-card').forEach((c) => c.classList.toggle('active', c.dataset.tpl === selectedTemplate));
        });
        grid.appendChild(btn);
      }
    };
    renderCards();

    const toneGroup = modal.querySelector('#pi-tone-group');
    for (const key of Object.keys(PAPER_TONES)) {
      const tone = PAPER_TONES[key];
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `pi-tone-chip${key === selectedColor ? ' active' : ''}`;
      const swatch = document.createElement('span');
      swatch.className = 'pi-tone-swatch';
      swatch.style.background = tone.hex;
      const lbl = document.createElement('span');
      lbl.textContent = pt.tones[key] || key;
      b.append(swatch, lbl);
      b.addEventListener('click', () => {
        selectedColor = key;
        toneGroup.querySelectorAll('.pi-tone-chip').forEach((el) => el.classList.toggle('active', el === b));
        renderCards();
      });
      toneGroup.appendChild(b);
    }

    const closeOnEsc = (e) => {
      if (e.key === 'Escape' && !this._isInserting) {
        e.stopPropagation();
        this.close();
      }
    };
    this._onEsc = closeOnEsc;
    window.addEventListener('keydown', closeOnEsc, true);

    modal.querySelector('#pi-btn-confirm').addEventListener('click', async () => {
      if (this._isInserting) return;
      const chosenSize = sizeSel.value;
      const count = Math.max(1, Math.min(20, parseInt(countInput.value, 10) || 1));
      const chosenPos = posSel.value;
      let widthPt = cur.widthPt || 595.28;
      let heightPt = cur.heightPt || 841.89;
      if (chosenSize !== 'match' && PAPER_SIZES[chosenSize]) {
        [widthPt, heightPt] = PAPER_SIZES[chosenSize];
      }
      this._selectedTemplate = selectedTemplate;
      this._selectedColor = selectedColor;
      this._selectedSize = isNewNotebook ? this._selectedSize : chosenSize;
      this._selectedPos = isNewNotebook ? this._selectedPos : chosenPos;

      const confirmBtn = modal.querySelector('#pi-btn-confirm');
      const cancelBtn = modal.querySelector('#pi-btn-cancel');
      this._isInserting = true;
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      try {
        await this.onInsert({
          kind: selectedTemplate,
          paperColor: selectedColor,
          widthPt,
          heightPt,
          position: chosenPos,
          anchorPageId: anchorPageId || cur.pageId,
          count,
          isNewNotebook,
        });
        this._isInserting = false;
        this.close(false);
      } catch {
        this._isInserting = false;
        confirmBtn.disabled = false;
        cancelBtn.disabled = false;
      }
    });

    modal.addEventListener('click', (e) => {
      if (this._isInserting) return;
      if (e.target === modal || e.target.closest('[data-act="close"]')) {
        this.close(true);
      }
    });

    document.body.appendChild(modal);
    this.modal = modal;
  }

  close(cancelled = true) {
    if (this._onEsc) {
      window.removeEventListener('keydown', this._onEsc, true);
      this._onEsc = null;
    }
    this._isInserting = false;
    if (this.modal) {
      this.modal.remove();
      this.modal = null;
      if (cancelled && this.onCancel) {
        this.onCancel();
      }
    }
  }
}
