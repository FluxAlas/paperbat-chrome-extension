// 3-Layer Progressive Toolbar Customization Modal for AlasPDF.
// Layer 1: 5 One-Click Presets (Studio Adaptive, Minimal Reader, Floating Canvas, Stylus Rail, Classic)
// Layer 2: Appearance & Behavior (Position, Labels, Density, Properties Mode, Quick Pens, Glass/Solid, 6 Accents, Auto-Hide)
// Layer 3: Power-User Pinning, Tool Visibility, Export/Import JSON & Restore Defaults.

import {
  ACCENT_PRESETS,
  ALL_TOOL_IDS,
  PINNABLE_TOPBAR_ITEMS,
  applyPresetToConfig,
  createDefaultToolbarConfig,
  normalizeToolbarConfig,
} from './toolbarConfig.js';

export class CustomizeToolbarModal {
  constructor({ getConfig, onChange, getLabels, toast }) {
    this.getConfig = getConfig;
    this.onChange = onChange;
    this.getLabels = getLabels;
    this.toast = toast || (() => {});
    this.modal = null;
  }

  open() {
    if (this.modal) this.close();
    const tr = this.getLabels();
    const ct = tr.customize;
    let cfg = normalizeToolbarConfig(this.getConfig());

    const modal = document.createElement('div');
    modal.className = 'modal-backdrop';
    modal.id = 'customize-toolbar-modal';
    modal.innerHTML = `
      <div class="modal-card customize-card">
        <div class="modal-header">
          <h3 id="ct-title"></h3>
          <button type="button" class="icon-close" data-act="close" aria-label="Close">×</button>
        </div>

        <div class="customize-body">
          <!-- Layer 1: Presets -->
          <section class="ct-section">
            <div class="ct-section-title" id="ct-lbl-presets"></div>
            <div class="ct-preset-grid" id="ct-preset-grid"></div>
          </section>

          <!-- Layer 2: Appearance & Behavior -->
          <section class="ct-section">
            <div class="ct-section-title" id="ct-lbl-appearance"></div>
            <div class="ct-controls-grid">
              <div class="ct-field">
                <label id="ct-lbl-pos"></label>
                <div class="seg-group" id="ct-pos-group"></div>
              </div>
              <div class="ct-field">
                <label id="ct-lbl-labels"></label>
                <div class="seg-group" id="ct-labels-group"></div>
              </div>
              <div class="ct-field">
                <label id="ct-lbl-density"></label>
                <div class="seg-group" id="ct-density-group"></div>
              </div>
              <div class="ct-field">
                <label id="ct-lbl-props"></label>
                <div class="seg-group" id="ct-props-group"></div>
              </div>
              <div class="ct-field">
                <label id="ct-lbl-surface"></label>
                <div class="seg-group" id="ct-surface-group"></div>
              </div>
              <div class="ct-field">
                <label id="ct-lbl-accent"></label>
                <div class="ct-accent-row" id="ct-accent-row"></div>
              </div>
              <div class="ct-field">
                <label id="ct-lbl-focus-pos"></label>
                <div class="seg-group" id="ct-focus-pos-group"></div>
              </div>
            </div>
            <div class="ct-switches-row">
              <label class="check-row"><input type="checkbox" id="ct-quick-pens" /> <span id="ct-lbl-quickpens"></span></label>
              <label class="check-row"><input type="checkbox" id="ct-autohide" /> <span id="ct-lbl-autohide"></span></label>
              <label class="check-row"><input type="checkbox" id="ct-focus-show-tb" /> <span id="ct-lbl-focus-show"></span></label>
            </div>
          </section>

          <!-- Layer 3: Pinned Topbar & Visible Tools -->
          <section class="ct-section">
            <div class="ct-section-title" id="ct-lbl-pins"></div>
            <div class="ct-check-grid" id="ct-pins-grid"></div>
          </section>

          <section class="ct-section">
            <div class="ct-section-title" id="ct-lbl-tools"></div>
            <div class="ct-check-grid" id="ct-tools-grid"></div>
          </section>
        </div>

        <div class="modal-footer ct-footer">
          <div class="ct-footer-left">
            <button type="button" class="btn-ghost" id="ct-btn-reset"></button>
            <button type="button" class="btn-ghost" id="ct-btn-export"></button>
            <button type="button" class="btn-ghost" id="ct-btn-import"></button>
            <input type="file" id="ct-import-input" accept="application/json,.json" hidden />
          </div>
          <button type="button" class="btn-primary" data-act="close" id="ct-btn-done"></button>
        </div>
      </div>
    `;

    modal.querySelector('#ct-title').textContent = ct.title;
    modal.querySelector('#ct-lbl-presets').textContent = ct.presetsHeading;
    modal.querySelector('#ct-lbl-appearance').textContent = ct.appearanceHeading;
    modal.querySelector('#ct-lbl-pos').textContent = ct.position;
    modal.querySelector('#ct-lbl-labels').textContent = ct.labels;
    modal.querySelector('#ct-lbl-density').textContent = ct.density;
    modal.querySelector('#ct-lbl-props').textContent = ct.propsMode;
    modal.querySelector('#ct-lbl-surface').textContent = ct.surface;
    modal.querySelector('#ct-lbl-accent').textContent = ct.accent;
    modal.querySelector('#ct-lbl-focus-pos').textContent = tr.focusPosOpt;
    modal.querySelector('#ct-lbl-quickpens').textContent = ct.quickPens;
    modal.querySelector('#ct-lbl-autohide').textContent = ct.autoHide;
    modal.querySelector('#ct-lbl-focus-show').textContent = tr.focusShowToolbarOpt;
    modal.querySelector('#ct-lbl-pins').textContent = ct.pinnedHeading;
    modal.querySelector('#ct-lbl-tools').textContent = ct.toolsHeading;
    modal.querySelector('#ct-btn-reset').textContent = ct.restoreDefaults;
    modal.querySelector('#ct-btn-export').textContent = ct.exportJson;
    modal.querySelector('#ct-btn-import').textContent = ct.importJson;
    modal.querySelector('#ct-btn-done').textContent = tr.done;

    const commit = (next) => {
      cfg = normalizeToolbarConfig(next);
      this.onChange(cfg);
      syncUI();
    };

    // Build Preset Cards
    const presetDefs = [
      { id: 'adaptive', title: ct.presetAdaptive, desc: ct.presetAdaptiveDesc },
      { id: 'reader', title: ct.presetReader, desc: ct.presetReaderDesc },
      { id: 'floating', title: ct.presetFloating, desc: ct.presetFloatingDesc },
      { id: 'rail', title: ct.presetRail, desc: ct.presetRailDesc },
      { id: 'classic', title: ct.presetClassic, desc: ct.presetClassicDesc },
    ];
    const presetGrid = modal.querySelector('#ct-preset-grid');
    for (const p of presetDefs) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'ct-preset-card';
      card.dataset.preset = p.id;
      card.innerHTML = `<span class="ct-preset-name"></span><span class="ct-preset-desc"></span>`;
      card.querySelector('.ct-preset-name').textContent = p.title;
      card.querySelector('.ct-preset-desc').textContent = p.desc;
      card.addEventListener('click', () => commit(applyPresetToConfig(cfg, p.id)));
      presetGrid.appendChild(card);
    }

