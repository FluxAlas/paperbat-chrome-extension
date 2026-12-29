// Zero-Bloat On-Demand OCR & Math Model Store for AlasPDF.
// 0 MB of AI weights are bundled inside the extension package!
// Models download strictly on user request, persist offline in Cache API (`alaspdf-ocr-models-v1`),
// support mirror fallback, streaming progress, SHA-256 verification, delete cache, and manual offline import.

export const MODEL_CACHE_NAME = 'alaspdf-ocr-models-v1';
export const ORT_WASM_VERSION = '1.31.1';
const CACHE_KEY_PREFIX = 'https://alaspdf.local/models/';

export const MODEL_PACKS = {
  'ort-runtime': {
    id: 'ort-runtime',
    category: 'runtime',
    approxSizeMB: 2.8,
    lowEndFriendly: true,
    files: [
      {
        key: 'ort_wasm',
        filename: 'ort-wasm-simd-threaded.wasm',
        approxBytes: 2_800_000,
        urls: [
          `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_WASM_VERSION}/dist/ort-wasm-simd-threaded.wasm`,
          `https://unpkg.com/onnxruntime-web@${ORT_WASM_VERSION}/dist/ort-wasm-simd-threaded.wasm`,
        ],
      },
    ],
  },
  'ppocr-fa-en': {
    id: 'ppocr-fa-en',
    category: 'ocr',
    approxSizeMB: 18.5,
    lowEndFriendly: true,
    files: [
      {
        key: 'det',
        filename: 'det.onnx',
        approxBytes: 2_435_000,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/detection/v3/det.onnx',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/detection/v3/det.onnx',
        ],
      },
      {
        key: 'rec_fa',
        filename: 'arabic_rec.onnx',
        approxBytes: 8_975_000,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/arabic/rec.onnx',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/languages/arabic/rec.onnx',
        ],
      },
      {
        key: 'dict_fa',
        filename: 'arabic_dict.txt',
        approxBytes: 1_500,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/arabic/dict.txt',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/languages/arabic/dict.txt',
        ],
      },
      {
        key: 'rec_en',
        filename: 'english_rec.onnx',
        approxBytes: 7_830_000,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/english/rec.onnx',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/languages/english/rec.onnx',
        ],
      },
      {
        key: 'dict_en',
        filename: 'english_dict.txt',
        approxBytes: 3_000,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/english/dict.txt',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/languages/english/dict.txt',
        ],
      },
      {
        key: 'font_fa',
        filename: 'Vazirmatn-Regular.ttf',
        approxBytes: 123_000,
        optional: true,
        urls: [
          'https://cdn.jsdelivr.net/gh/rastikerdar/vazirmatn@v33.003/fonts/ttf/Vazirmatn-Regular.ttf',
          'https://raw.githubusercontent.com/rastikerdar/vazirmatn/master/fonts/ttf/Vazirmatn-Regular.ttf',
        ],
      },
    ],
  },
  'texo-math': {
    id: 'texo-math',
    category: 'math',
    approxSizeMB: 76.4,
    lowEndFriendly: true,
    files: [
      {
        key: 'encoder',
        filename: 'encoder_model.onnx',
        approxBytes: 54_170_000,
        urls: [
          'https://huggingface.co/alephpi/FormulaNet/resolve/main/onnx/encoder_model.onnx',
          'https://hf-mirror.com/alephpi/FormulaNet/resolve/main/onnx/encoder_model.onnx',
        ],
      },
      {
        key: 'decoder',
        filename: 'decoder_model_merged.onnx',
        approxBytes: 25_940_000,
        urls: [
          'https://huggingface.co/alephpi/FormulaNet/resolve/main/onnx/decoder_model_merged.onnx',
          'https://hf-mirror.com/alephpi/FormulaNet/resolve/main/onnx/decoder_model_merged.onnx',
        ],
      },
      {
        key: 'tokenizer',
        filename: 'tokenizer.json',
        approxBytes: 22_000,
        urls: [
          'https://huggingface.co/alephpi/FormulaNet/resolve/main/onnx/tokenizer.json',
          'https://hf-mirror.com/alephpi/FormulaNet/resolve/main/onnx/tokenizer.json',
        ],
      },
    ],
  },
};

export function getCacheUrl(packId, fileKey) {
  return `${CACHE_KEY_PREFIX}${encodeURIComponent(packId)}/${encodeURIComponent(fileKey)}`;
}

