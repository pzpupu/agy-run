(() => {
/**
 * agy-run Sidecar 面板前端控制器（经典浏览器脚本，零构建、零第三方依赖）。
 * 职责：
 * 1. 维护工作区切换、SSE 实时事件订阅与可见性连接治理；
 * 2. 驱动任务分组列表渲染、置顶重排 FLIP 动画、38px 控制台抽屉与 ANSI 源码跳转；
 * 3. 与 Antigravity 宿主联动（自动同步状态胶囊、标签页标题、打开配置与对话上下文推送）。
 */

const { createTranslator, detectLocale } = globalThis.__agyRunI18n;
const {
  buildFilterBarModel,
  buildTaskSignal,
  buildWorkspaceStatusCapsule,
  compactCommandPreview,
  computeGroupsLayoutKey,
  computeStatusSummary,
  formatDuration,
  formatSignalDuration,
  formatTabTitle,
  getAllViewItems,
  getConfigEntries,
  getEffectiveStatus,
  getFilteredGroups,
  getPrimaryConfigPath,
  hasActiveConversationAgent,
  isActive,
  normalizeFilterMode,
  normalizeLayoutMode,
  pathToUri,
  pickDefaultActiveTaskId,
  resolveEffectiveLayout,
  SPLIT_MIN_WIDTH,
  STATUS_COMMENT_ID,
  stripAnsi,
  uriToPath,
} = globalThis.__agyRunViewModel;

function getBootstrapSearch() {
  return typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
    ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
    : (window.location.search || '');
}

const locale = detectLocale();
const t = createTranslator(locale);

const apiFetch = (url, options) => {
  if (window.sidecar && typeof window.sidecar.fetch === 'function') {
    return window.sidecar.fetch(url, options);
  }
  return window.fetch(url, options);
};

const ANSI_SGR_REGEX = /\u001B\[([0-9;]*)m/g;
const ANSI_CODES = new Set([30, 31, 32, 33, 34, 35, 36, 37, 90, 91, 92, 93, 94, 95, 96, 97]);
const FILE_LOC_REGEX = /((?:(?:\.\.?\/)?[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*)\.(?:tsx|ts|jsx|js|mjs|cjs|cpp|cc|c|go|py|dart|rs|java|kt|swift|h|scss|css|vue|svelte|json|yaml|yml|toml|sql|sh))(?![A-Za-z0-9_])(?::(\d+)(?::(\d+))?)?/g;
const WORKSPACE_BOOT_TIMEOUT_MS = 1500;
const FETCH_TIMEOUT_MS = 8000;
const LAYOUT_STORAGE_KEY = 'agy-run:layout-mode';
const FILTER_MODE_STORAGE_KEY = 'agy-run:filter-mode';
const SIDEBAR_WIDTH_STORAGE_KEY = 'agy-run:sidebar-width';
const DRAWER_HEIGHT_STORAGE_KEY = 'agy-run:drawer-height';

function readStoredSetting(key) {
  try {
    return window.localStorage?.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeStoredSetting(key, value) {
  try {
    window.localStorage?.setItem(key, String(value));
  } catch {}
}

/**
 * 将静态 HTML 上的 data-i18n 属性水合为当前语言文案。
 */
function applyStaticLocalization() {
  document.documentElement.lang = locale;
  document.title = t('appTitle');
  for (const node of document.querySelectorAll('[data-i18n]')) {
    node.textContent = t(node.dataset.i18n);
  }
  for (const node of document.querySelectorAll('[data-i18n-title]')) {
    setTooltip(node, t(node.dataset.i18nTitle));
  }
  for (const node of document.querySelectorAll('[data-i18n-aria-label]')) {
    node.setAttribute('aria-label', t(node.dataset.i18nAriaLabel));
  }
}

/**
 * 根据宿主注入的 --background（或系统配色偏好）同步浅/深色主题标记。
 * 同时监听 documentElement 的 style 变化，避免早于/晚于 preload.js 的时序竞态。
 */
function syncThemeMode() {
  try {
    const hostBg = document.documentElement.style.getPropertyValue('--background').trim();
    if (!hostBg) {
      const prefersDark = Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
      document.documentElement.dataset.theme = prefersDark ? 'dark' : 'light';
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = hostBg;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    if (a === 0) return;
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    document.documentElement.dataset.theme = luminance < 0.5 ? 'dark' : 'light';
  } catch {
    // 降级依赖 CSS prefers-color-scheme
  }
}

window.addEventListener('message', (event) => {
  if (event.data?.type === 'theme-change') {
    requestAnimationFrame(syncThemeMode);
  }
});
new MutationObserver(() => syncThemeMode()).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['style'],
});
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', syncThemeMode);

const state = {
  workspaceUris: [],
  activeWorkspace: null,
  loadingWorkspace: null,
  loadError: null,
  loadSeq: 0,
  loadAbort: null,
  hasReceivedWorkspace: false,
  bootSettled: false,
  bootTimer: null,
  snapshot: null,
  filterMode: normalizeFilterMode(readStoredSetting(FILTER_MODE_STORAGE_KEY)),
  filterKey: 'all',
  runningOnly: false,
  selectedId: null,
  parentCompoundId: null,
  logsById: new Map(),
  stderrOnly: false,
  attachedCommentIds: new Set(),
  lastSyncedStatusKey: '',
  pendingActions: new Map(),
  lastRenderedLayoutKey: '',
  lastRenderedWorkspace: null,
  autoFollow: true,
  drawerExpanded: false,
  drawerDismissed: false,
  preferredLayout: normalizeLayoutMode(readStoredSetting(LAYOUT_STORAGE_KEY)),
  effectiveLayout: 'stacked',
  configMenuOpen: false,
  lastConfigMenuKey: '',
  aiMenuOpen: false,
  savedSelection: '',
  sseAbort: null,
  sseSuperseded: false,
  sseRetryCount: 0,
  reconnectTimer: null,
  programmaticScroll: false,
  pendingLogQueue: [],
  logRafId: 0,
};

const el = {
  app: document.querySelector('.app'),
  wsSelectWrap: document.getElementById('wsSelectWrap'),
  wsSelect: document.getElementById('wsSelect'),
  otherWsDot: document.getElementById('otherWsDot'),
  runningToggleBtn: document.getElementById('runningToggleBtn'),
  runningCount: document.getElementById('runningCount'),
  stopAllBtn: document.getElementById('stopAllBtn'),
  topSep: document.getElementById('topSep'),
  configMenuWrap: document.getElementById('configMenuWrap'),
  configBtn: document.getElementById('configBtn'),
  configPopover: document.getElementById('configPopover'),
  reloadBtn: document.getElementById('reloadBtn'),
  reloadIcon: document.getElementById('reloadIcon'),
  filterModeBtn: document.getElementById('filterModeBtn'),
  layoutToggleBtn: document.getElementById('layoutToggleBtn'),
  filterBar: document.getElementById('filterBar'),
  warningsBar: document.getElementById('warningsBar'),
  warningsText: document.getElementById('warningsText'),
  workspaceBody: document.getElementById('workspaceBody'),
  listScroll: document.getElementById('listScroll'),
  emptyState: document.getElementById('emptyState'),
  emptyTitle: document.getElementById('emptyTitle'),
  emptySub: document.getElementById('emptySub'),
  genConfigBtn: document.getElementById('genConfigBtn'),
  retryLoadBtn: document.getElementById('retryLoadBtn'),
  sectionsContainer: document.getElementById('sectionsContainer'),
  logDrawer: document.getElementById('logDrawer'),
  drawerResizer: document.getElementById('drawerResizer'),
  drawerDot: document.getElementById('drawerDot'),
  drawerName: document.getElementById('drawerName'),
  drawerMemberSelect: document.getElementById('drawerMemberSelect'),
  drawerMeta: document.getElementById('drawerMeta'),
  stderrOnlyBtn: document.getElementById('stderrOnlyBtn'),
  stderrCount: document.getElementById('stderrCount'),
  copyLogsBtn: document.getElementById('copyLogsBtn'),
  clearLogsBtn: document.getElementById('clearLogsBtn'),
  aiMenuWrap: document.getElementById('aiMenuWrap'),
  aiMenuBtn: document.getElementById('aiMenuBtn'),
  aiBtnLabel: document.getElementById('aiBtnLabel'),
  aiPopover: document.getElementById('aiPopover'),
  attachContextBtn: document.getElementById('attachContextBtn'),
  attachContextLabel: document.getElementById('attachContextLabel'),
  attachContextBadge: document.getElementById('attachContextBadge'),
  detachContextBtn: document.getElementById('detachContextBtn'),
  sendToChatBtn: document.getElementById('sendToChatBtn'),
  sendToChatLabel: document.getElementById('sendToChatLabel'),
  forkDebugBtn: document.getElementById('forkDebugBtn'),
  expandDrawerBtn: document.getElementById('expandDrawerBtn'),
  closeDrawerBtn: document.getElementById('closeDrawerBtn'),
  logView: document.getElementById('logView'),
  jumpBottomBtn: document.getElementById('jumpBottomBtn'),
  toast: document.getElementById('toast'),
  tooltip: document.getElementById('tooltip'),
};

let toastTimer = null;
function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.classList.remove('visible');
  }, 2100);
}

/**
 * 统一悬浮提示控制器：
 * - 通过 data-tooltip 接管按钮与交互控件提示，并移除原生 title 避免双层重叠；
 * - 自动按视口边界上下翻转、左右防溢出，并在连续划过相邻按钮时提供即时切换体验。
 */
const tooltipCtrl = (() => {
  let activeTarget = null;
  let showTimer = null;
  let lastHiddenAt = 0;

  function position(target) {
    const tip = el.tooltip;
    if (!tip || !target || !target.isConnected) return;
    const rect = target.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;

    const tipW = tip.offsetWidth;
    const tipH = tip.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = 7;
    const margin = 8;

    const spaceBelow = vh - rect.bottom;
    const spaceAbove = rect.top;
    const placeTop = spaceBelow < tipH + gap + margin && spaceAbove > spaceBelow;
    const top = placeTop
      ? Math.max(margin, rect.top - tipH - gap)
      : Math.min(vh - tipH - margin, rect.bottom + gap);
    const idealLeft = rect.left + rect.width / 2 - tipW / 2;
    const left = Math.max(margin, Math.min(vw - tipW - margin, idealLeft));

    tip.dataset.placement = placeTop ? 'top' : 'bottom';
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function showNow(target) {
    const tip = el.tooltip;
    if (!tip || !target || !target.isConnected) return;
    const text = (target.dataset.tooltip || '').trim();
    if (!text) {
      hide();
      return;
    }
    if (state.configMenuOpen && el.configBtn === target) return;
    if (state.aiMenuOpen && el.aiMenuBtn === target) return;

    activeTarget = target;
    tip.textContent = text;
    position(target);
    tip.setAttribute('aria-hidden', 'false');
    tip.classList.add('visible');
  }

  function scheduleShow(target, { immediate = false } = {}) {
    clearTimeout(showTimer);
    if (!target || !(target.dataset.tooltip || '').trim()) {
      hide();
      return;
    }
    const alreadyVisible = Boolean(el.tooltip?.classList.contains('visible'));
    const warm = alreadyVisible || (Date.now() - lastHiddenAt < 320);
    const delay = immediate ? 0 : warm ? 45 : 260;
    if (delay === 0) {
      showNow(target);
      return;
    }
    activeTarget = target;
    showTimer = setTimeout(() => {
      if (activeTarget === target) showNow(target);
    }, delay);
  }

  function hide({ rememberWarm = true } = {}) {
    clearTimeout(showTimer);
    showTimer = null;
    const tip = el.tooltip;
    if (tip && tip.classList.contains('visible')) {
      tip.classList.remove('visible');
      tip.setAttribute('aria-hidden', 'true');
      if (rememberWarm) lastHiddenAt = Date.now();
    }
    activeTarget = null;
  }

  function refreshIfActive(target) {
    if (!target || activeTarget !== target) return;
    const tip = el.tooltip;
    if (!tip || !tip.classList.contains('visible')) return;
    const text = (target.dataset.tooltip || '').trim();
    if (!text) {
      hide({ rememberWarm: false });
      return;
    }
    tip.textContent = text;
    position(target);
  }

  document.addEventListener('pointerover', (e) => {
    const target = e.target?.closest?.('[data-tooltip]');
    if (!target) {
      if (activeTarget) hide();
      return;
    }
    if (target === activeTarget) return;
    scheduleShow(target);
  });

  document.addEventListener('pointerout', (e) => {
    if (!activeTarget) return;
    const next = e.relatedTarget?.closest?.('[data-tooltip]');
    if (next === activeTarget) return;
    if (!next) hide();
  });

  document.addEventListener('focusin', (e) => {
    const target = e.target?.closest?.('[data-tooltip]');
    if (target && target.matches?.(':focus-visible')) {
      scheduleShow(target, { immediate: true });
    }
  });

  document.addEventListener('focusout', () => hide({ rememberWarm: false }));
  document.addEventListener('pointerdown', () => hide({ rememberWarm: false }), true);
  document.addEventListener('keydown', () => hide({ rememberWarm: false }), true);
  document.addEventListener('scroll', () => hide({ rememberWarm: false }), true);
  window.addEventListener('blur', () => hide({ rememberWarm: false }));

  return { hide, refreshIfActive };
})();

/**
 * 为按钮或交互元素设置统一的自定义悬浮提示（并同步移除原生 title 防止重叠）。
 */
function setTooltip(node, text) {
  if (!node) return;
  const clean = String(text || '').trim();
  node.removeAttribute('title');
  if (clean) {
    node.dataset.tooltip = clean;
    if (!node.textContent?.trim() && !node.getAttribute('aria-label')) {
      node.setAttribute('aria-label', clean);
    }
  } else {
    delete node.dataset.tooltip;
  }
  tooltipCtrl.refreshIfActive(node);
}

/**
 * 带超时保护的接口请求，防止挂起连接导致面板长期卡死在加载态。
 */
async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await apiFetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

function createSvg(paths, size = 14) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  for (const p of paths) {
    const node = document.createElementNS(ns, p.tag);
    for (const [k, v] of Object.entries(p.attrs)) node.setAttribute(k, v);
    svg.appendChild(node);
  }
  return svg;
}

function iconPlay() {
  return createSvg([
    {
      tag: 'path',
      attrs: {
        d: 'M7.5 5.45c0-.98 1.08-1.58 1.92-1.07l10.65 6.55a1.25 1.25 0 0 1 0 2.14L9.42 19.62c-.84.51-1.92-.09-1.92-1.07V5.45z',
        fill: 'currentColor',
        stroke: 'none',
      },
    },
  ], 13.5);
}
function iconStop() {
  return createSvg([{ tag: 'rect', attrs: { x: '6', y: '6', width: '12', height: '12', rx: '2.6', fill: 'currentColor', stroke: 'none' } }], 16);
}
function iconRestart() {
  return createSvg([
    { tag: 'path', attrs: { d: 'M21 12a9 9 0 1 1-2.64-6.36', 'stroke-width': '2.1' } },
    { tag: 'polyline', attrs: { points: '21 3 21 9 15 9', 'stroke-width': '2.1' } },
  ], 15);
}
function iconSpinner() {
  const svg = createSvg([
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '8.5', opacity: '0.24', 'stroke-width': '2.4' } },
    { tag: 'path', attrs: { d: 'M12 3.5a8.5 8.5 0 0 1 8.5 8.5', 'stroke-width': '2.4' } },
  ], 15);
  svg.classList.add('spinner-ring');
  return svg;
}
function iconAlert() {
  return createSvg([
    { tag: 'line', attrs: { x1: '12', y1: '7', x2: '12', y2: '13.5', 'stroke-width': '2.4' } },
    { tag: 'circle', attrs: { cx: '12', cy: '17.2', r: '1.1', fill: 'currentColor', stroke: 'none' } },
  ], 15);
}
function iconDisabled() {
  return createSvg([
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '8' } },
    { tag: 'line', attrs: { x1: '7.5', y1: '16.5', x2: '16.5', y2: '7.5' } },
  ], 13.5);
}
function iconExternal() {
  return createSvg([
    { tag: 'line', attrs: { x1: '7', y1: '17', x2: '17', y2: '7' } },
    { tag: 'polyline', attrs: { points: '7 7 17 7 17 17' } },
  ], 11.5);
}
function iconPlus() {
  return createSvg([
    { tag: 'line', attrs: { x1: '12', y1: '5', x2: '12', y2: '19', 'stroke-width': '2.1' } },
    { tag: 'line', attrs: { x1: '5', y1: '12', x2: '19', y2: '12', 'stroke-width': '2.1' } },
  ], 15);
}
function iconCopy() {
  return createSvg([
    { tag: 'rect', attrs: { x: '9', y: '9', width: '11', height: '11', rx: '2' } },
    { tag: 'path', attrs: { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' } },
  ], 12);
}
function iconCheck() {
  return createSvg([
    { tag: 'polyline', attrs: { points: '5 12.5 10 17.5 19.5 7.5', 'stroke-width': '2.3' } },
  ], 12);
}
function iconLayoutSplit() {
  return createSvg([
    { tag: 'rect', attrs: { x: '3', y: '4', width: '18', height: '16', rx: '2.5', 'stroke-width': '1.9' } },
    { tag: 'line', attrs: { x1: '14.5', y1: '4', x2: '14.5', y2: '20', 'stroke-width': '1.9' } },
  ], 15.5);
}
function iconLayoutStacked() {
  return createSvg([
    { tag: 'rect', attrs: { x: '3', y: '4', width: '18', height: '16', rx: '2.5', 'stroke-width': '1.9' } },
    { tag: 'line', attrs: { x1: '3', y1: '13.5', x2: '21', y2: '13.5', 'stroke-width': '1.9' } },
  ], 15.5);
}
function iconFilterModeKind() {
  return createSvg([
    { tag: 'rect', attrs: { x: '3.5', y: '3.5', width: '7', height: '7', rx: '1.6', 'stroke-width': '1.9' } },
    { tag: 'rect', attrs: { x: '13.5', y: '3.5', width: '7', height: '7', rx: '1.6', 'stroke-width': '1.9' } },
    { tag: 'rect', attrs: { x: '3.5', y: '13.5', width: '7', height: '7', rx: '1.6', 'stroke-width': '1.9' } },
    { tag: 'rect', attrs: { x: '13.5', y: '13.5', width: '7', height: '7', rx: '1.6', 'stroke-width': '1.9' } },
  ], 15.5);
}
function iconFilterModeSource() {
  return createSvg([
    { tag: 'polygon', attrs: { points: '12 3.5 3 8 12 12.5 21 8 12 3.5', 'stroke-width': '1.9' } },
    { tag: 'polyline', attrs: { points: '3 12.25 12 16.75 21 12.25', 'stroke-width': '1.9' } },
    { tag: 'polyline', attrs: { points: '3 16.5 12 21 21 16.5', 'stroke-width': '1.9' } },
  ], 15.5);
}
function iconConfigFile(kind) {
  if (kind === 'launch') {
    return createSvg([
      { tag: 'circle', attrs: { cx: '12', cy: '12', r: '9', 'stroke-width': '1.9' } },
      { tag: 'polygon', attrs: { points: '10 8.5 16 12 10 15.5 10 8.5', fill: 'currentColor', stroke: 'none' } },
    ], 14);
  }
  if (kind === 'package') {
    return createSvg([
      { tag: 'path', attrs: { d: 'M16.5 9.4l-9-5.19', 'stroke-width': '1.9' } },
      { tag: 'path', attrs: { d: 'M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z', 'stroke-width': '1.9' } },
      { tag: 'polyline', attrs: { points: '3.27 6.96 12 12.01 20.73 6.96', 'stroke-width': '1.9' } },
      { tag: 'line', attrs: { x1: '12', y1: '22.08', x2: '12', y2: '12', 'stroke-width': '1.9' } },
    ], 14);
  }
  if (kind === 'idea') {
    return createSvg([
      { tag: 'rect', attrs: { x: '3', y: '3', width: '18', height: '18', rx: '3', 'stroke-width': '1.9' } },
      { tag: 'polygon', attrs: { points: '10 8 16 12 10 16 10 8', fill: 'currentColor', stroke: 'none' } },
    ], 14);
  }
  if (kind === 'tasks') {
    return createSvg([
      { tag: 'path', attrs: { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'stroke-width': '1.9' } },
      { tag: 'polyline', attrs: { points: '14 2 14 8 20 8', 'stroke-width': '1.9' } },
      { tag: 'line', attrs: { x1: '16', y1: '13', x2: '8', y2: '13', 'stroke-width': '1.9' } },
      { tag: 'line', attrs: { x1: '16', y1: '17', x2: '8', y2: '17', 'stroke-width': '1.9' } },
    ], 14);
  }
  return createSvg([
    { tag: 'path', attrs: { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'stroke-width': '1.9' } },
    { tag: 'polyline', attrs: { points: '14 2 14 8 20 8', 'stroke-width': '1.9' } },
    { tag: 'polyline', attrs: { points: '9 14 11 16 9 18', 'stroke-width': '1.9' } },
    { tag: 'line', attrs: { x1: '13', y1: '18', x2: '16', y2: '18', 'stroke-width': '1.9' } },
  ], 14);
}

/**
 * 同步当前生效布局模式（双列 / 上下）到根节点、分栏拖拽提示与右上角切换按钮。
 */
function syncLayoutMode() {
  const width = el.app?.getBoundingClientRect().width || window.innerWidth || 0;
  const effective = resolveEffectiveLayout(state.preferredLayout, width, SPLIT_MIN_WIDTH);
  state.effectiveLayout = effective;
  el.app.dataset.layout = effective;

  const isSplitPreferred = state.preferredLayout === 'split';
  const isSplitNarrow = isSplitPreferred && effective !== 'split';
  if (el.layoutToggleBtn) {
    el.layoutToggleBtn.classList.toggle('active', effective === 'split');
    el.layoutToggleBtn.setAttribute('aria-pressed', String(isSplitPreferred));
    setTooltip(
      el.layoutToggleBtn,
      isSplitNarrow
        ? t('titleLayoutSplitNarrow')
        : isSplitPreferred
          ? t('titleLayoutSwitchToStacked')
          : t('titleLayoutSwitchToSplit')
    );
    el.layoutToggleBtn.replaceChildren(isSplitPreferred ? iconLayoutSplit() : iconLayoutStacked());
  }
  if (el.drawerResizer) {
    setTooltip(el.drawerResizer, effective === 'split' ? t('drawerResizerSplitTitle') : t('drawerResizerTitle'));
  }
  if (el.expandDrawerBtn && state.selectedId) {
    setTooltip(
      el.expandDrawerBtn,
      effective === 'split'
        ? (state.drawerExpanded ? t('drawerRestoreSplitTitle') : t('drawerExpandSplitTitle'))
        : (state.drawerExpanded ? t('drawerRestoreTitle') : t('drawerExpandTitle'))
    );
  }
}

/**
 * 同步顶部菜单分类模式切换按钮（按任务类型 / 按配置种类）的图标、激活态与悬浮提示。
 */
function syncFilterModeButton() {
  if (!el.filterModeBtn) return;
  const isSource = state.filterMode === 'source';
  el.filterModeBtn.classList.toggle('active', isSource);
  el.filterModeBtn.setAttribute('aria-pressed', String(isSource));
  setTooltip(
    el.filterModeBtn,
    isSource ? t('titleFilterModeSwitchToKind') : t('titleFilterModeSwitchToSource')
  );
  el.filterModeBtn.replaceChildren(isSource ? iconFilterModeSource() : iconFilterModeKind());
}

/**
 * 写入剪贴板（在受限 iframe 环境下自动降级到 textarea + execCommand，提升复制成功率）。
 */
async function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

function getSelectedItem() {
  if (!state.snapshot || !state.selectedId) return null;
  return getAllViewItems(state.snapshot).find((i) => i.id === state.selectedId) || null;
}

function currentFilteredGroups() {
  return getFilteredGroups({
    snapshot: state.snapshot,
    filterMode: state.filterMode,
    filterKey: state.filterKey,
    runningOnly: state.runningOnly,
    pendingActions: state.pendingActions,
    t,
  });
}

function getVisualFilteredItems() {
  return currentFilteredGroups().flatMap((g) => g.items);
}

async function openSourceLocation(rawFile) {
  if (!state.activeWorkspace || !window.sidecar?.ui?.toggleAuxPane) return;
  const item = getSelectedItem();
  const cwd = item?.relativeCwd || '.';
  try {
    const qs = `workspace=${encodeURIComponent(state.activeWorkspace)}&file=${encodeURIComponent(rawFile)}&cwd=${encodeURIComponent(cwd)}`;
    const res = await fetchWithTimeout(`/api/resolve-file?${qs}`);
    const data = await res.json();
    if (res.ok && data.found && data.path) {
      window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: pathToUri(data.path) });
      return;
    }
    showToast(t('toastFileNotFound', { file: rawFile }));
  } catch {
    showToast(t('toastFileResolveFailed', { file: rawFile }));
  }
}

