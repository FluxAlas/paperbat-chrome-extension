// Symmetric chunked Native Messaging bridge (512 KiB chunks, safely under Chrome's 1 MiB limit).

export const HOST_NAME = 'com.paperbat.host';
export const CHUNK_SIZE = 512 * 1024;
export const DIRECT_LIMIT = 700 * 1024;

export function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const blockSize = 0x8000;
  let binary = '';
  for (let i = 0; i < arr.length; i += blockSize) {
    const slice = arr.subarray(i, i + blockSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function splitJsonFrames(obj, reqId, chunkSize = CHUNK_SIZE, directLimit = DIRECT_LIMIT) {
  const serialized = JSON.stringify(obj);
  if (serialized.length <= directLimit) {
    return [obj];
  }
  const total = Math.ceil(serialized.length / chunkSize);
  const frames = [];
  for (let i = 0; i < total; i++) {
    frames.push({
      type: 'chunk',
      id: reqId,
      chunkIndex: i,
      totalChunks: total,
      data: serialized.slice(i * chunkSize, (i + 1) * chunkSize),
    });
  }
  return frames;
}

export class ChunkReassembler {
  constructor() {
    this.buffers = new Map();
  }

  push(msg) {
    if (!msg || msg.type !== 'chunk') {
      return msg;
    }
    const { id, chunkIndex, totalChunks, data } = msg;
    if (!id || !Number.isInteger(totalChunks) || totalChunks <= 0 || chunkIndex < 0 || chunkIndex >= totalChunks) {
      throw new Error('Invalid chunk envelope received from native host');
    }
    let entry = this.buffers.get(id);
    if (!entry) {
      entry = { total: totalChunks, parts: new Array(totalChunks), received: 0 };
      this.buffers.set(id, entry);
    }
    if (entry.parts[chunkIndex] === undefined) {
      entry.received += 1;
    }
    entry.parts[chunkIndex] = data;
    if (entry.received === entry.total) {
      this.buffers.delete(id);
      return JSON.parse(entry.parts.join(''));
    }
    return null;
  }

  clear() {
    this.buffers.clear();
  }
}

export class NativeBridge {
  constructor(hostName = HOST_NAME) {
    this.hostName = hostName;
    this.port = null;
    this.pending = new Map();
    this.reassembler = new ChunkReassembler();
    this.lastStatus = null;
  }

  _ensurePort() {
    if (this.port) return this.port;
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.connectNative) {
      throw new Error('Native Messaging API unavailable in this context');
    }
    const port = chrome.runtime.connectNative(this.hostName);
    this.port = port;

    port.onMessage.addListener((rawMsg) => {
      try {
        const msg = this.reassembler.push(rawMsg);
        if (!msg) return;
        const reqId = msg.id;
        const entry = this.pending.get(reqId);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(reqId);
        if (msg.ok) {
          entry.resolve(msg);
        } else {
          const err = new Error(msg.error || 'Native host error');
          err.code = msg.code || 'HOST_ERROR';
          entry.reject(err);
        }
      } catch (err) {
        // Reassembly error: keep port healthy unless disconnected
        console.error('[Paperbat NativeBridge]', err);
      }
    });

    port.onDisconnect.addListener(() => {
      const lastErr = chrome.runtime?.lastError?.message || 'Native host disconnected';
      this.port = null;
      this.reassembler.clear();
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(lastErr));
      }
      this.pending.clear();
    });

    return port;
  }

  _send(action, payload = {}, timeoutMs = 125000) {
    const id = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

    return new Promise((resolve, reject) => {
      let port;
      try {
        port = this._ensurePort();
      } catch (err) {
        reject(err);
        return;
      }

      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Native host request '${action}' timed out`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      const request = { id, action, ...payload };
      const frames = splitJsonFrames(request, id);
      try {
        for (const frame of frames) {
          port.postMessage(frame);
        }
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async ping() {
    try {
      const res = await this._send('ping', {}, 6000);
      this.lastStatus = res;
      return res;
    } catch (err) {
      this.lastStatus = { ok: false, error: err.message, cliAvailable: false, desktopAvailable: false };
      return this.lastStatus;
    }
  }

  async openDesktop(bytes, fileName = 'document.pdf') {
    return this._send('open_desktop', {
      fileName,
      dataBase64: bytesToBase64(bytes),
    }, 15000);
  }

  async compress(bytes, preset = 'balanced') {
    const res = await this._send('compress', {
      preset,
      dataBase64: bytesToBase64(bytes),
    });
    return {
      bytes: base64ToBytes(res.dataBase64),
      originalSize: res.originalSize,
      newSize: res.newSize,
      preset: res.preset,
    };
  }

  async exportDocx(bytes) {
    const res = await this._send('export_docx', { dataBase64: bytesToBase64(bytes) });
    return { bytes: base64ToBytes(res.dataBase64), mimeType: res.mimeType, ext: res.ext };
  }

  async exportMd(bytes) {
    const res = await this._send('export_md', { dataBase64: bytesToBase64(bytes) });
    return { bytes: base64ToBytes(res.dataBase64), mimeType: res.mimeType, ext: res.ext };
  }

  async exportHtml(bytes) {
    const res = await this._send('export_html', { dataBase64: bytesToBase64(bytes) });
    return { bytes: base64ToBytes(res.dataBase64), mimeType: res.mimeType, ext: res.ext };
  }

  async protect(bytes, password) {
    const res = await this._send('protect', {
      password,
      dataBase64: bytesToBase64(bytes),
    });
    return base64ToBytes(res.dataBase64);
  }

  async unlock(bytes, password) {
    const res = await this._send('unlock', {
      password,
      dataBase64: bytesToBase64(bytes),
    });
    return base64ToBytes(res.dataBase64);
  }

  async ocr(bytes, { lang = 'auto', dpi = 220, force = false, engine = 'auto', pages = '' } = {}) {
    const res = await this._send('ocr', {
      lang,
      dpi,
      force,
      engine,
      pages,
      dataBase64: bytesToBase64(bytes),
    }, 180000);
    return { bytes: base64ToBytes(res.dataBase64), log: res.log || '' };
  }

  async preflight(bytes) {
    const res = await this._send('preflight', { dataBase64: bytesToBase64(bytes) });
    return res.report;
  }

  async sanitize(bytes) {
    const res = await this._send('sanitize', { dataBase64: bytesToBase64(bytes) });
    return {
      bytes: base64ToBytes(res.dataBase64),
      originalSize: res.originalSize,
      newSize: res.newSize,
    };
  }

  async watermark(bytes, { text, opacity = 0.22, size = 54 } = {}) {
    const res = await this._send('watermark', {
      text,
      opacity,
      size,
      dataBase64: bytesToBase64(bytes),
    });
    return base64ToBytes(res.dataBase64);
  }

  async bates(bytes, { header = '', footer = '', pageNumbers = true, prefix = '', start = 1, fontSize = 9 } = {}) {
    const res = await this._send('bates', {
      header,
      footer,
      pageNumbers,
      prefix,
      start,
      fontSize,
      dataBase64: bytesToBase64(bytes),
    });
    return base64ToBytes(res.dataBase64);
  }

  async summary(bytes, maxPoints = 5) {
    const res = await this._send('summary', {
      maxPoints,
      dataBase64: bytesToBase64(bytes),
    });
    return res.summary;
  }

  async cutSignature(imageBytes, { sensitivity = 0.5, ink = null, fileName = 'sig.png' } = {}) {
    const res = await this._send('cut_signature', {
      fileName,
      sensitivity,
      ink,
      dataBase64: bytesToBase64(imageBytes),
    });
    return base64ToBytes(res.dataBase64);
  }
}
