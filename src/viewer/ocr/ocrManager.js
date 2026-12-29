// Main-Thread OCR & Math Job Coordinator for AlasPDF.
// - True FIFO single-concurrency serialized queue (eliminates ORT concurrent init race)
// - 3-Tier self-healing WASM execution:
//     Tier 1: Dedicated Module Worker (`ocr.worker.js`) — off-main-thread 60fps
//     Tier 2: Lazy OOPIF Sandboxed Iframe (`ocr-sandbox.html`) — separate process if Worker CSP fails
//     Tier 3: Live manifest + 8-byte WASM CSP diagnosis with actionable Reload Extension recovery
// - Auto-terminates poisoned workers on ORT/WASM errors + supports AbortSignal cancellation
// - Multi-tier active OCR & Math model persistence + optional Local AI Bridge (Ollama / llama.cpp)

import { detectHardwareProfile } from './hardwareProfile.js';
import {
  MODEL_PACKS,
  DEFAULT_MODEL_PREFS,
  getPackStatus,
  getAllPacksStatus,
  downloadModelPack,
  deletePackCache,
  clearAllModelCaches,
  importOfflineModelFiles,
  loadModelPrefs,
  saveModelPrefs,
  readCachedModelArrayBuffer,
  readCachedModelText,
} from './modelStore.js';
import { DEFAULT_BRIDGE_CONFIG, recognizeMathViaLocalBridge, recognizePageViaLocalBridge, testLocalBridgeConnection } from './engines/localBridgeEngine.js';
import { probeWasmSupport, isWasmCspError } from './wasmRuntime.js';

const BRIDGE_STORAGE_KEY = 'alaspdf_local_bridge_cfg';

export class WasmCspReloadError extends Error {
  constructor(message) {
    super(message || 'Chrome is running an older cached extension manifest CSP that blocks WebAssembly.');
    this.name = 'WasmCspReloadError';
    this.code = 'WASM_CSP_RELOAD_REQUIRED';
  }
}

export class OcrManager {
  constructor({ getLowEndMode } = {}) {
    this.getLowEndMode = getLowEndMode || (() => false);
    this.worker = null;
    this.pending = new Map();
    this._nextId = 1;
    this._queue = Promise.resolve();
    this._runnerMode = null; // null | 'worker' | 'sandbox'
    this._sandboxFrame = null;
    this._sandboxReady = null;
    this._sandboxListener = null;
    this._sandboxPending = new Map();
    this._sandboxLoadedOcr = null;
    this._sandboxLoadedMath = null;
    this._sandboxHasOrt = false;

    this.bridgeConfig = { ...DEFAULT_BRIDGE_CONFIG };
    this.modelPrefs = { ...DEFAULT_MODEL_PREFS };
    this._initPromise = this._loadStoredConfigs();
  }