function appendSegmentWithFileLinks(parent, text, colorVar, bold) {
  if (!text) return;
  const canJump = Boolean(window.sidecar?.ui?.toggleAuxPane);
  const makeTextNode = (chunk) => {
    if (!colorVar && !bold) return document.createTextNode(chunk);
    const span = document.createElement('span');
    if (colorVar) span.style.color = colorVar;
    if (bold) span.style.fontWeight = '600';
    span.textContent = chunk;
    return span;
  };

  if (!canJump) {
    parent.appendChild(makeTextNode(text));
    return;
  }

  FILE_LOC_REGEX.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = FILE_LOC_REGEX.exec(text)) !== null) {
    if (m.index > last) {
      parent.appendChild(makeTextNode(text.slice(last, m.index)));
    }
    const fullToken = m[0];
    const filePath = m[1];
    const link = document.createElement('span');
    link.className = 'log-file-link';
    link.title = t('logOpenFileTitle', { file: filePath });
    link.textContent = fullToken;
    link.addEventListener('click', (e) => {
      e.stopPropagation();
      void openSourceLocation(filePath);
    });
    parent.appendChild(link);
    last = FILE_LOC_REGEX.lastIndex;
  }
  if (last < text.length) {
    parent.appendChild(makeTextNode(text.slice(last)));
  }
}

