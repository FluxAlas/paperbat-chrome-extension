// Tier-2 Out-of-Process Sandboxed Iframe Fallback (`ocr-sandbox.html`).
// Only loaded lazily if Chrome's Dedicated Worker fails the 8-byte WASM CSP probe.
// Because a sandboxed page without `allow-same-origin` runs in an isolated OOPIF process,
// `viewer.html` stays 100% responsive even when running CPU WASM here, and receives
// cached `.wasm`/`.onnx` ArrayBuffers via zero-copy `postMessage` transferables.

import * as ort from 'onnxruntime-web/wasm';
import { PpocrEngine } from './engines/ppocrEngine.js';
import { TexoMathEngine } from './engines/texoEngine.js';
import { createOcrBlock } from './ocrSchema.js';
import { probeWasmSupport, configureOrtWasm } from './wasmRuntime.js';

let ortInitialized = false;
let ppocr = null;
let loadedOcrPackId = null;
let mathEngine = null;
let loadedMathPackId = null;

const yieldSlice = () => new Promise((r) => setTimeout(r, 0));

function reply(msg) {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ __alaspdfSandbox: true, ...msg }, '*');
  }
}

async function ensureOrt(wasmBuffer) {
  if (ortInitialized) return;
  const probe = await probeWasmSupport();
  if (!probe.ok) {
    const err = new Error(probe.error || 'WebAssembly blocked in sandbox');
    err.code = probe.reason === 'csp' ? 'WASM_CSP' : 'WASM_INIT';
    throw err;
  }
  configureOrtWasm(ort, wasmBuffer, { simdOk: probe.simdOk });
  ortInitialized = true;
}

window.addEventListener('message', async (ev) => {
  const data = ev.data;
  if (!data || !data.__alaspdfSandboxReq) return;
  const { id, type, payload } = data;

  try {
    if (type === 'SELF_TEST') {
      const probe = await probeWasmSupport();
      reply({ id, ok: probe.ok, result: probe, error: probe.error, code: probe.reason === 'csp' ? 'WASM_CSP' : undefined });
      return;
    }

    if (type === 'DISPOSE') {
      if (ppocr) { await ppocr.dispose(); ppocr = null; loadedOcrPackId = null; }
      if (mathEngine) { await mathEngine.dispose(); mathEngine = null; loadedMathPackId = null; }
      reply({ id, ok: true });
      return;
    }

    if (type === 'OCR_PAGE') {
      const {
        rgbaBuffer, width, height, lang = 'fa+en', maxSide = 960, singleLine = false,
        packId = 'ppocr-fa-en', engineConfig = {}, enableCpuMemArena = true, mutualEviction = false,
        wasmBuffer, files = {},
      } = payload;

      await ensureOrt(wasmBuffer);
      if (mutualEviction && mathEngine) {
        await mathEngine.dispose();
        mathEngine = null;
        loadedMathPackId = null;
      }
      if (!ppocr || loadedOcrPackId !== packId) {
        if (ppocr) { await ppocr.dispose(); ppocr = null; }
        const engine = new PpocrEngine(ort);
        if (files.det) await engine.load({ detBytes: new Uint8Array(files.det), enableCpuMemArena });
        ort.env.wasm.wasmBinary = undefined;
        if (files.rec_fa && files.dict_fa) {
          await engine.load({
            recFaBytes: new Uint8Array(files.rec_fa),
            dictFaText: files.dict_fa,
            recFaHeight: engineConfig.recFaHeight || null,
            enableCpuMemArena,
          });
        }
        if (files.rec_en && files.dict_en) {
          await engine.load({
            recEnBytes: new Uint8Array(files.rec_en),
            dictEnText: files.dict_en,
            recEnHeight: engineConfig.recEnHeight || null,
            enableCpuMemArena,
          });
        }
        ppocr = engine;
        loadedOcrPackId = packId;
      }

      const rgba = new Uint8ClampedArray(rgbaBuffer);
      let blocks;
      if (singleLine) {
        const rec = await ppocr.recognizeCrop(rgba, width, height, { lang });
        blocks = rec.text
          ? [createOcrBlock({ type: 'text', bbox: { x: 0, y: 0, w: 1, h: 1 }, text: rec.text, confidence: rec.confidence, engine: packId })]
          : [];
      } else {
        blocks = await ppocr.recognizePage(rgba, width, height, {
          lang,
          maxSide,
          yieldSlice,
          onBoxProgress: (done, total) => reply({ id, progress: { done, total } }),
        });
      }
      reply({ id, ok: true, result: { blocks, packId } });
      return;
    }

    if (type === 'RECOGNIZE_MATH') {
      const {
        rgbaBuffer, width, height, maxTokens = 200,
        packId = 'texo-math', engineConfig = {}, enableCpuMemArena = true, mutualEviction = false,
        wasmBuffer, files = {},
      } = payload;

      await ensureOrt(wasmBuffer);
      if (mutualEviction && ppocr) {
        await ppocr.dispose();
        ppocr = null;
        loadedOcrPackId = null;
      }
      if (!mathEngine || loadedMathPackId !== packId) {
        if (mathEngine) { await mathEngine.dispose(); mathEngine = null; }
        const engine = new TexoMathEngine(ort);
        if (files.encoder) await engine.load({ encoderBytes: new Uint8Array(files.encoder), engineConfig, enableCpuMemArena });
        ort.env.wasm.wasmBinary = undefined;
        if (files.decoder && files.tokenizer) {
          await engine.load({
            decoderBytes: new Uint8Array(files.decoder),
            tokenizerText: files.tokenizer,
            engineConfig,
            enableCpuMemArena,
          });
        }
        mathEngine = engine;
        loadedMathPackId = packId;
      }

      const rgba = new Uint8ClampedArray(rgbaBuffer);
      const res = await mathEngine.recognizeFormula(rgba, width, height, {
        maxTokens,
        yieldSlice,
        onToken: (partialLatex, step) => reply({ id, progress: { partialLatex, step } }),
      });
      reply({ id, ok: true, result: { ...res, packId } });
      return;
    }

    throw new Error(`Unknown sandbox task: ${type}`);
  } catch (err) {
    reply({ id, ok: false, error: err?.message || String(err), code: err?.code || undefined });
  }
});

reply({ ready: true });
