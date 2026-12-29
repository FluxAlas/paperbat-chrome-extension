// Zero-Bloat Hardware-Tiered On-Demand OCR & Math Model Store for AlasPDF.
// 0 MB of AI weights or WASM binaries are bundled inside the extension package!
// Models download strictly on user request, verify integrity (exact SHA-256 on WASM runtime
// + content validation against HTML 404 / Git LFS pointers), persist offline in Cache API
// (`alaspdf-ocr-models-v1`), support mirror fallback, active-pack selection, and scoped offline import.

export const MODEL_CACHE_NAME = 'alaspdf-ocr-models-v1';
export const ORT_WASM_VERSION = '1.31.1';
export const ORT_WASM_EXACT_BYTES = 14_848_852;
export const ORT_WASM_SHA256 = '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d';

const CACHE_KEY_PREFIX = 'https://alaspdf.local/models/';
export const MODEL_PREFS_STORAGE_KEY = 'alaspdf_ocr_model_prefs_v1';

export const DEFAULT_MODEL_PREFS = {
  activeOcrPackId: 'ppocr-fa-en',
  activeMathPackId: 'texo-math',
  tierOverride: 'auto',
};

export const MODEL_PACKS = {
  'ort-runtime': {
    id: 'ort-runtime',
    category: 'runtime',
    tier: 'all',
    approxSizeMB: 14.2,
    estRamMB: 40,
    lowEndFriendly: true,
    files: [
      {
        key: 'ort_wasm',
        filename: 'ort-wasm-simd-threaded.wasm',
        kind: 'wasm',
        minBytes: 1_000_000,
        approxBytes: ORT_WASM_EXACT_BYTES,
        expectedSha256: ORT_WASM_SHA256,
        urls: [
          `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_WASM_VERSION}/dist/ort-wasm-simd-threaded.wasm`,
          `https://unpkg.com/onnxruntime-web@${ORT_WASM_VERSION}/dist/ort-wasm-simd-threaded.wasm`,
        ],
      },
    ],
  },

  // ==================== TEXT OCR PACKS (ULTRA LOW-END -> HIGH-END) ====================
  'ppocr-fa-lite': {
    id: 'ppocr-fa-lite',
    category: 'ocr',
    tier: 'ultra-low',
    engineAdapter: 'ppocr',
    approxSizeMB: 10.0,
    estRamMB: 110,
    lowEndFriendly: true,
    engineConfig: {
      recFaHeight: 48,
      detMaxSide: 640,
    },
    files: [
      {
        key: 'det',
        filename: 'det_v3.onnx',
        aliases: ['det.onnx'],
        kind: 'onnx',
        minBytes: 500_000,
        approxBytes: 2_435_000,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/detection/v3/det.onnx',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/detection/v3/det.onnx',
        ],
      },
      {
        key: 'rec_fa',
        filename: 'arabic_v5_rec.onnx',
        aliases: ['inference.onnx', 'arabic_rec.onnx', 'rec.onnx'],
        kind: 'onnx',
        minBytes: 1_000_000,
        approxBytes: 7_998_000,
        urls: [
          'https://huggingface.co/PaddlePaddle/arabic_PP-OCRv5_mobile_rec_onnx/resolve/main/inference.onnx',
          'https://hf-mirror.com/PaddlePaddle/arabic_PP-OCRv5_mobile_rec_onnx/resolve/main/inference.onnx',
        ],
      },
      {
        key: 'dict_fa',
        filename: 'arabic_v5_inference.yml',
        aliases: ['inference.yml', 'arabic_dict.txt', 'dict.txt'],
        kind: 'dict',
        minBytes: 500,
        approxBytes: 8_200,
        urls: [
          'https://huggingface.co/PaddlePaddle/arabic_PP-OCRv5_mobile_rec_onnx/resolve/main/inference.yml',
          'https://hf-mirror.com/PaddlePaddle/arabic_PP-OCRv5_mobile_rec_onnx/resolve/main/inference.yml',
        ],
      },
      {
        key: 'font_fa',
        filename: 'Vazirmatn-Regular.ttf',
        kind: 'font',
        minBytes: 20_000,
        approxBytes: 123_000,
        optional: true,
        urls: [
          'https://cdn.jsdelivr.net/gh/rastikerdar/vazirmatn@v33.003/fonts/ttf/Vazirmatn-Regular.ttf',
          'https://raw.githubusercontent.com/rastikerdar/vazirmatn/master/fonts/ttf/Vazirmatn-Regular.ttf',
        ],
      },
    ],
  },

  'ppocr-fa-en': {
    id: 'ppocr-fa-en',
    category: 'ocr',
    tier: 'balanced',
    engineAdapter: 'ppocr',
    approxSizeMB: 18.5,
    estRamMB: 165,
    lowEndFriendly: true,
    engineConfig: {
      recFaHeight: 32,
      recEnHeight: 32,
      detMaxSide: 960,
    },
    files: [
      {
        key: 'det',
        filename: 'det.onnx',
        kind: 'onnx',
        minBytes: 500_000,
        approxBytes: 2_435_000,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/detection/v3/det.onnx',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/detection/v3/det.onnx',
        ],
      },
      {
        key: 'rec_fa',
        filename: 'arabic_rec.onnx',
        aliases: ['rec.onnx'],
        kind: 'onnx',
        minBytes: 1_000_000,
        approxBytes: 8_975_000,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/arabic/rec.onnx',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/languages/arabic/rec.onnx',
        ],
      },
      {
        key: 'dict_fa',
        filename: 'arabic_dict.txt',
        aliases: ['dict.txt'],
        kind: 'dict',
        minBytes: 300,
        approxBytes: 1_500,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/arabic/dict.txt',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/languages/arabic/dict.txt',
        ],
      },
      {
        key: 'rec_en',
        filename: 'english_rec.onnx',
        kind: 'onnx',
        minBytes: 1_000_000,
        approxBytes: 7_830_000,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/english/rec.onnx',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/languages/english/rec.onnx',
        ],
      },
      {
        key: 'dict_en',
        filename: 'english_dict.txt',
        kind: 'dict',
        minBytes: 300,
        approxBytes: 3_000,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/english/dict.txt',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/languages/english/dict.txt',
        ],
      },
      {
        key: 'font_fa',
        filename: 'Vazirmatn-Regular.ttf',
        kind: 'font',
        minBytes: 20_000,
        approxBytes: 123_000,
        optional: true,
        urls: [
          'https://cdn.jsdelivr.net/gh/rastikerdar/vazirmatn@v33.003/fonts/ttf/Vazirmatn-Regular.ttf',
          'https://raw.githubusercontent.com/rastikerdar/vazirmatn/master/fonts/ttf/Vazirmatn-Regular.ttf',
        ],
      },
    ],
  },

  'ppocr-v5-pro': {
    id: 'ppocr-v5-pro',
    category: 'ocr',
    tier: 'high',
    engineAdapter: 'ppocr',
    approxSizeMB: 99.2,
    estRamMB: 420,
    lowEndFriendly: false,
    engineConfig: {
      recFaHeight: 48,
      recEnHeight: 32,
      detMaxSide: 1280,
    },
    files: [
      {
        key: 'det',
        filename: 'det_v5.onnx',
        aliases: ['det.onnx'],
        kind: 'onnx',
        minBytes: 10_000_000,
        approxBytes: 88_030_000,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/detection/v5/det.onnx',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/detection/v5/det.onnx',
        ],
      },
      {
        key: 'rec_fa',
        filename: 'arabic_v5_rec.onnx',
        aliases: ['inference.onnx', 'arabic_rec.onnx'],
        kind: 'onnx',
        minBytes: 1_000_000,
        approxBytes: 7_998_000,
        urls: [
          'https://huggingface.co/PaddlePaddle/arabic_PP-OCRv5_mobile_rec_onnx/resolve/main/inference.onnx',
          'https://hf-mirror.com/PaddlePaddle/arabic_PP-OCRv5_mobile_rec_onnx/resolve/main/inference.onnx',
        ],
      },
      {
        key: 'dict_fa',
        filename: 'arabic_v5_inference.yml',
        aliases: ['inference.yml', 'arabic_dict.txt'],
        kind: 'dict',
        minBytes: 500,
        approxBytes: 8_200,
        urls: [
          'https://huggingface.co/PaddlePaddle/arabic_PP-OCRv5_mobile_rec_onnx/resolve/main/inference.yml',
          'https://hf-mirror.com/PaddlePaddle/arabic_PP-OCRv5_mobile_rec_onnx/resolve/main/inference.yml',
        ],
      },
      {
        key: 'rec_en',
        filename: 'english_rec.onnx',
        kind: 'onnx',
        minBytes: 1_000_000,
        approxBytes: 7_830_000,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/english/rec.onnx',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/languages/english/rec.onnx',
        ],
      },
      {
        key: 'dict_en',
        filename: 'english_dict.txt',
        kind: 'dict',
        minBytes: 300,
        approxBytes: 3_000,
        urls: [
          'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/english/dict.txt',
          'https://hf-mirror.com/monkt/paddleocr-onnx/resolve/main/languages/english/dict.txt',
        ],
      },
      {
        key: 'font_fa',
        filename: 'Vazirmatn-Regular.ttf',
        kind: 'font',
        minBytes: 20_000,
        approxBytes: 123_000,
        optional: true,
        urls: [
          'https://cdn.jsdelivr.net/gh/rastikerdar/vazirmatn@v33.003/fonts/ttf/Vazirmatn-Regular.ttf',
          'https://raw.githubusercontent.com/rastikerdar/vazirmatn/master/fonts/ttf/Vazirmatn-Regular.ttf',
        ],
      },
    ],
  },

  // ==================== MATH-TO-LATEX PACKS (ULTRA LOW-END -> HIGH-END) ====================
  'texo-math': {
    id: 'texo-math',
    category: 'math',
    tier: 'ultra-low',
    engineAdapter: 'seq2seq-math',
    approxSizeMB: 76.4,
    estRamMB: 210,
    lowEndFriendly: true,
    engineConfig: {
      profile: 'texo',
      imageSize: 384,
      preprocess: 'unimernet',
      numHeads: 16,
      headDim: 24,
      bosId: 0,
      padId: 1,
      eosId: 2,
      unkId: 3,
    },
    files: [
      {
        key: 'encoder',
        filename: 'encoder_model.onnx',
        kind: 'onnx',
        minBytes: 5_000_000,
        approxBytes: 54_170_000,
        urls: [
          'https://huggingface.co/alephpi/FormulaNet/resolve/main/onnx/encoder_model.onnx',
          'https://hf-mirror.com/alephpi/FormulaNet/resolve/main/onnx/encoder_model.onnx',
        ],
      },
      {
        key: 'decoder',
        filename: 'decoder_model_merged.onnx',
        aliases: ['decoder_model.onnx'],
        kind: 'onnx',
        minBytes: 5_000_000,
        approxBytes: 25_940_000,
        urls: [
          'https://huggingface.co/alephpi/FormulaNet/resolve/main/onnx/decoder_model_merged.onnx',
          'https://hf-mirror.com/alephpi/FormulaNet/resolve/main/onnx/decoder_model_merged.onnx',
        ],
      },
      {
        key: 'tokenizer',
        filename: 'tokenizer.json',
        kind: 'json',
        minBytes: 500,
        approxBytes: 22_000,
        urls: [
          'https://huggingface.co/alephpi/FormulaNet/resolve/main/onnx/tokenizer.json',
          'https://hf-mirror.com/alephpi/FormulaNet/resolve/main/onnx/tokenizer.json',
        ],
      },
    ],
  },

  'pix2text-mfr-fp16': {
    id: 'pix2text-mfr-fp16',
    category: 'math',
    tier: 'low',
    engineAdapter: 'seq2seq-math',
    approxSizeMB: 72.7,
    estRamMB: 230,
    lowEndFriendly: true,
    engineConfig: {
      profile: 'pix2text',
      imageSize: 384,
      preprocess: 'pix2text',
      mean: [0.5, 0.5, 0.5],
      std: [0.5, 0.5, 0.5],
      padColor: 255,
      numHeads: 8,
      headDim: 32,
      bosId: 1,
      padId: 0,
      eosId: 2,
      unkId: 3,
    },
    files: [
      {
        key: 'encoder',
        filename: 'p2t_fp16_encoder_model.onnx',
        aliases: ['encoder_model.onnx'],
        kind: 'onnx',
        minBytes: 5_000_000,
        approxBytes: 43_910_000,
        urls: [
          'https://huggingface.co/strangelab/pix2text-mfr-1.5-onnx-cache-fp16-storage/resolve/main/encoder_model.onnx',
          'https://hf-mirror.com/strangelab/pix2text-mfr-1.5-onnx-cache-fp16-storage/resolve/main/encoder_model.onnx',
        ],
      },
      {
        key: 'decoder',
        filename: 'p2t_decoder_model_merged.onnx',
        aliases: ['decoder_model_merged.onnx'],
        kind: 'onnx',
        minBytes: 5_000_000,
        approxBytes: 32_200_000,
        urls: [
          'https://huggingface.co/strangelab/pix2text-mfr-1.5-onnx-cache-fp16-storage/resolve/main/decoder_model_merged.onnx',
          'https://hf-mirror.com/strangelab/pix2text-mfr-1.5-onnx-cache-fp16-storage/resolve/main/decoder_model_merged.onnx',
        ],
      },
      {
        key: 'tokenizer',
        filename: 'p2t_tokenizer.json',
        aliases: ['tokenizer.json'],
        kind: 'json',
        minBytes: 1_000,
        approxBytes: 112_000,
        urls: [
          'https://huggingface.co/strangelab/pix2text-mfr-1.5-onnx-cache-fp16-storage/resolve/main/tokenizer.json',
          'https://hf-mirror.com/strangelab/pix2text-mfr-1.5-onnx-cache-fp16-storage/resolve/main/tokenizer.json',
        ],
      },
    ],
  },

  'pix2text-mfr-fp32': {
    id: 'pix2text-mfr-fp32',
    category: 'math',
    tier: 'balanced',
    engineAdapter: 'seq2seq-math',
    approxSizeMB: 114.3,
    estRamMB: 340,
    lowEndFriendly: false,
    engineConfig: {
      profile: 'pix2text',
      imageSize: 384,
      preprocess: 'pix2text',
      mean: [0.5, 0.5, 0.5],
      std: [0.5, 0.5, 0.5],
      padColor: 255,
      numHeads: 8,
      headDim: 32,
      bosId: 1,
      padId: 0,
      eosId: 2,
      unkId: 3,
    },
    files: [
      {
        key: 'encoder',
        filename: 'p2t_fp32_encoder_model.onnx',
        aliases: ['encoder_model.onnx'],
        kind: 'onnx',
        minBytes: 10_000_000,
        approxBytes: 87_510_000,
        urls: [
          'https://huggingface.co/strangelab/pix2text-mfr-1.5-onnx-cache/resolve/main/encoder_model.onnx',
          'https://hf-mirror.com/strangelab/pix2text-mfr-1.5-onnx-cache/resolve/main/encoder_model.onnx',
        ],
      },
      {
        key: 'decoder',
        filename: 'p2t_fp32_decoder_model_merged.onnx',
        aliases: ['decoder_model_merged.onnx'],
        kind: 'onnx',
        minBytes: 5_000_000,
        approxBytes: 32_200_000,
        urls: [
          'https://huggingface.co/strangelab/pix2text-mfr-1.5-onnx-cache/resolve/main/decoder_model_merged.onnx',
          'https://hf-mirror.com/strangelab/pix2text-mfr-1.5-onnx-cache/resolve/main/decoder_model_merged.onnx',
        ],
      },
      {
        key: 'tokenizer',
        filename: 'p2t_fp32_tokenizer.json',
        aliases: ['tokenizer.json'],
        kind: 'json',
        minBytes: 1_000,
        approxBytes: 112_000,
        urls: [
          'https://huggingface.co/strangelab/pix2text-mfr-1.5-onnx-cache/resolve/main/tokenizer.json',
          'https://hf-mirror.com/strangelab/pix2text-mfr-1.5-onnx-cache/resolve/main/tokenizer.json',
        ],
      },
    ],
  },

  'texify-int8': {
    id: 'texify-int8',
    category: 'math',
    tier: 'high',
    engineAdapter: 'seq2seq-math',
    approxSizeMB: 304.5,
    estRamMB: 680,
    lowEndFriendly: false,
    engineConfig: {
      profile: 'texify',
      imageSize: 420,
      preprocess: 'donut',
      mean: [0.485, 0.456, 0.406],
      std: [0.229, 0.224, 0.225],
      padColor: 255,
      numHeads: 16,
      headDim: 64,
      bosId: 0,
      padId: 1,
      eosId: 2,
      unkId: 3,
    },
    files: [
      {
        key: 'encoder',
        filename: 'encoder_model_quantized.onnx',
        aliases: ['encoder_model.onnx', 'encoder_model_uint8.onnx'],
        kind: 'onnx',
        minBytes: 10_000_000,
        approxBytes: 79_290_000,
        urls: [
          'https://huggingface.co/Xenova/texify/resolve/main/onnx/encoder_model_quantized.onnx',
          'https://hf-mirror.com/Xenova/texify/resolve/main/onnx/encoder_model_quantized.onnx',
        ],
      },
      {
        key: 'decoder',
        filename: 'decoder_model_merged_int8.onnx',
        aliases: ['decoder_model_merged_quantized.onnx', 'decoder_model_merged.onnx'],
        kind: 'onnx',
        minBytes: 15_000_000,
        approxBytes: 239_900_000,
        urls: [
          'https://huggingface.co/Xenova/texify/resolve/main/onnx/decoder_model_merged_int8.onnx',
          'https://hf-mirror.com/Xenova/texify/resolve/main/onnx/decoder_model_merged_int8.onnx',
        ],
      },
      {
        key: 'tokenizer',
        filename: 'texify_tokenizer.json',
        aliases: ['tokenizer.json'],
        kind: 'json',
        minBytes: 10_000,
        approxBytes: 2_100_000,
        urls: [
          'https://huggingface.co/Xenova/texify/resolve/main/tokenizer.json',
          'https://hf-mirror.com/Xenova/texify/resolve/main/tokenizer.json',
        ],
      },
    ],
  },
};