/**
 * 安全解析单行 ANSI SGR 色彩码，使用 --ar-ansi-* 主题变量渲染并挂接源码跳转链接。
 */
function renderAnsiLine(entry) {
  const lineEl = document.createElement('div');
  lineEl.className = `log-line ${entry.stream || 'stdout'}`;
  const raw = String(entry.text ?? '');
  ANSI_SGR_REGEX.lastIndex = 0;
  let lastIndex = 0;
  let colorVar = null;
  let bold = false;

  let match;
  while ((match = ANSI_SGR_REGEX.exec(raw)) !== null) {
    appendSegmentWithFileLinks(lineEl, raw.slice(lastIndex, match.index), colorVar, bold);
    const codes = (match[1] || '0').split(';').map((n) => parseInt(n, 10) || 0);
    for (const code of codes) {
      if (code === 0) { colorVar = null; bold = false; }
      else if (code === 1) { bold = true; }
      else if (code === 22) { bold = false; }
      else if (code === 39) { colorVar = null; }
      else if (ANSI_CODES.has(code)) { colorVar = `var(--ar-ansi-${code})`; }
    }
    lastIndex = ANSI_SGR_REGEX.lastIndex;
  }
  appendSegmentWithFileLinks(lineEl, raw.slice(lastIndex), colorVar, bold);
  return lineEl;
}

/**
 * 默认自动同步工作区活跃/失败状态胶囊到输入框。
 */
function autoSyncWorkspaceStatus() {
  if (document.visibilityState === 'hidden') return;
  if (!window.sidecar?.conversationId || !window.sidecar?.ui?.addArtifactComment) return;
  const result = buildWorkspaceStatusCapsule(state.snapshot, state.activeWorkspace, t);
  if (!result || !result.payload) {
    state.lastSyncedStatusKey = '';
    if (state.attachedCommentIds.has(STATUS_COMMENT_ID)) {
      window.sidecar.ui.removeArtifactComment?.(STATUS_COMMENT_ID);
      state.attachedCommentIds.delete(STATUS_COMMENT_ID);
    }
    return;
  }
  if (result.key === state.lastSyncedStatusKey) return;
  state.lastSyncedStatusKey = result.key;
  if (state.attachedCommentIds.has(STATUS_COMMENT_ID) && window.sidecar.ui.replaceArtifactComment) {
    window.sidecar.ui.replaceArtifactComment(result.payload);
  } else {
    window.sidecar.ui.addArtifactComment(result.payload);
    state.attachedCommentIds.add(STATUS_COMMENT_ID);
  }
}

function syncTabTitle(summary) {
  const title = formatTabTitle(summary, locale, t);
  document.title = title || t('appTitle');
  if (window.sidecar?.ui?.setTabTitle) {
    window.sidecar.ui.setTabTitle(title);
  }
}

function renderHeader() {
  const snap = state.snapshot;
  const others = snap?.otherWorkspaces || [];
  const paths = [...new Set([
    ...state.workspaceUris.map(uriToPath).filter(Boolean),
    ...(state.activeWorkspace ? [state.activeWorkspace] : []),
    ...others.map((o) => o.workspaceFolder).filter(Boolean),
  ])];

  // 单工作区时省略顶部项目名称，仅多工作区或其他项目存在活跃服务时显示切换下拉
  if (paths.length > 1) {
    el.wsSelectWrap.hidden = false;
    el.wsSelect.textContent = '';
    for (const p of paths) {
      const opt = document.createElement('option');
      opt.value = p;
      const otherMatch = others.find((o) => o.workspaceFolder === p);
      const name = p.split(/[\\/]/).filter(Boolean).pop() || p;
      opt.textContent = otherMatch ? `${name} · ${otherMatch.activeCount}` : name;
      opt.selected = p === state.activeWorkspace;
      el.wsSelect.appendChild(opt);
    }
    el.otherWsDot.hidden = others.length === 0;
    if (others.length > 0) {
      setTooltip(el.otherWsDot, others.map((o) => t('otherWorkspaceRunning', { name: o.workspaceName, count: o.activeCount })).join('\n'));
    }
  } else {
    el.wsSelectWrap.hidden = true;
    el.otherWsDot.hidden = true;
  }

  const summary = computeStatusSummary(state.snapshot);
  const hasPendingLaunch = [...state.pendingActions.values()].some((a) => a === 'start' || a === 'restart');
  if (summary.totalActive === 0 && !hasPendingLaunch && state.runningOnly) {
    state.runningOnly = false;
  }
  el.runningToggleBtn.hidden = summary.totalActive === 0;
  el.runningToggleBtn.classList.toggle('active', state.runningOnly);
  el.runningToggleBtn.setAttribute('aria-pressed', String(state.runningOnly));
  setTooltip(
    el.runningToggleBtn,
    state.runningOnly
      ? t('titleShowAll')
      : t('titleRunningOnlyCount', { count: summary.totalActive })
  );
  el.runningCount.textContent = String(summary.totalActive);

  // 顶栏「全部停止」仅作用于已配置任务，不误停未入库的「其他进程」
  el.stopAllBtn.hidden = summary.configuredActive === 0;
  setTooltip(el.stopAllBtn, t('titleStopAllCount', { count: summary.configuredActive }));
  syncTabTitle(summary);

  const canOpenPane = Boolean(window.sidecar?.ui?.toggleAuxPane);
  const availableConfigs = canOpenPane ? getConfigEntries(snap) : [];
  el.configMenuWrap.hidden = availableConfigs.length === 0;

  const configMenuKey = availableConfigs.map((e) => `${e.kind}:${e.file}:${e.path}`).join('\n');
  if (configMenuKey !== state.lastConfigMenuKey) {
    state.lastConfigMenuKey = configMenuKey;
    el.configPopover.textContent = '';
    for (const entry of availableConfigs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'popover-item';
      btn.setAttribute('role', 'menuitem');
      btn.dataset.path = entry.path;
      setTooltip(btn, t('titleOpenFile', { file: entry.file }));
      const left = document.createElement('span');
      left.className = 'popover-item-left';
      left.appendChild(iconConfigFile(entry.kind));
      const lbl = document.createElement('span');
      lbl.textContent = entry.label;
      left.appendChild(lbl);
      btn.appendChild(left);
      btn.addEventListener('click', () => {
        openConfigFile(entry.path);
      });
      el.configPopover.appendChild(btn);
    }
  }

  const onlyVscodeMulti = availableConfigs.length >= 2 && availableConfigs.every((e) => e.file.startsWith('.vscode/'));
  setTooltip(
    el.configBtn,
    availableConfigs.length >= 2
      ? (onlyVscodeMulti ? t('titleOpenConfigDir') : t('titleOpenConfigFiles'))
      : availableConfigs.length === 1
        ? t('titleOpenFile', { file: availableConfigs[0].file })
        : t('titleOpenConfig')
  );
  if (availableConfigs.length < 2) {
    closeConfigMenu();
  }
  el.topSep.hidden = summary.totalActive === 0;
}

