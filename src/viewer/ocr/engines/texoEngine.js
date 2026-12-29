// Lightweight Math Formula-to-LaTeX ONNX Engine (`Texo / alephpi/FormulaNet`, ~20M params).
// Executes 100% locally in single-threaded CPU WASM (`onnxruntime-web`) with KV-cache support
// and strict tensor disposal so low-end CPUs handle handwritten & printed formulas smoothly.

import { prepareTexoMathTensor } from '../preprocess.js';

const BOS_TOKEN_ID = 0; // <s>
const PAD_TOKEN_ID = 1; // <pad>
const EOS_TOKEN_ID = 2; // </s>
const UNK_TOKEN_ID = 3; // <unk>

export function parseFormulaNetTokenizer(tokenizerJsonText) {
  const parsed = typeof tokenizerJsonText === 'string' ? JSON.parse(tokenizerJsonText) : tokenizerJsonText;
  const vocab = parsed?.model?.vocab || {};
  const idToToken = new Map();
  for (const [tok, id] of Object.entries(vocab)) {
    idToToken.set(Number(id), tok);
  }
  for (const added of parsed?.added_tokens || []) {
    if (typeof added.id === 'number' && typeof added.content === 'string') {
      idToToken.set(added.id, added.content);
    }
  }
  return {
    idToToken,
    bosId: BOS_TOKEN_ID,
    padId: PAD_TOKEN_ID,
    eosId: EOS_TOKEN_ID,
    unkId: UNK_TOKEN_ID,
  };
}

/**
 * Joins decoded FormulaNet WordLevel tokens into clean, idiomatic LaTeX.
 */
