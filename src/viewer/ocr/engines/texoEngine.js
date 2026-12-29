// Multi-Architecture Vision-Encoder-Decoder Math-to-LaTeX ONNX Engine for AlasPDF.
// Supports ALL hardware-tiered math models cleanly on single-threaded CPU WASM:
//  - `texo`     (alephpi/FormulaNet, 20M WordLevel, 384x384 UniMERNet norm, 16 heads x 24 dim)
//  - `pix2text` (Pix2Text MFR 1.5 FP16/FP32, ByteLevel BPE, 384x384 DeiT 0.5/0.5, 8 heads x 32 dim)
//  - `texify`   (Xenova/texify INT8, ByteLevel BPE, 420x420 Donut ImageNet norm, 16 heads x 64 dim)
// Auto-adapts to optional `encoder_attention_mask` / `decoder_attention_mask`, scalar vs `[1]`
// `use_cache_branch`, `float16` vs `float32` KV caches, 2D/3D logits, and exact-name KV pairing.

import { prepareTexoMathTensor, prepareMathVisionTensor } from '../preprocess.js';

// Standard GPT-2 / HuggingFace ByteLevel BPE unicode-to-byte inverse table
let _unicodeToByte = null;
function getUnicodeToByteMap() {
  if (_unicodeToByte) return _unicodeToByte;
  const bs = [];
  for (let i = 33; i <= 126; i++) bs.push(i);
  for (let i = 161; i <= 172; i++) bs.push(i);
  for (let i = 174; i <= 255; i++) bs.push(i);
  const cs = bs.slice();
  let n = 0;
  for (let b = 0; b < 256; b++) {
    if (!bs.includes(b)) {
      bs.push(b);
      cs.push(256 + n);
      n++;
    }
  }
  const map = new Map();
  for (let i = 0; i < bs.length; i++) {
    map.set(String.fromCharCode(cs[i]), bs[i]);
  }
  _unicodeToByte = map;
  return map;
}

function decodeByteLevelString(text) {
  const map = getUnicodeToByteMap();
  const bytes = [];
  for (const ch of text) {
    const b = map.get(ch);
    if (b !== undefined) {
      bytes.push(b);
    } else {
      const encoded = new TextEncoder().encode(ch);
      for (const eb of encoded) bytes.push(eb);
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes));
}

export function parseFormulaNetTokenizer(tokenizerJsonText, overrides = {}) {
  const parsed = typeof tokenizerJsonText === 'string' ? JSON.parse(tokenizerJsonText) : tokenizerJsonText;
  const vocab = parsed?.model?.vocab || {};
  const idToToken = new Map();
  const tokenToId = new Map();
  for (const [tok, id] of Object.entries(vocab)) {
    const numId = Number(id);
    idToToken.set(numId, tok);
    tokenToId.set(tok, numId);
  }
  const specialIds = new Set();
  for (const added of parsed?.added_tokens || []) {
    if (typeof added.id === 'number' && typeof added.content === 'string') {
      idToToken.set(added.id, added.content);
      tokenToId.set(added.content, added.id);
      if (added.special) specialIds.add(added.id);
    }
  }

  const bosId = typeof overrides.bosId === 'number'
    ? overrides.bosId
    : (tokenToId.get('<s>') ?? 0);
  const padId = typeof overrides.padId === 'number'
    ? overrides.padId
    : (tokenToId.get('<pad>') ?? 1);
  const eosId = typeof overrides.eosId === 'number'
    ? overrides.eosId
    : (tokenToId.get('</s>') ?? 2);
  const unkId = typeof overrides.unkId === 'number'
    ? overrides.unkId
    : (tokenToId.get('<unk>') ?? 3);

  specialIds.add(bosId);
  specialIds.add(padId);
  specialIds.add(eosId);
  specialIds.add(unkId);

  const isByteLevel =
    parsed?.decoder?.type === 'ByteLevel' ||
    parsed?.model?.type === 'BPE';

  return {
    idToToken,
    specialIds,
    isByteLevel,
    bosId,
    padId,
    eosId,
    unkId,
  };
}

