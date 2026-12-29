// Zero-Byte Optional Local AI Bridge for Ollama (localhost:11434) and llama.cpp (localhost:8080).
// Allows users with 8GB+ RAM laptops (even without a dGPU) to run local VLMs (Qwen2.5-VL / MiniCPM-V)
// for complex handwritten Persian lecture notes and multi-line mathematical derivations while staying 100% private.

import { createOcrBlock, normalizePersianText } from '../ocrSchema.js';

export const DEFAULT_BRIDGE_CONFIG = {
  enabled: false,
  provider: 'ollama', // 'ollama' | 'openai'
  endpoint: 'http://127.0.0.1:11434',
  model: 'qwen2.5vl:3b',
};

export function isLocalhostEndpoint(url) {
  try {
    const parsed = new URL(url);
    return ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

export async function testLocalBridgeConnection(config = DEFAULT_BRIDGE_CONFIG) {
  const endpoint = String(config.endpoint || DEFAULT_BRIDGE_CONFIG.endpoint).replace(/\/+$/, '');
  if (!isLocalhostEndpoint(endpoint)) {
    throw new Error('Local Bridge only connects to localhost / 127.0.0.1 for privacy');
  }
  const url = config.provider === 'openai' ? `${endpoint}/v1/models` : `${endpoint}/api/tags`;
  const resp = await fetch(url, { method: 'GET' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  const models = config.provider === 'openai'
    ? (data?.data || []).map((m) => m.id)
    : (data?.models || []).map((m) => m.name);
  return { ok: true, models };
}

async function callLocalVlm({ endpoint, provider, model, base64Image, prompt, signal }) {
  const base = String(endpoint || DEFAULT_BRIDGE_CONFIG.endpoint).replace(/\/+$/, '');
  if (!isLocalhostEndpoint(base)) {
    throw new Error('Local Bridge only allows localhost endpoints');
  }
  const cleanB64 = String(base64Image || '').replace(/^data:image\/[^;]+;base64,/, '');

  if (provider === 'openai') {
    const resp = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature: 0.05,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${cleanB64}` } },
            ],
          },
        ],
      }),
    });
    if (!resp.ok) throw new Error(`Local OpenAI server HTTP ${resp.status}`);
    const json = await resp.json();
    return String(json?.choices?.[0]?.message?.content || '').trim();
  }

  // Ollama `/api/chat`
  const resp = await fetch(`${base}/api/chat`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      options: { temperature: 0.05 },
      messages: [
        {
          role: 'user',
          content: prompt,
          images: [cleanB64],
        },
      ],
    }),
  });
  if (!resp.ok) throw new Error(`Ollama HTTP ${resp.status}`);
  const json = await resp.json();
  return String(json?.message?.content || '').trim();
}

export async function recognizeMathViaLocalBridge(base64Image, config, signal) {
  const raw = await callLocalVlm({
    ...config,
    base64Image,
    signal,
    prompt:
      'Transcribe the mathematical formula in this image into clean LaTeX ONLY. ' +
      'Do not include explanations, markdown fences, or surrounding $ signs. Output pure LaTeX.',
  });
  const cleaned = raw
    .replace(/^```(?:latex|tex)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .replace(/^\$\$?|\$\$?$/g, '')
    .trim();
  return { latex: cleaned, confidence: cleaned ? 0.92 : 0 };
}

export async function recognizePageViaLocalBridge(base64Image, { lang = 'fa+en', config, signal } = {}) {
  const langHint = lang === 'fa' ? 'Persian (Farsi)' : lang === 'en' ? 'English' : 'Persian (Farsi) and English';
  const raw = await callLocalVlm({
    ...config,
    base64Image,
    signal,
    prompt:
      `Perform accurate OCR on this ${langHint} document page. ` +
      'Preserve paragraphs in reading order. Wrap standalone equations in $$ ... $$ and inline equations in $ ... $. ' +
      'Output ONLY the transcribed text and equations without commentary.',
  });

  const parts = raw.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
  const count = Math.max(1, parts.length);
  return parts.map((chunk, idx) => {
    const isMathBlock = /^\$\$[\s\S]+\$\$$/.test(chunk);
    const innerLatex = isMathBlock ? chunk.replace(/^\$\$|\$\$$/g, '').trim() : '';
    return createOcrBlock({
      type: isMathBlock ? 'math' : 'text',
      bbox: { x: 0.06, y: Math.min(0.92, 0.04 + (idx / count) * 0.88), w: 0.88, h: Math.min(0.18, 0.84 / count) },
      text: isMathBlock ? innerLatex : normalizePersianText(chunk),
      latex: innerLatex,
      confidence: 0.9,
      engine: 'local-bridge',
    });
  });
}
