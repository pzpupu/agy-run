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
  createTranslator,
  detectLocale,
  buildWorkspaceStatusCapsule,
  compactCommandPreview,
  computeGroupsLayoutKey,
  computeStatusSummary,
  formatTabTitle,
  getConfigEntries,
  getFilteredGroups,
  getPrimaryConfigPath,
  hasActiveConversationAgent,
  isPrioritizedActive,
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
