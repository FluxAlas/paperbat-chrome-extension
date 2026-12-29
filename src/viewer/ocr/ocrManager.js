// Main-Thread OCR & Math Job Coordinator for AlasPDF.
// Strict single-concurrency Web Worker queue, automatic hardware profile clamping,
// on-demand model check, and seamless Local AI Bridge (Ollama / llama.cpp) fallback.

import { detectHardwareProfile } from './hardwareProfile.js';
import { getPackStatus, getAllPacksStatus, downloadModelPack, deletePackCache, importOfflineModelFiles } from './modelStore.js';
import { DEFAULT_BRIDGE_CONFIG, recognizeMathViaLocalBridge, recognizePageViaLocalBridge, testLocalBridgeConnection } from './engines/localBridgeEngine.js';

const BRIDGE_STORAGE_KEY = 'alaspdf_local_bridge_cfg';

export class OcrManager {
  constructor({ getLowEndMode } = {}) {
    this.getLowEndMode = getLowEndMode || (() => false);
    this.worker = null;
    this.pending = new Map();
    this._nextId = 1;
    this.bridgeConfig = { ...DEFAULT_BRIDGE_CONFIG };
    this._loadBridgeConfig();
  }

  async _loadBridgeConfig() {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        const res = await chrome.storage.local.get({ [BRIDGE_STORAGE_KEY]: null });
        if (res[BRIDGE_STORAGE_KEY] && typeof res[BRIDGE_STORAGE_KEY] === 'object') {
          this.bridgeConfig = { ...DEFAULT_BRIDGE_CONFIG, ...res[BRIDGE_STORAGE_KEY] };
        }
      }
    } catch {}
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

  getHardwareProfile() {
    return detectHardwareProfile({ lowEndMode: Boolean(this.getLowEndMode()) });
  }

  async getModelsStatus() {
    return await getAllPacksStatus();
  }

  async isPackReady(packId) {
    const [rt, pack] = await Promise.all([getPackStatus('ort-runtime'), getPackStatus(packId)]);
    return rt.installed && pack.installed;
  }

  async downloadPack(packId, opts) {
    return await downloadModelPack(packId, opts);
  }

  async deletePack(packId) {
    await this.disposeWorker();
    return await deletePackCache(packId);
  }

  async importOfflineFiles(files) {
    return await importOfflineModelFiles(files);
  }

  async testBridge(cfg = this.bridgeConfig) {
    return await testLocalBridgeConnection(cfg);
  }

  _ensureWorker() {
    if (this.worker) return this.worker;
    const workerUrl = typeof chrome !== 'undefined' && chrome.runtime?.getURL
      ? chrome.runtime.getURL('ocr.worker.js')
      : new URL('./ocr.worker.js', import.meta.url).href;
    this.worker = new Worker(workerUrl, { type: 'module' });
    this.worker.onmessage = (ev) => {
      const { id, ok, result, error, progress } = ev.data || {};
      const entry = this.pending.get(id);
      if (!entry) return;
      if (progress) {
        if (entry.onProgress) entry.onProgress(progress);
        return;
      }
      this.pending.delete(id);
      if (ok) entry.resolve(result);
      else entry.reject(new Error(error || 'OCR worker error'));
    };
    this.worker.onerror = (err) => {
      const msg = err?.message || 'OCR Worker crashed';
      for (const entry of this.pending.values()) entry.reject(new Error(msg));
      this.pending.clear();
      this.worker = null;
    };
    return this.worker;
  }

  _callWorker(type, payload, transfer = [], onProgress = null) {
    const worker = this._ensureWorker();
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress });
      worker.postMessage({ id, type, payload }, transfer);
    });
  }

  _getOrtMjsUrl() {
    if (typeof chrome !== 'undefined' && chrome.runtime?.getURL) {
      return chrome.runtime.getURL('ort/ort-wasm-simd-threaded.mjs');
    }
    return '/ort/ort-wasm-simd-threaded.mjs';
  }

  /**
   * Runs OCR on a page/crop ImageData (or canvas) using Local Bridge (if enabled & requested)
   * or the on-demand local PP-OCR Mobile ONNX Web Worker.
   */
  async recognizePageImage(imageData, { lang = 'fa+en', singleLine = false, useBridge = false, base64Png = null, onProgress, signal } = {}) {
    if ((useBridge || this.bridgeConfig.enabled) && base64Png) {
      const blocks = await recognizePageViaLocalBridge(base64Png, {
        lang,
        config: this.bridgeConfig,
        signal,
      });
      return { blocks, engine: 'local-bridge' };
    }

    const hw = this.getHardwareProfile();
    const copy = new Uint8ClampedArray(imageData.data);
    const maxSide = hw.isLowEnd ? 768 : 960;
    const res = await this._callWorker(
      'OCR_PAGE',
      {
        rgbaBuffer: copy.buffer,
        width: imageData.width,
        height: imageData.height,
        lang,
        singleLine,
        maxSide,
        idleDisposeMs: hw.idleDisposeMs,
        ortMjsUrl: this._getOrtMjsUrl(),
      },
      [copy.buffer],
      onProgress
    );
    return { blocks: res.blocks || [], engine: 'ppocr' };
  }

  /**
   * Runs Handwritten / Printed Math-to-LaTeX recognition via Texo ONNX (or Local Bridge if enabled).
   */
  async recognizeMathImage(imageData, { useBridge = false, base64Png = null, onProgress, signal } = {}) {
    if ((useBridge || this.bridgeConfig.enabled) && base64Png) {
      const res = await recognizeMathViaLocalBridge(base64Png, this.bridgeConfig, signal);
      return { ...res, engine: 'local-bridge' };
    }

    const hw = this.getHardwareProfile();
    const copy = new Uint8ClampedArray(imageData.data);
    const res = await this._callWorker(
      'RECOGNIZE_MATH',
      {
        rgbaBuffer: copy.buffer,
        width: imageData.width,
        height: imageData.height,
        maxTokens: hw.maxMathTokens,
        idleDisposeMs: hw.idleDisposeMs,
        ortMjsUrl: this._getOrtMjsUrl(),
      },
      [copy.buffer],
      onProgress
    );
    return { ...res, engine: 'texo' };
  }

  async disposeWorker() {
    if (!this.worker) return;
    try {
      await this._callWorker('DISPOSE', {});
    } catch {}
    try {
      this.worker.terminate();
    } catch {}
    this.worker = null;
    this.pending.clear();
  }
}