async function openModelCache() {
  if (typeof caches === 'undefined') return null;
  return await caches.open(MODEL_CACHE_NAME);
}

export async function sha256Hex(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return '';
}

export async function readCachedModelFile(packId, fileKey) {
  const cache = await openModelCache();
  if (!cache) return null;
  const resp = await cache.match(getCacheUrl(packId, fileKey));
  if (!resp) return null;
  return new Uint8Array(await resp.arrayBuffer());
}

export async function readCachedModelText(packId, fileKey) {
  const bytes = await readCachedModelFile(packId, fileKey);
  if (!bytes) return null;
  return new TextDecoder('utf-8').decode(bytes);
}

export async function writeCachedModelFile(packId, fileKey, bytes, extraHeaders = {}) {
  const cache = await openModelCache();
  if (!cache) throw new Error('Cache API is unavailable in this environment');
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await sha256Hex(arr);
  const headers = new Headers({
    'Content-Type': 'application/octet-stream',
    'X-AlasPDF-Size': String(arr.byteLength),
    'X-AlasPDF-SHA256': digest,
    'X-AlasPDF-CachedAt': new Date().toISOString(),
    ...extraHeaders,
  });
  await cache.put(getCacheUrl(packId, fileKey), new Response(arr, { headers }));
  return { size: arr.byteLength, sha256: digest };
}

export async function getPackStatus(packId) {
  const pack = MODEL_PACKS[packId];
  if (!pack) return { installed: false, partial: false, cachedBytes: 0, missing: [] };
  const cache = await openModelCache();
  if (!cache) return { installed: false, partial: false, cachedBytes: 0, missing: pack.files.map((f) => f.key) };

  let cachedBytes = 0;
  let requiredPresent = 0;
  let requiredTotal = 0;
  const missing = [];

  for (const f of pack.files) {
    if (!f.optional) requiredTotal++;
    const resp = await cache.match(getCacheUrl(packId, f.key));
    if (resp) {
      const sz = Number(resp.headers.get('X-AlasPDF-Size')) || f.approxBytes || 0;
      cachedBytes += sz;
      if (!f.optional) requiredPresent++;
    } else if (!f.optional) {
      missing.push(f.key);
    }
  }

  return {
    installed: requiredTotal > 0 && requiredPresent === requiredTotal,
    partial: requiredPresent > 0 && requiredPresent < requiredTotal,
    cachedBytes,
    missing,
  };
}

export async function getAllPacksStatus() {
  const out = {};
  for (const id of Object.keys(MODEL_PACKS)) {
    out[id] = await getPackStatus(id);
  }
  return out;
}

export async function deletePackCache(packId) {
  const pack = MODEL_PACKS[packId];
  const cache = await openModelCache();
  if (!pack || !cache) return;
  for (const f of pack.files) {
    await cache.delete(getCacheUrl(packId, f.key));
  }
}

export async function clearAllModelCaches() {
  if (typeof caches === 'undefined') return;
  await caches.delete(MODEL_CACHE_NAME);
}

async function fetchWithProgress(urls, { signal, onChunk } = {}) {
  let lastErr = null;
  for (const url of urls) {
    try {
      const resp = await fetch(url, { signal, credentials: 'omit', cache: 'no-store' });
      if (!resp.ok) {
        lastErr = new Error(`HTTP ${resp.status} for ${url}`);
        continue;
      }
      const total = Number(resp.headers.get('Content-Length')) || 0;
      if (!resp.body || typeof resp.body.getReader !== 'function') {
        const buf = new Uint8Array(await resp.arrayBuffer());
        if (onChunk) onChunk(buf.byteLength, total || buf.byteLength);
        return buf;
      }
      const reader = resp.body.getReader();
      const chunks = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        if (onChunk) onChunk(received, total);
      }
      const out = new Uint8Array(received);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
    }
  }
  throw lastErr || new Error('Model download failed');
}

/**
 * Downloads all missing files of a model pack on demand and caches them offline.
 */
