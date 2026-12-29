// Non-blocking Local OCR & Math-to-LaTeX Web Worker for AlasPDF (Tier 1 Primary Runner).
// Loads verified cached ONNX models + exact-SHA256 WASM binary from Cache API (`alaspdf-ocr-models-v1`)
// and executes single-threaded CPU WASM (`onnxruntime-web/wasm`) using the in-bundle Emscripten factory
// (zero dynamic import(), zero blob: URLs, zero main-thread stalls).

import * as ort from 'onnxruntime-web/wasm';
import { MODEL_PACKS, readCachedModelArrayBuffer, readCachedModelFile, readCachedModelText } from './modelStore.js';
import { PpocrEngine } from './engines/ppocrEngine.js';
import { TexoMathEngine } from './engines/texoEngine.js';
import { createOcrBlock } from './ocrSchema.js';
import { probeWasmSupport, configureOrtWasm } from './wasmRuntime.js';

let ortInitialized = false;
let ortInitPromise = null;
let ppocr = null;
let loadedOcrPackId = null;
let mathEngine = null;
let loadedMathPackId = null;
let activeJobs = 0;
let idleTimer = null;
let idleDisposeMs = 60000;

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleDispose() {
  clearIdleTimer();
  if (activeJobs > 0) return;
  idleTimer = setTimeout(async () => {
    if (activeJobs > 0) return;
    await disposeAllEngines();
  }, idleDisposeMs);
}

async function disposeOcrEngine() {
  if (ppocr) {
    await ppocr.dispose();
    ppocr = null;
    loadedOcrPackId = null;
  }
}

async function disposeMathEngine() {
  if (mathEngine) {
    await mathEngine.dispose();
    mathEngine = null;
    loadedMathPackId = null;
  }
}

async function disposeAllEngines() {
  clearIdleTimer();
  await disposeOcrEngine();
  await disposeMathEngine();
}

async function ensureOrtInitialized() {
  if (ortInitialized) return;
  if (ortInitPromise) return await ortInitPromise;
  ortInitPromise = (async () => {
    const probe = await probeWasmSupport();
    if (!probe.ok) {
      const err = new Error(probe.error || 'WebAssembly blocked by CSP');
      err.code = probe.reason === 'csp' ? 'WASM_CSP' : 'WASM_INIT';
      throw err;
    }
    const wasmBuf = await readCachedModelArrayBuffer('ort-runtime', 'ort_wasm');
    if (!wasmBuf) {
      throw new Error('WASM runtime not downloaded yet. Open OCR Settings -> Models to download it.');
    }
    configureOrtWasm(ort, wasmBuf, { simdOk: probe.simdOk });
    ortInitialized = true;
  })();
  try {
    await ortInitPromise;
  } finally {
    ortInitPromise = null;
  }
}

async function ensurePpocrLoaded(packId, { enableCpuMemArena = true, mutualEviction = false } = {}) {
  await ensureOrtInitialized();
  const targetId = MODEL_PACKS[packId]?.category === 'ocr' ? packId : 'ppocr-fa-en';
  if (mutualEviction) {
    await disposeMathEngine();
  }
  if (ppocr && loadedOcrPackId === targetId) return ppocr;
  await disposeOcrEngine();

  const pack = MODEL_PACKS[targetId];
  const cfg = pack?.engineConfig || {};
  const engine = new PpocrEngine(ort);

  // Sequential load keeps peak JS+WASM memory low on 2-4 GB RAM laptops
  let detBytes = await readCachedModelFile(targetId, 'det');
  if (!detBytes) throw new Error(`OCR pack "${targetId}" is not downloaded yet.`);
  await engine.load({ detBytes, enableCpuMemArena });
  detBytes = null;
  // Release ~14.8 MB raw JS WASM buffer once Emscripten has instantiated the WASM module
  ort.env.wasm.wasmBinary = undefined;

  let recFaBytes = await readCachedModelFile(targetId, 'rec_fa');
  const dictFaText = await readCachedModelText(targetId, 'dict_fa');
  if (!recFaBytes || !dictFaText) throw new Error(`OCR pack "${targetId}" is incomplete.`);
  await engine.load({ recFaBytes, dictFaText, recFaHeight: cfg.recFaHeight || null, enableCpuMemArena });
  recFaBytes = null;

  let recEnBytes = await readCachedModelFile(targetId, 'rec_en');
  const dictEnText = await readCachedModelText(targetId, 'dict_en');
  if (recEnBytes && dictEnText) {
    await engine.load({ recEnBytes, dictEnText, recEnHeight: cfg.recEnHeight || null, enableCpuMemArena });
    recEnBytes = null;
  }

  ppocr = engine;
  loadedOcrPackId = targetId;
  return ppocr;
}

