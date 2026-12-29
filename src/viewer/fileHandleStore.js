// IndexedDB cache (v2) for FileSystemFileHandle & Trusted Auto-Save DirectoryHandles,
// plus pure-JS URL canonicalization, fast SHA-256 head/tail fingerprinting, and safe
// non-creating existence verification so Ctrl+S overwrites in place cleanly without
// resurrecting deleted files or clobbering unrelated same-named PDFs.

const DB_NAME = 'alaspdf-file-handles';
const STORE_HANDLES = 'handles';
const STORE_DIRS = 'trusted_dirs';
const DB_VERSION = 2;
const MAX_CACHED_HANDLES = 200;
const FP_SLICE_BYTES = 65536; // 64 KB head + 64 KB tail

function safeDecodeSegment(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/**
 * Canonicalizes a `file://` URL into a deterministic IndexedDB key and decoded NFC path segments.
 * Returns `null` for `http://`, `https://`, `blob:`, `data:`, or empty URLs so remote PDFs never
 * bind silently to stale local file handles across sessions.
 */
export function canonicalizeLocalFileUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'file:') return null;

  const host = (parsed.hostname || '').toLowerCase();
  const isUnc = Boolean(host && host !== 'localhost');
  const rawParts = (parsed.pathname || '').split('/').filter((s) => s.length > 0);
  if (!rawParts.length) return null;

  let isWindowsDrive = false;
  const segments = rawParts.map((part, idx) => {
    let decoded = safeDecodeSegment(part).normalize('NFC');
    // Normalize Windows drive letter (`C:` / `c:` / `c%3A`) consistently to lowercase `c:`
    if (idx === 0 && !isUnc && /^[A-Za-z]:$/.test(decoded)) {
      isWindowsDrive = true;
      decoded = `${decoded[0].toLowerCase()}:`;
    }
    return decoded;
  });

  const fileName = segments[segments.length - 1] || 'document.pdf';
  const key = isUnc
    ? `file://${host}/${segments.join('/')}`
    : `file:///${segments.join('/')}`;
  return { key, segments, fileName, isWindowsDrive, isUnc };
}