function renderFilterBar() {
  const model = buildFilterBarModel({
    snapshot: state.snapshot,
    filterMode: state.filterMode,
    filterKey: state.filterKey,
    t,
  });
  state.filterKey = model.activeKey;
  if (el.filterModeBtn) {
    el.filterModeBtn.hidden = !model.canToggleMode;
  }
  syncFilterModeButton();

  el.filterBar.hidden = !model.visible;
  el.filterBar.dataset.mode = model.mode;
  if (!model.visible) {
    el.filterBar.textContent = '';
    el.filterBar.classList.remove('fade-left', 'fade-right');
    return;
  }

  el.filterBar.textContent = '';
  for (const pill of model.pills) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pill-btn${pill.active ? ' active' : ''}${pill.singleCategory ? ' single-category' : ''}`;
    btn.dataset.filterKey = pill.key;
    btn.textContent = pill.label;
    btn.setAttribute('aria-pressed', String(pill.active));
    setTooltip(btn, pill.tooltip);
    btn.addEventListener('click', () => {
      if (pill.singleCategory || state.filterKey === pill.key) return;
      state.filterKey = pill.key;
      renderFilterBar();
      renderList();
      el.filterBar.querySelector(`.pill-btn[data-filter-key="${CSS.escape(pill.key)}"]`)
        ?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
      requestAnimationFrame(syncFilterBarOverflow);
    });
    el.filterBar.appendChild(btn);
  }
  requestAnimationFrame(syncFilterBarOverflow);
}

/**
 * 同步顶栏分类胶囊条左右溢出状态类，用于按需展示边缘柔边渐隐提示横向可滚。
 */
function syncFilterBarOverflow() {
  if (!el.filterBar || el.filterBar.hidden) return;
  const maxScroll = el.filterBar.scrollWidth - el.filterBar.clientWidth;
  if (maxScroll <= 2) {
    el.filterBar.classList.remove('fade-left', 'fade-right');
    return;
  }
  el.filterBar.classList.toggle('fade-left', el.filterBar.scrollLeft > 2);
  el.filterBar.classList.toggle('fade-right', el.filterBar.scrollLeft < maxScroll - 2);
}

function renderWarnings() {
  const warnings = state.snapshot?.warnings || [];
  el.warningsBar.hidden = warnings.length === 0;
  const msg = warnings.map((w) => `${w.file}: ${w.message}`).join(' · ');
  el.warningsText.textContent = msg;
  el.warningsBar.title = msg;
}

function buildStatusTile(item, effectiveStatus, isPending) {
  const tile = document.createElement('button');
  tile.type = 'button';
  tile.className = 'status-tile';
  tile.dataset.status = isPending ? 'starting' : effectiveStatus;

  if (!item.runnable) {
    tile.setAttribute('aria-disabled', 'true');
    setTooltip(tile, item.unsupportedReason || t('tileUnsupported'));
    tile.appendChild(iconDisabled());
    tile.addEventListener('click', (e) => {
      e.stopPropagation();
    });
    return tile;
  }

  if (isPending || effectiveStatus === 'starting' || effectiveStatus === 'stopping') {
    setTooltip(tile, effectiveStatus === 'stopping' ? t('tileStopping') : t('tileStarting'));
    tile.appendChild(iconSpinner());
    tile.addEventListener('click', (e) => {
      e.stopPropagation();
      void selectTask(item.id);
    });
    return tile;
  }

  if (effectiveStatus === 'ready' || effectiveStatus === 'running') {
    setTooltip(
      tile,
      item.run?.external
        ? t('tileExternalRunning', { pid: item.run.pid })
        : t('tileRunning')
    );
    const glow = document.createElement('span');
    glow.className = 'tile-glow-dot';
    tile.appendChild(glow);
    tile.addEventListener('click', (e) => {
      e.stopPropagation();
      void selectTask(item.id);
    });
    return tile;
  }

  if (effectiveStatus === 'failed') {
    setTooltip(tile, t('tileFailedRetry'));
    tile.appendChild(iconAlert());
    tile.addEventListener('click', (e) => {
      e.stopPropagation();
      void runAction('start', item.id);
    });
    return tile;
  }

  setTooltip(tile, effectiveStatus === 'succeeded' ? t('tileRerun') : t('tileStart'));
  tile.appendChild(iconPlay());
  tile.addEventListener('click', (e) => {
    e.stopPropagation();
    void runAction('start', item.id);
  });
  return tile;
}

function buildTaskCard(item) {
  const run = item.run || { status: 'idle', detectedUrls: [] };
  const effectiveStatus = getEffectiveStatus(item);
  const running = isActive(effectiveStatus);
  const isPending = state.pendingActions.has(item.id);

  const card = document.createElement('div');
  card.className = `task-card${state.selectedId === item.id ? ' selected' : ''}${item.runnable ? '' : ' disabled'}`;
  card.dataset.id = item.id;
  if (running) card.dataset.tone = 'active';
  else if (effectiveStatus === 'failed') card.dataset.tone = 'error';

  card.addEventListener('click', () => {
    void selectTask(item.id);
  });

  const main = document.createElement('div');
  main.className = 'card-main';
  main.appendChild(buildStatusTile(item, effectiveStatus, isPending));

  const body = document.createElement('div');
  body.className = 'card-body';

  const head = document.createElement('div');
  head.className = 'card-head';

  const titleEl = document.createElement('span');
  titleEl.className = 'card-title';
  titleEl.textContent = item.label;
  const tips = [item.detail, item.commandPreview, item.unsupportedReason].filter(Boolean);
  titleEl.title = tips.join('\n') || item.label;
  head.appendChild(titleEl);

  const signal = buildTaskSignal(item, effectiveStatus, t);
  if (signal) {
    const sigEl = document.createElement('span');
    sigEl.className = `card-signal${signal.cls ? ` ${signal.cls}` : ''}`;
    sigEl.textContent = signal.text;
    if (signal.liveDuration) sigEl.dataset.durationId = item.id;
    head.appendChild(sigEl);
  }
  body.appendChild(head);

  if (item.kind === 'compound' && Array.isArray(run.members) && run.members.length > 0) {
    const memberRow = document.createElement('div');
    memberRow.className = 'member-row';
    for (const m of run.members) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `member-chip${state.selectedId === m.id ? ' active' : ''}`;
      chip.dataset.memberId = m.id;
      setTooltip(chip, t('memberLogsTitle', { label: m.label }));
      const md = document.createElement('span');
      md.className = 'mini-dot';
      md.dataset.status = m.status;
      const mt = document.createElement('span');
      mt.className = 'member-chip-label';
      mt.textContent = m.label;
      chip.appendChild(md);
      chip.appendChild(mt);
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        void selectTask(m.id, { fromCompoundId: item.id });
      });
      memberRow.appendChild(chip);
    }
    body.appendChild(memberRow);
  } else if (effectiveStatus === 'failed' && run.error && !/^(?:进程退出码|Process exited with code)\s+\d+$/.test(run.error.trim())) {
    const errEl = document.createElement('div');
    errEl.className = 'card-sub err';
    errEl.textContent = run.error;
    errEl.title = run.error;
    body.appendChild(errEl);
  } else if (item.unsupportedReason) {
    const subEl = document.createElement('div');
    subEl.className = 'card-sub';
    subEl.textContent = item.unsupportedReason;
    subEl.title = item.unsupportedReason;
    body.appendChild(subEl);
  } else if (item.detail && item.detail.trim()) {
    const subEl = document.createElement('div');
    const detailText = item.detail.trim();
    const isCmdDetail = item.detailKind === 'command' || (!item.detailKind && item.source === 'package');
    subEl.className = isCmdDetail ? 'card-sub mono' : 'card-sub';
    subEl.textContent = detailText;
    subEl.title = item.commandPreview && item.commandPreview !== detailText
      ? `${item.commandPreview}\n${detailText}`
      : (item.commandPreview || detailText);
    body.appendChild(subEl);
  } else {
    const compactCmd = compactCommandPreview(item.commandPreview, item.relativeCwd, state.activeWorkspace);
    if (compactCmd) {
      const subEl = document.createElement('div');
      subEl.className = 'card-sub mono';
      subEl.textContent = compactCmd;
      subEl.title = item.commandPreview || compactCmd;
      body.appendChild(subEl);
    }
  }

  main.appendChild(body);

  if (running) {
    const actions = document.createElement('div');
    actions.className = 'card-actions';
    actions.addEventListener('click', (e) => e.stopPropagation());

    if (item.unmanaged) {
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'ctrl-btn';
      saveBtn.disabled = isPending || effectiveStatus === 'stopping';
      setTooltip(saveBtn, t('btnSaveTaskTitle'));
      saveBtn.appendChild(iconPlus());
      saveBtn.addEventListener('click', () => { void saveUnmanagedTask(item.id); });
      actions.appendChild(saveBtn);

      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'ctrl-btn stop';
      stopBtn.disabled = isPending || effectiveStatus === 'stopping';
      setTooltip(stopBtn, t('btnStopExternalTitle'));
      stopBtn.appendChild(iconStop());
      stopBtn.addEventListener('click', () => { void stopUnmanagedTask(item.id); });
      actions.appendChild(stopBtn);
    } else {
      if (!item.retired) {
        const restartBtn = document.createElement('button');
        restartBtn.type = 'button';
        restartBtn.className = 'ctrl-btn';
        restartBtn.disabled = isPending;
        setTooltip(restartBtn, run.external ? t('btnRestartTakeoverTitle') : t('btnRestartTitle'));
        const rIcon = iconRestart();
        if (isPending) rIcon.classList.add('spinner-ring');
        restartBtn.appendChild(rIcon);
        restartBtn.addEventListener('click', () => { void runAction('restart', item.id); });
        actions.appendChild(restartBtn);
      }

      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'ctrl-btn stop';
      stopBtn.disabled = isPending;
      setTooltip(stopBtn, run.external ? t('btnStopExternalTitle') : t('btnStopTitle'));
      stopBtn.appendChild(iconStop());
      stopBtn.addEventListener('click', () => { void runAction('stop', item.id); });
      actions.appendChild(stopBtn);
    }

    main.appendChild(actions);
  }

  card.appendChild(main);

  const urls = run.detectedUrls || [];
  if (urls.length > 0 && (running || item.openUrl || effectiveStatus === 'succeeded')) {
    const urlRow = document.createElement('div');
    urlRow.className = 'url-row';
    for (const u of urls) {
      const grp = document.createElement('span');
      grp.className = 'url-group';
      const ub = document.createElement('button');
      ub.type = 'button';
      ub.className = 'url-chip';
      setTooltip(ub, t('urlOpenTitle', { url: u }));
      const labelSpan = document.createElement('span');
      labelSpan.className = 'url-chip-label';
      labelSpan.textContent = u.replace(/^https?:\/\//i, '').replace(/\/$/, '');
      ub.appendChild(labelSpan);
      ub.appendChild(iconExternal());
      ub.addEventListener('click', (e) => {
        e.stopPropagation();
        void openUrl(u);
      });
      grp.appendChild(ub);

      const cb = document.createElement('button');
      cb.type = 'button';
      cb.className = 'url-copy-btn';
      setTooltip(cb, t('urlCopyTitle', { url: u }));
      cb.setAttribute('aria-label', t('urlCopyTitle', { url: u }));
      cb.appendChild(iconCopy());
      let copyResetTimer = null;
      cb.addEventListener('click', async (e) => {
        e.stopPropagation();
        const ok = await copyTextToClipboard(u);
        if (!ok) {
          showToast(t('toastUrlCopyFailed'));
          return;
        }
        cb.classList.add('copied');
        cb.replaceChildren(iconCheck());
        clearTimeout(copyResetTimer);
        copyResetTimer = setTimeout(() => {
          cb.classList.remove('copied');
          cb.replaceChildren(iconCopy());
        }, 1100);
        showToast(t('toastUrlCopied'));
      });
      grp.appendChild(cb);
      urlRow.appendChild(grp);
    }
    card.appendChild(urlRow);
  }

  return card;
}

/**
 * 仅同步选中态样式类，避免点击卡片切换日志抽屉时重建列表 DOM 或打断正在进行的重排过渡。
 */
function syncSelectedCardClasses() {
  for (const card of el.sectionsContainer.querySelectorAll('.task-card[data-id]')) {
    card.classList.toggle('selected', card.dataset.id === state.selectedId);
  }
  for (const chip of el.sectionsContainer.querySelectorAll('.member-chip[data-member-id]')) {
    chip.classList.toggle('active', chip.dataset.memberId === state.selectedId);
  }
}

/**
 * 渲染任务分组列表；在同工作区状态变更引发顺序调整时支持轻量 FLIP 位移动画。
 */
function renderList({ animate = false } = {}) {
  const snap = state.snapshot;
  const prefersReducedMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  const canAnimate = animate
    && !prefersReducedMotion
    && document.visibilityState !== 'hidden'
    && state.lastRenderedWorkspace === state.activeWorkspace;

  let prevRects = null;
  const prevScrollTop = el.listScroll ? el.listScroll.scrollTop : 0;
  if (canAnimate && el.sectionsContainer.childElementCount > 0) {
    prevRects = new Map();
    for (const card of el.sectionsContainer.querySelectorAll('.task-card[data-id]')) {
      prevRects.set(card.dataset.id, card.getBoundingClientRect());
    }
  }

  el.sectionsContainer.textContent = '';

  if (state.loadError && !snap) {
    state.lastRenderedLayoutKey = '';
    el.emptyState.hidden = false;
    el.emptyTitle.textContent = t('emptyLoadFailedTitle');
    el.emptySub.textContent = state.loadError;
    el.genConfigBtn.hidden = true;
    el.retryLoadBtn.hidden = false;
    return;
  }

  if (!state.activeWorkspace) {
    state.lastRenderedLayoutKey = '';
    state.lastRenderedWorkspace = null;
    el.emptyState.hidden = false;
    el.emptyTitle.textContent = t('emptyWaitingWsTitle');
    el.emptySub.textContent = t('emptyWaitingWsSub');
    el.genConfigBtn.hidden = true;
    el.retryLoadBtn.hidden = false;
    return;
  }

  const allItems = getAllViewItems(state.snapshot);
  if (allItems.length === 0) {
    state.lastRenderedLayoutKey = '';
    state.lastRenderedWorkspace = state.activeWorkspace;
    el.emptyState.hidden = false;
    el.emptyTitle.textContent = t('emptyTitle');
    el.emptySub.textContent = t('emptySub');
    el.genConfigBtn.hidden = !hasActiveConversationAgent(window.sidecar);
    el.retryLoadBtn.hidden = true;
    return;
  }

  el.emptyState.hidden = true;
  el.retryLoadBtn.hidden = true;
  const groups = currentFilteredGroups();

  if (groups.length === 0) {
    state.lastRenderedLayoutKey = '';
    state.lastRenderedWorkspace = state.activeWorkspace;
    const noMatch = document.createElement('div');
    noMatch.className = 'no-match';
    const txt = document.createElement('span');
    txt.textContent = state.runningOnly ? t('noMatchRunning') : t('noMatchFilter');
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'btn-ghost';
    resetBtn.textContent = t('btnShowAll');
    setTooltip(resetBtn, t('titleShowAllTasks'));
    resetBtn.addEventListener('click', () => {
      state.filterKey = 'all';
      state.runningOnly = false;
      renderAll();
    });
    noMatch.appendChild(txt);
    noMatch.appendChild(resetBtn);
    el.sectionsContainer.appendChild(noMatch);
    return;
  }

  const showHeadings = groups.length > 1 || groups.some((g) => g.alwaysShowHeading);
  for (const group of groups) {
    const sec = document.createElement('section');
    sec.className = 'section';
    sec.dataset.group = group.key;
    sec.dataset.count = String(group.items.length);

    if (showHeadings) {
      const heading = document.createElement('div');
      heading.className = 'section-title';
      const titleWrap = document.createElement('span');
      titleWrap.className = 'section-title-main';
      if (group.activeGroup) {
        const dot = document.createElement('span');
        dot.className = 'section-active-dot';
        titleWrap.appendChild(dot);
      }
      const titleSpan = document.createElement('span');
      titleSpan.textContent = group.title;
      titleWrap.appendChild(titleSpan);
      const countSpan = document.createElement('span');
      countSpan.className = 'section-count';
      countSpan.textContent = `(${group.items.length})`;
      heading.appendChild(titleWrap);
      heading.appendChild(countSpan);
      sec.appendChild(heading);
    }

    const list = document.createElement('div');
    list.className = 'task-list';
    for (const item of group.items) {
      list.appendChild(buildTaskCard(item));
    }
    sec.appendChild(list);
    el.sectionsContainer.appendChild(sec);
  }

  state.lastRenderedLayoutKey = computeGroupsLayoutKey(groups);
  state.lastRenderedWorkspace = state.activeWorkspace;

  if (el.listScroll && prevScrollTop > 0) {
    el.listScroll.scrollTop = prevScrollTop;
  }

  if (prevRects && prevRects.size > 0) {
    const animatedCards = [];
    for (const card of el.sectionsContainer.querySelectorAll('.task-card[data-id]')) {
      const prev = prevRects.get(card.dataset.id);
      if (prev) {
        const next = card.getBoundingClientRect();
        const rawDeltaX = prev.left - next.left;
        const rawDeltaY = prev.top - next.top;
        if (Math.abs(rawDeltaX) >= 2 || Math.abs(rawDeltaY) >= 2) {
          const clampedDeltaX = Math.max(-420, Math.min(420, rawDeltaX));
          const clampedDeltaY = Math.max(-420, Math.min(420, rawDeltaY));
          card.style.transition = 'none';
          card.style.transform = `translate(${clampedDeltaX}px, ${clampedDeltaY}px)`;
          if (rawDeltaY > 40) {
            card.classList.add('reordering-elevated');
          }
          animatedCards.push(card);
        }
      } else {
        card.style.transition = 'none';
        card.style.opacity = '0';
        card.style.transform = 'translateY(-6px)';
        animatedCards.push(card);
      }
    }

    if (animatedCards.length > 0) {
      void el.sectionsContainer.offsetHeight;
      requestAnimationFrame(() => {
        for (const card of animatedCards) {
          card.classList.add('reordering');
          card.style.transition = '';
          card.style.transform = '';
          card.style.opacity = '';
          const cleanup = () => {
            card.classList.remove('reordering', 'reordering-elevated');
            card.removeEventListener('transitionend', onEnd);
            clearTimeout(fallbackTimer);
          };
          const onEnd = (e) => {
            if (e.target === card && (e.propertyName === 'transform' || e.propertyName === 'opacity')) {
              cleanup();
            }
          };
          const fallbackTimer = setTimeout(cleanup, 340);
          card.addEventListener('transitionend', onEnd);
        }
      });
    }
  }
}

function patchTaskCardInPlace(item, { animate = true } = {}) {
  const nextLayoutKey = computeGroupsLayoutKey(currentFilteredGroups());
  if (nextLayoutKey !== state.lastRenderedLayoutKey) {
    renderList({ animate });
    return;
  }
  const existing = el.sectionsContainer.querySelector(`.task-card[data-id="${CSS.escape(item.id)}"]`);
  if (existing) {
    existing.replaceWith(buildTaskCard(item));
  } else {
    renderList({ animate });
  }
}

function getFilteredLogs(logs) {
  if (!state.stderrOnly) return logs;
  return logs.filter((entry) => entry.stream === 'stderr');
}

function computeStderrCount(logs) {
  let count = 0;
  for (const entry of logs) {
    if (entry.stream === 'stderr') count += 1;
  }
  return count;
}

function closeConfigMenu() {
  if (!state.configMenuOpen) return;
  state.configMenuOpen = false;
  el.configPopover.classList.remove('open');
  el.configBtn.setAttribute('aria-expanded', 'false');
}

function closeAiMenu() {
  if (!state.aiMenuOpen) return;
  state.aiMenuOpen = false;
  el.aiPopover.classList.remove('open');
  el.aiMenuBtn.setAttribute('aria-expanded', 'false');
}

function updateDrawerMeta(item) {
  const run = item.run || { status: 'idle' };
  const effectiveStatus = getEffectiveStatus(item);
  const running = isActive(effectiveStatus);
  const parts = [];
  if (effectiveStatus === 'starting') parts.push(t('statusStarting'));
  else if (effectiveStatus === 'stopping') parts.push(t('statusStopping'));
  else if (effectiveStatus === 'failed') {
    parts.push(run.exitCode !== null && run.exitCode !== undefined ? `exit ${run.exitCode}` : t('statusFailed'));
  } else if (run.external) {
    parts.push(t('statusExternal'));
  }
  if (run.pid) parts.push(`PID ${run.pid}`);
  if (run.startedAt && (running || (run.endedAt && effectiveStatus !== 'failed'))) {
    const dur = formatDuration(run.startedAt, run.endedAt);
    if (dur) parts.push(dur);
  }
  const metaText = parts.join(' · ');
  el.drawerMeta.textContent = metaText;
  el.drawerMeta.classList.toggle('err', effectiveStatus === 'failed');
  const tipParts = [item.label, metaText, item.commandPreview].filter(Boolean);
  setTooltip(el.drawerName, tipParts.join('\n'));
}

function renderDrawerHeader() {
  const item = getSelectedItem();
  if (!item) {
    closeAiMenu();
    el.logDrawer.classList.remove('open', 'expanded');
    el.logDrawer.setAttribute('aria-hidden', 'true');
    el.workspaceBody?.classList.remove('drawer-open', 'drawer-expanded');
    return;
  }

  el.logDrawer.classList.add('open');
  el.logDrawer.classList.toggle('expanded', state.drawerExpanded);
  el.logDrawer.setAttribute('aria-hidden', 'false');
  el.workspaceBody?.classList.add('drawer-open');
  el.workspaceBody?.classList.toggle('drawer-expanded', state.drawerExpanded);
  setTooltip(
    el.expandDrawerBtn,
    state.effectiveLayout === 'split'
      ? (state.drawerExpanded ? t('drawerRestoreSplitTitle') : t('drawerExpandSplitTitle'))
      : (state.drawerExpanded ? t('drawerRestoreTitle') : t('drawerExpandTitle'))
  );

  const effectiveStatus = getEffectiveStatus(item);
  el.drawerDot.dataset.status = effectiveStatus;
  el.drawerName.textContent = item.label;
  updateDrawerMeta(item);

  const compoundItem = item.kind === 'compound'
    ? item
    : (state.parentCompoundId ? state.snapshot?.items?.find((i) => i.id === state.parentCompoundId) : null);
  const members = compoundItem && Array.isArray(compoundItem.run?.members) ? compoundItem.run.members : [];
  if (members.length > 0) {
    el.drawerMemberSelect.hidden = false;
    el.drawerMemberSelect.textContent = '';
    const ov = document.createElement('option');
    ov.value = compoundItem.id;
    ov.textContent = t('drawerMemberOverview');
    ov.selected = state.selectedId === compoundItem.id;
    el.drawerMemberSelect.appendChild(ov);
    for (const m of members) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label;
      opt.selected = state.selectedId === m.id;
      el.drawerMemberSelect.appendChild(opt);
    }
  } else {
    el.drawerMemberSelect.hidden = true;
  }

  const logs = state.logsById.get(item.id) || [];
  const stderrTotal = computeStderrCount(logs);
  if (stderrTotal === 0 && state.stderrOnly) {
    state.stderrOnly = false;
  }
  el.stderrOnlyBtn.hidden = stderrTotal === 0;
  el.stderrOnlyBtn.classList.toggle('active', state.stderrOnly);
  setTooltip(el.stderrOnlyBtn, state.stderrOnly ? t('drawerShowAllLogsTitle') : t('drawerStderrOnlyTitle'));
  el.stderrCount.textContent = String(stderrTotal);
  el.copyLogsBtn.hidden = logs.length === 0;
  el.clearLogsBtn.hidden = logs.length === 0;

  const hasContext = effectiveStatus === 'failed' || logs.length > 0;
  const canAttach = Boolean(window.sidecar?.conversationId && window.sidecar?.ui?.addArtifactComment);
  const canSend = hasActiveConversationAgent(window.sidecar);
  const canFork = Boolean(window.sidecar?.agent?.startConversation);
  const anyAi = hasContext && (canAttach || canSend || canFork);

  el.aiMenuWrap.hidden = !anyAi;
  if (!anyAi) {
    closeAiMenu();
    return;
  }

  const commentId = `agy-run:${item.id}`;
  const isAttached = state.attachedCommentIds.has(commentId);
  el.aiMenuBtn.classList.toggle('highlight', effectiveStatus === 'failed');
  el.aiMenuBtn.classList.toggle('attached', isAttached);
  el.aiBtnLabel.textContent = effectiveStatus === 'failed' ? t('drawerAiDebugLabel') : t('drawerAiLabel');

  el.attachContextBtn.hidden = !canAttach;
  el.attachContextBadge.hidden = !isAttached;
  el.detachContextBtn.hidden = !(isAttached && window.sidecar?.ui?.removeArtifactComment);
  el.sendToChatBtn.hidden = !canSend;
  el.forkDebugBtn.hidden = !canFork;
}

function scrollLogsToBottom() {
  state.programmaticScroll = true;
  el.logView.scrollTop = el.logView.scrollHeight;
  requestAnimationFrame(() => {
    state.programmaticScroll = false;
  });
  el.jumpBottomBtn.classList.remove('visible');
}

function renderDrawerLogs() {
  const item = getSelectedItem();
  if (!item) return;
  const logs = state.logsById.get(item.id) || [];
  const filtered = getFilteredLogs(logs);
  el.logView.textContent = '';

  if (logs.length === 0) {
    if (item.run?.external) {
      const empty = document.createElement('div');
      empty.className = 'log-empty stack';
      const txt = document.createElement('div');
      txt.textContent = t('logEmptyExternal', { pid: item.run.pid });
      empty.appendChild(txt);
      if (item.run.externalCommand) {
        const cmdEl = document.createElement('div');
        cmdEl.className = 'log-empty-sub';
        cmdEl.textContent = compactCommandPreview(item.run.externalCommand, item.relativeCwd, state.activeWorkspace);
        cmdEl.title = item.run.externalCommand;
        empty.appendChild(cmdEl);
      }
      const btns = document.createElement('div');
      btns.className = 'log-empty-actions';
      const isBusy = state.pendingActions.has(item.id) || getEffectiveStatus(item) === 'stopping';
      if (item.unmanaged) {
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'btn-primary sm';
        saveBtn.disabled = isBusy;
        saveBtn.textContent = t('btnSaveTask');
        setTooltip(saveBtn, t('btnSaveTaskTitle'));
        saveBtn.addEventListener('click', () => { void saveUnmanagedTask(item.id); });
        const stopBtn = document.createElement('button');
        stopBtn.type = 'button';
        stopBtn.className = 'btn-ghost';
        stopBtn.disabled = isBusy;
        stopBtn.textContent = t('btnStopProcess');
        setTooltip(stopBtn, t('btnStopExternalTitle'));
        stopBtn.addEventListener('click', () => { void stopUnmanagedTask(item.id); });
        btns.appendChild(saveBtn);
        btns.appendChild(stopBtn);
      } else {
        const restartBtn = document.createElement('button');
        restartBtn.type = 'button';
        restartBtn.className = 'btn-primary sm';
        restartBtn.textContent = t('btnRestartAttach');
        setTooltip(restartBtn, t('btnRestartTakeoverTitle'));
        restartBtn.addEventListener('click', () => { void runAction('restart', item.id); });
        const stopBtn = document.createElement('button');
        stopBtn.type = 'button';
        stopBtn.className = 'btn-ghost';
        stopBtn.textContent = t('btnStopProcess');
        setTooltip(stopBtn, t('btnStopExternalTitle'));
        stopBtn.addEventListener('click', () => { void runAction('stop', item.id); });
        btns.appendChild(restartBtn);
        btns.appendChild(stopBtn);
      }
      empty.appendChild(btns);
      el.logView.appendChild(empty);
      el.jumpBottomBtn.classList.remove('visible');
      return;
    }
    const effectiveStatus = getEffectiveStatus(item);
    const active = isActive(effectiveStatus) || state.pendingActions.has(item.id);
    const empty = document.createElement('div');
    empty.className = 'log-empty stack';
    const txt = document.createElement('div');
    txt.className = 'log-empty-title';
    txt.textContent = active
      ? t('logEmptyWaiting')
      : (!item.runnable ? (item.unsupportedReason || t('tileUnsupported')) : t('logEmptyNone'));
    empty.appendChild(txt);
    if (!active && item.kind !== 'compound') {
      const compactCmd = compactCommandPreview(item.commandPreview, item.relativeCwd, state.activeWorkspace);
      if (compactCmd) {
        const cmdEl = document.createElement('div');
        cmdEl.className = 'log-empty-sub';
        cmdEl.textContent = compactCmd;
        cmdEl.title = item.commandPreview || compactCmd;
        empty.appendChild(cmdEl);
      }
    }
    if (item.runnable && !active) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-primary sm';
      btn.appendChild(iconPlay());
      const btnLabel = document.createElement('span');
      const isRerun = effectiveStatus === 'succeeded' || effectiveStatus === 'failed';
      btnLabel.textContent = isRerun ? t('tileRerun') : t('btnStart');
      btn.appendChild(btnLabel);
      setTooltip(btn, isRerun ? t('titleRerunTask', { label: item.label }) : t('titleStartTask', { label: item.label }));
      btn.addEventListener('click', () => { void runAction('start', item.id); });
      empty.appendChild(btn);
    }
    el.logView.appendChild(empty);
    el.jumpBottomBtn.classList.remove('visible');
    return;
  }

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'log-empty';
    const txt = document.createElement('span');
    txt.textContent = t('logEmptyNoStderr');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-ghost';
    btn.textContent = t('btnViewAllLogs');
    setTooltip(btn, t('drawerShowAllLogsTitle'));
    btn.addEventListener('click', () => {
      state.stderrOnly = false;
      renderDrawerHeader();
      renderDrawerLogs();
    });
    empty.appendChild(txt);
    empty.appendChild(btn);
    el.logView.appendChild(empty);
    el.jumpBottomBtn.classList.remove('visible');
    return;
  }

  const frag = document.createDocumentFragment();
  for (const entry of filtered) {
    frag.appendChild(renderAnsiLine(entry));
  }
  if (item.run?.external) {
    frag.appendChild(renderAnsiLine({
      stream: 'system',
      text: t('logExternalHistoryNote', { pid: item.run.pid }),
    }));
  }
  el.logView.appendChild(frag);
  if (state.autoFollow) {
    scrollLogsToBottom();
  }
}

function flushPendingLogs() {
  state.logRafId = 0;
  const batch = state.pendingLogQueue;
  state.pendingLogQueue = [];
  if (batch.length === 0 || !state.selectedId) return;

  const matching = getFilteredLogs(batch);
  if (matching.length > 0) {
    const first = el.logView.firstElementChild;
    if (first && first.classList.contains('log-empty')) {
      el.logView.textContent = '';
    }
    const frag = document.createDocumentFragment();
    for (const entry of matching) {
      frag.appendChild(renderAnsiLine(entry));
    }
    el.logView.appendChild(frag);
    while (el.logView.childElementCount > 1000) {
      el.logView.removeChild(el.logView.firstChild);
    }
    if (state.autoFollow) {
      scrollLogsToBottom();
    } else {
      el.jumpBottomBtn.classList.add('visible');
    }
  }
  renderDrawerHeader();
}

function enqueueDrawerLog(entry) {
  state.pendingLogQueue.push(entry);
  if (!state.logRafId) {
    state.logRafId = requestAnimationFrame(flushPendingLogs);
  }
}

function renderAll({ animate = false } = {}) {
  renderHeader();
  renderFilterBar();
  renderWarnings();
  renderList({ animate });
  renderDrawerHeader();
}

function closeLogDrawer({ dismissed = true } = {}) {
  state.selectedId = null;
  state.parentCompoundId = null;
  state.drawerExpanded = false;
  if (dismissed) state.drawerDismissed = true;
  closeAiMenu();
  syncSelectedCardClasses();
  renderDrawerHeader();
}

async function selectTask(id, { fromCompoundId = null, skipListSync = false } = {}) {
  const target = getAllViewItems(state.snapshot).find((i) => i.id === id);
  if (!target) return;
  const changed = state.selectedId !== id;
  state.selectedId = id;
  state.drawerDismissed = false;
  if (fromCompoundId) {
    state.parentCompoundId = fromCompoundId;
  } else if (target.kind === 'compound') {
    state.parentCompoundId = id;
  } else {
    state.parentCompoundId = null;
  }
  if (changed) {
    state.stderrOnly = false;
    state.autoFollow = true;
    state.pendingLogQueue = [];
    closeAiMenu();
  }
  if (!skipListSync) {
    syncSelectedCardClasses();
  }
  renderDrawerHeader();
  renderDrawerLogs();
  if (!state.activeWorkspace) return;
  if (target.unmanaged) return;
  try {
    const res = await fetchWithTimeout(`/api/task/logs?workspace=${encodeURIComponent(state.activeWorkspace)}&id=${encodeURIComponent(id)}`);
    if (res.ok && state.selectedId === id) {
      const data = await res.json();
      state.logsById.set(id, Array.isArray(data.logs) ? data.logs : []);
    }
  } catch {}
  if (state.selectedId === id) {
    renderDrawerHeader();
    renderDrawerLogs();
  }
}

async function stopUnmanagedTask(id) {
  const wsPath = state.activeWorkspace;
  if (!wsPath || state.pendingActions.has(id)) return;
  state.pendingActions.set(id, 'stop');
  renderList();
  if (state.selectedId === id) renderDrawerLogs();
  try {
    const res = await fetchWithTimeout('/api/unmanaged/stop', {
      method: 'POST',
      body: JSON.stringify({ workspace: wsPath, id }),
    }, 12_000);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    if (state.activeWorkspace === wsPath && state.selectedId === id) {
      state.selectedId = null;
    }
    showToast(t('toastExternalStopped'));
  } catch (err) {
    showToast(t('toastStopFailed', { err: err?.message || t('toastRequestTimeout') }));
  } finally {
    if (state.activeWorkspace !== wsPath) return;
    state.pendingActions.delete(id);
    renderAll({ animate: true });
    if (state.selectedId === id) renderDrawerLogs();
  }
}

async function saveUnmanagedTask(id) {
  const wsPath = state.activeWorkspace;
  if (!wsPath || state.pendingActions.has(id)) return;
  const wasSelected = state.selectedId === id;
  state.pendingActions.set(id, 'save');
  renderList();
  if (wasSelected) renderDrawerLogs();
  try {
    const res = await fetchWithTimeout('/api/unmanaged/save-task', {
      method: 'POST',
      body: JSON.stringify({ workspace: wsPath, id }),
    }, 10_000);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (state.activeWorkspace !== wsPath) return;
    if (data.snapshot && data.snapshot.workspaceFolder === wsPath) {
      state.snapshot = data.snapshot;
    }
    const nextId = data.taskId || (data.task?.label ? `task:${data.task.label}` : null);
    if (nextId && (state.selectedId === id || (wasSelected && state.selectedId === null))) {
      state.selectedId = nextId;
    }
    state.pendingActions.delete(id);
    renderAll({ animate: true });
    autoSyncWorkspaceStatus();
    if (state.selectedId) renderDrawerLogs();
    showToast(t('toastTaskSaved', { label: data.task?.label || t('defaultTaskFallbackName') }));
  } catch (err) {
    showToast(t('toastSaveFailed', { err: err?.message || t('toastRequestTimeout') }));
  } finally {
    if (state.activeWorkspace !== wsPath) return;
    if (state.pendingActions.delete(id)) {
      renderList();
      if (state.selectedId) renderDrawerLogs();
    }
  }
}

async function runAction(action, id) {
  const wsPath = state.activeWorkspace;
  if (!wsPath || state.pendingActions.has(id)) return;
  state.pendingActions.set(id, action);

  if (action === 'start' || action === 'restart') {
    void selectTask(id, {
      fromCompoundId: state.selectedId === id ? state.parentCompoundId : null,
      skipListSync: true,
    });
  }

  const targetItem = state.snapshot?.items?.find((i) => i.id === id);
  if (targetItem) patchTaskCardInPlace(targetItem, { animate: true });
  if (state.selectedId === id) renderDrawerHeader();

  try {
    const res = await fetchWithTimeout(`/api/task/${action}`, {
      method: 'POST',
      body: JSON.stringify({ workspace: wsPath, id }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      showToast(data.error || t('toastActionFailed'));
    }
  } catch (err) {
    showToast(err.message || t('toastRequestFailed'));
  } finally {
    if (state.activeWorkspace !== wsPath) return;
    state.pendingActions.delete(id);
    renderHeader();
    const refreshed = state.snapshot?.items?.find((i) => i.id === id);
    if (refreshed) patchTaskCardInPlace(refreshed, { animate: true });
    if (state.selectedId === id) renderDrawerHeader();
  }
}

async function openUrl(url) {
  try {
    const res = await fetchWithTimeout('/api/open-url', {
      method: 'POST',
      body: JSON.stringify({ url }),
    });
    if (!res.ok) throw new Error(t('errorOpenUrlFailed'));
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

/**
 * 加载工作区配置并建立 SSE 推送；内置请求去重、超时保护、切换隔离与失败恢复态。
 */
async function loadWorkspace(workspacePath, { reload = false } = {}) {
  const seq = ++state.loadSeq;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  if (state.loadAbort) {
    state.loadAbort.abort();
    state.loadAbort = null;
  }
  const prevWorkspace = state.activeWorkspace;
  const switching = workspacePath !== prevWorkspace;
  state.activeWorkspace = workspacePath;
  state.loadError = null;

  if (!workspacePath) {
    state.loadingWorkspace = null;
    state.snapshot = null;
    state.selectedId = null;
    state.parentCompoundId = null;
    state.drawerExpanded = false;
    state.drawerDismissed = false;
    state.pendingActions.clear();
    state.lastRenderedLayoutKey = '';
    state.lastRenderedWorkspace = null;
    state.lastSyncedStatusKey = '';
    if (state.attachedCommentIds.delete(STATUS_COMMENT_ID)) {
      window.sidecar?.ui?.removeArtifactComment?.(STATUS_COMMENT_ID);
    }
    disconnectSse();
    renderAll();
    return;
  }

  if (switching) {
    disconnectSse();
    state.snapshot = null;
    state.selectedId = null;
    state.parentCompoundId = null;
    state.drawerExpanded = false;
    state.drawerDismissed = false;
    state.pendingActions.clear();
    state.lastRenderedLayoutKey = '';
    state.lastRenderedWorkspace = null;
    state.lastSyncedStatusKey = '';
    if (state.attachedCommentIds.delete(STATUS_COMMENT_ID)) {
      window.sidecar?.ui?.removeArtifactComment?.(STATUS_COMMENT_ID);
    }
  }

  state.loadingWorkspace = workspacePath;
  const ctrl = new AbortController();
  state.loadAbort = ctrl;

  try {
    const qs = `path=${encodeURIComponent(workspacePath)}${reload ? '&reload=1' : ''}`;
    const res = await fetchWithTimeout(`/api/workspace?${qs}`, { signal: ctrl.signal });
    if (seq !== state.loadSeq || ctrl.signal.aborted) return;
    if (!res.ok) {
      const err = new Error(res.status === 401 ? t('toastTokenExpired') : `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const nextSnapshot = await res.json();
    if (seq !== state.loadSeq || ctrl.signal.aborted) return;
    state.snapshot = nextSnapshot;
    state.loadError = null;
    if (state.selectedId && !getAllViewItems(state.snapshot).some((i) => i.id === state.selectedId)) {
      state.selectedId = null;
      state.parentCompoundId = null;
      state.drawerExpanded = false;
    }
    if (!state.selectedId && !state.drawerDismissed) {
      const defaultActiveId = pickDefaultActiveTaskId(state.snapshot);
      if (defaultActiveId) {
        state.selectedId = defaultActiveId;
      }
    }
    renderAll();
    autoSyncWorkspaceStatus();
    if (state.selectedId) {
      void selectTask(state.selectedId, { fromCompoundId: state.parentCompoundId });
    }
    void connectSse(workspacePath);
  } catch (err) {
    if (seq !== state.loadSeq || ctrl.signal.aborted) return;
    const msg = err?.name === 'AbortError' ? t('toastConnectTimeout') : (err?.message || t('toastConnectFailed'));
    state.loadError = msg;
    renderAll();
    showToast(t('toastLoadFailed', { err: msg }));
    const isAuthErr = err?.status === 401 || err?.status === 400;
    if (state.snapshot && !isAuthErr && document.visibilityState !== 'hidden' && !state.sseAbort && !state.reconnectTimer) {
      state.reconnectTimer = setTimeout(() => {
        state.reconnectTimer = null;
        if (state.activeWorkspace === workspacePath && document.visibilityState !== 'hidden') {
          void loadWorkspace(workspacePath);
        }
      }, 3000);
    }
  } finally {
    if (state.loadAbort === ctrl) state.loadAbort = null;
    if (seq === state.loadSeq) state.loadingWorkspace = null;
  }
}

