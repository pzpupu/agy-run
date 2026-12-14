import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const uiDir = resolve(__dirname, '../sidecars/runner/ui');

function loadBrowserUiHelpers() {
  try {
    runInThisContext(readFileSync(resolve(uiDir, 'i18n.js'), 'utf8'), { filename: 'i18n.js' });
    runInThisContext(readFileSync(resolve(uiDir, 'view-model.js'), 'utf8'), { filename: 'view-model.js' });
    return {
      ...globalThis.__agyRunI18n,
      ...globalThis.__agyRunViewModel,
    };
  } finally {
    delete globalThis.__agyRunI18n;
    delete globalThis.__agyRunViewModel;
  }
}

const {
  buildFilterBarModel,
  createTranslator,
  detectLocale,
  buildWorkspaceStatusCapsule,
  compactCommandPreview,
  computeGroupsLayoutKey,
  computeStatusSummary,
  formatTabTitle,
  getConfigEntries,
  getFilteredGroups,
  getItemSourceCategoryKey,
  getItemSourceKey,
  getPrimaryConfigPath,
  hasActiveConversationAgent,
  isPrioritizedActive,
  normalizeFilterMode,
  normalizeLayoutMode,
  pickDefaultActiveTaskId,
  resolveEffectiveLayout,
  SPLIT_MIN_WIDTH,
} = loadBrowserUiHelpers();

test('i18n 自动语言探测与标题格式遵循中英文规则', () => {
  assert.equal(detectLocale('?lang=en', 'zh-CN'), 'en');
  assert.equal(detectLocale('?lang=zh-CN', 'en-US'), 'zh-CN');
  assert.equal(detectLocale('', 'zh-Hans-CN'), 'zh-CN');
  assert.equal(detectLocale('', 'en-US'), 'en');

  const tEn = createTranslator('en');
  const tZh = createTranslator('zh-CN');
  assert.equal(formatTabTitle({ totalActive: 2 }, 'en', tEn), 'agy-run(2)');
  assert.equal(formatTabTitle({ totalActive: 0 }, 'en', tEn), null);
  assert.equal(formatTabTitle({ totalActive: 2 }, 'zh-CN', tZh), '快捷命令(2)');
  assert.equal(formatTabTitle({ totalActive: 0 }, 'zh-CN', tZh), '快捷命令');
});

test('getFilteredGroups 将已启动项优先置顶、防重启闪烁并保持 runningOnly 顺序一致', () => {
  const t = createTranslator('en');
  const snapshot = {
    workspaceFolder: '/ws/demo',
    workspaceName: 'demo',
    files: { tasksJson: '/ws/demo/.vscode/tasks.json' },
    items: [
      { id: 'compound:stack', label: 'Stack', kind: 'compound', run: { status: 'stopped', members: [{ id: 'task:api', label: 'API', status: 'stopped' }] } },
      { id: 'task:web', label: 'Web', kind: 'service', run: { status: 'idle' } },
      { id: 'task:api', label: 'API', kind: 'service', run: { status: 'stopped' } },
      { id: 'task:test', label: 'Test', kind: 'task', run: { status: 'running', detectedUrls: ['http://127.0.0.1:8080'] } },
    ],
    unmanaged: [
      { id: 'ext:100', label: 'worker', pid: 100, command: 'node worker.mjs', status: 'running', detectedUrls: [] },
    ],
  };

  // compound 处于 restart pending 时，其成员 task:api 也必须保持置顶不闪回下方
  const pending = new Map([['compound:stack', 'restart']]);
  assert.equal(isPrioritizedActive(snapshot.items[2], snapshot, pending), true);

  const allGroups = getFilteredGroups({ snapshot, filterKind: 'all', runningOnly: false, pendingActions: pending, t });
  assert.equal(allGroups[0].key, 'active');
  assert.deepEqual(
    allGroups[0].items.map((i) => i.id),
    ['compound:stack', 'task:api', 'task:test', 'ext:100']
  );
  assert.equal(allGroups[1].key, 'service');
  assert.deepEqual(allGroups[1].items.map((i) => i.id), ['task:web']);

  // runningOnly 模式下顺序必须与顶部 active 组完全一致（零位移切换）
  const runningOnlyGroups = getFilteredGroups({ snapshot, filterKind: 'all', runningOnly: true, pendingActions: pending, t });
  assert.equal(runningOnlyGroups.length, 1);
  assert.deepEqual(runningOnlyGroups[0].items.map((i) => i.id), allGroups[0].items.map((i) => i.id));
  assert.notEqual(computeGroupsLayoutKey(allGroups), computeGroupsLayoutKey(runningOnlyGroups));

  // 状态汇总：compound 不计入，configuredActive 仅含已配置活跃任务（task:test），totalActive 含 unmanaged
  const summary = computeStatusSummary(snapshot);
  assert.equal(summary.configuredActive, 1);
  assert.equal(summary.unmanagedActive, 1);
  assert.equal(summary.totalActive, 2);

  // 状态胶囊正确拼装并能识别绑定对话状态
  const cap = buildWorkspaceStatusCapsule(snapshot, '/ws/demo', t);
  assert.match(cap.payload.pageTitle, /agy-run · Test:8080, worker/);
  assert.equal(hasActiveConversationAgent({ conversationId: '', agent: { sendMessage: () => {} } }), false);
  assert.equal(hasActiveConversationAgent({ conversationId: 'conv-1', agent: { sendMessage: () => {} } }), true);
  assert.equal(compactCommandPreview('/usr/local/bin/node /ws/demo/scripts/dev.mjs', '.', '/ws/demo'), 'node scripts/dev.mjs');
});