export function getPacksByCategory(category) {
  return Object.values(MODEL_PACKS).filter((p) => p.category === category);
}

export function getCacheUrl(packId, fileKey) {
  return `${CACHE_KEY_PREFIX}${encodeURIComponent(packId)}/${encodeURIComponent(fileKey)}`;
}

async function openModelCache() {
  if (typeof caches === 'undefined') return null;
  return await caches.open(MODEL_CACHE_NAME);
}

export async function sha256Hex(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (c && c.subtle) {
    const hash = await c.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return '';
}

export function hasWasmMagic(bytes) {
  return Boolean(
    bytes &&
    bytes.byteLength >= 8 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x73 &&
    bytes[3] === 0x6d
  );
}

/**
 * Validates downloaded or user-imported model files before caching so HTML 404 pages,
 * Git LFS text pointers, truncated binaries, or mismatched WASM runtimes never poison Cache API.
 */
export async function validateModelFileBytes(bytes, fileSpec = {}) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const name = fileSpec.filename || fileSpec.key || 'model file';
  const minBytes = fileSpec.minBytes || 16;

  if (arr.byteLength < minBytes) {
    return { ok: false, error: `${name} is too small (${arr.byteLength} B) or incomplete` };
  }

  const headAscii = new TextDecoder('utf-8', { fatal: false }).decode(arr.subarray(0, Math.min(256, arr.byteLength)));
  const headTrim = headAscii.trimStart();

  // Catch Git LFS pointer files (common when users right-click "Save Link As" on HuggingFace blob page)
  if (headTrim.startsWith('version https://git-lfs.github.com/')) {
    return { ok: false, error: `${name} is a Git LFS pointer text file, not the binary model weights` };
  }
  // Catch HTML 404 / proxy error pages masquerading as binary weights
  if ((fileSpec.kind === 'onnx' || fileSpec.kind === 'wasm' || fileSpec.kind === 'font') &&
      /^(<!doctype\s+html|<html\b|<head\b|\{)/i.test(headTrim)) {
    return { ok: false, error: `${name} appears to be HTML/JSON error text instead of a valid binary` };
  }

  if (fileSpec.kind === 'wasm') {
    if (!hasWasmMagic(arr)) {
      return { ok: false, error: `${name} is not a valid WebAssembly binary (bad \\0asm header)` };
    }
    if (fileSpec.expectedSha256) {
      const actual = await sha256Hex(arr);
      if (!actual || actual !== fileSpec.expectedSha256) {
        return {
          ok: false,
          error: `${name} integrity mismatch (expected ORT v${ORT_WASM_VERSION} SHA-256)`,
        };
      }
    }
  }

  if (fileSpec.kind === 'json') {
    try {
      const parsed = JSON.parse(new TextDecoder('utf-8').decode(arr));
      if (!parsed || typeof parsed !== 'object' || (!parsed.model?.vocab && !Array.isArray(parsed.added_tokens))) {
        return { ok: false, error: `${name} is missing tokenizer vocab` };
      }
    } catch {
      return { ok: false, error: `${name} is not valid JSON` };
    }
  }

  if (fileSpec.kind === 'dict') {
    const txt = new TextDecoder('utf-8').decode(arr);
    const lines = txt.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 20) {
      return { ok: false, error: `${name} has too few dictionary entries (${lines.length})` };
    }
  }

  return { ok: true };
}

