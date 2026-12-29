const COPY = {
  fa: {
    dir: 'rtl',
    subtitle: 'بر پایه‌ی Paperbat',
    badge: 'مستقل · آفلاین',
    enabled: 'استفاده به‌عنوان PDF Reader پیش‌فرض Chrome',
    themeDark: 'تم تیره',
    themeLight: 'تم روشن',
    openStudio: 'باز کردن استودیو / فایل PDF',
    openCurrent: 'باز کردن PDF تب فعلی',
    footer: 'نسخه 1.2.0 · ۱۰۰٪ مستقل، سبک و آفلاین',
  },
  en: {
    dir: 'ltr',
    subtitle: 'based on Paperbat',
    badge: 'Standalone',
    enabled: 'Use as Chrome PDF Reader',
    themeDark: 'Dark Studio',
    themeLight: 'Light Paper',
    openStudio: 'Open AlasPDF / Local PDF',
    openCurrent: 'Open Current Tab PDF',
    footer: 'v1.2.0 · 100% Standalone & Offline',
  },
};

const state = { enabled: true, theme: 'dark', lang: 'fa' };

function applyUI() {
  const t = COPY[state.lang] || COPY.fa;
  document.documentElement.lang = state.lang;
  document.documentElement.dir = t.dir;
  document.documentElement.dataset.theme = state.theme;

  document.getElementById('subtitle').textContent = t.subtitle;
  document.getElementById('standalone-badge').textContent = t.badge;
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
  document.getElementById('footer-hint').textContent = t.footer;
}

async function init() {
  const stored = await chrome.storage.local.get({ enabled: true, theme: 'dark', lang: 'fa' });
  Object.assign(state, stored);
  applyUI();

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
    });
  });

  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      let changed = false;
      if (changes.enabled) { state.enabled = Boolean(changes.enabled.newValue); changed = true; }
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