test('双列布局默认启用、窄屏自动回退上下布局，且初始无运行中任务时不自动打开日志区', () => {
  // 默认双列，非法或空值归约为 split，仅显式 stacked 为上下布局
  assert.equal(normalizeLayoutMode(undefined), 'split');
  assert.equal(normalizeLayoutMode(''), 'split');
  assert.equal(normalizeLayoutMode('split'), 'split');
  assert.equal(normalizeLayoutMode('stacked'), 'stacked');

  // 视口宽度 >= SPLIT_MIN_WIDTH 生效双列，窄屏回退上下布局
  assert.equal(resolveEffectiveLayout('split', SPLIT_MIN_WIDTH), 'split');
  assert.equal(resolveEffectiveLayout('split', 720), 'split');
  assert.equal(resolveEffectiveLayout('split', SPLIT_MIN_WIDTH - 1), 'stacked');
  assert.equal(resolveEffectiveLayout('stacked', 900), 'stacked');

  const idleSnapshot = {
    items: [
      { id: 'compound:all', label: '完整自检', kind: 'compound', run: { status: 'idle', logCount: 0, members: [{ id: 'task:test', label: '测试', status: 'idle' }] } },
      { id: 'task:test', label: '测试', kind: 'task', run: { status: 'idle', logCount: 0 } },
    ],
  };
  assert.equal(pickDefaultActiveTaskId(idleSnapshot), null);

  const activeSnapshot = {
    items: [
      { id: 'compound:all', label: '完整自检', kind: 'compound', run: { status: 'running', logCount: 2, members: [{ id: 'task:test', label: '测试', status: 'running' }] } },
      { id: 'task:test', label: '测试', kind: 'task', run: { status: 'running', logCount: 1 } },
      { id: 'task:err', label: '构建', kind: 'task', run: { status: 'failed', logCount: 0 } },
    ],
  };
  assert.equal(pickDefaultActiveTaskId(activeSnapshot), 'task:test');

  // 零配置 package.json 模式下，状态胶囊 URI 应正确回退到 package.json
  const t = createTranslator('en');
  const pkgSnapshot = {
    workspaceFolder: '/ws/pkg-only',
    workspaceName: 'pkg-only',
    files: { tasksJson: null, launchJson: null, packageJson: '/ws/pkg-only/package.json' },
    items: [
      { id: 'pkg:dev', label: 'dev', source: 'package', kind: 'service', run: { status: 'running', detectedUrls: ['http://127.0.0.1:5173'] } },
    ],
    unmanaged: [],
  };
  const pkgCap = buildWorkspaceStatusCapsule(pkgSnapshot, '/ws/pkg-only', t);
  assert.equal(pkgCap.payload.uri, 'file:///ws/pkg-only/package.json');
  assert.match(pkgCap.payload.pageTitle, /dev:5173/);

  // 多生态清单与 IDEA 配置汇总：按 .vscode > IDEA > 自动发现清单去重排序并正确回退胶囊 URI
  const polySnapshot = {
    workspaceFolder: '/ws/poly',
    workspaceName: 'poly',
    files: {
      tasksJson: null,
      launchJson: null,
      packageJson: '/ws/poly/package.json',
      ideaConfigs: [{ file: '.run/Api.run.xml', path: '/ws/poly/.run/Api.run.xml' }],
      discovered: [
        { source: 'package', file: 'package.json', path: '/ws/poly/package.json' },
        { source: 'makefile', file: 'Makefile', path: '/ws/poly/Makefile' },
        { source: 'cargo', file: 'Cargo.toml', path: '/ws/poly/Cargo.toml' },
      ],
    },
    items: [
      { id: 'cargo:run', label: 'run', source: 'cargo', sourceFile: 'Cargo.toml', kind: 'service', run: { status: 'running', detectedUrls: [] } },
    ],
    unmanaged: [],
  };
  const cfgEntries = getConfigEntries(polySnapshot);
  assert.deepEqual(cfgEntries.map((e) => e.file), ['.run/Api.run.xml', 'package.json', 'Makefile', 'Cargo.toml']);
  assert.equal(getPrimaryConfigPath(polySnapshot, '/ws/poly'), '/ws/poly/.run/Api.run.xml');
  const polyCap = buildWorkspaceStatusCapsule(polySnapshot, '/ws/poly', t);
  assert.equal(polyCap.payload.uri, 'file:///ws/poly/.run/Api.run.xml');
});

