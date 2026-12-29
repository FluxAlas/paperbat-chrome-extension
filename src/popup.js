import { compareVersions } from './versionUtils.js';

const REPO_SLUG = 'FluxAlas/paperbat-chrome-extension';
const RELEASES_API = `https://api.github.com/repos/${REPO_SLUG}/releases?per_page=10`;
const RELEASES_WEB = `https://github.com/${REPO_SLUG}/releases`;

const COPY = {
  en: {
    dir: 'ltr',
    subtitle: 'based on Paperbat',
    badge: 'Standalone',
    enabled: 'Use as Chrome PDF Reader',
    lowEnd: 'Low-End Mode (Pre-2012 PCs)',
    themeDark: 'Dark Studio',
    themeLight: 'Light Paper',
    openStudio: 'Open AlasPDF / Local PDF',
    openCurrent: 'Open Current Tab PDF',
    checkUpdates: 'Check for updates',
    checking: 'Checking…',
    upToDate: (v) => `Up to date (v${v})`,
    updateAvailable: (v) => `New version available: ${v}`,
    downloadRelease: 'Open Release Download ↗',
    privateOrOffline: 'Offline or private preview — update with the release ZIP or update script.',
    footer: (v) => `v${v} · 100% Standalone & Offline`,
  },
  fa: {
    dir: 'rtl',
    subtitle: 'بر پایه‌ی Paperbat',
    badge: 'مستقل · آفلاین',
    enabled: 'استفاده به‌عنوان PDF Reader پیش‌فرض Chrome',
    lowEnd: 'حالت سیستم ضعیف (فوق‌سبک · ۲۰۱۲ به قبل)',
    themeDark: 'تم تیره',
    themeLight: 'تم روشن',
    openStudio: 'باز کردن استودیو / فایل PDF',
    openCurrent: 'باز کردن PDF تب فعلی',
    checkUpdates: 'بررسی آپدیت',
    checking: 'در حال بررسی…',
    upToDate: (v) => `به‌روز است (v${v})`,
    updateAvailable: (v) => `نسخه‌ی جدید موجود است: ${v}`,
    downloadRelease: 'دانلود نسخه‌ی جدید ↗',
    privateOrOffline: 'حالت آفلاین یا نسخه‌ی خصوصی — با فایل ZIP جدید یا اسکریپت update آپدیت کنید.',
    footer: (v) => `نسخه ${v} · ۱۰۰٪ مستقل، سبک و آفلاین`,
  },
};

function getCurrentVersion() {
  try {
    const m = chrome.runtime.getManifest();
    return (m.version_name || m.version || '0.1.0').replace(/^v/i, '');
  } catch {
    return '0.1.0';
  }
}

const state = {
  enabled: true,
  lowEndMode: false,
  theme: 'dark',
  lang: 'en',
  version: getCurrentVersion(),
  updateInfo: null, // { kind: 'ok' | 'available' | 'offline', tag?: string, url?: string }
};

function renderUpdateStatus() {
  const t = COPY[state.lang] || COPY.en;
  const statusEl = document.getElementById('update-status');
  statusEl.textContent = '';
  statusEl.className = 'update-status';

  if (!state.updateInfo) {
    statusEl.classList.add('hidden');
    return;
  }

  if (state.updateInfo.kind === 'ok') {
    statusEl.classList.add('ok');
    statusEl.textContent = `✓ ${t.upToDate(state.version)}`;
  } else if (state.updateInfo.kind === 'available') {
    statusEl.classList.add('has-update');
    const msg = document.createElement('span');
    msg.textContent = `★ ${t.updateAvailable(state.updateInfo.tag)}`;
    const link = document.createElement('a');
    link.className = 'update-link';
    link.href = state.updateInfo.url || RELEASES_WEB;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = t.downloadRelease;
    statusEl.append(msg, link);
  } else {
    statusEl.textContent = t.privateOrOffline;
  }
}