    const buildSeg = (containerId, options, key) => {
      const el = modal.querySelector(containerId);
      for (const [val, label] of options) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'seg-btn';
        b.dataset.val = val;
        b.textContent = label;
        b.addEventListener('click', () => commit({ ...cfg, [key]: val }));
        el.appendChild(b);
      }
    };

    buildSeg('#ct-pos-group', [
      ['top', ct.posTop],
      ['floating', ct.posFloating],
      ['rail-start', ct.posRailStart],
      ['rail-end', ct.posRailEnd],
    ], 'position');
    buildSeg('#ct-labels-group', [
      ['smart', ct.lblSmart],
      ['icons', ct.lblIcons],
      ['full', ct.lblFull],
    ], 'labels');
    buildSeg('#ct-density-group', [
      ['compact', ct.denCompact],
      ['comfortable', ct.denComfortable],
      ['touch', ct.denTouch],
    ], 'density');
    buildSeg('#ct-props-group', [
      ['popover', ct.propsPopover],
      ['docked', ct.propsDocked],
    ], 'propsMode');
    buildSeg('#ct-surface-group', [
      ['glass', ct.surfGlass],
      ['solid', ct.surfSolid],
    ], 'surface');
    buildSeg('#ct-focus-pos-group', [
      ['left', tr.focusPosLeft],
      ['top', tr.focusPosTop],
      ['right', tr.focusPosRight],
    ], 'focusToolbarPos');

    // Accent swatches
    const accentRow = modal.querySelector('#ct-accent-row');
    for (const [name, spec] of Object.entries(ACCENT_PRESETS)) {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'ink-swatch ct-accent-sw';
      sw.dataset.accent = name;
      sw.style.background = spec.primary;
      sw.title = name;
      sw.addEventListener('click', () => commit({ ...cfg, accent: name }));
      accentRow.appendChild(sw);
    }

    // Toggles
    const qpCheck = modal.querySelector('#ct-quick-pens');
    const ahCheck = modal.querySelector('#ct-autohide');
    const fTbCheck = modal.querySelector('#ct-focus-show-tb');
    qpCheck.addEventListener('change', () => commit({ ...cfg, quickPens: qpCheck.checked }));
    ahCheck.addEventListener('change', () => commit({ ...cfg, autoHide: ahCheck.checked }));
    fTbCheck.addEventListener('change', () => commit({ ...cfg, focusShowToolbar: fTbCheck.checked }));

    // Layer 3: Pinned Topbar items
    const pinLabels = ct.pinNames || {};
    const pinsGrid = modal.querySelector('#ct-pins-grid');
    for (const pinId of PINNABLE_TOPBAR_ITEMS) {
      const lbl = document.createElement('label');
      lbl.className = 'check-row ct-check-pill';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.pinId = pinId;
      cb.addEventListener('change', () => {
        const nextPins = new Set(cfg.pinnedTopbar);
        if (cb.checked) nextPins.add(pinId);
        else nextPins.delete(pinId);
        commit({ ...cfg, pinnedTopbar: [...nextPins] });
      });
      const sp = document.createElement('span');
      sp.textContent = pinLabels[pinId] || pinId;
      lbl.append(cb, sp);
      pinsGrid.appendChild(lbl);
    }

    // Layer 3: Visible Edit Tools
    const toolLabels = ct.toolNames || {};
    const toolsGrid = modal.querySelector('#ct-tools-grid');
    for (const toolId of ALL_TOOL_IDS) {
      const lbl = document.createElement('label');
      lbl.className = 'check-row ct-check-pill';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.toolId = toolId;
      cb.addEventListener('change', () => {
        const hidden = new Set(cfg.hiddenTools);
        if (cb.checked) hidden.delete(toolId);
        else hidden.add(toolId);
        commit({ ...cfg, hiddenTools: [...hidden] });
      });
      const sp = document.createElement('span');
      sp.textContent = toolLabels[toolId] || tr.tools[toolId] || toolId;
      lbl.append(cb, sp);
      toolsGrid.appendChild(lbl);
    }

    const syncUI = () => {
      presetGrid.querySelectorAll('.ct-preset-card').forEach((c) => {
        c.classList.toggle('active', c.dataset.preset === cfg.preset);
      });
      modal.querySelectorAll('#ct-pos-group .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === cfg.position));
      modal.querySelectorAll('#ct-labels-group .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === cfg.labels));
      modal.querySelectorAll('#ct-density-group .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === cfg.density));
      modal.querySelectorAll('#ct-props-group .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === cfg.propsMode));
      modal.querySelectorAll('#ct-surface-group .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === cfg.surface));
      modal.querySelectorAll('#ct-focus-pos-group .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === cfg.focusToolbarPos));
      accentRow.querySelectorAll('.ct-accent-sw').forEach((s) => s.classList.toggle('active', s.dataset.accent === cfg.accent));
      qpCheck.checked = Boolean(cfg.quickPens);
      ahCheck.checked = Boolean(cfg.autoHide);
      fTbCheck.checked = Boolean(cfg.focusShowToolbar);
      pinsGrid.querySelectorAll('input[data-pin-id]').forEach((cb) => {
        cb.checked = cfg.pinnedTopbar.includes(cb.dataset.pinId);
      });
      toolsGrid.querySelectorAll('input[data-tool-id]').forEach((cb) => {
        cb.checked = !cfg.hiddenTools.includes(cb.dataset.toolId);
      });
    };
    syncUI();

    // Reset / Export / Import
    modal.querySelector('#ct-btn-reset').addEventListener('click', () => {
      commit(createDefaultToolbarConfig());
      this.toast(ct.resetToast, 'ok');
    });

    modal.querySelector('#ct-btn-export').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(cfg, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'alaspdf-toolbar-config.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    });

    const importInput = modal.querySelector('#ct-import-input');
    modal.querySelector('#ct-btn-import').addEventListener('click', () => importInput.click());
    importInput.addEventListener('change', async () => {
      const f = importInput.files?.[0];
      if (!f) return;
      try {
        const parsed = JSON.parse(await f.text());
        commit(parsed);
        this.toast(ct.importedToast, 'ok');
      } catch {
        this.toast(ct.importErrToast, 'err');
      }
      importInput.value = '';
    });

    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target.closest('[data-act="close"]')) this.close();
    });

    document.body.appendChild(modal);
    this.modal = modal;
  }

  close() {
    if (this.modal) {
      this.modal.remove();
      this.modal = null;
    }
  }
}
