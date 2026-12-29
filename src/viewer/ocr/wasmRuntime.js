// Shared ONNX Runtime WebAssembly initialization & 8-byte CSP/SIMD self-test helpers.
// Used identically by `ocr.worker.js` (Tier 1) and `ocrSandbox.js` (Tier 2 OOPIF fallback).
// Crucial fix: NEVER sets `ort.env.wasm.wasmPaths = { mjs: ... }` because `onnxruntime-web/wasm`
// already inlines the complete Emscripten glue inside our esbuild bundle! Passing `wasmBinary`
// as an exact ArrayBuffer with `numThreads = 1` & `proxy = false` eliminates dynamic import(),
// external .mjs fetches, and blob: URLs completely.

import { hasWasmMagic } from './modelStore.js';

const MINIMAL_WASM_MODULE = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const SIMD_WASM_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 30, 1, 28,
  0, 65, 0, 253, 15, 253, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  253, 186, 1, 26, 11,
]);

export function isWasmCspError(errOrMsg) {
  const msg = typeof errOrMsg === 'string' ? errOrMsg : (errOrMsg?.message || String(errOrMsg || ''));
  return /Content Security Policy|wasm-unsafe-eval|wasm-eval|unsafe-eval/i.test(msg);
}

/**
 * <0.5ms probe testing whether WebAssembly.instantiate() is allowed under the current
 * execution context's Content-Security-Policy and whether WASM SIMD is supported.
 */
export async function probeWasmSupport() {
  try {
    if (typeof WebAssembly === 'undefined') {
      return { ok: false, reason: 'no-wasm', simdOk: false, error: 'WebAssembly is unavailable in this browser' };
    }
    await WebAssembly.instantiate(MINIMAL_WASM_MODULE);
    let simdOk = false;
    try {
      simdOk = WebAssembly.validate(SIMD_WASM_PROBE);
    } catch {
      simdOk = false;
    }
    return { ok: true, reason: 'ok', simdOk, error: '' };
  } catch (err) {
    const msg = err?.message || String(err);
    return {
      ok: false,
      reason: isWasmCspError(msg) ? 'csp' : 'wasm-error',
      simdOk: false,
      error: msg,
    };
  }
}

/**
 * Normalizes a Uint8Array or ArrayBuffer into an exact-length standalone ArrayBuffer
 * (zero trailing padding bytes) suitable for `ort.env.wasm.wasmBinary`.
 */
export function toExactArrayBuffer(bytesOrBuf) {
  if (!bytesOrBuf) return null;
  if (bytesOrBuf instanceof ArrayBuffer) return bytesOrBuf;
  if (ArrayBuffer.isView(bytesOrBuf)) {
    if (bytesOrBuf.byteOffset === 0 && bytesOrBuf.byteLength === bytesOrBuf.buffer.byteLength) {
      return bytesOrBuf.buffer;
    }
    return bytesOrBuf.buffer.slice(bytesOrBuf.byteOffset, bytesOrBuf.byteOffset + bytesOrBuf.byteLength);
  }
  return null;
}

/**
 * Configures ONNX Runtime Web (`onnxruntime-web/wasm`) cleanly for zero-import in-bundle WASM execution.
 */
export function configureOrtWasm(ort, wasmBytesOrBuf, { simdOk = true } = {}) {
  const exactBuf = toExactArrayBuffer(wasmBytesOrBuf);
  if (!exactBuf || exactBuf.byteLength < 1_000_000 || !hasWasmMagic(new Uint8Array(exactBuf, 0, 8))) {
    throw new Error('WASM runtime binary is missing or corrupt. Re-download the model pack in OCR Settings.');
  }
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.simd = Boolean(simdOk);
  ort.env.wasm.proxy = false;
  // IMPORTANT: Keep wasmPaths UNDEFINED so ort.wasm.bundle.min.mjs uses its inlined Emscripten factory!
  ort.env.wasm.wasmPaths = undefined;
  ort.env.wasm.wasmBinary = exactBuf;
}
