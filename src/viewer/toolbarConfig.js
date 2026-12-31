// 3-Layer Progressive Toolbar Customization Engine for AlasPDF (based on Paperbat).
// Persists in chrome.storage.local under `toolbarConfig` and applies purely via
// lightweight `data-*` attributes on `#app` (zero runtime layout thrashing, 100% Lite-Mode safe).

export const TOOLBAR_STORAGE_KEY = 'toolbarConfig';

export const ACCENT_PRESETS = {
  blue:    { primary: '#1473e6', hover: '#0d66d0', soft: 'rgba(20, 115, 230, 0.16)' },
  indigo:  { primary: '#6366f1', hover: '#4f46e5', soft: 'rgba(99, 102, 241, 0.16)' },
  emerald: { primary: '#10b981', hover: '#059669', soft: 'rgba(16, 185, 129, 0.16)' },
  amber:   { primary: '#f59e0b', hover: '#d97706', soft: 'rgba(245, 158, 11, 0.16)' },
  rose:    { primary: '#e11d48', hover: '#be123c', soft: 'rgba(225, 29, 72, 0.16)' },
  mono:    { primary: '#64748b', hover: '#475569', soft: 'rgba(100, 116, 139, 0.18)' },
};

export const DEFAULT_QUICK_PENS = [
  { id: 'slot-1', tool: 'draw', color: '#111827', width: 1.8, opacity: 1.0, label: 'Fine Black' },
  { id: 'slot-2', tool: 'draw', color: '#1473e6', width: 2.5, opacity: 1.0, label: 'Blue Pen' },
  { id: 'slot-3', tool: 'draw', color: '#e11d48', width: 2.5, opacity: 1.0, label: 'Red Pen' },
  { id: 'slot-4', tool: 'highlight', color: '#fde047', width: 16, opacity: 0.35, label: 'Yellow Marker' },
];

export const ALL_TOOL_IDS = [
  'select',
  'select-region',
  'hand',
  'highlight',
  'underline',
  'strikeout',
  'text',
  'draw',
  'eraser',
  'math',
  'ocr-region',
  'shapes',
  'signature',
  'insert',
];

export const PINNABLE_TOPBAR_ITEMS = [
  'open-file',
  'low-end',
  'focus-mode',
  'find',
  'invert',
  'theme',
  'lang',
  'print',
  'save-copy',
  'cmd-palette',
  'bypass',
];

export const TOOLBAR_PRESETS = {
  adaptive: {
    preset: 'adaptive',
    position: 'top',
    labels: 'smart',
    density: 'compact',
    propsMode: 'popover',
    quickPens: true,
    surface: 'glass',
    autoHide: false,
    editBarOpen: true,
    pinnedTopbar: ['find', 'focus-mode'],
  },
  reader: {
    preset: 'reader',
    position: 'top',
    labels: 'icons',
    density: 'compact',
    propsMode: 'popover',
    quickPens: false,
    surface: 'glass',
    autoHide: false,
    editBarOpen: false,
    pinnedTopbar: ['find', 'invert'],
  },
  floating: {
    preset: 'floating',
    position: 'floating',
    labels: 'icons',
    density: 'compact',
    propsMode: 'popover',
    quickPens: true,
    surface: 'glass',
    autoHide: false,
    editBarOpen: true,
    pinnedTopbar: ['find', 'focus-mode'],
  },
  rail: {
    preset: 'rail',
    position: 'rail-start',
    labels: 'icons',
    density: 'comfortable',
    propsMode: 'popover',
    quickPens: true,
    surface: 'solid',
    autoHide: false,
    editBarOpen: true,
    pinnedTopbar: ['find', 'focus-mode', 'low-end'],
  },
  classic: {
    preset: 'classic',
    position: 'top',
    labels: 'full',
    density: 'comfortable',
    propsMode: 'docked',
    quickPens: false,
    surface: 'solid',
    autoHide: false,
    editBarOpen: true,
    pinnedTopbar: ['open-file', 'low-end', 'focus-mode', 'find', 'invert', 'theme', 'lang', 'print', 'save-copy', 'cmd-palette', 'bypass'],
  },
};

export function createDefaultToolbarConfig() {
  return {
    ...TOOLBAR_PRESETS.adaptive,
    accent: 'blue',
    hiddenTools: [],
    toolOrder: [...ALL_TOOL_IDS],
    penSlots: DEFAULT_QUICK_PENS.map((s) => ({ ...s })),
    focusShowToolbar: false,
    focusToolbarPos: 'top',
  };
}