/**
 * Decodes generated token IDs into clean LaTeX for BOTH WordLevel (FormulaNet)
 * and ByteLevel BPE (Pix2Text MFR 1.5, Texify) tokenizers.
 */
export function decodeFormulaNetTokens(tokenIds, tokenizer) {
  const parts = [];
  for (const rawId of tokenIds) {
    const id = Number(rawId);
    if (
      id === tokenizer.bosId ||
      id === tokenizer.padId ||
      id === tokenizer.eosId ||
      id === tokenizer.unkId ||
      tokenizer.specialIds?.has(id)
    ) {
      continue;
    }
    const tok = tokenizer.idToToken.get(id);
    if (!tok || tok === '<s>' || tok === '</s>' || tok === '<pad>' || tok === '<unk>' || tok === '<mask>') {
      continue;
    }
    parts.push(tok);
  }

  let out = '';
  if (tokenizer.isByteLevel) {
    out = decodeByteLevelString(parts.join(''));
    out = out.trim().replace(/^\$\$+\s*/, '').replace(/\s*\$\$+$/, '');
    if (out.startsWith('$') && out.endsWith('$') && out.length > 2) {
      out = out.slice(1, -1).trim();
    }
  } else {
    for (let i = 0; i < parts.length; i++) {
      const tok = parts[i].replace(/^Ġ/, ' ').replace(/^▁/, ' ');
      if (i === 0) {
        out = tok.trimStart();
        continue;
      }
      const prev = out[out.length - 1] || '';
      const first = tok[0] || '';
      const prevIsMacroEnd = /\\[a-zA-Z]+$/.test(out);
      const needsSpace = prevIsMacroEnd && /^[a-zA-Z0-9]/.test(tok);
      if (needsSpace && prev !== ' ' && first !== ' ') {
        out += ' ' + tok;
      } else {
        out += tok;
      }
    }
  }

  return out
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\{\s+/g, '{')
    .replace(/\s+\}/g, '}')
    .replace(/\s+_/g, '_')
    .replace(/\s+\^/g, '^')
    .trim();
}

export class TexoMathEngine {
  constructor(ort) {
    this.ort = ort;
    this.encoderSession = null;
    this.decoderSession = null;
    this.tokenizer = null;
    this.engineConfig = {
      profile: 'texo',
      imageSize: 384,
      preprocess: 'unimernet',
      numHeads: 16,
      headDim: 24,
      bosId: 0,
      padId: 1,
      eosId: 2,
      unkId: 3,
    };
  }

  async load({ encoderBytes, decoderBytes, tokenizerText, engineConfig = {}, enableCpuMemArena = true }) {
    this.engineConfig = { ...this.engineConfig, ...engineConfig };
    const opts = {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      enableCpuMemArena: Boolean(enableCpuMemArena),
      enableMemPattern: Boolean(enableCpuMemArena),
    };
    try {
      if (encoderBytes && !this.encoderSession) {
        this.encoderSession = await this.ort.InferenceSession.create(encoderBytes, opts);
      }
      if (decoderBytes && !this.decoderSession) {
        this.decoderSession = await this.ort.InferenceSession.create(decoderBytes, opts);
      }
      if (tokenizerText && !this.tokenizer) {
        this.tokenizer = parseFormulaNetTokenizer(tokenizerText, this.engineConfig);
      }
    } catch (err) {
      await this.dispose();
      throw err;
    }
  }

  _prepareInput(rgba, width, height) {
    const cfg = this.engineConfig;
    const size = cfg.imageSize || 384;
    if (cfg.preprocess === 'pix2text' || cfg.preprocess === 'donut') {
      return prepareMathVisionTensor(rgba, width, height, {
        size,
        mean: cfg.mean || [0.5, 0.5, 0.5],
        std: cfg.std || [0.5, 0.5, 0.5],
        padColor: cfg.padColor ?? 255,
        grayscale: false,
        marginPad: 8,
      });
    }
    return prepareTexoMathTensor(rgba, width, height, size);
  }