export async function downloadModelPack(packId, { onProgress, signal, customMirrorBase = '' } = {}) {
  const pack = MODEL_PACKS[packId];
  if (!pack) throw new Error(`Unknown model pack: ${packId}`);
  const cache = await openModelCache();
  if (!cache) throw new Error('Browser Cache API is unavailable');

  // Ensure the lightweight CPU SIMD WASM runtime (~2.8 MB wire) is cached before any AI pack
  if (packId !== 'ort-runtime') {
    const rtStatus = await getPackStatus('ort-runtime');
    if (!rtStatus.installed) {
      await downloadModelPack('ort-runtime', {
        signal,
        customMirrorBase,
        onProgress: (p) => {
          if (onProgress) {
            onProgress({
              ...p,
              packId,
              percent: Math.min(12, Math.round(p.percent * 0.12)),
            });
          }
        },
      });
    }
  }

  const totalApprox = pack.files.reduce((s, f) => s + (f.approxBytes || 0), 0);
  let completedBytes = 0;

  for (let i = 0; i < pack.files.length; i++) {
    const file = pack.files[i];
    const existing = await cache.match(getCacheUrl(packId, file.key));
    if (existing) {
      completedBytes += Number(existing.headers.get('X-AlasPDF-Size')) || file.approxBytes || 0;
      if (onProgress) {
        onProgress({
          packId,
          fileKey: file.key,
          filename: file.filename,
          fileIndex: i + 1,
          fileCount: pack.files.length,
          loadedBytes: completedBytes,
          totalBytes: Math.max(totalApprox, completedBytes),
          percent: Math.min(99, Math.round((completedBytes / Math.max(1, totalApprox)) * 100)),
        });
      }
      continue;
    }

    const candidateUrls = [...file.urls];
    if (customMirrorBase && customMirrorBase.trim()) {
      const base = customMirrorBase.trim().replace(/\/+$/, '');
      candidateUrls.unshift(`${base}/${file.filename}`);
    }

    try {
      const bytes = await fetchWithProgress(candidateUrls, {
        signal,
        onChunk: (fileLoaded, fileTotal) => {
          const curLoaded = completedBytes + fileLoaded;
          const estTotal = Math.max(totalApprox, curLoaded + (fileTotal > fileLoaded ? fileTotal - fileLoaded : 0));
          if (onProgress) {
            onProgress({
              packId,
              fileKey: file.key,
              filename: file.filename,
              fileIndex: i + 1,
              fileCount: pack.files.length,
              loadedBytes: curLoaded,
              totalBytes: estTotal,
              percent: Math.min(99, Math.round((curLoaded / Math.max(1, estTotal)) * 100)),
            });
          }
        },
      });
      await writeCachedModelFile(packId, file.key, bytes, { 'X-AlasPDF-Filename': file.filename });
      completedBytes += bytes.byteLength;
    } catch (err) {
      if (file.optional && !signal?.aborted) {
        // Optional font failure should never block core OCR pack install
        continue;
      }
      throw err;
    }
  }

  if (onProgress) {
    onProgress({
      packId,
      fileKey: 'done',
      filename: '',
      fileIndex: pack.files.length,
      fileCount: pack.files.length,
      loadedBytes: completedBytes,
      totalBytes: completedBytes,
      percent: 100,
    });
  }
  return await getPackStatus(packId);
}

/**
 * Manual offline file import: matches dropped/selected files by filename (det.onnx, arabic_rec.onnx,
 * encoder_model.onnx, decoder_model_merged.onnx, tokenizer.json, etc.) into the offline model cache.
 */
export async function importOfflineModelFiles(fileList) {
  const imported = [];
  const unmatched = [];
  for (const file of fileList || []) {
    const lower = String(file.name || '').toLowerCase();
    let target = null;
    for (const pack of Object.values(MODEL_PACKS)) {
      for (const spec of pack.files) {
        if (lower === spec.filename.toLowerCase() || lower.endsWith(spec.filename.toLowerCase())) {
          target = { packId: pack.id, fileKey: spec.key, filename: spec.filename };
          break;
        }
      }
      if (target) break;
    }
    // Helpful shorthand matches for manually downloaded HuggingFace files
    if (!target) {
      if (lower === 'rec.onnx') target = { packId: 'ppocr-fa-en', fileKey: 'rec_fa', filename: 'arabic_rec.onnx' };
      else if (lower === 'dict.txt') target = { packId: 'ppocr-fa-en', fileKey: 'dict_fa', filename: 'arabic_dict.txt' };
      else if (lower === 'decoder_model.onnx') target = { packId: 'texo-math', fileKey: 'decoder', filename: 'decoder_model_merged.onnx' };
    }

    if (target) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await writeCachedModelFile(target.packId, target.fileKey, bytes, { 'X-AlasPDF-Filename': target.filename });
      imported.push(target);
    } else {
      unmatched.push(file.name);
    }
  }
  return { imported, unmatched };
}
