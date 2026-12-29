// Pure-JS per-tab single-file bypass tracker & PDF URL classifiers.
// Ensures "Open in Chrome Default Viewer" ONLY bypasses that single PDF in that single tab,
// while every other PDF (and even the same PDF opened in another tab) continues opening in AlasPDF.

export function normalizePdfUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  const noHash = trimmed.split('#')[0];
  try {
    return decodeURI(noHash);
  } catch {
    return noHash;
  }
}

export function isLocalPdfUrl(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith('file://')) return false;
  const pathOnly = trimmed.split('#')[0].split('?')[0].toLowerCase();
  return pathOnly.endsWith('.pdf');
}

export function isPdfHttpResponse(url, contentType = '', contentDisposition = '') {
  const ct = String(contentType || '').toLowerCase().trim();
  const cd = String(contentDisposition || '').toLowerCase().trim();
  if (cd.startsWith('attachment')) return false;
  if (ct.startsWith('application/pdf') || ct.startsWith('application/x-pdf')) {
    return true;
  }
  if (ct.startsWith('application/octet-stream') || ct.startsWith('binary/octet-stream')) {
    const pathOnly = String(url || '').split('#')[0].split('?')[0].toLowerCase();
    return pathOnly.endsWith('.pdf');
  }
  return false;
}

export class TabBypassTracker {
  constructor() {
    // Map<number, { url: string, ts: number }>
    this.entries = new Map();
  }

  markTabBypass(tabId, url, now = Date.now()) {
    if (typeof tabId !== 'number' || tabId < 0) return false;
    const norm = normalizePdfUrl(url);
    if (!norm) return false;
    this.entries.set(tabId, { url: norm, ts: now });
    return true;
  }

  /**
   * Checks whether `tabId` is explicitly bypassed for `url`.
   * If `tabId` had a bypass for a DIFFERENT URL, it is immediately cleared and returns false
   * (so opening/dragging another PDF into the same tab opens in AlasPDF!).
   */
  checkAndConsumeIfChanged(tabId, url) {
    if (typeof tabId !== 'number' || tabId < 0) return { bypassed: false, mutated: false };
    const entry = this.entries.get(tabId);
    if (!entry) return { bypassed: false, mutated: false };
    const norm = normalizePdfUrl(url);
    if (norm && norm === entry.url) {
      return { bypassed: true, mutated: false };
    }
    this.entries.delete(tabId);
    return { bypassed: false, mutated: true };
  }

  /**
   * Called on general tab URL transitions: if a bypassed tab navigates away from its bypassed PDF
   * to any other non-extension URL, clear the bypass so later PDFs in that tab open in AlasPDF.
   */
  onTabNavigated(tabId, newUrl) {
    if (typeof tabId !== 'number' || tabId < 0 || !newUrl) return false;
    const entry = this.entries.get(tabId);
    if (!entry) return false;
    if (newUrl.startsWith('chrome-extension://')) return false;
    const norm = normalizePdfUrl(newUrl);
    if (norm && norm !== entry.url) {
      this.entries.delete(tabId);
      return true;
    }
    return false;
  }

  clearTab(tabId) {
    return this.entries.delete(tabId);
  }

  serialize() {
    const out = {};
    for (const [tabId, entry] of this.entries) {
      out[String(tabId)] = entry;
    }
    return out;
  }

  hydrate(raw) {
    this.entries.clear();
    if (!raw || typeof raw !== 'object') return;
    for (const [k, v] of Object.entries(raw)) {
      const tabId = Number(k);
      if (Number.isInteger(tabId) && tabId >= 0 && v && typeof v.url === 'string') {
        this.entries.set(tabId, { url: v.url, ts: Number(v.ts) || 0 });
      }
    }
  }
}
