// Non-blocking Local OCR & Math-to-LaTeX Web Worker for AlasPDF.
// Loads cached ONNX models + on-demand WASM binary from Cache API (`alaspdf-ocr-models-v1`)
// and runs single-threaded CPU WASM (`onnxruntime-web/wasm`) so the viewer UI stays 60fps.

import * as ort from 'onnxruntime-web/wasm';
import { readCachedModelFile, readCachedModelText } from './modelStore.js';
import { PpocrEngine } from './engines/ppocrEngine.js';
import { TexoMathEngine } from './engines/texoEngine.js';
import { createOcrBlock } from './ocrSchema.js';

let ortInitialized = false;
let ppocr = null;
let texo = null;
let idleTimer = null;
let idleDisposeMs = 60000;

function resetIdleTimer() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    if (ppocr) { await ppocr.dispose(); ppocr = null; }
    if (texo) { await texo.dispose(); texo = null; }
  }, idleDisposeMs);
}

async function ensureOrtInitialized(ortMjsUrl) {
  if (ortInitialized) return;
  const wasmBytes = await readCachedModelFile('ort-runtime', 'ort_wasm');
  if (!wasmBytes || wasmBytes.byteLength < 100000) {
    throw new Error('WASM runtime not downloaded yet. Open OCR Settings to download it on demand.');
  }
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.simd = true;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = { mjs: ortMjsUrl };
  ort.env.wasm.wasmBinary = wasmBytes;
  ortInitialized = true;
}

async function ensurePpocrLoaded(ortMjsUrl) {
  await ensureOrtInitialized(ortMjsUrl);
  if (ppocr) return ppocr;
  const [detBytes, recFaBytes, dictFaText, recEnBytes, dictEnText] = await Promise.all([
    readCachedModelFile('ppocr-fa-en', 'det'),
    readCachedModelFile('ppocr-fa-en', 'rec_fa'),
    readCachedModelText('ppocr-fa-en', 'dict_fa'),
    readCachedModelFile('ppocr-fa-en', 'rec_en'),
    readCachedModelText('ppocr-fa-en', 'dict_en'),
  ]);
  if (!detBytes || !recFaBytes || !dictFaText) {
    throw new Error('Persian/English OCR model pack is not downloaded yet.');
  }
  const engine = new PpocrEngine(ort);
  await engine.load({ detBytes, recFaBytes, dictFaText, recEnBytes, dictEnText });
  ppocr = engine;
  return ppocr;
}

async function ensureTexoLoaded(ortMjsUrl) {
  await ensureOrtInitialized(ortMjsUrl);
  if (texo) return texo;
  const [encoderBytes, decoderBytes, tokenizerText] = await Promise.all([
    readCachedModelFile('texo-math', 'encoder'),
    readCachedModelFile('texo-math', 'decoder'),
    readCachedModelText('texo-math', 'tokenizer'),
  ]);
  if (!encoderBytes || !decoderBytes || !tokenizerText) {
    throw new Error('Handwritten Math-to-LaTeX model pack is not downloaded yet.');
  }
  const engine = new TexoMathEngine(ort);
  await engine.load({ encoderBytes, decoderBytes, tokenizerText });
  texo = engine;
  return texo;
}

self.onmessage = async (event) => {
  const { id, type, payload } = event.data || {};
  try {
    if (payload?.idleDisposeMs) idleDisposeMs = payload.idleDisposeMs;

    if (type === 'DISPOSE') {
      clearTimeout(idleTimer);
      if (ppocr) { await ppocr.dispose(); ppocr = null; }
      if (texo) { await texo.dispose(); texo = null; }
      self.postMessage({ id, ok: true });
      return;
    }

    if (type === 'OCR_PAGE') {
      const { rgbaBuffer, width, height, lang = 'fa+en', maxSide = 960, ortMjsUrl, singleLine = false } = payload;
      const rgba = new Uint8ClampedArray(rgbaBuffer);
      const engine = await ensurePpocrLoaded(ortMjsUrl);
      let blocks;
      if (singleLine) {
        const rec = await engine.recognizeCrop(rgba, width, height, { lang });
        blocks = rec.text
          ? [createOcrBlock({ type: 'text', bbox: { x: 0, y: 0, w: 1, h: 1 }, text: rec.text, confidence: rec.confidence, engine: 'ppocr' })]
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
      resetIdleTimer();
      self.postMessage({ id, ok: true, result: { blocks } });
      return;
    }

    if (type === 'RECOGNIZE_MATH') {
      const { rgbaBuffer, width, height, maxTokens = 200, ortMjsUrl } = payload;
      const rgba = new Uint8ClampedArray(rgbaBuffer);
      const engine = await ensureTexoLoaded(ortMjsUrl);
      const res = await engine.recognizeFormula(rgba, width, height, {
        maxTokens,
        onToken: (partialLatex, step) => {
          self.postMessage({ id, progress: { partialLatex, step } });
        },
      });
      resetIdleTimer();
      self.postMessage({ id, ok: true, result: res });
      return;
    }

    throw new Error(`Unknown OCR worker task: ${type}`);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};