function disconnectSse() {
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  if (state.sseAbort) {
    state.sseAbort.abort();
    state.sseAbort = null;
  }
}

async function connectSse(workspacePath) {
  disconnectSse();
  if (document.visibilityState === 'hidden') return;
  state.sseSuperseded = false;
  const ctrl = new AbortController();
  state.sseAbort = ctrl;
  let fatalAuthError = false;
  let reader = null;

  try {
    const res = await apiFetch(`/api/events?workspace=${encodeURIComponent(workspacePath)}`, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
      signal: ctrl.signal,
    });
    if (ctrl.signal.aborted || state.sseAbort !== ctrl) return;
    if (res.status === 401 || res.status === 400) {
      fatalAuthError = true;
      showToast(res.status === 401 ? t('toastTokenExpired') : t('toastSseRejected', { status: res.status }));
      return;
    }
    if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);

    state.sseRetryCount = 0;
    reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (ctrl.signal.aborted || state.sseAbort !== ctrl) {
        reader.cancel().catch(() => {});
        return;
      }
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';

      for (const block of blocks) {
        if (ctrl.signal.aborted || state.sseAbort !== ctrl) {
          reader.cancel().catch(() => {});
          return;
        }
        if (!block.trim() || block.startsWith(':')) continue;
        let eventName = 'message';
        const dataLines = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length === 0) continue;
        try {
          handleSseEvent(eventName, JSON.parse(dataLines.join('\n')));
        } catch {}
      }
    }
  } catch {
    if (ctrl.signal.aborted || state.sseAbort !== ctrl) return;
  } finally {
    if (state.sseAbort === ctrl) {
      state.sseAbort = null;
    }
  }

  if (
    !fatalAuthError &&
    !ctrl.signal.aborted &&
    !state.sseSuperseded &&
    document.visibilityState !== 'hidden' &&
    state.activeWorkspace === workspacePath
  ) {
    const delay = Math.min(15_000, 2000 * (2 ** state.sseRetryCount));
    state.sseRetryCount = Math.min(state.sseRetryCount + 1, 4);
    state.reconnectTimer = setTimeout(() => {
      void connectSse(workspacePath);
    }, delay);
  }
}

