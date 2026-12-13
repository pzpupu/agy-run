(() => {
/**
 * 面板纯逻辑视图模型（无 DOM 依赖，可直接在 Node 环境下执行单元测试）。
 * 职责：负责活跃任务置顶分组排序、状态聚合、标签页标题、运行态胶囊组装及命令路径折叠。
 */

const ANSI_STRIP_REGEX = /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const STATUS_COMMENT_ID = 'agy-run:workspace-status';
const SPLIT_MIN_WIDTH = 540;

const GROUP_KINDS = [
  { kind: 'compound', titleKey: 'groupCompound' },
  { kind: 'service', titleKey: 'groupService' },
  { kind: 'task', titleKey: 'groupTask' },
  { kind: 'unmanaged', titleKey: 'groupUnmanaged' },
];

const KIND_ORDER = new Map(GROUP_KINDS.map((g, idx) => [g.kind, idx]));

/**
 * 剥离文本中的 ANSI 控制序列。
 */
function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_STRIP_REGEX, '');
}

/**
 * 将 file:// URI 转换为本地文件路径（兼容 Windows 盘符）。
 */
function uriToPath(uri) {
  if (!uri) return '';
  if (!uri.startsWith('file://')) return uri;
  try {
    let p = decodeURIComponent(new URL(uri).pathname);
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return p;
  } catch {
    return uri;
  }
}

/**
 * 将本地路径转换为标准 file:// URI。
 */
function pathToUri(p) {
  if (!p) return '';
  if (p.startsWith('file://')) return p;
  const normalized = p.replace(/\\/g, '/');
  const prefix = normalized.startsWith('/') ? 'file://' : 'file:///';
  return prefix + normalized.split('/').map(encodeURIComponent).join('/');
}

/**
 * 判断运行态是否处于活跃状态。
 */
function isActive(status) {
  return status === 'starting' || status === 'ready' || status === 'running' || status === 'stopping';
}

/**
 * 提取任务有效状态（open-url 类配置优先反映其后台 preLaunchTask 状态）。
 */
function getEffectiveStatus(item) {
  if (!item) return 'idle';
  return item.run?.linkedTask ? item.run.linkedTask.status : (item.run?.status || 'idle');
}

/**
 * 格式化运行时长。
 */