  async recognizeFormula(rgba, width, height, { maxTokens = 200, onToken, yieldSlice = null } = {}) {
    if (!this.encoderSession || !this.decoderSession || !this.tokenizer) {
      throw new Error('Math ONNX model is not loaded');
    }

    const prep = this._prepareInput(rgba, width, height);
    if (prep.empty) {
      return { latex: '', confidence: 0, tokenCount: 0 };
    }

    const encInName = this.encoderSession.inputNames[0];
    const encOutName = this.encoderSession.outputNames[0];
    const pixelTensor = new this.ort.Tensor('float32', prep.data, prep.dims);
    let encOutputs = null;
    let encoderHidden = null;

    try {
      encOutputs = await this.encoderSession.run({ [encInName]: pixelTensor });
      encoderHidden = encOutputs[encOutName];
    } finally {
      pixelTensor.dispose?.();
    }

    if (yieldSlice) await yieldSlice();

    const decInputs = this.decoderSession.inputNames;
    const decOutputs = this.decoderSession.outputNames;
    const inputMetaByName = new Map(
      Array.isArray(this.decoderSession.inputMetadata)
        ? this.decoderSession.inputMetadata.map((m) => [m.name, m])
        : []
    );

    const hasUseCache = decInputs.includes('use_cache_branch');
    const useCacheMeta = inputMetaByName.get('use_cache_branch');
    const useCacheDims = Array.isArray(useCacheMeta?.shape) && useCacheMeta.shape.length === 0 ? [] : [1];

    const pastInputNames = decInputs.filter((n) => n.startsWith('past_key_values.'));
    const presentOutputSet = new Set(decOutputs.filter((n) => n.startsWith('present.')));
    const logitsOutName = decOutputs.find((n) => n === 'logits') || decOutputs[0];
    const encHiddenInName = decInputs.find((n) => n.includes('encoder_hidden')) || 'encoder_hidden_states';
    const encMaskInName = decInputs.find((n) => n === 'encoder_attention_mask');
    const decMaskInName = decInputs.find((n) => n === 'decoder_attention_mask' || n === 'attention_mask');

    const defaultHeads = this.engineConfig.numHeads || 16;
    const defaultHeadDim = this.engineConfig.headDim || 24;

    const encSeqLen = encoderHidden.dims?.[1] || 1;
    let encMaskTensor = null;
    if (encMaskInName) {
      encMaskTensor = new this.ort.Tensor('int64', new BigInt64Array(encSeqLen).fill(1n), [1, encSeqLen]);
    }

    const generated = [this.tokenizer.bosId];
    let pastCache = null;
    let confSum = 0;
    let confCount = 0;

    try {
      for (let step = 0; step < maxTokens; step++) {
        if (yieldSlice && step > 0 && step % 2 === 0) await yieldSlice();

        const useCache = hasUseCache && step > 0 && pastCache !== null;
        const feeds = {};

        const stepIds = useCache ? [generated[generated.length - 1]] : generated;
        const idsData = BigInt64Array.from(stepIds, (id) => BigInt(id));
        const idsTensor = new this.ort.Tensor('int64', idsData, [1, stepIds.length]);
        feeds.input_ids = idsTensor;

        if (decInputs.includes(encHiddenInName)) {
          feeds[encHiddenInName] = encoderHidden;
        }
        if (encMaskTensor) {
          feeds[encMaskInName] = encMaskTensor;
        }

        let cacheFlagTensor = null;
        const dummyTensors = [];
        if (decMaskInName) {
          const decMask = new this.ort.Tensor('int64', new BigInt64Array(generated.length).fill(1n), [1, generated.length]);
          feeds[decMaskInName] = decMask;
          dummyTensors.push(decMask);
        }
        if (hasUseCache) {
          cacheFlagTensor = new this.ort.Tensor('bool', Uint8Array.from([useCache ? 1 : 0]), useCacheDims);
          feeds.use_cache_branch = cacheFlagTensor;
        }

        if (pastInputNames.length > 0) {
          if (useCache && pastCache) {
            for (const name of pastInputNames) {
              feeds[name] = pastCache.get(name);
            }
          } else {
            for (const name of pastInputNames) {
              const meta = inputMetaByName.get(name);
              const metaShape = meta?.shape || meta?.dimensions;
              const nHeads = typeof metaShape?.[1] === 'number' && metaShape[1] > 0 ? metaShape[1] : defaultHeads;
              const hDim = typeof metaShape?.[3] === 'number' && metaShape[3] > 0 ? metaShape[3] : defaultHeadDim;
              const kvType = meta?.type === 'float16' ? 'float16' : 'float32';
              const emptyArr = kvType === 'float16' ? new Uint16Array(0) : new Float32Array(0);
              const empty = new this.ort.Tensor(kvType, emptyArr, [1, nHeads, 0, hDim]);
              feeds[name] = empty;
              dummyTensors.push(empty);
            }
          }
        }

        let outMap = null;
        try {
          outMap = await this.decoderSession.run(feeds);
        } finally {
          idsTensor.dispose?.();
          cacheFlagTensor?.dispose?.();
          for (const dt of dummyTensors) dt.dispose?.();
        }

        const logits = outMap[logitsOutName];
        const dims = logits.dims;
        const seqLen = dims.length >= 3 ? dims[dims.length - 2] : 1;
        const vocabSize = dims[dims.length - 1];
        const offset = (seqLen - 1) * vocabSize;
        const data = logits.data;

        let bestId = 0;
        let bestVal = -Infinity;
        for (let v = 0; v < vocabSize; v++) {
          const val = data[offset + v];
          if (val > bestVal) {
            bestVal = val;
            bestId = v;
          }
        }

        let expSum = 0;
        for (let v = 0; v < vocabSize; v++) expSum += Math.exp(data[offset + v] - bestVal);
        const prob = 1 / Math.max(1e-6, expSum);

        // Name-matched KV-cache update + guaranteed disposal of all unretained outputs
        const retained = new Set();
        if (hasUseCache && pastInputNames.length > 0 && presentOutputSet.size > 0) {
          const nextCache = new Map();
          for (const pIn of pastInputNames) {
            const pOut = pIn.replace(/^past_key_values\./, 'present.');
            const isEncoderKv = pIn.includes('.encoder.');
            const prevT = pastCache?.get(pIn);
            const outT = outMap[pOut];
            if (useCache && isEncoderKv && prevT && (prevT.dims?.[2] || 0) > 0) {
              nextCache.set(pIn, prevT);
            } else if (outT) {
              prevT?.dispose?.();
              nextCache.set(pIn, outT);
              retained.add(pOut);
            }
          }
          pastCache = nextCache.size === pastInputNames.length ? nextCache : null;
        }
        for (const [k, t] of Object.entries(outMap)) {
          if (!retained.has(k)) t?.dispose?.();
        }

        if (bestId === this.tokenizer.eosId || bestId === this.tokenizer.padId) {
          break;
        }
        generated.push(bestId);
        confSum += prob;
        confCount++;

        if (generated.length >= 12) {
          const tail = generated.slice(-8);
          if (tail.every((x) => x === tail[0])) break;
        }

        if (onToken && step % 6 === 0) {
          onToken(decodeFormulaNetTokens(generated, this.tokenizer), step + 1);
        }
      }
    } finally {
      encMaskTensor?.dispose?.();
      if (pastCache) {
        for (const t of pastCache.values()) t?.dispose?.();
      }
      if (encOutputs) {
        for (const t of Object.values(encOutputs)) t?.dispose?.();
      }
    }

    const latex = decodeFormulaNetTokens(generated, this.tokenizer);
    return {
      latex,
      confidence: confCount > 0 ? confSum / confCount : 0,
      tokenCount: confCount,
    };
  }

  async dispose() {
    for (const s of [this.encoderSession, this.decoderSession]) {
      try { await s?.release?.(); } catch {}
    }
    this.encoderSession = null;
    this.decoderSession = null;
  }
}