export async function readCachedModelArrayBuffer(packId, fileKey) {
  const cache = await openModelCache();
  if (!cache) return null;
  const resp = await cache.match(getCacheUrl(packId, fileKey));
  if (!resp) return null;

  // Validate ORT WASM version header & magic bytes on read; auto-evict stale/corrupt binaries!
  if (packId === 'ort-runtime' && fileKey === 'ort_wasm') {
    const cachedVer = resp.headers.get('X-AlasPDF-OrtVersion');
    const buf = await resp.arrayBuffer();
    const u8 = new Uint8Array(buf);
    const verOk = !cachedVer || cachedVer === ORT_WASM_VERSION;
    if (!verOk || !hasWasmMagic(u8) || buf.byteLength < 1_000_000) {
      await cache.delete(getCacheUrl(packId, fileKey));
      return null;
    }
    return buf;
  }

  return await resp.arrayBuffer();
}

export async function readCachedModelFile(packId, fileKey) {
  const buf = await readCachedModelArrayBuffer(packId, fileKey);
  return buf ? new Uint8Array(buf) : null;
}

export async function readCachedModelText(packId, fileKey) {
  const bytes = await readCachedModelFile(packId, fileKey);
  if (!bytes) return null;
  return new TextDecoder('utf-8').decode(bytes);
}

