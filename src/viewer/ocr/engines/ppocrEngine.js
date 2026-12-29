// PP-OCR Mobile / Server ONNX Engine (Persian/Arabic + English) running on single-threaded CPU WASM.
// Supports both PP-OCRv3 (.txt dicts, H=32) and PP-OCRv5 (inference.yml dicts, H=48),
// sequential memory-safe session loading, low-end arena disabling, and cooperative yielding.

import {
  cropRgba,
  normalizePageIllumination,
  preparePpocrDetTensor,
  extractBoxesFromDbMap,
  preparePpocrRecTensor,
} from '../preprocess.js';
import {
  createOcrBlock,
  sortBlocksReadingOrder,
  looksLikeMathExpression,
  hasRtlScript,
} from '../ocrSchema.js';

function unquoteYamlScalar(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

/**
 * Parses BOTH plain newline-delimited PaddleOCR `.txt` dictionaries AND
 * PaddleOCR v5 `inference.yml` files (`PostProcess.character_dict:`).
 */
export function parsePaddleDict(dictText) {
  const raw = String(dictText || '').replace(/\r\n/g, '\n');

  // Detect PaddleOCR v5 `inference.yml` format containing `character_dict:`
  const yamlMatch = raw.match(/(?:^|\n)([ \t]*)character_dict:\s*\n([\s\S]*)$/);
  if (yamlMatch) {
    const baseIndent = yamlMatch[1].length;
    const bodyLines = yamlMatch[2].split('\n');
    const chars = [];
    for (const line of bodyLines) {
      if (!line.trim() || line.trimStart().startsWith('#')) continue;
      const itemMatch = line.match(/^([ \t]*)-\s(.*)$/);
      if (itemMatch) {
        chars.push(unquoteYamlScalar(itemMatch[2]));
      } else {
        const curIndent = (line.match(/^([ \t]*)/)?.[1] || '').length;
        if (curIndent <= baseIndent) break;
      }
    }
    if (chars.length > 0) {
      return ['', ...chars, ' '];
    }
  }

  // Standard plain `.txt` dictionary (one character per line)
  const lines = raw.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return ['', ...lines, ' '];
}

/**
 * Extracts `RecResizeImg.image_shape` height (32 or 48) from a PaddleOCR `inference.yml` if present.
 */
export function parsePaddleRecHeightFromYaml(dictText, fallback = 32) {
  const m = String(dictText || '').match(/image_shape:\s*\n\s*-\s*3\s*\n\s*-\s*(\d+)/);
  if (m) {
    const h = Number(m[1]);
    if (h >= 24 && h <= 64) return h;
  }
  return fallback;
}

/**
 * Standard CTC greedy decoder over logits/probabilities of shape [1, T, C].
 */
export function decodeCtcGreedy(data, seqLen, numClasses, charset) {
  let prevIdx = 0;
  let text = '';
  let confSum = 0;
  let confCount = 0;

  for (let t = 0; t < seqLen; t++) {
    const base = t * numClasses;
    let bestIdx = 0;
    let bestVal = -Infinity;
    for (let c = 0; c < numClasses; c++) {
      const v = data[base + c];
      if (v > bestVal) {
        bestVal = v;
        bestIdx = c;
      }
    }
    if (bestIdx > 0 && bestIdx !== prevIdx) {
      const ch = charset[bestIdx];
      if (ch !== undefined) {
        text += ch;
        let prob = bestVal;
        if (bestVal < 0 || bestVal > 1.001) {
          let expSum = 0;
          for (let c = 0; c < numClasses; c++) expSum += Math.exp(data[base + c] - bestVal);
          prob = 1 / Math.max(1e-6, expSum);
        }
        confSum += Math.max(0, Math.min(1, prob));
        confCount++;
      }
    }
    prevIdx = bestIdx;
  }

  return {
    text: text.trim(),
    confidence: confCount > 0 ? confSum / confCount : 0,
  };
}

export class PpocrEngine {
  constructor(ort) {
    this.ort = ort;
    this.detSession = null;
    this.recFaSession = null;
    this.recEnSession = null;
    this.dictFa = null;
    this.dictEn = null;
    this.recFaHeight = 32;
    this.recEnHeight = 32;
  }

  async load({
    detBytes,
    recFaBytes,
    dictFaText,
    recEnBytes,
    dictEnText,
    recFaHeight = null,
    recEnHeight = null,
    enableCpuMemArena = true,
  }) {
    const opts = {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      enableCpuMemArena: Boolean(enableCpuMemArena),
      enableMemPattern: Boolean(enableCpuMemArena),
    };
    try {
      if (detBytes && !this.detSession) {
        this.detSession = await this.ort.InferenceSession.create(detBytes, opts);
      }
      if (recFaBytes && !this.recFaSession) {
        this.recFaSession = await this.ort.InferenceSession.create(recFaBytes, opts);
        this.dictFa = parsePaddleDict(dictFaText);
        const ymlH = parsePaddleRecHeightFromYaml(dictFaText, recFaHeight || 32);
        this.recFaHeight = recFaHeight || this._inferRecHeight(this.recFaSession, ymlH);
      }
      if (recEnBytes && !this.recEnSession) {
        this.recEnSession = await this.ort.InferenceSession.create(recEnBytes, opts);
        this.dictEn = parsePaddleDict(dictEnText);
        const ymlH = parsePaddleRecHeightFromYaml(dictEnText, recEnHeight || 32);
        this.recEnHeight = recEnHeight || this._inferRecHeight(this.recEnSession, ymlH);
      }
    } catch (err) {
      await this.dispose();
      throw err;
    }
  }

  _inferRecHeight(session, fallback = 32) {
    try {
      const meta = session.inputMetadata?.[0];
      const dims = meta?.dimensions || meta?.shape;
      if (Array.isArray(dims) && typeof dims[2] === 'number' && dims[2] >= 24 && dims[2] <= 64) {
        return dims[2];
      }
    } catch {}
    return fallback;
  }

  async detectBoxes(rgba, width, height, { maxSide = 960, enhance = true } = {}) {
    if (!this.detSession) throw new Error('Detection session not loaded');
    const source = enhance ? normalizePageIllumination(rgba, width, height) : rgba;
    const prep = preparePpocrDetTensor(source, width, height, maxSide);
    const inputName = this.detSession.inputNames[0];
    const outputName = this.detSession.outputNames[0];
    const inputTensor = new this.ort.Tensor('float32', prep.data, prep.dims);
    let results = null;
    try {
      results = await this.detSession.run({ [inputName]: inputTensor });
      const out = results[outputName];
      const outDims = out.dims;
      const mapH = outDims[outDims.length - 2] || prep.resizeH;
      const mapW = outDims[outDims.length - 1] || prep.resizeW;
      return extractBoxesFromDbMap(out.data, mapW, mapH, {
        thresh: 0.3,
        boxThresh: 0.45,
        unclipRatio: 1.5,
      });
    } finally {
      inputTensor.dispose?.();
      if (results) {
        for (const t of Object.values(results)) t?.dispose?.();
      }
    }
  }

  async recognizeCrop(rgba, width, height, { lang = 'fa+en' } = {}) {
    const runRec = async (session, charset, targetH) => {
      const prep = preparePpocrRecTensor(rgba, width, height, { targetH, maxW: 640 });
      const inputName = session.inputNames[0];
      const outputName = session.outputNames[0];
      const tensor = new this.ort.Tensor('float32', prep.data, prep.dims);
      let results = null;
      try {
        results = await session.run({ [inputName]: tensor });
        const out = results[outputName];
        const [, seqLen, numClasses] = out.dims;
        return decodeCtcGreedy(out.data, seqLen, numClasses, charset);
      } finally {
        tensor.dispose?.();
        if (results) {
          for (const t of Object.values(results)) t?.dispose?.();
        }
      }
    };

    if (lang === 'en' && this.recEnSession) {
      return await runRec(this.recEnSession, this.dictEn, this.recEnHeight);
    }
    if (lang === 'fa' && this.recFaSession) {
      return await runRec(this.recFaSession, this.dictFa, this.recFaHeight);
    }

    let best = { text: '', confidence: 0 };
    if (this.recFaSession) {
      best = await runRec(this.recFaSession, this.dictFa, this.recFaHeight);
    }
    if (this.recEnSession && (!best.text || (!hasRtlScript(best.text) && best.confidence < 0.92))) {
      const enRes = await runRec(this.recEnSession, this.dictEn, this.recEnHeight);
      if (enRes.text && (!best.text || enRes.confidence > best.confidence + 0.03)) {
        best = enRes;
      }
    }
    return best;
  }

  async recognizePage(rgba, width, height, { lang = 'fa+en', maxSide = 960, onBoxProgress, yieldSlice = null } = {}) {
    const cleanRgba = normalizePageIllumination(rgba, width, height);
    let boxes = await this.detectBoxes(cleanRgba, width, height, { maxSide, enhance: false });
    if (!boxes.length) {
      boxes = [{ x: 0, y: 0, w: 1, h: 1, score: 0.75 }];
    }

    const blocks = [];
    for (let i = 0; i < boxes.length; i++) {
      if (yieldSlice) await yieldSlice();
      const b = boxes[i];
      const crop = cropRgba(cleanRgba, width, height, b.x * width, b.y * height, b.w * width, b.h * height);
      const rec = await this.recognizeCrop(crop.data, crop.width, crop.height, { lang });
      if (rec.text) {
        const isMath = looksLikeMathExpression(rec.text);
        blocks.push(
          createOcrBlock({
            type: isMath ? 'math' : 'text',
            bbox: { x: b.x, y: b.y, w: b.w, h: b.h },
            text: rec.text,
            latex: isMath ? rec.text : '',
            confidence: Math.min(1, rec.confidence * 0.85 + (b.score || 0.85) * 0.15),
            engine: 'ppocr',
          })
        );
      }
      if (onBoxProgress) onBoxProgress(i + 1, boxes.length);
    }

    return sortBlocksReadingOrder(blocks, lang === 'fa' ? 'rtl' : lang === 'en' ? 'ltr' : 'auto');
  }

  async dispose() {
    for (const s of [this.detSession, this.recFaSession, this.recEnSession]) {
      try { await s?.release?.(); } catch {}
    }
    this.detSession = null;
    this.recFaSession = null;
    this.recEnSession = null;
  }
}