export function sanitizeSuggestedFilename(name) {
  const cleaned = String(name || 'document.pdf')
    .replace(/[\/\\:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  const base = cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'document.pdf';
  return /\.pdf$/i.test(base) ? base : `${base}.pdf`;
}

async function sha256Hex(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (globalThis.crypto?.subtle?.digest) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Lightweight deterministic fallback hash if subtle crypto is unavailable in an exotic context
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x9e3779b9 >>> 0;
  for (let i = 0; i < buf.length; i++) {
    h1 = Math.imul(h1 ^ buf[i], 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (buf[i] + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export async function computeBufferFingerprint(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const len = arr.byteLength;
  const head = arr.subarray(0, Math.min(len, FP_SLICE_BYTES));
  const tailStart = Math.max(0, len - FP_SLICE_BYTES);
  const tail = arr.subarray(tailStart, len);
  const [headHash, tailHash] = await Promise.all([sha256Hex(head), sha256Hex(tail)]);
  return { byteLength: len, headHash, tailHash };
}

export async function computeFileFingerprint(file) {
  const len = file.size;
  const headEnd = Math.min(len, FP_SLICE_BYTES);
  const tailStart = Math.max(0, len - FP_SLICE_BYTES);
  const [headBuf, tailBuf] = await Promise.all([
    file.slice(0, headEnd).arrayBuffer(),
    file.slice(tailStart, len).arrayBuffer(),
  ]);
  const [headHash, tailHash] = await Promise.all([
    sha256Hex(new Uint8Array(headBuf)),
    sha256Hex(new Uint8Array(tailBuf)),
  ]);
  return { byteLength: len, headHash, tailHash };
}

export function fingerprintsMatch(a, b) {
  if (!a || !b) return false;
  return (
    a.byteLength === b.byteLength &&
    a.headHash === b.headHash &&
    a.tailHash === b.tailHash
  );
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_HANDLES)) {
        db.createObjectStore(STORE_HANDLES);
      }
      if (!db.objectStoreNames.contains(STORE_DIRS)) {
        db.createObjectStore(STORE_DIRS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function unwrapHandleRecord(rec) {
  if (!rec) return null;
  if (typeof rec.getFile === 'function') return rec; // Backward-compatible with v1 raw handle entries
  if (rec.handle && typeof rec.handle.getFile === 'function') return rec.handle;
  return null;
}

export async function rememberFileHandle(key, handle) {
  if (!key || !handle) return;
  let db = null;
  try {
    db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readwrite');
      const store = tx.objectStore(STORE_HANDLES);
      store.put({ handle, updatedAt: Date.now() }, key);

      const keysReq = store.getAllKeys();
      const valsReq = store.getAll();
      let keys = null;
      let vals = null;
      const maybePrune = () => {
        if (!keys || !vals || keys.length <= MAX_CACHED_HANDLES) return;
        const pairs = keys.map((k, i) => ({
          k,
          ts: vals[i]?.updatedAt || 0,
        }));
        pairs.sort((a, b) => a.ts - b.ts);
        const dropCount = pairs.length - MAX_CACHED_HANDLES;
        for (let i = 0; i < dropCount; i++) {
          store.delete(pairs[i].k);
        }
      };
      keysReq.onsuccess = () => { keys = keysReq.result; maybePrune(); };
      valsReq.onsuccess = () => { vals = valsReq.result; maybePrune(); };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal: in-memory handle still works for the active session
  } finally {
    try { db?.close(); } catch {}
  }
}

export async function recallFileHandle(key) {
  if (!key) return null;
  let db = null;
  try {
    db = await openDb();
    const raw = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readonly');
      const req = tx.objectStore(STORE_HANDLES).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    return unwrapHandleRecord(raw);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

export async function forgetFileHandle(key) {
  if (!key) return;
  let db = null;
  try {
    db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readwrite');
      tx.objectStore(STORE_HANDLES).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal
  } finally {
    try { db?.close(); } catch {}
  }
}

// ==================== Trusted Auto-Save Folders (FileSystemDirectoryHandle) ====================

export async function addTrustedDir(handle, urlPrefixHint = null) {
  if (!handle || handle.kind !== 'directory') return null;
  const record = {
    id: `dir-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    nameNfc: String(handle.name || '').normalize('NFC'),
    handle,
    urlPrefixHint: Array.isArray(urlPrefixHint) ? urlPrefixHint : null,
    addedAt: Date.now(),
    lastUsedAt: Date.now(),
  };
  let db = null;
  try {
    db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_DIRS, 'readwrite');
      tx.objectStore(STORE_DIRS).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal
  } finally {
    try { db?.close(); } catch {}
  }
  return record;
}

export async function listTrustedDirs() {
  let db = null;
  try {
    db = await openDb();
    const list = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_DIRS, 'readonly');
      const req = tx.objectStore(STORE_DIRS).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    });
    return list.sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch {}
  }
}

export async function removeTrustedDir(id) {
  if (!id) return;
  let db = null;
  try {
    db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_DIRS, 'readwrite');
      tx.objectStore(STORE_DIRS).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal
  } finally {
    try { db?.close(); } catch {}
  }
}

async function getChildWithNfcFallback(dirHandle, segmentName, kind) {
  const fn = kind === 'directory' ? 'getDirectoryHandle' : 'getFileHandle';
  try {
    return await dirHandle[fn](segmentName, { create: false });
  } catch (err) {
    if (!err || err.name !== 'NotFoundError') throw err;
    // Only scan directory entries on non-ASCII segments (Persian/Arabic NFC vs NFD filesystems)
    if (!/[^\x00-\x7f]/.test(segmentName) || typeof dirHandle.values !== 'function') {
      throw err;
    }
    const targetNfc = segmentName.normalize('NFC');
    for await (const entry of dirHandle.values()) {
      if (entry.kind === kind && String(entry.name || '').normalize('NFC') === targetNfc) {
        return entry;
      }
    }
    throw err;
  }
}

/**
 * Resolves a `file://` PDF URL inside user-trusted directories strictly with `{ create: false }`.
 * Verifies exact content fingerprint (`byteLength` + head/tail SHA-256) so identically named files
 * in unrelated directories are never silently overwritten.
 */
export async function resolveFileInTrustedDirs(urlInfo, originFingerprint, dirsOverride = null, { promptPermission = false } = {}) {
  if (!urlInfo || !Array.isArray(urlInfo.segments) || urlInfo.segments.length < 1) {
    return { status: 'none' };
  }
  const dirs = Array.isArray(dirsOverride) ? dirsOverride : await listTrustedDirs();
  if (!dirs.length) return { status: 'none' };

  const parentSegs = urlInfo.segments.slice(0, -1);
  const fileName = urlInfo.segments[urlInfo.segments.length - 1];
  let sawConflict = false;
  let sawMissing = null;

  for (const dirRec of dirs) {
    const dirHandle = dirRec?.handle;
    if (!dirHandle) continue;
    const targetName = String(dirRec.nameNfc || dirHandle.name || '').normalize('NFC');
    if (!targetName) continue;

    // Collect every candidate segment matching the trusted dir's name (deepest first)
    const matchIndices = [];
    for (let i = parentSegs.length - 1; i >= 0; i--) {
      if (parentSegs[i] === targetName) matchIndices.push(i);
    }
    if (!matchIndices.length) {
      const lowerTarget = targetName.toLowerCase();
      for (let i = parentSegs.length - 1; i >= 0; i--) {
        if (parentSegs[i].toLowerCase() === lowerTarget) matchIndices.push(i);
      }
    }
    if (!matchIndices.length) continue;

    // Check readwrite permission before traversing
    const hasExactHintMatch = Array.isArray(dirRec.urlPrefixHint) && dirRec.urlPrefixHint.length > 0
      && dirRec.urlPrefixHint.length <= parentSegs.length
      && dirRec.urlPrefixHint.every((seg, i) => seg === parentSegs[i]);

    // If a urlPrefixHint was stored when linking this folder and the path clearly lives elsewhere,
    // skip requesting permission / reporting false-positive "missing file"
    if (Array.isArray(dirRec.urlPrefixHint) && dirRec.urlPrefixHint.length > 0 && !hasExactHintMatch) {
      continue;
    }

    if (typeof dirHandle.queryPermission === 'function') {
      const q = await dirHandle.queryPermission({ mode: 'readwrite' }).catch(() => 'denied');
      if (q !== 'granted') {
        if (!promptPermission || typeof dirHandle.requestPermission !== 'function') continue;
        const r = await dirHandle.requestPermission({ mode: 'readwrite' }).catch(() => 'denied');
        if (r !== 'granted') continue;
      }
    }

    for (const idx of matchIndices) {
      const relDirs = parentSegs.slice(idx + 1);
      let cur = dirHandle;
      let reachedParent = true;
      for (const seg of relDirs) {
        try {
          cur = await getChildWithNfcFallback(cur, seg, 'directory');
        } catch {
          reachedParent = false;
          break;
        }
      }
      if (!reachedParent) continue;

      let fileHandle;
      try {
        fileHandle = await getChildWithNfcFallback(cur, fileName, 'file');
      } catch (err) {
        if (err && err.name === 'NotFoundError') {
          sawMissing = { status: 'missing', parentDirHandle: cur, dirHandle };
        }
        continue;
      }

      const existence = await verifyFileHandleExists(fileHandle);
      if (!existence.exists) {
        sawMissing = { status: 'missing', parentDirHandle: cur, dirHandle };
        continue;
      }

      if (originFingerprint) {
        const diskFp = await computeFileFingerprint(existence.file);
        if (!fingerprintsMatch(diskFp, originFingerprint)) {
          sawConflict = true;
          continue;
        }
      }

      return { status: 'matched', handle: fileHandle, dirHandle, parentDirHandle: cur };
    }
  }

  if (sawConflict) return { status: 'conflict' };
  if (sawMissing) return sawMissing;
  return { status: 'none' };
}

export async function ensureReadWritePermission(handle) {
  if (!handle) return false;
  try {
    if (typeof handle.queryPermission === 'function') {
      const q = await handle.queryPermission({ mode: 'readwrite' });
      if (q === 'granted') return true;
    }
    if (typeof handle.requestPermission === 'function') {
      const r = await handle.requestPermission({ mode: 'readwrite' });
      return r === 'granted';
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Probes the backing file on disk via `handle.getFile()` BEFORE calling `createWritable()`.
 * Returns `{ exists: false, reason: 'not-found' }` when the original file was deleted or moved.
 */
export async function verifyFileHandleExists(handle) {
  if (!handle || typeof handle.getFile !== 'function') {
    return { exists: false, reason: 'invalid' };
  }
  try {
    const file = await handle.getFile();
    return { exists: true, file };
  } catch (err) {
    if (err && err.name === 'NotFoundError') {
      return { exists: false, reason: 'not-found' };
    }
    throw err;
  }
}

export async function writeBytesToFileHandle(handle, bytes) {
  if (!bytes || bytes.byteLength < 100) {
    throw new Error('Refusing to write empty/truncated PDF buffer');
  }
  const writable = await handle.createWritable();
  try {
    await writable.write(bytes);
    await writable.close();
  } catch (err) {
    try { await writable.abort(); } catch {}
    throw err;
  }
}