export async function writeCachedModelFile(packId, fileKey, bytesOrBlob, extraHeaders = {}) {
  const cache = await openModelCache();
  if (!cache) throw new Error('Cache API is unavailable in this environment');

  let body = bytesOrBlob;
  let byteLength = 0;
  let digest = '';

  if (bytesOrBlob instanceof Blob) {
    byteLength = bytesOrBlob.size;
    // Hash only small/medium or security-critical files via arrayBuffer if needed
    const buf = await bytesOrBlob.arrayBuffer();
    digest = await sha256Hex(buf);
    body = buf;
  } else {
    const arr = bytesOrBlob instanceof Uint8Array ? bytesOrBlob : new Uint8Array(bytesOrBlob);
    byteLength = arr.byteLength;
    digest = await sha256Hex(arr);
    body = arr;
  }

  const headers = new Headers({
    'Content-Type': 'application/octet-stream',
    'X-AlasPDF-Size': String(byteLength),
    'X-AlasPDF-SHA256': digest,
    'X-AlasPDF-CachedAt': new Date().toISOString(),
    ...extraHeaders,
  });
  if (packId === 'ort-runtime' && fileKey === 'ort_wasm') {
    headers.set('X-AlasPDF-OrtVersion', ORT_WASM_VERSION);
  }
  await cache.put(getCacheUrl(packId, fileKey), new Response(body, { headers }));
  return { size: byteLength, sha256: digest };
}