export function normalizeToolbarConfig(raw) {
  const base = createDefaultToolbarConfig();
  if (!raw || typeof raw !== 'object') return base;

  const preset = raw.preset && TOOLBAR_PRESETS[raw.preset] ? raw.preset : base.preset;
  const position = ['top', 'floating', 'rail-start', 'rail-end'].includes(raw.position) ? raw.position : base.position;
  const labels = ['smart', 'icons', 'full'].includes(raw.labels) ? raw.labels : base.labels;
  const density = ['compact', 'comfortable', 'touch'].includes(raw.density) ? raw.density : base.density;
  const propsMode = ['popover', 'docked'].includes(raw.propsMode) ? raw.propsMode : base.propsMode;
  const surface = ['solid', 'glass'].includes(raw.surface) ? raw.surface : base.surface;
  const accent = raw.accent && ACCENT_PRESETS[raw.accent] ? raw.accent : base.accent;
  const quickPens = typeof raw.quickPens === 'boolean' ? raw.quickPens : base.quickPens;
  const autoHide = typeof raw.autoHide === 'boolean' ? raw.autoHide : base.autoHide;
  const editBarOpen = typeof raw.editBarOpen === 'boolean' ? raw.editBarOpen : base.editBarOpen;
  const focusShowToolbar = typeof raw.focusShowToolbar === 'boolean' ? raw.focusShowToolbar : base.focusShowToolbar;
  const focusToolbarPos = ['top', 'left', 'right'].includes(raw.focusToolbarPos) ? raw.focusToolbarPos : base.focusToolbarPos;

  const pinnedTopbar = Array.isArray(raw.pinnedTopbar)
    ? [...new Set(raw.pinnedTopbar.filter((id) => PINNABLE_TOPBAR_ITEMS.includes(id)))]
    : [...base.pinnedTopbar];

  const hiddenTools = Array.isArray(raw.hiddenTools)
    ? [...new Set(raw.hiddenTools.filter((id) => ALL_TOOL_IDS.includes(id)))]
    : [];

  const validOrder = Array.isArray(raw.toolOrder)
    ? raw.toolOrder.filter((id) => ALL_TOOL_IDS.includes(id))
    : [];
  const toolOrder = [...new Set([...validOrder, ...ALL_TOOL_IDS])];

  const penSlots = Array.isArray(raw.penSlots) && raw.penSlots.length >= 1
    ? raw.penSlots.slice(0, 5).map((s, idx) => ({
        id: String(s.id || `slot-${idx + 1}`),
        tool: s.tool === 'highlight' ? 'highlight' : 'draw',
        color: /^#[0-9a-fA-F]{6}$/.test(String(s.color || '')) ? s.color : DEFAULT_QUICK_PENS[idx % DEFAULT_QUICK_PENS.length].color,
        width: Math.max(0.4, Math.min(40, Number(s.width) || 2.5)),
        opacity: Math.max(0.1, Math.min(1, Number(s.opacity) || 1)),
        label: String(s.label || `Pen ${idx + 1}`).slice(0, 24),
      }))
    : DEFAULT_QUICK_PENS.map((s) => ({ ...s }));

  return {
    preset,
    position,
    labels,
    density,
    propsMode,
    quickPens,
    surface,
    accent,
    autoHide,
    editBarOpen,
    focusShowToolbar,
    focusToolbarPos,
    pinnedTopbar,
    hiddenTools,
    toolOrder,
    penSlots,
  };
}

export function applyPresetToConfig(currentConfig, presetName) {
  const tpl = TOOLBAR_PRESETS[presetName];
  if (!tpl) return normalizeToolbarConfig(currentConfig);
  return normalizeToolbarConfig({
    ...currentConfig,
    ...tpl,
    pinnedTopbar: [...tpl.pinnedTopbar],
  });
}

export function applyToolbarConfigToDom(rootEl, config, lowEndMode = false) {
  if (!rootEl) return;
  const cfg = normalizeToolbarConfig(config);
  rootEl.dataset.tbPreset = cfg.preset;
  rootEl.dataset.tbPos = cfg.position;
  rootEl.dataset.tbLabels = cfg.labels;
  rootEl.dataset.tbDensity = cfg.density;
  rootEl.dataset.tbProps = cfg.propsMode;
  rootEl.dataset.tbSurface = lowEndMode ? 'solid' : cfg.surface;
  rootEl.dataset.tbQuickPens = cfg.quickPens ? 'on' : 'off';
  rootEl.dataset.tbEditOpen = cfg.editBarOpen ? '1' : '0';
  rootEl.dataset.tbAutohide = cfg.autoHide ? '1' : '0';
  rootEl.dataset.focusToolbar = cfg.focusShowToolbar ? 'show' : 'hide';
  rootEl.dataset.focusTbPos = cfg.focusToolbarPos;
  rootEl.dataset.accent = cfg.accent;

  const acc = ACCENT_PRESETS[cfg.accent] || ACCENT_PRESETS.blue;
  const target = rootEl.ownerDocument?.documentElement || rootEl;
  target.style.setProperty('--blue', acc.primary);
  target.style.setProperty('--blue-hover', acc.hover);
  target.style.setProperty('--blue-soft', acc.soft);
}

export async function loadToolbarConfig() {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const res = await chrome.storage.local.get({ [TOOLBAR_STORAGE_KEY]: null });
      return normalizeToolbarConfig(res[TOOLBAR_STORAGE_KEY]);
    }
  } catch {
    // Fallback to default
  }
  return createDefaultToolbarConfig();
}

export async function saveToolbarConfig(config) {
  const normalized = normalizeToolbarConfig(config);
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ [TOOLBAR_STORAGE_KEY]: normalized });
    }
  } catch {
    // Ignore storage quota issues
  }
  return normalized;
}