async function ensureMathLoaded(packId, { enableCpuMemArena = true, mutualEviction = false } = {}) {
  await ensureOrtInitialized();
  const targetId = MODEL_PACKS[packId]?.category === 'math' ? packId : 'texo-math';
  if (mutualEviction) {
    await disposeOcrEngine();
  }
  if (mathEngine && loadedMathPackId === targetId) return mathEngine;
  await disposeMathEngine();

  const pack = MODEL_PACKS[targetId];
  const engineConfig = pack?.engineConfig || {};
  const engine = new TexoMathEngine(ort);

  // Sequential session load shaves ~40-80 MB off peak memory on low-end devices
  let encoderBytes = await readCachedModelFile(targetId, 'encoder');
  if (!encoderBytes) throw new Error(`Math model pack "${targetId}" is not downloaded yet.`);
  await engine.load({ encoderBytes, engineConfig, enableCpuMemArena });
  encoderBytes = null;
  // Release ~14.8 MB raw JS WASM buffer once Emscripten has instantiated the WASM module
  ort.env.wasm.wasmBinary = undefined;

  let decoderBytes = await readCachedModelFile(targetId, 'decoder');
  const tokenizerText = await readCachedModelText(targetId, 'tokenizer');
  if (!decoderBytes || !tokenizerText) throw new Error(`Math model pack "${targetId}" is incomplete.`);
  await engine.load({ decoderBytes, tokenizerText, engineConfig, enableCpuMemArena });
  decoderBytes = null;

  mathEngine = engine;
  loadedMathPackId = targetId;
  return mathEngine;
}

self.onmessage = async (event) => {
  const { id, type, payload } = event.data || {};
  if (type === 'SELF_TEST') {
    const probe = await probeWasmSupport();
    self.postMessage({ id, ok: probe.ok, result: probe, error: probe.error, code: probe.reason === 'csp' ? 'WASM_CSP' : undefined });
    return;
  }

  activeJobs++;
  clearIdleTimer();
  try {
    if (payload?.idleDisposeMs) idleDisposeMs = payload.idleDisposeMs;

    if (type === 'DISPOSE') {
      await disposeAllEngines();
      self.postMessage({ id, ok: true });
      return;
    }

    if (type === 'OCR_PAGE') {
      const {
        rgbaBuffer,
        width,
        height,
        lang = 'fa+en',
        maxSide = 960,
        singleLine = false,
        packId = 'ppocr-fa-en',
        enableCpuMemArena = true,
        mutualEviction = false,
      } = payload;
      const rgba = new Uint8ClampedArray(rgbaBuffer);
      const engine = await ensurePpocrLoaded(packId, { enableCpuMemArena, mutualEviction });
      let blocks;
      if (singleLine) {
        const rec = await engine.recognizeCrop(rgba, width, height, { lang });
        blocks = rec.text
          ? [createOcrBlock({ type: 'text', bbox: { x: 0, y: 0, w: 1, h: 1 }, text: rec.text, confidence: rec.confidence, engine: packId })]
          : [];
      } else {
        blocks = await engine.recognizePage(rgba, width, height, {
          lang,
          maxSide,
          onBoxProgress: (done, total) => {
            self.postMessage({ id, progress: { done, total } });
          },
        });
      }
      self.postMessage({ id, ok: true, result: { blocks, packId } });
      return;
    }

    if (type === 'RECOGNIZE_MATH') {
      const {
        rgbaBuffer,
        width,
        height,
        maxTokens = 200,
        packId = 'texo-math',
        enableCpuMemArena = true,
        mutualEviction = false,
      } = payload;
      const rgba = new Uint8ClampedArray(rgbaBuffer);
      const engine = await ensureMathLoaded(packId, { enableCpuMemArena, mutualEviction });
      const res = await engine.recognizeFormula(rgba, width, height, {
        maxTokens,
        onToken: (partialLatex, step) => {
          self.postMessage({ id, progress: { partialLatex, step } });
        },
      });
      self.postMessage({ id, ok: true, result: { ...res, packId } });
      return;
    }

    throw new Error(`Unknown OCR worker task: ${type}`);
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err?.message || String(err),
      code: err?.code || undefined,
    });
  } finally {
    activeJobs = Math.max(0, activeJobs - 1);
    scheduleIdleDispose();
  }
};
