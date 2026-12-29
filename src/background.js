// Standalone MV3 Service Worker for AlasPDF (based on Paperbat).
// Zero native-host or external binary dependencies.

import {
  normalizePdfUrl,
  isLocalPdfUrl,
  isPdfHttpResponse,
  TabBypassTracker,
} from './bypassManager.js';

const DEFAULT_SETTINGS = {
  enabled: true,
  theme: 'dark',
  lang: 'en',
  paperInvert: false,
  lowEndMode: false,
};

const SESSION_BYPASS_KEY = 'alaspdf_tab_bypasses';
const REDIRECT_DEDUPE_MS = 1200;

const bypassTracker = new TabBypassTracker();
const recentRedirects = new Map(); // tabId -> { url, ts }
let bypassHydrated = false;
let bypassHydratePromise = null;

async function ensureBypassHydrated() {
  if (bypassHydrated) return;
  if (!chrome.storage?.session) {
    bypassHydrated = true;
    return;
  }
  if (!bypassHydratePromise) {
    bypassHydratePromise = chrome.storage.session
      .get({ [SESSION_BYPASS_KEY]: {} })
      .then((res) => {
        bypassTracker.hydrate(res?.[SESSION_BYPASS_KEY]);
        bypassHydrated = true;
      })
      .catch(() => {
        bypassHydrated = true;
      });
  }
  await bypassHydratePromise;
}

async function persistBypassState() {
  if (!chrome.storage?.session) return;
  try {
    await chrome.storage.session.set({ [SESSION_BYPASS_KEY]: bypassTracker.serialize() });
  } catch {
    // Non-fatal
  }
}

function wasJustRedirected(tabId, url) {
  const rec = recentRedirects.get(tabId);
  if (!rec) return false;
  const now = Date.now();
  if (now - rec.ts > REDIRECT_DEDUPE_MS) {
    recentRedirects.delete(tabId);
    return false;
  }
  return rec.url === normalizePdfUrl(url);
}

function markRedirected(tabId, url) {
  recentRedirects.set(tabId, { url: normalizePdfUrl(url), ts: Date.now() });
}

function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const blockSize = 0x8000;
  let binary = '';
  for (let i = 0; i < arr.length; i += blockSize) {
    binary += String.fromCharCode(...arr.subarray(i, i + blockSize));
  }
  return btoa(binary);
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

async function maybeRedirectTabToViewer(tabId, url) {
  if (typeof tabId !== 'number' || tabId < 0 || !url) return;
  if (wasJustRedirected(tabId, url)) return;

  const [settings] = await Promise.all([getSettings(), ensureBypassHydrated()]);
  if (!settings.enabled) return;

  const { bypassed, mutated } = bypassTracker.checkAndConsumeIfChanged(tabId, url);
  if (mutated) {
    await persistBypassState();
  }
  if (bypassed) return;
  if (wasJustRedirected(tabId, url)) return;

  markRedirected(tabId, url);
  chrome.tabs.update(tabId, { url: getViewerUrl(url) }).catch(() => {
    recentRedirects.delete(tabId);
  });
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
    const contentType = getHeader(details.responseHeaders, 'content-type');
    const contentDisposition = getHeader(details.responseHeaders, 'content-disposition');
    if (!isPdfHttpResponse(details.url, contentType, contentDisposition)) return;
    maybeRedirectTabToViewer(details.tabId, details.url);
  },
  { urls: ['<all_urls>'], types: ['main_frame'] },
  ['responseHeaders']
);

// Intercept file://*.pdf opened in brand-new tabs (e.g. from OS file manager / double-click / Downloads)
chrome.tabs.onCreated.addListener((tab) => {
  if (!tab || typeof tab.id !== 'number' || tab.id < 0) return;
  const url = tab.pendingUrl || tab.url || '';
  if (!isLocalPdfUrl(url)) return;
  maybeRedirectTabToViewer(tab.id, url);
});

// Intercept file://*.pdf navigations & clear single-tab bypass whenever that tab navigates elsewhere
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const explicitUrl = changeInfo.url;
  const candidateUrl = explicitUrl || tab?.pendingUrl || tab?.url || '';

  if (explicitUrl && !explicitUrl.startsWith('chrome-extension://')) {
    ensureBypassHydrated().then(() => {
      if (bypassTracker.onTabNavigated(tabId, explicitUrl)) {
        persistBypassState();
      }
    });
  }

  if (!isLocalPdfUrl(candidateUrl)) return;
  if (!explicitUrl && changeInfo.status !== 'loading' && changeInfo.status !== 'complete') return;
  maybeRedirectTabToViewer(tabId, candidateUrl);
});

// Clean up per-tab bypass state immediately when the tab closes
chrome.tabs.onRemoved.addListener((tabId) => {
  recentRedirects.delete(tabId);
  ensureBypassHydrated().then(() => {
    if (bypassTracker.clearTab(tabId)) {
      persistBypassState();
    }
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === 'BYPASS_URL') {
    (async () => {
      await ensureBypassHydrated();
      const tabId = typeof msg.tabId === 'number' ? msg.tabId : sender?.tab?.id;
      if (typeof tabId === 'number' && tabId >= 0 && msg.url) {
        recentRedirects.delete(tabId);
        bypassTracker.markTabBypass(tabId, msg.url);
        await persistBypassState();
        sendResponse({ ok: true, navigated: true });
        chrome.tabs.update(tabId, { url: msg.url }).catch(() => {});
        return;
      }
      sendResponse({ ok: false, navigated: false });
    })();
    return true;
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
