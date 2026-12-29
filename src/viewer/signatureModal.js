// Signature Studio modal: Draw, Type, and Photo Cutout (uses paperbat-cli cut-signature when connected,
// with fast pure-canvas luminance background-removal fallback).

const STORAGE_KEY = 'paperbat_saved_signatures';

export class SignatureModal {
  constructor({ nativeBridge, getLabels, onPick }) {
    this.nativeBridge = nativeBridge;
    this.getLabels = getLabels;
    this.onPick = onPick;
    this.modal = null;
  }

  async open() {
    if (this.modal) this.close();
    const t = this.getLabels();
    const saved = await this._loadSaved();

    const modal = document.createElement('div');
    modal.className = 'modal-backdrop';
    modal.innerHTML = `
      <div class="modal-card sig-modal">
        <div class="modal-header">
          <h3 class="sig-title"></h3>
          <button type="button" class="icon-close" data-act="close">×</button>
        </div>
        <div class="tabs-bar">
          <button type="button" class="tab-btn active" data-tab="draw"></button>
          <button type="button" class="tab-btn" data-tab="type"></button>
          <button type="button" class="tab-btn" data-tab="upload"></button>
        </div>
        <div class="sig-body">
          <div class="sig-pane" data-pane="draw">
            <canvas class="sig-pad" width="520" height="170"></canvas>
            <div class="sig-controls">
              <label><span data-lbl="ink"></span> <input type="color" id="sig-ink-color" value="#12266e" /></label>
              <button type="button" class="btn-ghost" data-act="clear-pad"></button>
            </div>
          </div>
          <div class="sig-pane hidden" data-pane="type">
            <input type="text" class="text-input sig-type-input" dir="auto" />
            <div class="sig-type-preview"></div>
          </div>
          <div class="sig-pane hidden" data-pane="upload">
            <button type="button" class="btn-ghost" data-act="pick-photo"></button>
            <input type="file" id="sig-photo-input" accept="image/*" hidden />
            <label class="range-row"><span data-lbl="sens"></span> <input type="range" id="sig-sens" min="0.1" max="0.95" step="0.05" value="0.55" /></label>
            <div class="sig-upload-preview"><canvas id="sig-cut-canvas" width="520" height="160"></canvas></div>
          </div>
          <div class="sig-saved-section"></div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn-ghost" data-act="close"></button>
          <button type="button" class="btn-primary" data-act="use"></button>
        </div>
      </div>
    `;

    modal.querySelector('.sig-title').textContent = t.sigTitle;
    modal.querySelector('[data-tab="draw"]').textContent = t.sigDraw;
    modal.querySelector('[data-tab="type"]').textContent = t.sigType;
    modal.querySelector('[data-tab="upload"]').textContent = t.sigUpload;
    modal.querySelector('[data-lbl="ink"]').textContent = t.sigInk;
    modal.querySelector('[data-lbl="sens"]').textContent = t.sigSensitivity;
    modal.querySelector('[data-act="clear-pad"]').textContent = t.clear;
    modal.querySelector('[data-act="pick-photo"]').textContent = t.sigUploadBtn;
    modal.querySelector('.modal-footer [data-act="close"]').textContent = t.cancel;
    modal.querySelector('[data-act="use"]').textContent = t.sigUse;
    modal.querySelector('.sig-type-input').placeholder = t.sigPlaceholder;

    let activeTab = 'draw';
    const pad = modal.querySelector('.sig-pad');
    const padCtx = pad.getContext('2d');
    const inkInput = modal.querySelector('#sig-ink-color');
    let hasStroke = false;
    let drawing = false;

    const getPos = (e) => {
      const r = pad.getBoundingClientRect();
      return { x: ((e.clientX - r.left) / r.width) * pad.width, y: ((e.clientY - r.top) / r.height) * pad.height };
    };
    pad.addEventListener('pointerdown', (e) => {
      drawing = true;
      hasStroke = true;
      pad.setPointerCapture(e.pointerId);
      const p = getPos(e);
      padCtx.beginPath();
      padCtx.moveTo(p.x, p.y);
      padCtx.strokeStyle = inkInput.value;
      padCtx.lineWidth = 3.2;
      padCtx.lineCap = 'round';
      padCtx.lineJoin = 'round';
    });
    pad.addEventListener('pointermove', (e) => {
      if (!drawing) return;
      const p = getPos(e);
      padCtx.lineTo(p.x, p.y);
      padCtx.stroke();
    });
    pad.addEventListener('pointerup', () => { drawing = false; });

    // Type tab preview
    const typeInput = modal.querySelector('.sig-type-input');
    const typePreview = modal.querySelector('.sig-type-preview');
    typeInput.addEventListener('input', () => {
      typePreview.textContent = typeInput.value;
      typePreview.style.color = inkInput.value;
    });

    // Photo cutout tab
    let rawPhotoBytes = null;
    let rawPhotoName = 'sig.png';
    let rawPhotoImg = null;
    let cutDataUrl = null;
    const cutCanvas = modal.querySelector('#sig-cut-canvas');
    const sensSlider = modal.querySelector('#sig-sens');
    const photoInput = modal.querySelector('#sig-photo-input');

    const runCutout = async () => {
      if (!rawPhotoBytes && !rawPhotoImg) return;
      const sens = Number(sensSlider.value) || 0.55;
      const ink = inkInput.value;
      // Try native paperbat-cli cutout first, fallback cleanly to pure-canvas threshold
      if (this.nativeBridge && this.nativeBridge.lastStatus?.cliAvailable && rawPhotoBytes) {
        try {
          const outPng = await this.nativeBridge.cutSignature(rawPhotoBytes, {
            sensitivity: sens,
            ink,
            fileName: rawPhotoName,
          });
          const blobUrl = URL.createObjectURL(new Blob([outPng], { type: 'image/png' }));
          const im = await loadImg(blobUrl);
          cutCanvas.width = im.width;
          cutCanvas.height = im.height;
          cutCanvas.getContext('2d').drawImage(im, 0, 0);
          cutDataUrl = cutCanvas.toDataURL('image/png');
          URL.revokeObjectURL(blobUrl);
          return;
        } catch {
          // Fall back to browser canvas cutout
        }
      }
      if (rawPhotoImg) {
        const w = Math.min(800, rawPhotoImg.width);
        const h = Math.round(rawPhotoImg.height * (w / rawPhotoImg.width));
        cutCanvas.width = w;
        cutCanvas.height = h;
        const cctx = cutCanvas.getContext('2d');
        cctx.drawImage(rawPhotoImg, 0, 0, w, h);
        const imgData = cctx.getImageData(0, 0, w, h);
        const d = imgData.data;
        const threshold = 255 * (0.45 + sens * 0.45);
        const ir = parseInt(ink.slice(1, 3), 16) || 18;
        const ig = parseInt(ink.slice(3, 5), 16) || 38;
        const ib = parseInt(ink.slice(5, 7), 16) || 110;
        for (let i = 0; i < d.length; i += 4) {
          const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          if (lum >= threshold) {
            d[i + 3] = 0;
          } else {
            const alpha = Math.max(0, Math.min(255, Math.round(((threshold - lum) / threshold) * 320)));
            d[i] = ir;
            d[i + 1] = ig;
            d[i + 2] = ib;
            d[i + 3] = alpha;
          }
        }
        cctx.putImageData(imgData, 0, 0);
        cutDataUrl = cutCanvas.toDataURL('image/png');
      }
    };

    photoInput.addEventListener('change', async () => {
      const f = photoInput.files?.[0];
      if (!f) return;
      rawPhotoName = f.name;
      rawPhotoBytes = new Uint8Array(await f.arrayBuffer());
      const url = URL.createObjectURL(f);
      rawPhotoImg = await loadImg(url);
      URL.revokeObjectURL(url);
      await runCutout();
    });
    sensSlider.addEventListener('input', () => runCutout());

    // Render saved signatures
    const savedSec = modal.querySelector('.sig-saved-section');
    if (saved.length) {
      const title = document.createElement('div');
      title.className = 'sig-saved-title';
      title.textContent = t.sigSaved;
      savedSec.appendChild(title);
      const row = document.createElement('div');
      row.className = 'sig-saved-row';
      for (const s of saved) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sig-saved-item';
        const img = document.createElement('img');
        img.src = s.dataUrl;
        btn.appendChild(img);
        btn.addEventListener('click', () => {
          this.onPick(s.dataUrl, s.aspectRatio);
          this.close();
        });
        row.appendChild(btn);
      }
      savedSec.appendChild(row);
    }