test('顶部菜单支持按任务类型与按配置种类双模式切换、置顶排序与单分类平滑回退', () => {
  const tZh = createTranslator('zh-CN');
  const tEn = createTranslator('en');

  assert.equal(normalizeFilterMode(undefined), 'kind');
  assert.equal(normalizeFilterMode('unknown'), 'kind');
  assert.equal(normalizeFilterMode('kind'), 'kind');
  assert.equal(normalizeFilterMode('source'), 'source');

  // 缺失显式 source 时可根据前缀与 unmanaged 标记兜底归一化，且 tasks/launch 一级归并到 vscode
  assert.equal(getItemSourceKey({ id: 'task:build', kind: 'task' }), 'tasks');
  assert.equal(getItemSourceKey({ id: 'launch:api', kind: 'service' }), 'launch');
  assert.equal(getItemSourceKey({ id: 'compound:all', kind: 'compound' }), 'launch');
  assert.equal(getItemSourceKey({ id: 'idea:boot', kind: 'service' }), 'idea');
  assert.equal(getItemSourceKey({ id: 'ext:9', kind: 'unmanaged', unmanaged: true }), 'unmanaged');
  assert.equal(getItemSourceCategoryKey({ id: 'task:build', source: 'tasks', kind: 'task' }), 'vscode');
  assert.equal(getItemSourceCategoryKey({ id: 'launch:api', source: 'launch', kind: 'service' }), 'vscode');
  assert.equal(getItemSourceCategoryKey({ id: 'idea:boot', source: 'idea', kind: 'service' }), 'idea');

  // 1. 多来源多类型工作区：顶栏合并 tasks.json + launch.json 为 VS Code，并在二级子类与列表分组中区分
  const polySnapshot = {
    workspaceFolder: '/ws/full',
    workspaceName: 'full',
    items: [
      { id: 'compose:up', label: 'compose: up', source: 'compose', sourceFile: 'compose.yml', kind: 'service', run: { status: 'idle' } },
      { id: 'make:build', label: 'build', source: 'makefile', sourceFile: 'Makefile', kind: 'task', run: { status: 'idle' } },
      { id: 'pkg:dev', label: 'dev', source: 'package', sourceFile: 'package.json', kind: 'service', run: { status: 'running' } },
      { id: 'idea:boot', label: 'BootApp', source: 'idea', sourceFile: '.run/BootApp.run.xml', kind: 'service', run: { status: 'idle' } },
      { id: 'launch:web', label: 'Web', source: 'launch', kind: 'service', run: { status: 'running' } },
      { id: 'compound:stack', label: 'Full Stack', source: 'launch', kind: 'compound', run: { status: 'idle' } },
      { id: 'gradle:test', label: 'test', source: 'gradle', sourceFile: 'build.gradle.kts', kind: 'task', run: { status: 'idle' } },
      { id: 'custom:lint', label: 'lint', source: 'bazel', sourceFile: 'BUILD.bazel', kind: 'task', run: { status: 'idle' } },
      { id: 'task:check', label: 'Check', source: 'tasks', kind: 'task', run: { status: 'idle' } },
    ],
    unmanaged: [
      { id: 'ext:42', label: 'worker', pid: 42, command: 'node worker.mjs', status: 'running', detectedUrls: [] },
    ],
  };

  const kindBar = buildFilterBarModel({ snapshot: polySnapshot, filterMode: 'kind', filterKey: 'all', t: tZh });
  assert.equal(kindBar.visible, true);
  assert.equal(kindBar.canToggleMode, true);
  assert.deepEqual(
    kindBar.pills.map((p) => [p.key, p.label, p.count]),
    [
      ['all', '全部', 10],
      ['compound', '组合', 1],
      ['service', '服务', 4],
      ['task', '命令', 4],
      ['unmanaged', '其他', 1],
    ]
  );

  const sourceBar = buildFilterBarModel({ snapshot: polySnapshot, filterMode: 'source', filterKey: 'service', t: tZh });
  // 切换模式后不存在的旧 filterKey 自动归零为 all；顶栏单行将 tasks + launch 合并为 VS Code
  assert.equal(sourceBar.activeKey, 'all');
  assert.equal(sourceBar.visible, true);
  assert.equal(sourceBar.canToggleMode, true);
  assert.deepEqual(
    sourceBar.pills.map((p) => [p.key, p.label, p.count]),
    [
      ['all', '全部', 10],
      ['vscode', 'VS Code', 3],
      ['idea', 'JetBrains', 1],
      ['package', 'package.json', 1],
      ['makefile', 'Makefile', 1],
      ['gradle', 'Gradle', 1],
      ['compose', 'Compose', 1],
      ['bazel', 'BUILD.bazel', 1],
      ['unmanaged', '其他', 1],
    ]
  );

  // 按配置种类分组（全部视图）：运行中置顶，其余按具体子类 tasks.json / launch.json / IDEA ... 清晰分组
  const sourceAllGroups = getFilteredGroups({ snapshot: polySnapshot, filterMode: 'source', filterKey: 'all', runningOnly: false, t: tEn });
  assert.deepEqual(
    sourceAllGroups.map((g) => [g.key, g.title, g.items.map((i) => i.id)]),
    [
      ['active', 'Running', ['launch:web', 'pkg:dev', 'ext:42']],
      ['source:tasks', 'tasks.json', ['task:check']],
      ['source:launch', 'launch.json', ['compound:stack']],
      ['source:idea', 'JetBrains', ['idea:boot']],
      ['source:makefile', 'Makefile', ['make:build']],
      ['source:gradle', 'Gradle', ['gradle:test']],
      ['source:compose', 'Docker Compose', ['compose:up']],
      ['source:bazel', 'BUILD.bazel', ['custom:lint']],
    ]
  );

  // runningOnly 模式下顺序必须与顶部 active 组完全一致
  const sourceRunningGroups = getFilteredGroups({ snapshot: polySnapshot, filterMode: 'source', filterKey: 'all', runningOnly: true, t: tEn });
  assert.equal(sourceRunningGroups.length, 1);
  assert.deepEqual(sourceRunningGroups[0].items.map((i) => i.id), sourceAllGroups[0].items.map((i) => i.id));

  // 选中 VS Code 分类时，列表按 tasks.json 与 launch.json 拆分子组且组内活跃项置顶
  const vscodeAllGroups = getFilteredGroups({ snapshot: polySnapshot, filterMode: 'source', filterKey: 'vscode', runningOnly: false, t: tZh });
  assert.deepEqual(
    vscodeAllGroups.map((g) => [g.key, g.title, g.alwaysShowHeading, g.items.map((i) => i.id)]),
    [
      ['source:tasks', 'tasks.json', true, ['task:check']],
      ['source:launch', 'launch.json', true, ['launch:web', 'compound:stack']],
    ]
  );

  // 两种分类模式布局指纹不同，切换时触发列表重排
  const kindAllGroups = getFilteredGroups({ snapshot: polySnapshot, filterMode: 'kind', filterKey: 'all', runningOnly: false, t: tEn });
  assert.notEqual(computeGroupsLayoutKey(kindAllGroups), computeGroupsLayoutKey(sourceAllGroups));

  // 2. 纯 VS Code 工作区（含 tasks.json + launch.json，即使任务类型单一）：支持切换，顶栏单行显示 VS Code，下方拆分为两个子组
  const vscodeOnlyBothSnap = {
    items: [
      { id: 'task:api', label: 'API', source: 'tasks', kind: 'service', run: { status: 'idle' } },
      { id: 'launch:web', label: 'Web', source: 'launch', kind: 'service', run: { status: 'idle' } },
    ],
    unmanaged: [],
  };
  const vscodeOnlyBar = buildFilterBarModel({ snapshot: vscodeOnlyBothSnap, filterMode: 'source', filterKey: 'all', t: tZh });
  assert.equal(vscodeOnlyBar.canToggleMode, true);
  assert.equal(vscodeOnlyBar.visible, true);
  assert.deepEqual(vscodeOnlyBar.pills.map((p) => [p.label, p.singleCategory]), [['VS Code', true]]);
  const vscodeOnlyGroups = getFilteredGroups({ snapshot: vscodeOnlyBothSnap, filterMode: 'source', filterKey: 'all', t: tZh });
  assert.deepEqual(
    vscodeOnlyGroups.map((g) => [g.key, g.title, g.items.map((i) => i.id)]),
    [
      ['source:tasks', 'tasks.json', ['task:api']],
      ['source:launch', 'launch.json', ['launch:web']],
    ]
  );

  // 3. 非对称场景：多任务类型 + 仅 tasks.json（如 agy-run 本身），顶栏显示 VS Code 单胶囊，下方保留 tasks.json 子类标题
  const singleSourceSnap = {
    items: [
      { id: 'task:stack', label: '完整自检', source: 'tasks', kind: 'compound', run: { status: 'idle' } },
      { id: 'task:watch', label: '监听', source: 'tasks', kind: 'service', run: { status: 'idle' } },
      { id: 'task:test', label: '测试', source: 'tasks', kind: 'task', run: { status: 'idle' } },
    ],
    unmanaged: [],
  };
  const singleSourceBar = buildFilterBarModel({ snapshot: singleSourceSnap, filterMode: 'source', filterKey: 'all', t: tZh });
  assert.equal(singleSourceBar.canToggleMode, true);
  assert.equal(singleSourceBar.visible, true);
  assert.equal(singleSourceBar.pills.length, 1);
  assert.equal(singleSourceBar.pills[0].label, 'VS Code');
  assert.equal(singleSourceBar.pills[0].singleCategory, true);
  assert.equal(singleSourceBar.pills[0].active, true);
  const singleVscodeGroups = getFilteredGroups({ snapshot: singleSourceSnap, filterMode: 'source', filterKey: 'all', t: tZh });
  assert.equal(singleVscodeGroups.length, 1);
  assert.equal(singleVscodeGroups[0].title, 'tasks.json');
  assert.equal(singleVscodeGroups[0].alwaysShowHeading, true);

  // 4. 非对称场景：单任务类型 + 多配置种类（全为服务），两种模式均保留切换入口
  const singleKindSnap = {
    items: [
      { id: 'pkg:dev', label: 'dev', source: 'package', kind: 'service', run: { status: 'idle' } },
      { id: 'make:serve', label: 'serve', source: 'makefile', kind: 'service', run: { status: 'idle' } },
    ],
    unmanaged: [],
  };
  const singleKindInKindMode = buildFilterBarModel({ snapshot: singleKindSnap, filterMode: 'kind', filterKey: 'all', t: tZh });
  assert.equal(singleKindInKindMode.canToggleMode, true);
  assert.equal(singleKindInKindMode.visible, true);
  assert.equal(singleKindInKindMode.pills.length, 1);
  assert.equal(singleKindInKindMode.pills[0].label, '服务');
  const singleKindInSourceMode = buildFilterBarModel({ snapshot: singleKindSnap, filterMode: 'source', filterKey: 'all', t: tZh });
  assert.deepEqual(singleKindInSourceMode.pills.map((p) => p.label), ['全部', 'package.json', 'Makefile']);

  // 5. 单任务类型 + 单配置种类：无需筛选与切换，保持顶栏零噪点隐藏
  const trivialSnap = {
    items: [
      { id: 'pkg:test', label: 'test', source: 'package', kind: 'task', run: { status: 'idle' } },
      { id: 'pkg:lint', label: 'lint', source: 'package', kind: 'task', run: { status: 'idle' } },
    ],
    unmanaged: [],
  };
  const trivialBar = buildFilterBarModel({ snapshot: trivialSnap, filterMode: 'source', filterKey: 'all', t: tZh });
  assert.equal(trivialBar.canToggleMode, false);
  assert.equal(trivialBar.visible, false);
});