function handleSseEvent(eventName, payload) {
  if (eventName === 'superseded') {
    state.sseSuperseded = true;
    disconnectSse();
    return;
  }
  if (eventName === 'workspace-updated') {
    if (payload.workspaceFolder === state.activeWorkspace) {
      const prevSelected = getSelectedItem();
      const prevExternal = Boolean(prevSelected?.run?.external);
      state.snapshot = payload;
      if (state.selectedId && !getAllViewItems(state.snapshot).some((i) => i.id === state.selectedId)) {
        state.selectedId = null;
        state.parentCompoundId = null;
      }
      renderAll({ animate: true });
      autoSyncWorkspaceStatus();
      const nextSelected = getSelectedItem();
      if (
        nextSelected &&
        (nextSelected.unmanaged ||
          prevExternal !== Boolean(nextSelected.run?.external) ||
          (state.logsById.get(nextSelected.id) || []).length === 0)
      ) {
        renderDrawerLogs();
      }
    }
    return;
  }
  if (eventName === 'overview' && state.snapshot) {
    state.snapshot.otherWorkspaces = payload.otherWorkspaces || [];
    renderHeader();
    return;
  }
  if (eventName === 'status' && state.snapshot && payload.workspaceFolder === state.activeWorkspace) {
    const item = state.snapshot.items.find((i) => i.id === payload.id);
    if (item) {
      const prevExternal = Boolean(item.run?.external);
      item.run = payload.run;
      const nextExternal = Boolean(item.run?.external);
      renderHeader();
      patchTaskCardInPlace(item);
      autoSyncWorkspaceStatus();
      if (state.selectedId === payload.id || state.parentCompoundId === payload.id) {
        renderDrawerHeader();
        if (
          state.selectedId === payload.id &&
          (prevExternal !== nextExternal || (state.logsById.get(payload.id) || []).length === 0)
        ) {
          renderDrawerLogs();
        }
      }
    }
    return;
  }
  if (eventName === 'agent-action' && payload.workspaceFolder === state.activeWorkspace) {
    const verb = payload.action === 'restart' ? t('verbRestart') : payload.action === 'stop' ? t('verbStop') : t('verbStart');
    showToast(t('toastAgentAction', { verb, label: payload.label }));
    if ((payload.action === 'start' || payload.action === 'restart') && !state.selectedId) {
      void selectTask(payload.id);
    }
    return;
  }
  if (eventName === 'log' && payload.workspaceFolder === state.activeWorkspace) {
    let logs = state.logsById.get(payload.id);
    if (!logs) {
      logs = [];
      state.logsById.set(payload.id, logs);
    }
    logs.push(payload.entry);
    if (logs.length > 1000) logs.splice(0, logs.length - 1000);
    if (state.selectedId === payload.id) {
      enqueueDrawerLog(payload.entry);
    }
  }
}