export async function getPackStatus(packId) {
  const pack = MODEL_PACKS[packId];
  if (!pack) return { installed: false, partial: false, cachedBytes: 0, missing: [], files: {} };
  const cache = await openModelCache();
  if (!cache) {
    return {
      installed: false,
      partial: false,
      cachedBytes: 0,
      missing: pack.files.filter((f) => !f.optional).map((f) => f.key),
      files: {},
    };
  }

  let cachedBytes = 0;
  let requiredPresent = 0;
  let requiredTotal = 0;
  const missing = [];
  const files = {};

  for (const f of pack.files) {
    if (!f.optional) requiredTotal++;
    const resp = await cache.match(getCacheUrl(packId, f.key));
    let valid = Boolean(resp);
    if (valid && packId === 'ort-runtime' && f.key === 'ort_wasm') {
      const cachedVer = resp.headers.get('X-AlasPDF-OrtVersion');
      const sz = Number(resp.headers.get('X-AlasPDF-Size')) || 0;
      if ((cachedVer && cachedVer !== ORT_WASM_VERSION) || sz < 1_000_000) {
        await cache.delete(getCacheUrl(packId, f.key));
        valid = false;
      }
    }
    if (valid) {
      const sz = Number(resp.headers.get('X-AlasPDF-Size')) || f.approxBytes || 0;
      cachedBytes += sz;
      files[f.key] = { installed: true, size: sz };
      if (!f.optional) requiredPresent++;
    } else {
      files[f.key] = { installed: false, size: 0 };
      if (!f.optional) missing.push(f.key);
    }
  }

  return {
    installed: requiredTotal > 0 && requiredPresent === requiredTotal,
    partial: requiredPresent > 0 && requiredPresent < requiredTotal,
    cachedBytes,
    missing,
    files,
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

export async function loadModelPrefs() {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const res = await chrome.storage.local.get({ [MODEL_PREFS_STORAGE_KEY]: null });
      const saved = res[MODEL_PREFS_STORAGE_KEY];
      if (saved && typeof saved === 'object') {
        const activeOcrPackId = MODEL_PACKS[saved.activeOcrPackId]?.category === 'ocr'
          ? saved.activeOcrPackId
          : DEFAULT_MODEL_PREFS.activeOcrPackId;
        const activeMathPackId = MODEL_PACKS[saved.activeMathPackId]?.category === 'math'
          ? saved.activeMathPackId
          : DEFAULT_MODEL_PREFS.activeMathPackId;
        const tierOverride = saved.tierOverride || 'auto';
        return { activeOcrPackId, activeMathPackId, tierOverride };
      }
    }
  } catch {}
  return { ...DEFAULT_MODEL_PREFS };
}