function formatDuration(startedAt, endedAt, now = Date.now()) {
  if (!startedAt) return '';
  const ms = Math.max(0, (endedAt || now) - startedAt);
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m${sec % 60 > 0 && min < 10 ? `${sec % 60}s` : ''}`;
  return `${Math.floor(min / 60)}h${min % 60}m`;
}

/**
 * 自动折叠命令行开头的冗长绝对可执行路径（如 /Users/.../bin/node -> node），
 * 保留项目内相对脚本路径（如 ./scripts/dev.sh），提升卡片副标题可读性。
 */
function compactCommandPreview(cmd, relativeCwd, activeWorkspace = '') {
  const raw = String(cmd || '').trim();
  let shortened = raw
    .replace(/^"((?:\/|[A-Za-z]:\\)[^"]+[\\/])([^\\/"]+)"(?=\s|$)/, '$2')
    .replace(/^'((?:\/|[A-Za-z]:\\)[^']+[\\/])([^\\/']+)'(?=\s|$)/, '$2')
    .replace(/^((?:\/|[A-Za-z]:\\)[^\s'"]+[\\/])([^\\/\s'"]+)(?=\s|$)/, '$2');
  if (activeWorkspace) {
    const wsPrefix = activeWorkspace.endsWith('/') || activeWorkspace.endsWith('\\')
      ? activeWorkspace
      : `${activeWorkspace}/`;
    if (shortened.includes(wsPrefix)) {
      shortened = shortened.split(wsPrefix).join('');
    }
  }
  if (relativeCwd && relativeCwd !== '.' && shortened) {
    return `${relativeCwd} · ${shortened}`;
  }
  return shortened || (relativeCwd && relativeCwd !== '.' ? relativeCwd : '');
}

/**
 * 判断 Sidecar 宿主对象是否已绑定有效对话且支持向当前对话发消息。
 */
function hasActiveConversationAgent(sidecarObj) {
  return Boolean(
    typeof sidecarObj?.conversationId === 'string' &&
    sidecarObj.conversationId.trim() &&
    sidecarObj?.agent?.sendMessage
  );
}

/**
 * 将工作区中未配置的其他活跃进程适配为统一任务卡片结构。
 */
function getUnmanagedViewItems(snapshot) {
  const list = snapshot?.unmanaged || [];
  return list.map((ext) => ({
    id: ext.id,
    label: ext.label,
    kind: 'unmanaged',
    detail: '',
    commandPreview: ext.compactCommand || ext.command,
    relativeCwd: ext.relativeCwd || '.',
    runnable: true,
    unmanaged: true,
    run: {
      id: ext.id,
      status: ext.status || 'running',
      pid: ext.pid,
      startedAt: ext.startedAt,
      endedAt: null,
      exitCode: null,
      error: null,
      external: true,
      externalCommand: ext.command,
      detectedUrls: ext.detectedUrls || [],
      logCount: 0,
      logFile: null,
    },
  }));
}

/**
 * 合并已配置任务与未配置活跃进程视图项。
 */
function getAllViewItems(snapshot) {
  return [...(snapshot?.items || []), ...getUnmanagedViewItems(snapshot)];
}

/**
 * 汇总当前工作区活跃任务计数：
 * - configuredActive: 已配置任务中的活跃数（驱动顶栏「全部停止」按钮，避免误停其他进程）；
 * - unmanagedActive: 未配置的其他活跃进程数；
 * - totalActive: 总活跃数（驱动顶栏计数与标签页标题）。
 */
function computeStatusSummary(snapshot) {
  const summary = { configuredActive: 0, unmanagedActive: 0, totalActive: 0 };
  if (!snapshot) return summary;
  for (const item of snapshot.items || []) {
    if (item.kind === 'compound') continue;
    if (isActive(getEffectiveStatus(item))) {
      summary.configuredActive += 1;
    }
  }
  summary.unmanagedActive = (snapshot.unmanaged || []).length;
  summary.totalActive = summary.configuredActive + summary.unmanagedActive;
  return summary;
}

/**
 * 生成侧边栏标签页胶囊标题：
 * - 有活跃任务时统一显示 `agy-run(n)`（英文）或 `快捷命令(n)`（中文）；
 * - 全部空闲时英文返回 null 沿用 sidecar.json 默认值，中文返回 `快捷命令` 保持一致。
 */
function formatTabTitle(summary, locale, t) {
  if (summary.totalActive > 0) {
    return t('tabTitleActive', { count: summary.totalActive });
  }
  return locale === 'zh-CN' ? t('appTitle') : null;
}

/**
 * 判断任务当前是否应优先置顶：
 * - 已处于 starting / running / ready / stopping 的活跃态；
 * - 前端刚触发 start / restart 尚未落定（避免重启经历 stopped 瞬间闪回下方再跳回）；
 * - 所属父组合栈正在 restart 时，其成员在切换瞬间同样保持置顶。
 */
function isPrioritizedActive(item, snapshot, pendingActions) {
  if (!item) return false;
  if (isActive(getEffectiveStatus(item))) return true;
  const pending = pendingActions?.get(item.id);
  if (pending === 'start' || pending === 'restart') return true;
  const items = snapshot?.items || [];
  for (const candidate of items) {
    if (candidate.kind === 'compound' && pendingActions?.get(candidate.id) === 'restart') {
      const members = candidate.run?.members;
      if (Array.isArray(members) && members.some((m) => m.id === item.id)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 按当前筛选条件生成展示分组，并将已启动项优先置顶。
 */
function getFilteredGroups({ snapshot, filterKind = 'all', runningOnly = false, pendingActions, t }) {
  const allItems = getAllViewItems(snapshot);
  const filtered = allItems.filter((item) => {
    if (runningOnly && !isPrioritizedActive(item, snapshot, pendingActions)) return false;
    if (filterKind !== 'all' && item.kind !== filterKind) return false;
    return true;
  });
  if (filtered.length === 0) return [];

  if (filterKind !== 'all') {
    const def = GROUP_KINDS.find((g) => g.kind === filterKind);
    if (!def) return [];
    const activeItems = [];
    const inactiveItems = [];
    for (const item of filtered) {
      if (isPrioritizedActive(item, snapshot, pendingActions)) activeItems.push(item);
      else inactiveItems.push(item);
    }
    return [{ kind: def.kind, key: def.kind, title: t(def.titleKey), items: [...activeItems, ...inactiveItems] }];
  }

  const activeItems = [];
  const inactiveByKind = new Map(GROUP_KINDS.map((g) => [g.kind, []]));
  for (const item of filtered) {
    if (isPrioritizedActive(item, snapshot, pendingActions)) {
      activeItems.push(item);
    } else {
      inactiveByKind.get(item.kind)?.push(item);
    }
  }
  activeItems.sort((a, b) => (KIND_ORDER.get(a.kind) ?? 99) - (KIND_ORDER.get(b.kind) ?? 99));

  const groups = [];
  if (activeItems.length > 0) {
    groups.push({ key: 'active', kind: 'active', title: t('groupActive'), activeGroup: true, items: activeItems });
  }
  if (!runningOnly) {
    for (const def of GROUP_KINDS) {
      const list = inactiveByKind.get(def.kind);
      if (list && list.length > 0) {
        groups.push({ kind: def.kind, key: def.kind, title: t(def.titleKey), items: list });
      }
    }
  }
  return groups;
}

/**
 * 计算当前列表布局指纹，用于判断是否需要触发布局重排与 FLIP 动画。
 */
function computeGroupsLayoutKey(groups) {
  return groups.map((g) => `${g.key}:${g.items.map((i) => i.id).join(',')}`).join('|');
}

function formatCompactServiceTag(label, urls) {
  const shortName = String(label || '').trim().slice(0, 18);
  const portMatch = Array.isArray(urls) && urls[0] ? /:(\d+)(?:\/|$)/.exec(urls[0]) : null;
  if (portMatch && !shortName.includes(`:${portMatch[1]}`)) {
    return `${shortName}:${portMatch[1]}`;
  }
  return shortName;
}

/**
 * 汇总当前工作区可供一键打开的配置文件列表（按优先级去重：.vscode > IDEA > 自动发现项目清单）。
 *
 * @param {object | null | undefined} snapshot 工作区快照
 * @returns {Array<{file: string, label: string, path: string, kind: string}>}
 */
function getConfigEntries(snapshot) {
  const files = snapshot?.files;
  if (!files) return [];
  const entries = [];
  const seen = new Set();
  const pushEntry = (file, label, path, kind) => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    entries.push({ file, label, path, kind });
  };

  if (files.tasksJson) pushEntry('.vscode/tasks.json', 'tasks.json', files.tasksJson, 'tasks');
  if (files.launchJson) pushEntry('.vscode/launch.json', 'launch.json', files.launchJson, 'launch');
  if (Array.isArray(files.ideaConfigs)) {
    for (const cfg of files.ideaConfigs) {
      if (cfg?.path && cfg?.file) pushEntry(cfg.file, cfg.file, cfg.path, 'idea');
    }
  }
  if (Array.isArray(files.discovered)) {
    for (const d of files.discovered) {
      if (d?.path && d?.file) pushEntry(d.file, d.file, d.path, d.source || 'manifest');
    }
  }
  if (files.packageJson) {
    pushEntry('package.json', 'package.json', files.packageJson, 'package');
  }
  return entries;
}

/**
 * 提取工作区主配置文件路径（用于状态胶囊与日志引用 URI 锚点）。
 *
 * @param {object | null | undefined} snapshot 工作区快照
 * @param {string} [activeWorkspace=''] 当前工作区根路径兜底
 * @returns {string}
 */
function getPrimaryConfigPath(snapshot, activeWorkspace = '') {
  const entries = getConfigEntries(snapshot);
  return entries[0]?.path || activeWorkspace || '';
}

/**
 * 构造当前工作区运行态摘要胶囊（涵盖已配置任务与其他活跃进程）。
 */
function buildWorkspaceStatusCapsule(snapshot, activeWorkspace, t) {
  if (!snapshot) return null;
  const activeLines = [];
  const failedLines = [];
  const activeTags = [];
  const failedTags = [];

  for (const item of snapshot.items || []) {
    if (item.kind === 'compound') continue;
    const st = getEffectiveStatus(item);
    const urls = item.run?.detectedUrls?.length ? ` (${item.run.detectedUrls.join(', ')})` : '';
    const logHint = item.run?.logFile ? ` [${t('capsuleLogTag', { path: item.run.logFile })}]` : '';
    if (isActive(st)) {
      const stateLabel = item.run?.external
        ? `${t('capsuleExternalLabel')}${item.run?.pid ? `, PID ${item.run.pid}` : ''}`
        : st;
      activeLines.push(`- ${item.label}: ${stateLabel}${urls}${logHint}`);
      activeTags.push(formatCompactServiceTag(item.label, item.run?.detectedUrls));
    } else if (st === 'failed') {
      const err = item.run?.error ? ` (${item.run.error})` : '';
      failedLines.push(`- ${item.label}: failed${err}${logHint}`);
      failedTags.push(t('capsuleFailedTag', { label: String(item.label).slice(0, 16) }));
    }
  }

  for (const ext of snapshot.unmanaged || []) {
    const urls = ext.detectedUrls?.length ? ` (${ext.detectedUrls.join(', ')})` : '';
    activeLines.push(`- ${ext.label}: ${t('capsuleUnmanagedLabel')}, PID ${ext.pid}${urls}`);
    activeTags.push(formatCompactServiceTag(ext.label, ext.detectedUrls));
  }

  if (activeLines.length === 0 && failedLines.length === 0) {
    return { key: '', payload: null };
  }

  const sections = [t('capsuleWorkspaceHeader', { name: snapshot.workspaceName })];
  if (activeLines.length > 0) sections.push(`${t('capsuleRunningHeader')}\n${activeLines.join('\n')}`);
  if (failedLines.length > 0) sections.push(`${t('capsuleFailedHeader')}\n${failedLines.join('\n')}`);
  const text = sections.join('\n\n');
  const configUri = pathToUri(getPrimaryConfigPath(snapshot, activeWorkspace));

  const headlineParts = [];
  if (failedTags.length > 0) {
    headlineParts.push(failedTags[0] + (failedTags.length > 1 ? ` +${failedTags.length - 1}` : ''));
  }
  if (activeTags.length > 0) {
    const showMax = failedTags.length > 0 ? 1 : 2;
    const visible = activeTags.slice(0, showMax).join(', ');
    const extra = activeTags.length > showMax ? ` +${activeTags.length - showMax}` : '';
    headlineParts.push(`${visible}${extra}`);
  }

  return {
    key: `${snapshot.workspaceFolder}\n${text}`,
    payload: {
      id: STATUS_COMMENT_ID,
      uri: configUri,
      pageTitle: t('capsuleHeadlineTitle', { headline: headlineParts.join(' · ') }),
      selection: text.slice(0, 4000),
      comment: `${text}\n\n${t('capsuleReadFileHint')}`,
      sidecarViewLink: 'sidecar://agy-run/runner/',
    },
  };
}

function formatSignalDuration(item, t, now = Date.now()) {
  const dur = formatDuration(item.run?.startedAt, null, now);
  if (item.run?.external) {
    return dur ? t('statusExternalDur', { dur }) : t('statusExternal');
  }
  return dur;
}

function buildTaskSignal(item, effectiveStatus, t, now = Date.now()) {
  const run = item.run || {};
  if (effectiveStatus === 'starting') return { text: t('statusStarting'), cls: 'warn' };
  if (effectiveStatus === 'stopping') return { text: t('statusStopping'), cls: 'warn' };
  if (effectiveStatus === 'failed') {
    const code = run.exitCode !== null && run.exitCode !== undefined ? `exit ${run.exitCode}` : t('statusFailed');
    return { text: code, cls: 'err' };
  }
  if ((effectiveStatus === 'ready' || effectiveStatus === 'running') && (run.startedAt || run.external)) {
    return { text: formatSignalDuration(item, t, now), cls: 'ok', liveDuration: Boolean(run.startedAt) };
  }
  if (effectiveStatus === 'succeeded' && run.startedAt && run.endedAt) {
    return { text: formatDuration(run.startedAt, run.endedAt, now), cls: '' };
  }
  return null;
}

/**
 * 规范化布局模式配置（默认采用与 Antigravity 一致的双列布局 split）。
 *
 * @param {string | null | undefined} mode
 * @returns {'split' | 'stacked'}
 */
function normalizeLayoutMode(mode) {
  return mode === 'stacked' ? 'stacked' : 'split';
}

/**
 * 结合用户偏好与当前视口宽度计算实际生效的布局模式；
 * 面板宽度不足 SPLIT_MIN_WIDTH 时自动回退为上下布局，避免双栏过度挤压。
 *
 * @param {'split' | 'stacked'} preferredMode
 * @param {number} viewportWidth
 * @param {number} [minSplitWidth=SPLIT_MIN_WIDTH]
 * @returns {'split' | 'stacked'}
 */
function resolveEffectiveLayout(preferredMode, viewportWidth, minSplitWidth = SPLIT_MIN_WIDTH) {
  if (normalizeLayoutMode(preferredMode) !== 'split') return 'stacked';
  return Number(viewportWidth) >= minSplitWidth ? 'split' : 'stacked';
}

/**
 * 在首次加载工作区且用户未手动关闭日志区时，挑选当前正在运行的默认展示任务。
 * 无运行中任务时返回 null，保持日志区隐藏。
 *
 * @param {object | null | undefined} snapshot
 * @returns {string | null}
 */
function pickDefaultActiveTaskId(snapshot) {
  if (!snapshot) return null;
  const items = snapshot.items || [];
  // 优先展示由 Sidecar 托管的活跃任务（有实时标准输出流），其次回退到活跃组合栈
  const managedActive = items.find(
    (item) => item.kind !== 'compound' && !item.run?.external && isActive(getEffectiveStatus(item))
  );
  if (managedActive) return managedActive.id;
  const compoundActive = items.find(
    (item) => item.kind === 'compound' && isActive(getEffectiveStatus(item))
  );
  if (compoundActive) return compoundActive.id;
  return null;
}

globalThis.__agyRunViewModel = {
  ANSI_STRIP_REGEX,
  STATUS_COMMENT_ID,
  SPLIT_MIN_WIDTH,
  GROUP_KINDS,
  KIND_ORDER,
  stripAnsi,
  uriToPath,
  pathToUri,
  isActive,
  getEffectiveStatus,
  formatDuration,
  compactCommandPreview,
  hasActiveConversationAgent,
  getUnmanagedViewItems,
  getAllViewItems,
  getConfigEntries,
  getPrimaryConfigPath,
  computeStatusSummary,
  formatTabTitle,
  isPrioritizedActive,
  getFilteredGroups,
  computeGroupsLayoutKey,
  formatCompactServiceTag,
  buildWorkspaceStatusCapsule,
  formatSignalDuration,
  buildTaskSignal,
  normalizeLayoutMode,
  resolveEffectiveLayout,
  pickDefaultActiveTaskId,
};
})();
