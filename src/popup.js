import { NativeBridge } from './native/bridge.js';

const COPY = {
  fa: {
    dir: 'rtl',
    subtitle: 'نمایشگر و ویرایشگر PDF',
    enabled: 'استفاده به‌عنوان PDF Reader پیش‌فرض Chrome',
    themeDark: 'تم تیره',
    themeLight: 'تم روشن',
    langToggle: 'English',
    openStudio: 'باز کردن استودیو / فایل PDF',
    openCurrent: 'باز کردن PDF تب فعلی',
    openDesktop: 'باز کردن در اپ Paperbat',
    connected: 'متصل',
    offline: 'آفلاین',
    cliOk: (v) => `هسته بومی فعال (${v || 'paperbat-cli'})`,
    cliErr: 'باینری paperbat-cli در دسترس نیست',
    desktopOk: 'اپ دسکتاپ Paperbat نصب است',
    desktopErr: 'اپ دسکتاپ پیدا نشد',
    footer: 'نسخه 1.1.6 · کاملاً آفلاین و سبک',
  },
  en: {
    dir: 'ltr',
    subtitle: 'PDF Reader & Editor',
    enabled: 'Use as Chrome PDF Reader',
    themeDark: 'Dark Studio',
    themeLight: 'Light Paper',
    langToggle: 'فارسی',
    openStudio: 'Open Studio / Local PDF',
    openCurrent: 'Open Current Tab PDF',
    openDesktop: 'Open in Paperbat Desktop',
    connected: 'Native OK',
    offline: 'Offline',
    cliOk: (v) => `Native CLI ready (${v || 'paperbat-cli'})`,
    cliErr: 'paperbat-cli not found',
    desktopOk: 'Paperbat Desktop installed',
    desktopErr: 'Paperbat Desktop not found',
    footer: 'v1.1.6 · 100% Offline & Lightweight',
  },
};

const bridge = new NativeBridge();
const state = { enabled: true, theme: 'dark', lang: 'fa' };

function applyUI() {
  const t = COPY[state.lang] || COPY.fa;
  document.documentElement.lang = state.lang;
  document.documentElement.dir = t.dir;
  document.documentElement.dataset.theme = state.theme;

  document.getElementById('subtitle').textContent = t.subtitle;
  document.getElementById('label-enabled').textContent = t.enabled;
  document.getElementById('enabled-toggle').checked = state.enabled;
  document.getElementById('theme-toggle').textContent = state.theme === 'dark' ? t.themeDark : t.themeLight;
  document.querySelectorAll('#lang-switch .lang-opt').forEach((btn) => {
    const active = btn.dataset.lang === state.lang;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  document.getElementById('open-studio-btn').textContent = t.openStudio;
  document.getElementById('open-current-btn').textContent = t.openCurrent;
  document.getElementById('open-desktop-btn').textContent = t.openDesktop;
  document.getElementById('footer-hint').textContent = t.footer;
}

function renderHostStatus(status) {
  const t = COPY[state.lang] || COPY.fa;
  const badge = document.getElementById('host-badge');
  const cliDot = document.getElementById('cli-dot');
  const cliText = document.getElementById('cli-status');
  const deskDot = document.getElementById('desktop-dot');
  const deskText = document.getElementById('desktop-status');

  if (status && status.ok) {
    badge.textContent = t.connected;
    badge.className = 'badge ok';
    cliDot.className = status.cliAvailable ? 'dot ok' : 'dot err';
    cliText.textContent = status.cliAvailable ? t.cliOk(status.cliVersion) : t.cliErr;
    deskDot.className = status.desktopAvailable ? 'dot ok' : 'dot err';
    deskText.textContent = status.desktopAvailable ? t.desktopOk : t.desktopErr;
  } else {
    badge.textContent = t.offline;
    badge.className = 'badge warn';
    cliDot.className = 'dot err';
    cliText.textContent = t.cliErr;
    deskDot.className = 'dot err';
    deskText.textContent = status?.error || t.desktopErr;
  }
}

async function init() {
  const stored = await chrome.storage.local.get({ enabled: true, theme: 'dark', lang: 'fa' });
  Object.assign(state, stored);
  applyUI();

  let lastStatus = null;
  bridge.ping().then((s) => {
    lastStatus = s;
    renderHostStatus(s);
  });

  document.getElementById('enabled-toggle').addEventListener('change', async (e) => {
    state.enabled = Boolean(e.target.checked);
    await chrome.storage.local.set({ enabled: state.enabled });
  });

  document.getElementById('theme-toggle').addEventListener('click', async () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    await chrome.storage.local.set({ theme: state.theme });
    applyUI();
  });

  document.querySelectorAll('#lang-switch .lang-opt').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextLang = btn.dataset.lang === 'en' ? 'en' : 'fa';
      if (state.lang === nextLang) return;
      state.lang = nextLang;
      await chrome.storage.local.set({ lang: state.lang });
      applyUI();
      renderHostStatus(lastStatus);
    });
  });

  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      let changed = false;
      if (changes.enabled) { state.enabled = Boolean(changes.enabled.newValue); changed = true; }
      if (changes.theme && changes.theme.newValue) { state.theme = changes.theme.newValue; changed = true; }
      if (changes.lang && changes.lang.newValue) { state.lang = changes.lang.newValue; changed = true; }
      if (changed) {
        applyUI();
        renderHostStatus(lastStatus);
      }
    });
  }

  document.getElementById('open-studio-btn').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('viewer.html') });
    window.close();
  });

  document.getElementById('open-current-btn').addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.url && !tab.url.startsWith(chrome.runtime.getURL('viewer.html'))) {
      chrome.tabs.create({ url: `${chrome.runtime.getURL('viewer.html')}?file=${encodeURIComponent(tab.url)}` });
    } else {
      chrome.tabs.create({ url: chrome.runtime.getURL('viewer.html') });
    }
    window.close();
  });

  document.getElementById('open-desktop-btn').addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const viewerPrefix = chrome.runtime.getURL('viewer.html') + '?file=';
    const rawUrl = tab?.url?.startsWith(viewerPrefix)
      ? decodeURIComponent(tab.url.slice(viewerPrefix.length))
      : tab?.url || '';
    if (rawUrl && /^https?:|^file:/i.test(rawUrl)) {
      try {
        const res = await fetch(rawUrl);
        if (res.ok) {
          const buf = new Uint8Array(await res.arrayBuffer());
          const fileName = decodeURIComponent(rawUrl.split('/').pop()?.split('?')[0] || 'document.pdf');
          await bridge.openDesktop(buf, fileName);
          window.close();
          return;
        }
      } catch {
        // Fallback below
      }
    }
    chrome.tabs.create({ url: chrome.runtime.getURL('viewer.html') });
    window.close();
  });
}

init();
