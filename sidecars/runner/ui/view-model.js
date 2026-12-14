(() => {
/**
 * 面板纯逻辑视图模型（无 DOM 依赖，可直接在 Node 环境下执行单元测试）。
 * 职责：负责任务类型/配置种类双分类菜单与置顶分组排序、状态聚合、标签页标题、运行态胶囊组装及命令路径折叠。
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

const SOURCE_GROUPS = [
  { source: 'tasks', label: 'tasks.json', groupTitle: 'tasks.json' },
  { source: 'launch', label: 'launch.json', groupTitle: 'launch.json' },
  { source: 'idea', label: 'JetBrains', groupTitle: 'JetBrains' },
  { source: 'package', label: 'package.json', groupTitle: 'package.json' },
  { source: 'makefile', label: 'Makefile', groupTitle: 'Makefile' },
  { source: 'justfile', label: 'justfile', groupTitle: 'justfile' },
  { source: 'taskfile', label: 'Taskfile', groupTitle: 'Taskfile' },
  { source: 'pyproject', label: 'pyproject.toml', groupTitle: 'pyproject.toml' },
  { source: 'cargo', label: 'Cargo.toml', groupTitle: 'Cargo.toml' },
  { source: 'go', label: 'go.mod', groupTitle: 'go.mod' },
  { source: 'maven', label: 'pom.xml', groupTitle: 'pom.xml' },
  { source: 'gradle', label: 'Gradle', groupTitle: 'Gradle' },
  { source: 'deno', label: 'deno.json', groupTitle: 'deno.json' },
  { source: 'composer', label: 'composer.json', groupTitle: 'composer.json' },
  { source: 'pubspec', label: 'pubspec.yaml', groupTitle: 'pubspec.yaml' },
  { source: 'compose', label: 'Compose', groupTitle: 'Docker Compose' },
  { source: 'unmanaged', labelKey: 'filterUnmanaged', titleKey: 'groupUnmanaged' },
];

const SOURCE_BY_KEY = new Map(SOURCE_GROUPS.map((g) => [g.source, g]));
const SOURCE_ORDER = new Map(
  SOURCE_GROUPS.map((g, idx) => [g.source, g.source === 'unmanaged' ? Number.MAX_SAFE_INTEGER : idx])
);

const SOURCE_CATEGORY_GROUPS = [
  { category: 'vscode', label: 'VS Code', subSources: ['tasks', 'launch'] },
  { category: 'idea', label: 'JetBrains' },
  { category: 'package', label: 'package.json' },
  { category: 'makefile', label: 'Makefile' },
  { category: 'justfile', label: 'justfile' },
  { category: 'taskfile', label: 'Taskfile' },
  { category: 'pyproject', label: 'pyproject.toml' },
  { category: 'cargo', label: 'Cargo.toml' },
  { category: 'go', label: 'go.mod' },
  { category: 'maven', label: 'pom.xml' },
  { category: 'gradle', label: 'Gradle' },
  { category: 'deno', label: 'deno.json' },
  { category: 'composer', label: 'composer.json' },
  { category: 'pubspec', label: 'pubspec.yaml' },
  { category: 'compose', label: 'Compose' },
  { category: 'unmanaged', labelKey: 'filterUnmanaged' },
];

const SOURCE_CATEGORY_BY_KEY = new Map(SOURCE_CATEGORY_GROUPS.map((g) => [g.category, g]));
const SOURCE_CATEGORY_ORDER = new Map(
  SOURCE_CATEGORY_GROUPS.map((g, idx) => [g.category, g.category === 'unmanaged' ? Number.MAX_SAFE_INTEGER : idx])
);
const SUB_SOURCE_TO_CATEGORY = new Map();
for (const def of SOURCE_CATEGORY_GROUPS) {
  if (Array.isArray(def.subSources)) {
    for (const sub of def.subSources) {
      SUB_SOURCE_TO_CATEGORY.set(sub, def.category);
    }
  }
}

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
    source: 'unmanaged',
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
 * 规范化顶部菜单与列表分类模式（默认保持按任务类型分类 `kind`，支持切换为按配置种类 `source`）。
 *
 * @param {string | null | undefined} mode
 * @returns {'kind' | 'source'}
 */
function normalizeFilterMode(mode) {
  return mode === 'source' ? 'source' : 'kind';
}

/**
 * 归一化任务条目的配置种类标识（供按配置种类筛选与分组统一使用）。
 *
 * @param {object | null | undefined} item 视图任务项
 * @returns {string}
 */
function getItemSourceKey(item) {
  if (!item) return 'other';
  if (item.unmanaged || item.kind === 'unmanaged') return 'unmanaged';
  if (typeof item.source === 'string' && item.source.trim()) return item.source.trim();
  const id = String(item.id || '');
  if (id.startsWith('launch:') || id.startsWith('compound:')) return 'launch';
  if (id.startsWith('idea:') || id.startsWith('idea-compound:')) return 'idea';
  if (id.startsWith('task:')) return 'tasks';
  return 'other';
}

/**
 * 将具体配置来源映射到顶栏一级配置家族键（如 `tasks` / `launch` 统一归入 `vscode`）。
 *
 * @param {string} sourceKey 具体配置来源键
 * @returns {string}
 */
function getSourceCategoryKey(sourceKey) {
  return SUB_SOURCE_TO_CATEGORY.get(sourceKey) || sourceKey;
}

/**
 * 提取任务条目所属的顶栏一级配置家族键。
 *
 * @param {object | null | undefined} item 视图任务项
 * @returns {string}
 */
function getItemSourceCategoryKey(item) {
  return getSourceCategoryKey(getItemSourceKey(item));
}

/**
 * 解析顶栏一级配置家族的展示标签与未纳管标记。
 *
 * @param {string} categoryKey 一级配置家族键
 * @param {object[]} [sampleItems] 样本任务项
 * @param {(key: string, vars?: Record<string, string | number>) => string} t 翻译函数
 * @returns {{ category: string, label: string, isUnmanaged: boolean, hasSubSources: boolean }}
 */
function getSourceCategoryMeta(categoryKey, sampleItems, t) {
  const def = SOURCE_CATEGORY_BY_KEY.get(categoryKey);
  if (def) {
    return {
      category: categoryKey,
      label: def.labelKey ? t(def.labelKey) : def.label,
      isUnmanaged: categoryKey === 'unmanaged',
      hasSubSources: Array.isArray(def.subSources) && def.subSources.length > 0,
    };
  }
  const fallback = getSourceMeta(categoryKey, sampleItems, t);
  return {
    category: categoryKey,
    label: fallback.label,
    isUnmanaged: fallback.isUnmanaged,
    hasSubSources: false,
  };
}

/**
 * 解析指定配置种类的胶囊标签、分组标题与未纳管标记。
 *
 * @param {string} sourceKey 配置种类键
 * @param {object[]} [sampleItems] 属于该配置种类的样本任务项（未知来源时回退到 sourceFile）
 * @param {(key: string, vars?: Record<string, string | number>) => string} t 翻译函数
 * @returns {{ source: string, label: string, groupTitle: string, isUnmanaged: boolean }}
 */
function getSourceMeta(sourceKey, sampleItems, t) {
  const def = SOURCE_BY_KEY.get(sourceKey);
  if (def) {
    return {
      source: sourceKey,
      label: def.labelKey ? t(def.labelKey) : def.label,
      groupTitle: def.titleKey ? t(def.titleKey) : def.groupTitle,
      isUnmanaged: sourceKey === 'unmanaged',
    };
  }
  const fallbackLabel = sampleItems?.find((i) => typeof i?.sourceFile === 'string' && i.sourceFile.trim())?.sourceFile?.trim()
    || (sourceKey === 'other' ? t('filterUnmanaged') : sourceKey);
  const fallbackTitle = sourceKey === 'other' ? t('groupUnmanaged') : fallbackLabel;
  return {
    source: sourceKey,
    label: fallbackLabel,
    groupTitle: fallbackTitle,
    isUnmanaged: sourceKey === 'other',
  };
}

/**
 * 按预设配置优先级对配置种类键排序（未知来源保持发现顺序，外部未纳管进程始终置末）。
 *
 * @param {string[]} keys
 * @param {Map<string, number>} [encounterOrder]
 * @returns {string[]}
 */
function sortSourceKeys(keys, encounterOrder = null) {
  const orderMap = encounterOrder || new Map(keys.map((k, idx) => [k, idx]));
  return [...keys].sort((a, b) => {
    const oa = SOURCE_ORDER.has(a) ? SOURCE_ORDER.get(a) : 1000 + (orderMap.get(a) ?? 0);
    const ob = SOURCE_ORDER.has(b) ? SOURCE_ORDER.get(b) : 1000 + (orderMap.get(b) ?? 0);
    return oa - ob;
  });
}

function sortSourceCategoryKeys(keys, encounterOrder = null) {
  const orderMap = encounterOrder || new Map(keys.map((k, idx) => [k, idx]));
  return [...keys].sort((a, b) => {
    const oa = SOURCE_CATEGORY_ORDER.has(a) ? SOURCE_CATEGORY_ORDER.get(a) : 1000 + (orderMap.get(a) ?? 0);
    const ob = SOURCE_CATEGORY_ORDER.has(b) ? SOURCE_CATEGORY_ORDER.get(b) : 1000 + (orderMap.get(b) ?? 0);
    return oa - ob;
  });
}

/**
 * 构造顶部菜单分类模型（支持按任务类型 `kind` 与按配置种类 `source` 两种模式切换）。
 * - `source` 模式下将 `tasks.json` 与 `launch.json` 合并为顶栏 `VS Code` 分类，具体文件归属在下方列表分组中区分；
 * - 任一模式存在 >=2 个有效分类（含 `VS Code` 同时包含两个子类）时即启用切换能力，避免落入单分类模式后无法切回；
 * - 当前模式仅有单一顶栏分类但支持切换时，展示单分类激活胶囊以维持清晰的模式反馈。
 *
 * @param {{
 *   snapshot: object | null | undefined,
 *   filterMode?: 'kind' | 'source',
 *   filterKey?: string,
 *   t: (key: string, vars?: Record<string, string | number>) => string,
 * }} params
 * @returns {{
 *   mode: 'kind' | 'source',
 *   activeKey: string,
 *   visible: boolean,
 *   canToggleMode: boolean,
 *   pills: Array<{ key: string, label: string, count: number, tooltip: string, active: boolean, singleCategory?: boolean }>,
 * }}
 */
function buildFilterBarModel({ snapshot, filterMode = 'kind', filterKey = 'all', t }) {
  const mode = normalizeFilterMode(filterMode);
  const items = getAllViewItems(snapshot);
  if (items.length === 0) {
    return { mode, activeKey: 'all', visible: false, canToggleMode: false, pills: [] };
  }

  const kindCounts = new Map();
  const categoryBuckets = new Map();
  const categoryEncounterOrder = new Map();
  const subKeysByCategory = new Map();

  for (const item of items) {
    if (KIND_ORDER.has(item.kind)) {
      kindCounts.set(item.kind, (kindCounts.get(item.kind) || 0) + 1);
    }
    const sourceKey = getItemSourceKey(item);
    const categoryKey = getSourceCategoryKey(sourceKey);
    if (!categoryEncounterOrder.has(categoryKey)) {
      categoryEncounterOrder.set(categoryKey, categoryEncounterOrder.size);
    }
    let catBucket = categoryBuckets.get(categoryKey);
    if (!catBucket) {
      catBucket = [];
      categoryBuckets.set(categoryKey, catBucket);
    }
    catBucket.push(item);

    let subSet = subKeysByCategory.get(categoryKey);
    if (!subSet) {
      subSet = new Set();
      subKeysByCategory.set(categoryKey, subSet);
    }
    subSet.add(sourceKey);
  }

  const kindDefs = [
    { key: 'compound', labelKey: 'filterCompound' },
    { key: 'service', labelKey: 'filterService' },
    { key: 'task', labelKey: 'filterTask' },
    { key: 'unmanaged', labelKey: 'filterUnmanaged' },
  ]
    .filter((d) => (kindCounts.get(d.key) || 0) > 0)
    .map((d) => ({
      key: d.key,
      label: t(d.labelKey),
      count: kindCounts.get(d.key) || 0,
      tooltipKey: 'titleFilterKind',
    }));

  const sourceCategoryDefs = sortSourceCategoryKeys([...categoryBuckets.keys()], categoryEncounterOrder).map((categoryKey) => {
    const bucket = categoryBuckets.get(categoryKey) || [];
    const meta = getSourceCategoryMeta(categoryKey, bucket, t);
    return {
      key: categoryKey,
      label: meta.label,
      count: bucket.length,
      tooltipKey: meta.isUnmanaged ? 'titleFilterKind' : 'titleFilterSource',
      hasSubSources: meta.hasSubSources,
    };
  });

  const hasMultipleSubSources = sourceCategoryDefs.some((d) => (
    d.hasSubSources && (subKeysByCategory.get(d.key)?.size || 0) >= 2
  ));
  const canToggleMode = kindDefs.length >= 2 || sourceCategoryDefs.length >= 2 || hasMultipleSubSources;
  if (!canToggleMode) {
    return { mode, activeKey: 'all', visible: false, canToggleMode: false, pills: [] };
  }

  const activeDefs = mode === 'source' ? sourceCategoryDefs : kindDefs;
  if (activeDefs.length === 1) {
    const only = activeDefs[0];
    return {
      mode,
      activeKey: 'all',
      visible: true,
      canToggleMode,
      pills: [
        {
          key: 'all',
          label: only.label,
          count: only.count,
          tooltip: t('titleFilterSingleCategory', { label: only.label, count: only.count }),
          active: true,
          singleCategory: true,
        },
      ],
    };
  }

  const activeKey = filterKey === 'all' || activeDefs.some((d) => d.key === filterKey)
    ? filterKey
    : 'all';
  const pills = [
    {
      key: 'all',
      label: t('filterAll'),
      count: items.length,
      tooltip: t('titleFilterAll', { count: items.length }),
      active: activeKey === 'all',
    },
    ...activeDefs.map((d) => ({
      key: d.key,
      label: d.label,
      count: d.count,
      tooltip: t(d.tooltipKey, { label: d.label, count: d.count }),
      active: activeKey === d.key,
    })),
  ];

  return {
    mode,
    activeKey,
    visible: true,
    canToggleMode,
    pills,
  };
}

/**
 * 按当前分类模式（任务类型 `kind` / 配置种类 `source`）与筛选条件生成展示分组，并将已启动项优先置顶。
 * 在 `source` 模式下，`VS Code` 作为顶栏分类聚合 `tasks.json` 与 `launch.json`，列表分组按子类拆分展示。
 */
function getFilteredGroups({
  snapshot,
  filterMode = 'kind',
  filterKind = 'all',
  filterKey,
  runningOnly = false,
  pendingActions,
  t,
}) {
  const mode = normalizeFilterMode(filterMode);
  const activeFilter = filterKey !== undefined ? filterKey : filterKind;
  const allItems = getAllViewItems(snapshot);
  const filtered = allItems.filter((item) => {
    if (runningOnly && !isPrioritizedActive(item, snapshot, pendingActions)) return false;
    if (activeFilter !== 'all') {
      if (mode === 'source') {
        const sk = getItemSourceKey(item);
        const ck = getSourceCategoryKey(sk);
        if (ck !== activeFilter && sk !== activeFilter) return false;
      } else if (item.kind !== activeFilter) {
        return false;
      }
    }
    return true;
  });
  if (filtered.length === 0) return [];

  if (mode === 'source') {
    const sourceEncounterOrder = new Map();
    for (const item of allItems) {
      const sk = getItemSourceKey(item);
      if (!sourceEncounterOrder.has(sk)) sourceEncounterOrder.set(sk, sourceEncounterOrder.size);
    }

    // 1. 选中非合并单一配置来源（或直接传入具体子类键）：单分组展示且活跃项置顶
    const isMergedCategoryFilter = activeFilter !== 'all'
      && Array.isArray(SOURCE_CATEGORY_BY_KEY.get(activeFilter)?.subSources);
    if (activeFilter !== 'all' && !isMergedCategoryFilter) {
      const activeItems = [];
      const inactiveItems = [];
      for (const item of filtered) {
        if (isPrioritizedActive(item, snapshot, pendingActions)) activeItems.push(item);
        else inactiveItems.push(item);
      }
      const meta = getSourceMeta(activeFilter, filtered, t);
      return [{
        kind: activeFilter,
        source: activeFilter,
        category: getSourceCategoryKey(activeFilter),
        key: `source:${activeFilter}`,
        title: meta.groupTitle,
        items: [...activeItems, ...inactiveItems],
      }];
    }

    // 2. 选中合并父分类（如 VS Code）：按子类（tasks.json / launch.json）拆分分组并始终保留子类标题
    if (isMergedCategoryFilter) {
      const bySub = new Map();
      for (const item of filtered) {
        const sk = getItemSourceKey(item);
        let list = bySub.get(sk);
        if (!list) {
          list = [];
          bySub.set(sk, list);
        }
        list.push(item);
      }
      const groups = [];
      for (const sourceKey of sortSourceKeys([...bySub.keys()], sourceEncounterOrder)) {
        const list = bySub.get(sourceKey) || [];
        if (list.length === 0) continue;
        const activeItems = [];
        const inactiveItems = [];
        for (const item of list) {
          if (isPrioritizedActive(item, snapshot, pendingActions)) activeItems.push(item);
          else inactiveItems.push(item);
        }
        const meta = getSourceMeta(sourceKey, list, t);
        groups.push({
          kind: sourceKey,
          source: sourceKey,
          category: activeFilter,
          key: `source:${sourceKey}`,
          title: meta.groupTitle,
          alwaysShowHeading: true,
          items: [...activeItems, ...inactiveItems],
        });
      }
      return groups;
    }

    // 3. 全部视图：活跃项统一置顶，其余按具体配置子类（tasks.json / launch.json / IDEA / package.json ...）分组
    const activeItems = [];
    const inactiveBySource = new Map();
    for (const item of filtered) {
      const sourceKey = getItemSourceKey(item);
      if (isPrioritizedActive(item, snapshot, pendingActions)) {
        activeItems.push(item);
      } else {
        let list = inactiveBySource.get(sourceKey);
        if (!list) {
          list = [];
          inactiveBySource.set(sourceKey, list);
        }
        list.push(item);
      }
    }
    const rankOf = (sourceKey) => (
      SOURCE_ORDER.has(sourceKey)
        ? SOURCE_ORDER.get(sourceKey)
        : 1000 + (sourceEncounterOrder.get(sourceKey) ?? 0)
    );
    activeItems.sort((a, b) => (
      (rankOf(getItemSourceKey(a)) - rankOf(getItemSourceKey(b)))
      || ((KIND_ORDER.get(a.kind) ?? 99) - (KIND_ORDER.get(b.kind) ?? 99))
    ));

    const groups = [];
    if (activeItems.length > 0) {
      groups.push({ key: 'active', kind: 'active', title: t('groupActive'), activeGroup: true, items: activeItems });
    }
    if (!runningOnly) {
      for (const sourceKey of sortSourceKeys([...inactiveBySource.keys()], sourceEncounterOrder)) {
        const list = inactiveBySource.get(sourceKey);
        if (list && list.length > 0) {
          const meta = getSourceMeta(sourceKey, list, t);
          const categoryKey = getSourceCategoryKey(sourceKey);
          groups.push({
            kind: sourceKey,
            source: sourceKey,
            category: categoryKey,
            key: `source:${sourceKey}`,
            title: meta.groupTitle,
            alwaysShowHeading: categoryKey !== sourceKey,
            items: list,
          });
        }
      }
    }
    return groups;
  }

  if (activeFilter !== 'all') {
    const def = GROUP_KINDS.find((g) => g.kind === activeFilter);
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
  SOURCE_GROUPS,
  SOURCE_ORDER,
  SOURCE_CATEGORY_GROUPS,
  SOURCE_CATEGORY_ORDER,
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
  normalizeFilterMode,
  getItemSourceKey,
  getSourceCategoryKey,
  getItemSourceCategoryKey,
  getSourceCategoryMeta,
  getSourceMeta,
  buildFilterBarModel,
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