    modal.addEventListener('click', async (e) => {
      const tabBtn = e.target.closest('button[data-tab]');
      if (tabBtn) {
        activeTab = tabBtn.dataset.tab;
        modal.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === tabBtn));
        modal.querySelectorAll('.sig-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== activeTab));
        return;
      }
      const actBtn = e.target.closest('button[data-act]');
      if (!actBtn) return;
      const act = actBtn.dataset.act;
      if (act === 'close') this.close();
      else if (act === 'clear-pad') {
        padCtx.clearRect(0, 0, pad.width, pad.height);
        hasStroke = false;
      } else if (act === 'pick-photo') {
        photoInput.click();
      } else if (act === 'use') {
        let dataUrl = null;
        let aspectRatio = 0.33;
        if (activeTab === 'draw' && hasStroke) {
          const trimmed = trimCanvas(pad);
          dataUrl = trimmed.toDataURL('image/png');
          aspectRatio = trimmed.height / Math.max(1, trimmed.width);
        } else if (activeTab === 'type' && typeInput.value.trim()) {
          const c = document.createElement('canvas');
          c.width = 640;
          c.height = 180;
          const ctx = c.getContext('2d');
          ctx.font = 'italic 64px "Georgia", "Times New Roman", "Vazirmatn", serif';
          ctx.fillStyle = inkInput.value;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.direction = /[\u0600-\u06FF]/.test(typeInput.value) ? 'rtl' : 'ltr';
          ctx.fillText(typeInput.value.trim(), 320, 90);
          const trimmed = trimCanvas(c);
          dataUrl = trimmed.toDataURL('image/png');
          aspectRatio = trimmed.height / Math.max(1, trimmed.width);
        } else if (activeTab === 'upload' && cutDataUrl) {
          dataUrl = cutDataUrl;
          aspectRatio = cutCanvas.height / Math.max(1, cutCanvas.width);
        }
        if (dataUrl) {
          await this._saveSignature({ dataUrl, aspectRatio });
          this.onPick(dataUrl, aspectRatio);
          this.close();
        }
      }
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

  async _loadSaved() {
    try {
      const res = await chrome.storage.local.get({ [STORAGE_KEY]: [] });
      return Array.isArray(res[STORAGE_KEY]) ? res[STORAGE_KEY] : [];
    } catch {
      return [];
    }
  }

  async _saveSignature(sig) {
    try {
      const list = await this._loadSaved();
      const updated = [sig, ...list.filter((s) => s.dataUrl !== sig.dataUrl)].slice(0, 5);
      await chrome.storage.local.set({ [STORAGE_KEY]: updated });
    } catch {
      // Ignore storage quota error
    }
  }
}

function loadImg(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

function trimCanvas(src) {
  const ctx = src.getContext('2d');
  const { width, height } = src;
  const data = ctx.getImageData(0, 0, width, height).data;
  let minX = width;
  let minY = height;
  let maxX = 0;
  let maxY = 0;
  let found = false;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 10) {
        found = true;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!found) return src;
  const pad = 10;
  const sx = Math.max(0, minX - pad);
  const sy = Math.max(0, minY - pad);
  const sw = Math.min(width - sx, maxX - minX + pad * 2);
  const sh = Math.min(height - sy, maxY - minY + pad * 2);
  const out = document.createElement('canvas');
  out.width = sw;
  out.height = sh;
  out.getContext('2d').drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
  return out;
}