function applyUI() {
  const t = COPY[state.lang] || COPY.en;
  document.documentElement.lang = state.lang;
  document.documentElement.dir = t.dir;
  document.documentElement.dataset.theme = state.theme;

  document.getElementById('subtitle').textContent = t.subtitle;
  document.getElementById('standalone-badge').textContent = t.badge;
  document.getElementById('label-enabled').textContent = t.enabled;
  document.getElementById('enabled-toggle').checked = state.enabled;
  document.getElementById('label-low-end').textContent = t.lowEnd;
  document.getElementById('low-end-toggle').checked = state.lowEndMode;
  document.getElementById('theme-toggle').textContent = state.theme === 'dark' ? t.themeDark : t.themeLight;
  document.querySelectorAll('#lang-switch .lang-opt').forEach((btn) => {
    const active = btn.dataset.lang === state.lang;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  document.getElementById('open-studio-btn').textContent = t.openStudio;
  document.getElementById('open-current-btn').textContent = t.openCurrent;
  document.getElementById('version-pill').textContent = `v${state.version}`;
  const checkBtn = document.getElementById('check-update-btn');
  if (!checkBtn.disabled) checkBtn.textContent = t.checkUpdates;
  document.getElementById('footer-hint').textContent = t.footer(state.version);
  renderUpdateStatus();
}

async function checkForUpdates() {
  const t = COPY[state.lang] || COPY.en;
  const btn = document.getElementById('check-update-btn');
  btn.disabled = true;
  btn.textContent = t.checking;
  try {
    const res = await fetch(RELEASES_API, {
      headers: { Accept: 'application/vnd.github+json' },
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const releases = await res.json();
    const published = Array.isArray(releases) ? releases.filter((r) => r && !r.draft && r.tag_name) : [];
    if (!published.length) {
      state.updateInfo = { kind: 'ok' };
    } else {
      published.sort((a, b) => compareVersions(b.tag_name, a.tag_name));
      const latest = published[0];
      if (compareVersions(latest.tag_name, state.version) > 0) {
        state.updateInfo = {
          kind: 'available',
          tag: latest.tag_name,
          url: latest.html_url || RELEASES_WEB,
        };
      } else {
        state.updateInfo = { kind: 'ok' };
      }
    }
  } catch {
    state.updateInfo = { kind: 'offline' };
  } finally {
    btn.disabled = false;
    btn.textContent = (COPY[state.lang] || COPY.en).checkUpdates;
    renderUpdateStatus();
  }
}

async function init() {
  const stored = await chrome.storage.local.get({ enabled: true, lowEndMode: false, theme: 'dark', lang: 'en' });
  Object.assign(state, stored);
  applyUI();

  document.getElementById('enabled-toggle').addEventListener('change', async (e) => {
    state.enabled = Boolean(e.target.checked);
    await chrome.storage.local.set({ enabled: state.enabled });
  });

  document.getElementById('low-end-toggle').addEventListener('change', async (e) => {
    state.lowEndMode = Boolean(e.target.checked);
    await chrome.storage.local.set({ lowEndMode: state.lowEndMode });
  });

  document.getElementById('theme-toggle').addEventListener('click', async () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    await chrome.storage.local.set({ theme: state.theme });
    applyUI();
  });

  document.querySelectorAll('#lang-switch .lang-opt').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextLang = btn.dataset.lang === 'fa' ? 'fa' : 'en';
      if (state.lang === nextLang) return;
      state.lang = nextLang;
      await chrome.storage.local.set({ lang: state.lang });
      applyUI();
    });
  });

  document.getElementById('check-update-btn').addEventListener('click', () => {
    checkForUpdates();
  });

  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      let changed = false;
      if (changes.enabled) { state.enabled = Boolean(changes.enabled.newValue); changed = true; }
      if (changes.lowEndMode) { state.lowEndMode = Boolean(changes.lowEndMode.newValue); changed = true; }
      if (changes.theme && changes.theme.newValue) { state.theme = changes.theme.newValue; changed = true; }
      if (changes.lang && changes.lang.newValue) { state.lang = changes.lang.newValue; changed = true; }
      if (changed) applyUI();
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
}

init();