export function decodeFormulaNetTokens(tokenIds, tokenizer) {
  const parts = [];
  for (const rawId of tokenIds) {
    const id = Number(rawId);
    if (id === tokenizer.bosId || id === tokenizer.padId || id === tokenizer.eosId || id === tokenizer.unkId) {
      continue;
    }
    const tok = tokenizer.idToToken.get(id);
    if (!tok || tok === '<s>' || tok === '</s>' || tok === '<pad>' || tok === '<unk>') continue;
    parts.push(tok);
  }

  let out = '';
  for (let i = 0; i < parts.length; i++) {
    const tok = parts[i].replace(/^Ġ/, ' ').replace(/^▁/, ' ');
    if (i === 0) {
      out = tok.trimStart();
      continue;
    }
    const prev = out[out.length - 1] || '';
    const first = tok[0] || '';
    // Insert a space between a LaTeX macro like `\alpha` and a following letter/digit so macros never fuse
    const prevIsMacroEnd = /\\[a-zA-Z]+$/.test(out);
    const needsSpace = prevIsMacroEnd && /^[a-zA-Z0-9]/.test(tok);
    if (needsSpace && prev !== ' ' && first !== ' ') {
      out += ' ' + tok;
    } else {
      out += tok;
    }
  }

  return out
    .replace(/\s+/g, ' ')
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
  }

  async load({ encoderBytes, decoderBytes, tokenizerText }) {
    const opts = {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
    };
    if (encoderBytes && !this.encoderSession) {
      this.encoderSession = await this.ort.InferenceSession.create(encoderBytes, opts);
    }
    if (decoderBytes && !this.decoderSession) {
      this.decoderSession = await this.ort.InferenceSession.create(decoderBytes, opts);
    }
    if (tokenizerText && !this.tokenizer) {
      this.tokenizer = parseFormulaNetTokenizer(tokenizerText);
    }
  }

  async recognizeFormula(rgba, width, height, { maxTokens = 200, onToken } = {}) {
    if (!this.encoderSession || !this.decoderSession || !this.tokenizer) {
      throw new Error('Math ONNX model is not loaded');
    }

    const prep = prepareTexoMathTensor(rgba, width, height, 384);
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

    const decInputs = this.decoderSession.inputNames;
    const decOutputs = this.decoderSession.outputNames;
    const hasUseCache = decInputs.includes('use_cache_branch');
    const pastInputNames = decInputs.filter((n) => n.startsWith('past_key_values.'));
    const presentOutputNames = decOutputs.filter((n) => n.startsWith('present.'));
    const logitsOutName = decOutputs.find((n) => n === 'logits') || decOutputs[0];
    const encHiddenInName = decInputs.find((n) => n.includes('encoder_hidden')) || 'encoder_hidden_states';

    // mBART FormulaNet decoder config: 2 layers, 16 heads, head_dim = 384 / 16 = 24
    const numHeads = 16;
    const headDim = 24;

    const generated = [this.tokenizer.bosId];
    let pastCache = null; // Map<name, Tensor>
    let confSum = 0;
    let confCount = 0;

    try {
      for (let step = 0; step < maxTokens; step++) {
        const useCache = hasUseCache && step > 0 && pastCache !== null;
        const feeds = {};

        // input_ids: full sequence if stateless, or just last token when using KV-cache
        const stepIds = useCache ? [generated[generated.length - 1]] : generated;
        const idsData = BigInt64Array.from(stepIds, (id) => BigInt(id));
        const idsTensor = new this.ort.Tensor('int64', idsData, [1, stepIds.length]);
        feeds.input_ids = idsTensor;

        if (decInputs.includes(encHiddenInName)) {
          feeds[encHiddenInName] = encoderHidden;
        }

        let cacheFlagTensor = null;
        const dummyTensors = [];
        if (hasUseCache) {
          cacheFlagTensor = new this.ort.Tensor('bool', Uint8Array.from([useCache ? 1 : 0]), [1]);
          feeds.use_cache_branch = cacheFlagTensor;
        }

        if (pastInputNames.length > 0) {
          if (useCache && pastCache) {
            for (const name of pastInputNames) {
              feeds[name] = pastCache.get(name);
            }
          } else {
            for (const name of pastInputNames) {
              const empty = new this.ort.Tensor('float32', new Float32Array(0), [1, numHeads, 0, headDim]);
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
        const dims = logits.dims; // [1, seqLen, vocabSize]
        const seqLen = dims[1];
        const vocabSize = dims[2];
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

        // Compute softmax confidence for the picked token
        let expSum = 0;
        for (let v = 0; v < vocabSize; v++) expSum += Math.exp(data[offset + v] - bestVal);
        const prob = 1 / Math.max(1e-6, expSum);

        // Update KV cache & dispose old tensors carefully
        if (hasUseCache && presentOutputNames.length === pastInputNames.length) {
          const nextCache = new Map();
          for (let i = 0; i < presentOutputNames.length; i++) {
            const pIn = pastInputNames[i];
            const pOut = presentOutputNames[i];
            const isEncoderKv = pIn.includes('.encoder.');
            if (useCache && isEncoderKv && pastCache?.has(pIn)) {
              // Encoder KV states are constant across steps — keep original & discard duplicate
              nextCache.set(pIn, pastCache.get(pIn));
              outMap[pOut]?.dispose?.();
            } else {
              if (pastCache?.has(pIn)) pastCache.get(pIn)?.dispose?.();
              nextCache.set(pIn, outMap[pOut]);
            }
          }
          pastCache = nextCache;
        } else {
          for (const pOut of presentOutputNames) outMap[pOut]?.dispose?.();
        }
        logits.dispose?.();

        if (bestId === this.tokenizer.eosId || bestId === this.tokenizer.padId) {
          break;
        }
        generated.push(bestId);
        confSum += prob;
        confCount++;

        // Guard against pathological token loops
        if (generated.length >= 12) {
          const tail = generated.slice(-8);
          if (tail.every((x) => x === tail[0])) break;
        }

        if (onToken && step % 6 === 0) {
          onToken(decodeFormulaNetTokens(generated, this.tokenizer), step + 1);
        }
      }
    } finally {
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