export async function saveModelPrefs(prefs) {
  const merged = { ...DEFAULT_MODEL_PREFS, ...prefs };
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ [MODEL_PREFS_STORAGE_KEY]: merged });
    }
  } catch {}
  return merged;
}

async function checkStorageQuota(neededBytes) {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      if (typeof est.quota === 'number' && typeof est.usage === 'number') {
        const free = est.quota - est.usage;
        if (free > 0 && free < neededBytes * 1.15) {
          const needMB = (neededBytes / 1048576).toFixed(0);
          const freeMB = (free / 1048576).toFixed(0);
          throw new Error(`Not enough browser storage (${freeMB} MB free, ~${needMB} MB needed)`);
        }
      }
    }
  } catch (err) {
    if (err?.message?.startsWith('Not enough browser storage')) throw err;
  }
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
        const blob = await resp.blob();
        if (onChunk) onChunk(blob.size, total || blob.size);
        return blob;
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
      // Assemble via Blob to avoid a 2x contiguous TypedArray allocation spike on low-RAM PCs
      return new Blob(chunks, { type: 'application/octet-stream' });
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
    }
  }
  throw lastErr || new Error('Model download failed');
}

/**
 * Downloads all missing files of a model pack on demand, validates each file, and caches offline.
 */
export async function downloadModelPack(packId, { onProgress, signal, customMirrorBase = '' } = {}) {
  const pack = MODEL_PACKS[packId];
  if (!pack) throw new Error(`Unknown model pack: ${packId}`);
  const cache = await openModelCache();
  if (!cache) throw new Error('Browser Cache API is unavailable');

  const totalApprox = pack.files.reduce((s, f) => s + (f.approxBytes || 0), 0);
  await checkStorageQuota(totalApprox + (packId === 'ort-runtime' ? 0 : ORT_WASM_EXACT_BYTES));

  // Ensure the verified CPU SIMD WASM runtime (exact SHA-256 pinned to ORT_WASM_VERSION) is cached first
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
              percent: Math.min(15, Math.round(p.percent * 0.15)),
            });
          }
        },
      });
    }
  }

  let completedBytes = 0;

  for (let i = 0; i < pack.files.length; i++) {
    const file = pack.files[i];
    const existing = await cache.match(getCacheUrl(packId, file.key));
    if (existing) {
      const existingSz = Number(existing.headers.get('X-AlasPDF-Size')) || file.approxBytes || 0;
      const verOk = packId !== 'ort-runtime' || existing.headers.get('X-AlasPDF-OrtVersion') === ORT_WASM_VERSION;
      if (verOk && existingSz >= (file.minBytes || 16)) {
        completedBytes += existingSz;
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
      await cache.delete(getCacheUrl(packId, file.key));
    }

    const candidateUrls = [...file.urls];
    if (customMirrorBase && customMirrorBase.trim()) {
      const base = customMirrorBase.trim().replace(/\/+$/, '');
      candidateUrls.unshift(`${base}/${file.filename}`);
    }

    try {
      const blob = await fetchWithProgress(candidateUrls, {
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
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const check = await validateModelFileBytes(bytes, file);
      if (!check.ok) {
        throw new Error(check.error);
      }
      await writeCachedModelFile(packId, file.key, bytes, { 'X-AlasPDF-Filename': file.filename });
      completedBytes += bytes.byteLength;
    } catch (err) {
      if (file.optional && !signal?.aborted) {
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
 * Manual offline file import with strict validation and optional pack/slot scoping.
 * Pass `{ targetPackId }` when importing from a specific hardware-tier card so shared filenames
 * (like `encoder_model.onnx`, `tokenizer.json`, `det.onnx`) always land in the exact chosen tier!
 */
export async function importOfflineModelFiles(fileList, { targetPackId = null, targetFileKey = null } = {}) {
  const imported = [];
  const unmatched = [];
  const rejected = [];

  const searchPacks = targetPackId && MODEL_PACKS[targetPackId]
    ? [MODEL_PACKS[targetPackId], MODEL_PACKS['ort-runtime']]
    : Object.values(MODEL_PACKS);

  const matchFileSpec = (lowerName, pack) => {
    for (const spec of pack.files) {
      if (targetFileKey && pack.id === targetPackId && spec.key === targetFileKey) {
        return spec;
      }
      const names = [spec.filename, ...(spec.aliases || [])].map((n) => n.toLowerCase());
      if (names.some((n) => lowerName === n || lowerName.endsWith(n))) {
        return spec;
      }
    }
    return null;
  };

  for (const file of fileList || []) {
    const lower = String(file.name || '').toLowerCase();
    let target = null;

    if (targetPackId && targetFileKey && MODEL_PACKS[targetPackId]) {
      const spec = MODEL_PACKS[targetPackId].files.find((f) => f.key === targetFileKey);
      if (spec) target = { packId: targetPackId, spec };
    }

    if (!target) {
      for (const pack of searchPacks) {
        const spec = matchFileSpec(lower, pack);
        if (spec) {
          target = { packId: pack.id, spec };
          break;
        }
      }
    }

    if (target) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const check = await validateModelFileBytes(bytes, target.spec);
      if (!check.ok) {
        rejected.push({ name: file.name, reason: check.error });
        continue;
      }
      await writeCachedModelFile(target.packId, target.spec.key, bytes, {
        'X-AlasPDF-Filename': target.spec.filename,
      });
      imported.push({ packId: target.packId, fileKey: target.spec.key, filename: target.spec.filename });
    } else {
      unmatched.push(file.name);
    }
  }
  return { imported, unmatched, rejected };
}