  async _loadStoredConfigs() {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        const res = await chrome.storage.local.get({ [BRIDGE_STORAGE_KEY]: null });
        if (res[BRIDGE_STORAGE_KEY] && typeof res[BRIDGE_STORAGE_KEY] === 'object') {
          this.bridgeConfig = { ...DEFAULT_BRIDGE_CONFIG, ...res[BRIDGE_STORAGE_KEY] };
        }
      }
      this.modelPrefs = await loadModelPrefs();
    } catch {}
  }

  async ready() {
    await this._initPromise;
  }

  async saveBridgeConfig(cfg) {
    this.bridgeConfig = { ...DEFAULT_BRIDGE_CONFIG, ...cfg };
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        await chrome.storage.local.set({ [BRIDGE_STORAGE_KEY]: this.bridgeConfig });
      }
    } catch {}
    return this.bridgeConfig;
  }

  getActiveOcrPackId() {
    return MODEL_PACKS[this.modelPrefs.activeOcrPackId]?.category === 'ocr'
      ? this.modelPrefs.activeOcrPackId
      : DEFAULT_MODEL_PREFS.activeOcrPackId;
  }

  getActiveMathPackId() {
    return MODEL_PACKS[this.modelPrefs.activeMathPackId]?.category === 'math'
      ? this.modelPrefs.activeMathPackId
      : DEFAULT_MODEL_PREFS.activeMathPackId;
  }

  getTierOverride() {
    return this.modelPrefs.tierOverride || 'auto';
  }

  async setActivePack(category, packId) {
    if (MODEL_PACKS[packId]?.category !== category) return this.modelPrefs;
    const patch = category === 'math'
      ? { activeMathPackId: packId }
      : { activeOcrPackId: packId };
    this.modelPrefs = await saveModelPrefs({ ...this.modelPrefs, ...patch });
    return this.modelPrefs;
  }

  async setTierOverride(tierOverride) {
    this.modelPrefs = await saveModelPrefs({ ...this.modelPrefs, tierOverride: tierOverride || 'auto' });
    return this.modelPrefs;
  }

  getHardwareProfile() {
    return detectHardwareProfile({
      lowEndMode: Boolean(this.getLowEndMode()),
      tierOverride: this.modelPrefs.tierOverride || 'auto',
    });
  }

  async getModelsStatus() {
    return await getAllPacksStatus();
  }

  async isPackReady(packId) {
    const [rt, pack] = await Promise.all([getPackStatus('ort-runtime'), getPackStatus(packId)]);
    return rt.installed && pack.installed;
  }

  /**
   * Resolves the active ready pack for `'ocr'` or `'math'`.
   * If the user's selected pack is not installed yet, gracefully checks if any other pack
   * in that category is already installed so switching never leaves them stranded.
   */
  async resolveReadyPack(category) {
    await this.ready();
    const preferred = category === 'math' ? this.getActiveMathPackId() : this.getActiveOcrPackId();
    if (await this.isPackReady(preferred)) return preferred;
    for (const pack of Object.values(MODEL_PACKS)) {
      if (pack.category === category && pack.id !== preferred) {
        if (await this.isPackReady(pack.id)) {
          await this.setActivePack(category, pack.id);
          return pack.id;
        }
      }
    }
    return null;
  }

  async downloadPack(packId, opts) {
    const status = await downloadModelPack(packId, opts);
    const pack = MODEL_PACKS[packId];
    if (status?.installed && pack && (pack.category === 'ocr' || pack.category === 'math')) {
      await this.setActivePack(pack.category, packId);
    }
    return status;
  }

  async deletePack(packId) {
    await this.disposeWorker();
    return await deletePackCache(packId);
  }

  async clearAllCaches() {
    await this.disposeWorker();
    return await clearAllModelCaches();
  }

  async importOfflineFiles(files, opts = {}) {
    return await importOfflineModelFiles(files, opts);
  }

  async testBridge(cfg = this.bridgeConfig) {
    return await testLocalBridgeConnection(cfg);
  }

  /**
   * Fast diagnostic check detecting whether Chrome has a stale pre-v0.2.0 manifest CSP in memory
   * (e.g., user updated files on disk without clicking Reload ↻ in chrome://extensions).
   */
  async diagnoseWasmStatus() {
    let manifestCsp = '';
    try {
      const mf = typeof chrome !== 'undefined' ? chrome.runtime?.getManifest?.() : null;
      manifestCsp = mf?.content_security_policy?.extension_pages || '';
    } catch {}

    const manifestHasWasmEval = /wasm-unsafe-eval/i.test(manifestCsp);
    const pageProbe = await probeWasmSupport();

    if (pageProbe.ok) {
      return {
        ok: true,
        status: 'ready',
        simdOk: pageProbe.simdOk,
        canReload: Boolean(typeof chrome !== 'undefined' && chrome.runtime?.reload),
      };
    }

    if (pageProbe.reason === 'csp' || !manifestHasWasmEval) {
      return {
        ok: false,
        status: 'stale-csp',
        error: pageProbe.error,
        manifestHasWasmEval,
        canReload: Boolean(typeof chrome !== 'undefined' && chrome.runtime?.reload),
      };
    }

    return {
      ok: false,
      status: 'error',
      error: pageProbe.error,
      canReload: Boolean(typeof chrome !== 'undefined' && chrome.runtime?.reload),
    };
  }

  reloadExtensionNow() {
    if (typeof chrome !== 'undefined' && typeof chrome.runtime?.reload === 'function') {
      chrome.runtime.reload();
      return true;
    }
    return false;
  }

  // ==================== SERIALIZED QUEUE & WORKER / SANDBOX EXECUTION ====================

  _enqueue(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.then(() => {}, () => {});
    return run;
  }

  _killWorker(reason = null) {
    if (this.worker) {
      try { this.worker.terminate(); } catch {}
      this.worker = null;
    }
    if (reason && this.pending.size) {
      for (const entry of this.pending.values()) entry.reject(reason);
    }
    this.pending.clear();
  }

  _killSandbox(reason = null) {
    if (this._sandboxListener) {
      window.removeEventListener('message', this._sandboxListener);
      this._sandboxListener = null;
    }
    if (this._sandboxFrame) {
      try { this._sandboxFrame.remove(); } catch {}
      this._sandboxFrame = null;
    }
    this._sandboxReady = null;
    this._sandboxHasOrt = false;
    this._sandboxLoadedOcr = null;
    this._sandboxLoadedMath = null;
    if (reason && this._sandboxPending.size) {
      for (const entry of this._sandboxPending.values()) entry.reject(reason);
    }
    this._sandboxPending.clear();
  }

  _ensureWorker() {
    if (this.worker) return this.worker;
    const workerUrl = typeof chrome !== 'undefined' && chrome.runtime?.getURL
      ? chrome.runtime.getURL('ocr.worker.js')
      : new URL('./ocr.worker.js', import.meta.url).href;
    this.worker = new Worker(workerUrl, { type: 'module' });
    this.worker.onmessage = (ev) => {
      const { id, ok, result, error, code, progress } = ev.data || {};
      const entry = this.pending.get(id);
      if (!entry) return;
      if (progress) {
        if (entry.onProgress) entry.onProgress(progress);
        return;
      }
      this.pending.delete(id);
      if (ok) {
        entry.resolve(result);
      } else {
        const err = new Error(error || 'OCR worker error');
        if (code) err.code = code;
        // Recycle worker immediately if WASM/ORT init failed so ORT's internal poisoned latch never sticks!
        if (code === 'WASM_CSP' || code === 'WASM_INIT' || /initializeWebAssembly|no available backend|Aborted|CompileError/i.test(err.message)) {
          this._killWorker();
        }
        entry.reject(err);
      }
    };
    this.worker.onerror = (err) => {
      const msg = err?.message || 'OCR Worker crashed';
      this._killWorker(new Error(msg));
    };
    return this.worker;
  }

  _callWorkerRaw(type, payload, transfer = [], onProgress = null, signal = null) {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    const worker = this._ensureWorker();
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        this._killWorker();
        reject(new DOMException('Aborted', 'AbortError'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const wrapResolve = (v) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(v);
      };
      const wrapReject = (e) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(e);
      };
      this.pending.set(id, { resolve: wrapResolve, reject: wrapReject, onProgress });
      worker.postMessage({ id, type, payload }, transfer);
    });
  }

  async _ensureSandbox() {
    if (this._sandboxFrame && this._sandboxReady) {
      await this._sandboxReady;
      return this._sandboxFrame;
    }
    if (typeof document === 'undefined') {
      throw new Error('Sandbox iframe unavailable outside browser DOM');
    }
    const sandboxUrl = typeof chrome !== 'undefined' && chrome.runtime?.getURL
      ? chrome.runtime.getURL('ocr-sandbox.html')
      : '/ocr-sandbox.html';

    const iframe = document.createElement('iframe');
    iframe.src = sandboxUrl;
    iframe.style.display = 'none';
    iframe.setAttribute('aria-hidden', 'true');

    this._sandboxReady = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Sandboxed AI iframe timed out'));
      }, 6000);

      this._sandboxListener = (ev) => {
        if (ev.source !== iframe.contentWindow) return;
        const msg = ev.data;
        if (!msg || !msg.__alaspdfSandbox) return;
        if (msg.ready) {
          clearTimeout(timeout);
          resolve();
          return;
        }
        const entry = this._sandboxPending.get(msg.id);
        if (!entry) return;
        if (msg.progress) {
          if (entry.onProgress) entry.onProgress(msg.progress);
          return;
        }
        this._sandboxPending.delete(msg.id);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          const err = new Error(msg.error || 'Sandbox OCR error');
          if (msg.code) err.code = msg.code;
          if (msg.code === 'WASM_CSP' || msg.code === 'WASM_INIT' || /initializeWebAssembly|no available backend/i.test(err.message)) {
            this._killSandbox();
          }
          entry.reject(err);
        }
      };

      window.addEventListener('message', this._sandboxListener);
      document.body.appendChild(iframe);
      this._sandboxFrame = iframe;
    });

    await this._sandboxReady;
    return this._sandboxFrame;
  }

  async _callSandboxRaw(type, payload, transfer = [], onProgress = null, signal = null) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const iframe = await this._ensureSandbox();
    const id = this._nextId++;
    return await new Promise((resolve, reject) => {
      const onAbort = () => {
        this._sandboxPending.delete(id);
        this._killSandbox();
        reject(new DOMException('Aborted', 'AbortError'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const wrapResolve = (v) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(v);
      };
      const wrapReject = (e) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(e);
      };
      this._sandboxPending.set(id, { resolve: wrapResolve, reject: wrapReject, onProgress });
      iframe.contentWindow.postMessage({ __alaspdfSandboxReq: true, id, type, payload }, '*', transfer);
    });
  }

  async _ensureRunnerSelected() {
    if (this._runnerMode === 'worker' && this.worker) return 'worker';
    if (this._runnerMode === 'sandbox' && this._sandboxFrame) return 'sandbox';

    // Tier 1: Test Dedicated Module Worker (<0.5ms)
    try {
      await this._callWorkerRaw('SELF_TEST', {});
      this._runnerMode = 'worker';
      return 'worker';
    } catch (workerErr) {
      this._killWorker();
      const cspBlocked = workerErr?.code === 'WASM_CSP' || isWasmCspError(workerErr);
      if (!cspBlocked) {
        // Worker failed to spawn or crashed -> still try Tier 2 sandbox before giving up
      }
    }

    // Tier 2: Test Out-of-Process Sandboxed Iframe (`ocr-sandbox.html`, separate OOPIF process)
    try {
      await this._callSandboxRaw('SELF_TEST', {});
      this._runnerMode = 'sandbox';
      return 'sandbox';
    } catch (sandboxErr) {
      this._killSandbox();
      const diag = await this.diagnoseWasmStatus();
      if (diag.status === 'stale-csp' || isWasmCspError(sandboxErr)) {
        throw new WasmCspReloadError();
      }
      throw sandboxErr;
    }
  }

  async _buildSandboxTransferPayload(kind, packId, basePayload) {
    const pack = MODEL_PACKS[packId];
    const transfer = [basePayload.rgbaBuffer];
    const extra = {
      ...basePayload,
      packId,
      engineConfig: pack?.engineConfig || {},
      files: {},
    };

    if (!this._sandboxHasOrt) {
      const wasmBuf = await readCachedModelArrayBuffer('ort-runtime', 'ort_wasm');
      if (!wasmBuf) throw new Error('WASM runtime not downloaded yet.');
      extra.wasmBuffer = wasmBuf;
      transfer.push(wasmBuf);
      this._sandboxHasOrt = true;
    }

    if (kind === 'ocr' && this._sandboxLoadedOcr !== packId) {
      const det = await readCachedModelArrayBuffer(packId, 'det');
      const recFa = await readCachedModelArrayBuffer(packId, 'rec_fa');
      const dictFa = await readCachedModelText(packId, 'dict_fa');
      const recEn = await readCachedModelArrayBuffer(packId, 'rec_en');
      const dictEn = await readCachedModelText(packId, 'dict_en');
      if (!det || !recFa || !dictFa) throw new Error(`OCR pack "${packId}" is not downloaded yet.`);
      extra.files = { det, rec_fa: recFa, dict_fa: dictFa };
      transfer.push(det, recFa);
      if (recEn && dictEn) {
        extra.files.rec_en = recEn;
        extra.files.dict_en = dictEn;
        transfer.push(recEn);
      }
      this._sandboxLoadedOcr = packId;
    }

    if (kind === 'math' && this._sandboxLoadedMath !== packId) {
      const encoder = await readCachedModelArrayBuffer(packId, 'encoder');
      const decoder = await readCachedModelArrayBuffer(packId, 'decoder');
      const tokenizer = await readCachedModelText(packId, 'tokenizer');
      if (!encoder || !decoder || !tokenizer) throw new Error(`Math pack "${packId}" is not downloaded yet.`);
      extra.files = { encoder, decoder, tokenizer };
      transfer.push(encoder, decoder);
      this._sandboxLoadedMath = packId;
    }

    return { payload: extra, transfer };
  }

  /**
   * Runs OCR on a page/crop ImageData using Local Bridge (if enabled)
   * or the active hardware-tiered PP-OCR Mobile/Server ONNX pack.
   */
  async recognizePageImage(imageData, {
    lang = 'fa+en',
    singleLine = false,
    useBridge = false,
    base64Png = null,
    packId = null,
    onProgress,
    signal,
  } = {}) {
    await this.ready();
    if ((useBridge || this.bridgeConfig.enabled) && base64Png) {
      const blocks = await recognizePageViaLocalBridge(base64Png, {
        lang,
        config: this.bridgeConfig,
        signal,
      });
      return { blocks, engine: 'local-bridge' };
    }

    const activePack = packId || (await this.resolveReadyPack('ocr')) || this.getActiveOcrPackId();
    const packMeta = MODEL_PACKS[activePack];
    const hw = this.getHardwareProfile();
    const maxSide = Math.min(hw.detMaxSide || 960, packMeta?.engineConfig?.detMaxSide || 960);

    return await this._enqueue(async () => {
      const runner = await this._ensureRunnerSelected();
      const copy = new Uint8ClampedArray(imageData.data);
      const basePayload = {
        rgbaBuffer: copy.buffer,
        width: imageData.width,
        height: imageData.height,
        lang,
        singleLine,
        maxSide,
        packId: activePack,
        idleDisposeMs: hw.idleDisposeMs,
        enableCpuMemArena: hw.enableCpuMemArena,
        mutualEviction: hw.mutualEviction,
      };

      let res;
      if (runner === 'sandbox') {
        const { payload, transfer } = await this._buildSandboxTransferPayload('ocr', activePack, basePayload);
        res = await this._callSandboxRaw('OCR_PAGE', payload, transfer, onProgress, signal);
      } else {
        res = await this._callWorkerRaw('OCR_PAGE', basePayload, [copy.buffer], onProgress, signal);
      }
      return { blocks: res.blocks || [], engine: activePack };
    });
  }

  /**
   * Runs Handwritten / Printed Math-to-LaTeX recognition via the active hardware-tiered Math ONNX pack
   * (FormulaNet / Pix2Text MFR 1.5 FP16 / FP32 / Texify INT8) or optional Local Bridge.
   */
  async recognizeMathImage(imageData, {
    useBridge = false,
    base64Png = null,
    packId = null,
    onProgress,
    signal,
  } = {}) {
    await this.ready();
    if ((useBridge || this.bridgeConfig.enabled) && base64Png) {
      const res = await recognizeMathViaLocalBridge(base64Png, this.bridgeConfig, signal);
      return { ...res, engine: 'local-bridge' };
    }

    const activePack = packId || (await this.resolveReadyPack('math')) || this.getActiveMathPackId();
    const hw = this.getHardwareProfile();

    return await this._enqueue(async () => {
      const runner = await this._ensureRunnerSelected();
      const copy = new Uint8ClampedArray(imageData.data);
      const basePayload = {
        rgbaBuffer: copy.buffer,
        width: imageData.width,
        height: imageData.height,
        maxTokens: hw.maxMathTokens,
        packId: activePack,
        idleDisposeMs: hw.idleDisposeMs,
        enableCpuMemArena: hw.enableCpuMemArena,
        mutualEviction: hw.mutualEviction,
      };

      let res;
      if (runner === 'sandbox') {
        const { payload, transfer } = await this._buildSandboxTransferPayload('math', activePack, basePayload);
        res = await this._callSandboxRaw('RECOGNIZE_MATH', payload, transfer, onProgress, signal);
      } else {
        res = await this._callWorkerRaw('RECOGNIZE_MATH', basePayload, [copy.buffer], onProgress, signal);
      }
      return { ...res, engine: activePack };
    });
  }

  async disposeWorker() {
    if (this.worker) {
      try { await this._callWorkerRaw('DISPOSE', {}); } catch {}
      this._killWorker();
    }
    if (this._sandboxFrame) {
      try { await this._callSandboxRaw('DISPOSE', {}); } catch {}
      this._killSandbox();
    }
    this._runnerMode = null;
  }
}