// 拖拽调整控制台尺寸（双列模式左右调分栏宽度，上下模式垂直调抽屉高度）
(() => {
  let dragging = false;
  let dragMode = 'stacked';
  let startX = 0;
  let startY = 0;
  let startSidebarWidth = 0;
  let startHeight = 0;
  let latestSidebarWidth = 0;
  let latestDrawerHeight = 0;

  el.drawerResizer.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    dragMode = state.effectiveLayout;
    startX = e.clientX;
    startY = e.clientY;
    startSidebarWidth = el.listScroll.getBoundingClientRect().width;
    startHeight = el.logDrawer.getBoundingClientRect().height;
    latestSidebarWidth = startSidebarWidth;
    latestDrawerHeight = startHeight;
    state.drawerExpanded = false;
    el.logDrawer.classList.remove('expanded');
    el.workspaceBody?.classList.remove('drawer-expanded');
    el.logDrawer.classList.add('dragging');
    el.workspaceBody?.classList.add('resizing');
    el.drawerResizer.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });

  window.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    if (dragMode === 'split') {
      const totalW = el.workspaceBody?.getBoundingClientRect().width || el.app.getBoundingClientRect().width || window.innerWidth;
      const maxSidebarW = Math.max(230, Math.min(480, totalW - 260));
      latestSidebarWidth = Math.round(Math.max(230, Math.min(maxSidebarW, startSidebarWidth + (startX - e.clientX))));
      document.documentElement.style.setProperty('--ar-sidebar-width', `${latestSidebarWidth}px`);
    } else {
      const totalH = el.workspaceBody?.getBoundingClientRect().height || el.app.getBoundingClientRect().height || window.innerHeight;
      latestDrawerHeight = Math.round(Math.max(160, Math.min(totalH * 0.82, startHeight + (startY - e.clientY))));
      document.documentElement.style.setProperty('--ar-drawer-height', `${latestDrawerHeight}px`);
    }
  });

  const stopDrag = () => {
    if (!dragging) return;
    dragging = false;
    el.logDrawer.classList.remove('dragging');
    el.workspaceBody?.classList.remove('resizing');
    if (dragMode === 'split' && latestSidebarWidth >= 230) {
      writeStoredSetting(SIDEBAR_WIDTH_STORAGE_KEY, latestSidebarWidth);
    } else if (dragMode === 'stacked' && latestDrawerHeight >= 160) {
      writeStoredSetting(DRAWER_HEIGHT_STORAGE_KEY, latestDrawerHeight);
    }
  };
  window.addEventListener('pointerup', stopDrag);
  window.addEventListener('pointercancel', stopDrag);

  el.drawerResizer.addEventListener('dblclick', () => {
    state.drawerExpanded = !state.drawerExpanded;
    renderDrawerHeader();
  });
})();

el.filterModeBtn?.addEventListener('click', () => {
  state.filterMode = state.filterMode === 'source' ? 'kind' : 'source';
  state.filterKey = 'all';
  writeStoredSetting(FILTER_MODE_STORAGE_KEY, state.filterMode);
  renderFilterBar();
  el.filterBar.scrollLeft = 0;
  renderList({ animate: true });
  showToast(state.filterMode === 'source' ? t('toastFilterModeSource') : t('toastFilterModeKind'));
});

el.filterBar?.addEventListener('scroll', syncFilterBarOverflow, { passive: true });

el.filterBar?.addEventListener('wheel', (e) => {
  if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && el.filterBar.scrollWidth > el.filterBar.clientWidth) {
    e.preventDefault();
    el.filterBar.scrollLeft += e.deltaY;
  }
}, { passive: false });

el.layoutToggleBtn?.addEventListener('click', () => {
  state.preferredLayout = state.preferredLayout === 'split' ? 'stacked' : 'split';
  writeStoredSetting(LAYOUT_STORAGE_KEY, state.preferredLayout);
  syncLayoutMode();
  if (state.preferredLayout === 'split' && state.effectiveLayout !== 'split') {
    showToast(t('toastLayoutSplitNarrow'));
  } else {
    showToast(state.preferredLayout === 'split' ? t('toastLayoutSplit') : t('toastLayoutStacked'));
  }
});

el.wsSelect.addEventListener('change', () => {
  void loadWorkspace(el.wsSelect.value);
});

el.runningToggleBtn.addEventListener('click', () => {
  state.runningOnly = !state.runningOnly;
  renderHeader();
  renderList();
});

async function triggerReload() {
  el.reloadIcon.classList.add('spinner-ring');
  try {
    if (state.activeWorkspace) {
      await loadWorkspace(state.activeWorkspace, { reload: true });
    } else {
      await fallbackDiscoverWorkspace({ force: true });
    }
    if (!state.loadError && state.activeWorkspace) showToast(t('toastReloaded'));
  } finally {
    setTimeout(() => el.reloadIcon.classList.remove('spinner-ring'), 320);
  }
}

el.reloadBtn.addEventListener('click', () => { void triggerReload(); });
el.retryLoadBtn.addEventListener('click', () => { void triggerReload(); });

function openConfigFile(filePath) {
  closeConfigMenu();
  if (filePath && window.sidecar?.ui?.toggleAuxPane) {
    window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: pathToUri(filePath) });
  }
}

el.configBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const entries = window.sidecar?.ui?.toggleAuxPane ? getConfigEntries(state.snapshot) : [];
  if (entries.length === 1) {
    openConfigFile(entries[0].path);
    return;
  }
  if (entries.length === 0) return;
  if (state.configMenuOpen) {
    closeConfigMenu();
    return;
  }
  closeAiMenu();
  tooltipCtrl.hide({ rememberWarm: false });
  state.configMenuOpen = true;
  el.configPopover.classList.add('open');
  el.configBtn.setAttribute('aria-expanded', 'true');
});

