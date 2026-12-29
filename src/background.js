// Standalone MV3 Service Worker for AlasPDF (based on Paperbat).
// Zero native-host or external binary dependencies.

const DEFAULT_SETTINGS = {
  enabled: true,
  theme: 'dark',
  lang: 'en',
  paperInvert: false,
  lowEndMode: false,
};

const bypassedUrls = new Map();
const BYPASS_TTL_MS = 30_000;

function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const blockSize = 0x8000;
  let binary = '';
  for (let i = 0; i < arr.length; i += blockSize) {
    binary += String.fromCharCode(...arr.subarray(i, i + blockSize));
  }
  return btoa(binary);
}

function cleanupBypass() {
  const now = Date.now();
  for (const [url, exp] of bypassedUrls) {
    if (exp <= now) bypassedUrls.delete(url);
  }
}

function isBypassed(url) {
  cleanupBypass();
  return bypassedUrls.has(url);
}

function markBypassed(url) {
  cleanupBypass();
  bypassedUrls.set(url, Date.now() + BYPASS_TTL_MS);
}

function getHeader(headers, name) {
  if (!Array.isArray(headers)) return '';
  const target = name.toLowerCase();
  const match = headers.find((h) => h.name && h.name.toLowerCase() === target);
  return match ? String(match.value || '') : '';
}

function getViewerUrl(targetUrl) {
  return `${chrome.runtime.getURL('viewer.html')}?file=${encodeURIComponent(targetUrl)}`;
}

function isExtensionOrSpecialUrl(url) {
  return (
    !url ||
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('devtools://') ||
    url.startsWith('blob:') ||
    url.startsWith('data:')
  );
}

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(null);
  const toSet = {};
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    if (!(k in current)) toSet[k] = v;
  }
  if (Object.keys(toSet).length) {
    await chrome.storage.local.set(toSet);
  }

  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'alaspdf-open-studio',
      title: 'Open PDF in AlasPDF',
      contexts: ['link', 'page'],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'alaspdf-open-studio') return;
  const rawUrl = info.linkUrl || info.pageUrl || tab?.url || '';
  if (!rawUrl || rawUrl.startsWith(chrome.runtime.getURL('viewer.html'))) return;
  chrome.tabs.create({ url: getViewerUrl(rawUrl) });
});

// Intercept HTTP(S) PDF responses without blocking (MV3 compatible)
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0 || isExtensionOrSpecialUrl(details.url)) return;
    if (isBypassed(details.url)) return;

    const contentType = getHeader(details.responseHeaders, 'content-type').toLowerCase().trim();
    const contentDisposition = getHeader(details.responseHeaders, 'content-disposition').toLowerCase().trim();
    if (!contentType.startsWith('application/pdf')) return;
    if (contentDisposition.startsWith('attachment')) return;

    getSettings().then((settings) => {
      if (!settings.enabled || isBypassed(details.url)) return;
      chrome.tabs.update(details.tabId, { url: getViewerUrl(details.url) }).catch(() => {});
    });
  },
  { urls: ['<all_urls>'], types: ['main_frame'] },
  ['responseHeaders']
);

// Intercept file://*.pdf navigations when "Allow access to file URLs" is enabled
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const url = changeInfo.url;
  if (!url || !url.startsWith('file://')) return;
  const cleanUrl = url.split('#')[0].split('?')[0].toLowerCase();
  if (!cleanUrl.endsWith('.pdf')) return;
  if (isBypassed(url)) return;

  getSettings().then((settings) => {
    if (!settings.enabled || isBypassed(url)) return;
    chrome.tabs.update(tabId, { url: getViewerUrl(url) }).catch(() => {});
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === 'BYPASS_URL') {
    markBypassed(msg.url);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'FETCH_PDF') {
    (async () => {
      try {
        const res = await fetch(msg.url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        sendResponse({ ok: true, dataBase64: bytesToBase64(bytes) });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'OPEN_STUDIO_URL') {
    chrome.tabs.create({ url: getViewerUrl(msg.url) });
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