el.stopAllBtn.addEventListener('click', async () => {
  if (!state.activeWorkspace) return;
  try {
    const res = await fetchWithTimeout('/api/workspace/stop-all', {
      method: 'POST',
      body: JSON.stringify({ workspace: state.activeWorkspace }),
    }, 15_000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    showToast(t('toastStoppedAll'));
  } catch (err) {
    showToast(t('toastStopFailed', { err: err?.message || t('toastRequestTimeout') }));
  }
});

el.drawerMemberSelect.addEventListener('change', () => {
  const nextId = el.drawerMemberSelect.value;
  if (nextId) {
    void selectTask(nextId, { fromCompoundId: state.parentCompoundId || state.selectedId });
  }
});

el.stderrOnlyBtn.addEventListener('click', () => {
  state.stderrOnly = !state.stderrOnly;
  renderDrawerHeader();
  renderDrawerLogs();
});

el.jumpBottomBtn.addEventListener('click', () => {
  state.autoFollow = true;
  scrollLogsToBottom();
});

el.logView.addEventListener('scroll', () => {
  if (state.programmaticScroll) return;
  const nearBottom = el.logView.scrollHeight - el.logView.scrollTop - el.logView.clientHeight < 28;
  state.autoFollow = nearBottom;
  const canScroll = el.logView.scrollHeight > el.logView.clientHeight + 8;
  el.jumpBottomBtn.classList.toggle('visible', !nearBottom && canScroll);
});

el.copyLogsBtn.addEventListener('click', async () => {
  const logs = state.selectedId ? (state.logsById.get(state.selectedId) || []) : [];
  const visible = getFilteredLogs(logs);
  if (visible.length === 0) {
    showToast(t('toastNoLogsCopy'));
    return;
  }
  const text = visible.map((l) => stripAnsi(l.text)).join('\n');
  const copied = await copyTextToClipboard(text);
  showToast(copied ? t('toastLogsCopied', { count: visible.length }) : t('toastCopyFailed'));
});

el.clearLogsBtn.addEventListener('click', async () => {
  if (!state.activeWorkspace || !state.selectedId) return;
  const targetId = state.selectedId;
  const item = getSelectedItem();
  state.logsById.set(targetId, []);
  if (item?.run) item.run.logCount = 0;
  state.stderrOnly = false;
  const effectiveStatus = getEffectiveStatus(item);
  // 非运行且非失败任务清空日志后自动收起空日志区
  if (item && !isActive(effectiveStatus) && effectiveStatus !== 'failed' && !item.run?.external) {
    closeLogDrawer({ dismissed: false });
  } else {
    renderDrawerHeader();
    renderDrawerLogs();
  }
  try {
    const res = await fetchWithTimeout('/api/task/clear-logs', {
      method: 'POST',
      body: JSON.stringify({ workspace: state.activeWorkspace, id: targetId }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch {
    showToast(t('toastClearFailed'));
  }
});

el.expandDrawerBtn.addEventListener('click', () => {
  state.drawerExpanded = !state.drawerExpanded;
  renderDrawerHeader();
});

el.closeDrawerBtn.addEventListener('click', () => {
  closeLogDrawer({ dismissed: true });
});

el.aiMenuBtn.addEventListener('mousedown', (e) => { e.preventDefault(); });
el.aiMenuBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (state.aiMenuOpen) {
    closeAiMenu();
    return;
  }
  closeConfigMenu();
  tooltipCtrl.hide({ rememberWarm: false });
  state.savedSelection = String(window.getSelection?.()?.toString() || '').trim();
  const hasSel = Boolean(state.savedSelection);
  el.attachContextLabel.textContent = hasSel ? t('drawerAttachSelection') : t('drawerAttachLogs');
  el.sendToChatLabel.textContent = hasSel ? t('drawerSendSelection') : t('drawerSendLogs');
  const rect = el.aiMenuBtn.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom;
  el.aiPopover.classList.toggle('drop-down', rect.top < 160 && spaceBelow > rect.top);
  state.aiMenuOpen = true;
  el.aiPopover.classList.add('open');
  el.aiMenuBtn.setAttribute('aria-expanded', 'true');
});

document.addEventListener('click', (e) => {
  if (state.configMenuOpen && !el.configMenuWrap.contains(e.target)) {
    closeConfigMenu();
  }
  if (state.aiMenuOpen && !el.aiMenuWrap.contains(e.target)) {
    closeAiMenu();
  }
});

function buildTaskContextPayload(item, maxLines = 50) {
  const selected = state.savedSelection || String(window.getSelection?.()?.toString() || '').trim();
  const logs = (state.logsById.get(item.id) || []).slice(-maxLines);
  const stripped = logs.map((l) => stripAnsi(l.text)).join('\n');
  const snippet = selected || stripped;
  const urls = item.run?.detectedUrls?.length ? `, URL: ${item.run.detectedUrls.join(', ')}` : '';
  const errPart = item.run?.error ? ` (${item.run.error})` : '';
  const logPart = item.run?.logFile ? t('taskSummaryLog', { path: item.run.logFile }) : '';
  const status = getEffectiveStatus(item);
  let prefix;
  if (item.source === 'package') {
    prefix = t('packageSummaryPrefix', { label: item.label, id: item.id, status });
  } else if (item.source === 'idea') {
    prefix = t('ideaSummaryPrefix', { label: item.label, id: item.id, status });
  } else if (item.source === 'tasks' || item.source === 'launch') {
    prefix = t('taskSummaryPrefix', { label: item.label, id: item.id, status });
  } else {
    prefix = t('discoveredSummaryPrefix', { source: item.sourceFile || item.source || 'project', label: item.label, id: item.id, status });
  }
  return {
    snippet,
    usedSelection: Boolean(selected),
    summary: `${prefix}${errPart}${urls}${logPart}`,
  };
}

el.attachContextBtn.addEventListener('click', () => {
  closeAiMenu();
  const item = getSelectedItem();
  if (!item || !window.sidecar?.ui?.addArtifactComment) return;
  const commentId = `agy-run:${item.id}`;
  const { snippet, usedSelection, summary } = buildTaskContextPayload(item, 40);
  const configUri = pathToUri(getPrimaryConfigPath(state.snapshot, state.activeWorkspace));
  const payload = {
    id: commentId,
    uri: configUri,
    pageTitle: t('capsuleHeadlineTitle', { headline: item.label }),
    selection: snippet.slice(0, 4000) || summary,
    comment: `${summary}\n\n\`\`\`text\n${snippet.slice(0, 4000)}\n\`\`\``,
    sidecarViewLink: 'sidecar://agy-run/runner/',
  };
  if (state.attachedCommentIds.has(commentId) && window.sidecar.ui.replaceArtifactComment) {
    window.sidecar.ui.replaceArtifactComment(payload);
    showToast(usedSelection ? t('toastAttachSelectionUpdated') : t('toastAttachUpdated'));
  } else {
    window.sidecar.ui.addArtifactComment(payload);
    state.attachedCommentIds.add(commentId);
    renderDrawerHeader();
    showToast(usedSelection ? t('toastSelectionAttached') : t('toastLogsAttached'));
  }
});

el.detachContextBtn.addEventListener('click', () => {
  closeAiMenu();
  const item = getSelectedItem();
  if (!item || !window.sidecar?.ui?.removeArtifactComment) return;
  const commentId = `agy-run:${item.id}`;
  window.sidecar.ui.removeArtifactComment(commentId);
  state.attachedCommentIds.delete(commentId);
  renderDrawerHeader();
  showToast(t('toastContextDetached'));
});

el.sendToChatBtn.addEventListener('click', async () => {
  closeAiMenu();
  const item = getSelectedItem();
  if (!item || !hasActiveConversationAgent(window.sidecar)) return;
  const { snippet, summary } = buildTaskContextPayload(item, 60);
  const msg = `${t('promptSendToChat', { summary })}\n\n\`\`\`text\n${snippet}\n\`\`\``;
  try {
    await window.sidecar.agent.sendMessage(msg);
    showToast(t('toastSentToChat'));
  } catch (err) {
    showToast(t('toastSendFailed', { err: err.message }));
  }
});

el.forkDebugBtn.addEventListener('click', async () => {
  closeAiMenu();
  const item = getSelectedItem();
  if (!item || !window.sidecar?.agent?.startConversation) return;
  const { snippet, summary } = buildTaskContextPayload(item, 80);
  const msg = `${t('promptForkDebug', { summary })}\n\n\`\`\`text\n${snippet}\n\`\`\``;
  try {
    await window.sidecar.agent.startConversation(msg, t('promptForkTitle', { label: item.label }));
    showToast(t('toastForkCreated'));
  } catch (err) {
    showToast(t('toastForkFailed', { err: err.message }));
  }
});

if (window.sidecar?.ui?.onArtifactCommentRemoved) {
  window.sidecar.ui.onArtifactCommentRemoved((removedId) => {
    if (state.attachedCommentIds.delete(removedId)) {
      renderHeader();
      renderDrawerHeader();
    }
  });
}

el.genConfigBtn.addEventListener('click', async () => {
  if (!hasActiveConversationAgent(window.sidecar)) return;
  try {
    await window.sidecar.agent.sendMessage(t('promptGenerateTasks'));
    showToast(t('toastGenConfigRequested'));
  } catch (err) {
    showToast(t('toastSendFailed', { err: err.message }));
  }
});

document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;

  if (e.key === 'Escape') {
    if (state.configMenuOpen) {
      closeConfigMenu();
      e.preventDefault();
      return;
    }
    if (state.aiMenuOpen) {
      closeAiMenu();
      e.preventDefault();
      return;
    }
    if (state.selectedId) {
      closeLogDrawer({ dismissed: true });
      e.preventDefault();
    }
    return;
  }

  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const list = getVisualFilteredItems();
    if (list.length === 0) return;
    e.preventDefault();
    const idx = list.findIndex((i) => i.id === state.selectedId);
    const nextIdx = e.key === 'ArrowDown'
      ? (idx < 0 ? 0 : Math.min(list.length - 1, idx + 1))
      : (idx <= 0 ? 0 : idx - 1);
    const nextItem = list[nextIdx];
    if (nextItem) {
      void selectTask(nextItem.id);
      const card = el.sectionsContainer.querySelector(`.task-card[data-id="${CSS.escape(nextItem.id)}"]`);
      card?.scrollIntoView({ block: 'nearest' });
    }
  }
});

setInterval(() => {
  if (!state.snapshot) return;
  const allItems = getAllViewItems(state.snapshot);
  const durationNodes = el.sectionsContainer.querySelectorAll('[data-duration-id]');
  for (const node of durationNodes) {
    const item = allItems.find((i) => i.id === node.dataset.durationId);
    if (item?.run?.startedAt && isActive(getEffectiveStatus(item))) {
      node.textContent = formatSignalDuration(item, t);
    }
  }
  const selected = getSelectedItem();
  if (selected && isActive(getEffectiveStatus(selected))) {
    updateDrawerMeta(selected);
  }
}, 1000);

const releaseConnections = () => {
  disconnectSse();
  if (state.loadAbort) {
    state.loadAbort.abort();
    state.loadAbort = null;
    state.loadingWorkspace = null;
  }
};
window.addEventListener('pagehide', releaseConnections);
window.addEventListener('beforeunload', releaseConnections);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    disconnectSse();
    return;
  }
  syncThemeMode();
  if (state.activeWorkspace) {
    if (state.loadingWorkspace !== state.activeWorkspace) {
      void loadWorkspace(state.activeWorkspace);
    }
  } else if (state.bootSettled && !state.hasReceivedWorkspace) {
    void fallbackDiscoverWorkspace();
  }
});

window.addEventListener('focus', () => {
  if (
    state.activeWorkspace &&
    document.visibilityState !== 'hidden' &&
    !state.sseAbort &&
    !state.reconnectTimer &&
    state.loadingWorkspace !== state.activeWorkspace
  ) {
    void loadWorkspace(state.activeWorkspace);
  }
});

async function fallbackDiscoverWorkspace({ force = false } = {}) {
  const queryWs = new URLSearchParams(getBootstrapSearch()).get('workspace');
  if (queryWs) {
    await loadWorkspace(queryWs);
    return;
  }
  try {
    const res = await fetchWithTimeout('/api/overview', {}, 3500);
    if (!res.ok) {
      throw new Error(res.status === 401 ? t('toastTokenExpired') : `HTTP ${res.status}`);
    }
    const data = await res.json();
    if (state.activeWorkspace) return;
    const list = Array.isArray(data?.workspaces) ? data.workspaces : [];
    if (list.length > 0 && (force || !state.hasReceivedWorkspace)) {
      const preferred = list.find((w) => w.activeCount > 0) || list[list.length - 1];
      if (preferred?.workspaceFolder) {
        state.workspaceUris = list.map((w) => pathToUri(w.workspaceFolder));
        await loadWorkspace(preferred.workspaceFolder);
        return;
      }
    }
    if (!state.activeWorkspace && (force || !state.hasReceivedWorkspace)) {
      state.loadError = null;
      void loadWorkspace(null);
    }
  } catch (err) {
    if (!state.activeWorkspace && (force || !state.hasReceivedWorkspace)) {
      state.loadError = err?.name === 'AbortError' ? t('toastConnectTimeout') : (err?.message || t('toastConnectFailed'));
      renderAll();
    }
  }
}

function applyWorkspaceUris(uris) {
  state.hasReceivedWorkspace = true;
  state.bootSettled = true;
  clearTimeout(state.bootTimer);
  const clean = Array.isArray(uris) ? uris.filter(Boolean) : [];
  state.workspaceUris = clean;
  const paths = clean.map(uriToPath).filter(Boolean);
  if (paths.length === 0) {
    const queryWs = new URLSearchParams(getBootstrapSearch()).get('workspace');
    if (queryWs) {
      if (state.activeWorkspace !== queryWs || (!state.snapshot && state.loadingWorkspace !== queryWs)) {
        void loadWorkspace(queryWs);
      }
      return;
    }
    void loadWorkspace(null);
    return;
  }
  const next = paths.includes(state.activeWorkspace) ? state.activeWorkspace : paths[0];
  const alreadyLoadingSame = state.loadingWorkspace === next;
  if (next !== state.activeWorkspace || (!state.snapshot && !alreadyLoadingSame)) {
    void loadWorkspace(next);
  } else {
    renderHeader();
  }
}

async function bootstrap() {
  applyStaticLocalization();
  syncThemeMode();
  const savedSidebarW = Number(readStoredSetting(SIDEBAR_WIDTH_STORAGE_KEY));
  if (Number.isFinite(savedSidebarW) && savedSidebarW >= 230 && savedSidebarW <= 480) {
    document.documentElement.style.setProperty('--ar-sidebar-width', `${Math.round(savedSidebarW)}px`);
  }
  const savedDrawerH = Number(readStoredSetting(DRAWER_HEIGHT_STORAGE_KEY));
  if (Number.isFinite(savedDrawerH) && savedDrawerH >= 160 && savedDrawerH <= 900) {
    document.documentElement.style.setProperty('--ar-drawer-height', `${Math.round(savedDrawerH)}px`);
  }
  syncLayoutMode();
  syncFilterModeButton();
  if (typeof ResizeObserver === 'function' && el.app) {
    new ResizeObserver(() => {
      syncLayoutMode();
      syncFilterBarOverflow();
    }).observe(el.app);
  } else {
    window.addEventListener('resize', () => {
      syncLayoutMode();
      syncFilterBarOverflow();
    });
  }
  if (window.sidecar && typeof window.sidecar.onWorkspaceChange === 'function') {
    window.sidecar.onWorkspaceChange(applyWorkspaceUris);
    state.bootTimer = setTimeout(() => {
      state.bootSettled = true;
      if (!state.hasReceivedWorkspace && !state.activeWorkspace) {
        void fallbackDiscoverWorkspace();
      }
    }, WORKSPACE_BOOT_TIMEOUT_MS);
    try {
      const initial = await window.sidecar.getWorkspaceUris();
      applyWorkspaceUris(initial);
    } catch {
      state.bootSettled = true;
      clearTimeout(state.bootTimer);
      void fallbackDiscoverWorkspace();
    }
  } else {
    state.bootSettled = true;
    const queryWs = new URLSearchParams(getBootstrapSearch()).get('workspace');
    applyWorkspaceUris(queryWs ? [queryWs] : []);
  }
}

void bootstrap();
})();
