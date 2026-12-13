import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPortableTaskCommand,
  discoverWorkspaceExternalState,
  isIgnoredUnmanagedCommand,
  matchCommandTokens,
  matchSimpleGlob,
  normalizeCommandTokens,
  parseListeningEndpointToUrl,
  terminateExternalProcessTree,
} from '../lib/external-process.mjs';
import { ProcessManager } from '../lib/process-manager.mjs';
import { startSidecarServer } from '../lib/server.mjs';
import { appendTaskToWorkspace, loadWorkspaceConfig } from '../lib/vscode-config.mjs';
import { buildSessionStartOutput } from '../scripts/session-start.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const uiHtmlPath = resolve(__dirname, '../sidecars/runner/ui/index.html');

test('normalizeCommandTokens 与 matchCommandTokens 兼容无引号 ps 输出、通配符且拒绝误解包', () => {
  const expWatch = normalizeCommandTokens('node --test --watch test/*.test.mjs').tokens;
  const actExpanded = normalizeCommandTokens(
    '/Users/roc/.nvm/versions/node/v24.16.0/bin/node --test --watch test/a.test.mjs test/b.test.mjs'
  ).tokens;
  assert.equal(matchCommandTokens(expWatch, actExpanded), true);

  // macOS/Linux ps -o command= 不带引号：须保留 -c 之后的全部尾部参数
  const expNpm = normalizeCommandTokens('npm run dev').tokens;
  const actUnquotedPs = normalizeCommandTokens('/bin/zsh -lc FORCE_COLOR=1 /opt/homebrew/bin/npm run dev');
  assert.equal(actUnquotedPs.isShellWrapper, true);
  assert.equal(matchCommandTokens(expNpm, actUnquotedPs.tokens), true);

  // 防止单 token 任务（如 vite）误匹配不带引号的 zsh -c vite build
  const expVite = normalizeCommandTokens('vite').tokens;
  const actViteBuild = normalizeCommandTokens('/bin/zsh -c vite build').tokens;
  assert.equal(matchCommandTokens(expVite, actViteBuild), false);

  // 遇到脚本位置参数后停止扫描 -c，防止把 bash scripts/deploy.sh -c vite 误解包为 vite
  const actDeploy = normalizeCommandTokens('bash scripts/deploy.sh -c vite');
  assert.equal(actDeploy.isShellWrapper, false);
  assert.equal(matchCommandTokens(expVite, actDeploy.tokens), false);

  // 不同参数必须严格拒绝
  const expDev = normalizeCommandTokens('node server.mjs --env=dev').tokens;
  const actProd = normalizeCommandTokens('node server.mjs --env=prod').tokens;
  assert.equal(matchCommandTokens(expDev, actProd), false);

  // 线性/DP 通配符匹配（含 ** + * 跨多级目录）与 IPv6/IPv4 监听端点解析
  assert.equal(matchSimpleGlob('***a***b***c', 'xxxa111b222c'), true);
  assert.equal(matchSimpleGlob('**/*.test.mjs', 'a/b/c.test.mjs'), true);
  assert.equal(matchSimpleGlob('test/**/*.test.mjs', 'test/unit/sub/a.test.mjs'), true);
  assert.equal(matchSimpleGlob('test/*.test.mjs', 'test/sub/a.test.mjs'), false);
  assert.equal(parseListeningEndpointToUrl('[::1]:5173')?.url, 'http://[::1]:5173');
  assert.equal(parseListeningEndpointToUrl('*:8080')?.url, 'http://127.0.0.1:8080');
  assert.equal(parseListeningEndpointToUrl('192.168.1.5:8080'), null);
});

test('terminateExternalProcessTree 拒绝误杀受保护祖先、lstart/cwd 不匹配或命令不匹配的复用 PID', async () => {
  await assert.rejects(
    () => terminateExternalProcessTree(process.pid, {
      listProcesses: async () => [{
        pid: process.pid,
        ppid: process.ppid,
        pgid: process.pid,
        stat: 'S',
        lstart: 'Sun Dec 13 21:00:00 2026',
        command: 'node test',
      }],
      selfPid: process.pid,
    }),
    /受保护进程/
  );

  let killed = false;
  const origKill = process.kill;
  process.kill = (...args) => {
    killed = true;
    return origKill.apply(process, args);
  };
  try {
    // 1. 同命令但 lstart 不同（PID 被复用）必须静默跳过
    await terminateExternalProcessTree(999991, {
      expectedCommand: 'npm run dev',
      expectedLstart: 'Sun Dec 13 20:00:00 2026',
      listProcesses: async () => [
        { pid: process.pid, ppid: 1, pgid: process.pid, stat: 'S', lstart: 'Sun Dec 13 20:00:00 2026', command: 'node test' },
        { pid: 999991, ppid: 1, pgid: 999991, stat: 'S', lstart: 'Sun Dec 13 21:30:00 2026', command: 'npm run dev' },
      ],
      selfPid: process.pid,
    });
    assert.equal(killed, false);

    // 2. 同命令同 lstart 但 cwd 属于其他项目时必须跳过
    await terminateExternalProcessTree(999992, {
      expectedCommand: 'npm run dev',
      expectedCwd: '/tmp/proj-a',
      expectedLstart: 'Sun Dec 13 21:30:00 2026',
      listProcesses: async () => [
        { pid: process.pid, ppid: 1, pgid: process.pid, stat: 'S', lstart: 'Sun Dec 13 20:00:00 2026', command: 'node test' },
        { pid: 999992, ppid: 1, pgid: 999992, stat: 'S', lstart: 'Sun Dec 13 21:30:00 2026', command: 'npm run dev' },
      ],
      resolveCwds: async () => new Map([[999992, '/tmp/proj-b']]),
      selfPid: process.pid,
    });
    assert.equal(killed, false);
  } finally {
    process.kill = origKill;
  }
});

test('syncExternalProcesses 与 stopItem 并发竞态不复活旧 PID，且配置移除不残留孤儿外部计数', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-race-'));
  mkdirSync(join(dir, '.vscode'), { recursive: true });
  writeFileSync(join(dir, '.vscode/tasks.json'), JSON.stringify({
    version: '2.0.0',
    tasks: [{ label: 'api', type: 'shell', isBackground: true, command: 'node api.mjs' }],
  }));

  let releaseSlowScan;
  let releaseExternalStop;
  let scanCall = 0;
  let terminateCalls = 0;
  const manager = new ProcessManager({
    baseEnv: process.env,
    discoverExternal: async () => {
      scanCall += 1;
      if (scanCall === 2) {
        await new Promise((r) => { releaseSlowScan = r; });
      }
      return new Map([[
        'task:api',
        { pid: 88888, pgid: 88888, lstart: 'Sun Dec 13 21:00:00 2026', command: 'node api.mjs', cwd: dir, detectedUrls: [] },
      ]]);
    },
    terminateExternal: async () => {
      terminateCalls += 1;
      if (terminateCalls === 1) {
        await new Promise((r) => { releaseExternalStop = r; });
      }
    },
  });

  try {
    await manager.syncExternalProcesses(dir);
    assert.equal(manager.getWorkspaceSnapshot(dir).items[0].run.external, true);

    // 发起一次慢扫描，期间并发调用两次 stopItem：第二次必须等待同一 stopPromise 而非抢先标为 stopped
    const slowScan = manager.syncExternalProcesses(dir);
    await new Promise((r) => setTimeout(r, 20));
    const stop1 = manager.stopItem(dir, 'task:api');
    const stop2 = manager.stopItem(dir, 'task:api');
    assert.equal(manager.getWorkspaceSnapshot(dir).items[0].run.status, 'stopping');
    releaseExternalStop();
    await Promise.all([stop1, stop2]);
    assert.equal(terminateCalls, 1);

    releaseSlowScan();
    await slowScan;

    const afterStop = manager.getWorkspaceSnapshot(dir).items[0].run;
    assert.equal(afterStop.status, 'stopped');
    assert.equal(afterStop.external, false);

    // 再次识别到外部进程后从配置移除任务，重新加载不应残留孤儿 activeCount
    await manager.syncExternalProcesses(dir);
    assert.equal(manager.getOverview().find((w) => w.workspaceFolder === dir)?.activeCount, 1);

    writeFileSync(join(dir, '.vscode/tasks.json'), JSON.stringify({ version: '2.0.0', tasks: [] }));
    manager.getWorkspaceSnapshot(dir, { reload: true });
    assert.equal(manager.getOverview().find((w) => w.workspaceFolder === dir)?.activeCount, 0);
  } finally {
    await manager.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('真实外部进程端到端同步：自动发现同目录服务与监听端口、shutdown 不误杀、支持停止与重启接管', {
  skip: process.platform === 'win32',
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-ext-'));
  mkdirSync(join(dir, '.vscode'), { recursive: true });
  const serverScript = join(dir, 'mini-srv.mjs');
  writeFileSync(serverScript, `
    import { createServer } from 'node:http';
    const srv = createServer((_req, res) => res.end('ok'));
    srv.listen(0, '127.0.0.1', () => {
      console.log('MINI_READY http://127.0.0.1:' + srv.address().port);
    });
    const bye = () => srv.close(() => process.exit(0));
    process.on('SIGTERM', bye);
    process.on('SIGINT', bye);
  `);

  writeFileSync(join(dir, '.vscode/tasks.json'), JSON.stringify({
    version: '2.0.0',
    tasks: [
      {
        label: 'mini-api',
        type: 'shell',
        isBackground: true,
        command: 'node ./mini-srv.mjs --role=ext-test',
        problemMatcher: { background: { endsPattern: 'MINI_READY' } },
      },
    ],
  }));

  const spawnExternal = () => new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['./mini-srv.mjs', '--role=ext-test'], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => rejectPromise(new Error(`External child timed out: ${out}`)), 5000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const m = /MINI_READY (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolvePromise({ child, url: m[1] });
      }
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
  });

  const manager = new ProcessManager({ baseEnv: process.env });
  const srv = await startSidecarServer({ manager, uiHtmlPath, port: 0, token: 'ext-tok' });
  const base = `http://127.0.0.1:${srv.port}`;
  const extHandles = [];

  try {
    // 1. 模拟另一对话 Agent 启动外部服务，通过 /api/workspace 自动识别并探测到监听端口
    const ext1 = await spawnExternal();
    extHandles.push(ext1.child);

    const snapRes = await fetch(`${base}/api/workspace?path=${encodeURIComponent(dir)}`, {
      headers: { 'X-Sidecar-Token': 'ext-tok' },
    });
    assert.equal(snapRes.status, 200);
    const snap = await snapRes.json();
    const item = snap.items.find((i) => i.id === 'task:mini-api');
    assert.equal(item.run.status, 'running');
    assert.equal(item.run.external, true);
    assert.equal(item.run.logFile, null);
    assert.equal(item.run.pid, ext1.child.pid);
    assert.ok(item.run.detectedUrls.includes(ext1.url), `expected ${ext1.url} in ${JSON.stringify(item.run.detectedUrls)}`);

    // 2. SessionStart Hook 能自动感知外部运行中服务与端口
    const hookOut = buildSessionStartOutput(snap);
    const msg = hookOut.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(msg, /mini-api \(external, PID /);
    assert.ok(msg.includes(ext1.url));

    // 3. 验证另一个独立 ProcessManager shutdown 时绝不误杀外部进程
    const otherMgr = new ProcessManager({ baseEnv: process.env });
    await otherMgr.syncExternalProcesses(dir);
    await otherMgr.shutdown();
    assert.equal(ext1.child.exitCode, null);

    // 4. 通过面板停止 API 终止外部进程
    const exitP1 = new Promise((r) => ext1.child.once('close', r));
    const stopRes = await fetch(`${base}/api/task/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'ext-tok' },
      body: JSON.stringify({ workspace: dir, id: 'task:mini-api' }),
    });
    assert.equal(stopRes.status, 200);
    const stopBody = await stopRes.json();
    assert.equal(stopBody.run.status, 'stopped');
    assert.equal(stopBody.run.external, false);
    await exitP1;

    // 5. 再起一个外部进程，验证「重启」能先停外部进程再由快捷命令正式接管并产生实时日志
    const ext2 = await spawnExternal();
    extHandles.push(ext2.child);
    await manager.syncExternalProcesses(dir);
    assert.equal(manager.getWorkspaceSnapshot(dir).items[0].run.external, true);

    const exitP2 = new Promise((r) => ext2.child.once('close', r));
    const restartRes = await fetch(`${base}/api/task/restart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'ext-tok' },
      body: JSON.stringify({ workspace: dir, id: 'task:mini-api', wait: true }),
    });
    assert.equal(restartRes.status, 200);
    const restartBody = await restartRes.json();
    await exitP2;
    assert.equal(restartBody.run.status, 'ready');
    assert.equal(restartBody.run.external, false);
    assert.notEqual(restartBody.run.pid, ext2.child.pid);
    assert.ok(restartBody.logs.some((l) => l.text.includes('MINI_READY')));
  } finally {
    for (const c of extHandles) {
      if (c.exitCode === null) {
        try { c.kill('SIGKILL'); } catch {}
      }
    }
    await srv.close();
    await manager.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('appendTaskToWorkspace 保留已有 JSONC 注释、防重名并正确格式化子目录 cwd', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-save-'));
  mkdirSync(join(dir, '.vscode'), { recursive: true });
  const tasksPath = join(dir, '.vscode/tasks.json');
  writeFileSync(tasksPath, `{
  // 顶层注释必须保留
  "version": "2.0.0",
  "tasks": [
    /* 块注释必须保留 */
    {
      "label": "api",
      "type": "shell",
      "command": "go run ."
    } // 行尾注释也必须保留
  ]
}
`);

  try {
    const r1 = appendTaskToWorkspace(dir, {
      label: 'api',
      command: 'node ./server.mjs',
      relativeCwd: 'sub/app',
      isBackground: true,
    });
    assert.equal(r1.task.label, 'api #2');
    assert.equal(r1.task.options.cwd, '${workspaceFolder}/sub/app');

    const raw = readFileSync(tasksPath, 'utf8');
    assert.match(raw, /\/\/ 顶层注释必须保留/);
    assert.match(raw, /\/\* 块注释必须保留 \*\//);
    assert.match(raw, /\/\/ 行尾注释也必须保留/);

    const loaded = loadWorkspaceConfig(dir, process.env);
    assert.equal(loaded.warnings.length, 0);
    assert.equal(loaded.items.length, 2);
    assert.equal(loaded.items[1].label, 'api #2');
    assert.equal(loaded.items[1].relativeCwd, 'sub/app');

    // 验证对无显式 label 的 type="npm" 隐式标签 ("npm: dev") 也能去重不碰撞
    writeFileSync(tasksPath, JSON.stringify({
      version: '2.0.0',
      tasks: [{ type: 'npm', script: 'dev' }],
    }, null, 2));
    const r2 = appendTaskToWorkspace(dir, { label: 'npm: dev', command: 'npm run dev', relativeCwd: '.' });
    assert.equal(r2.task.label, 'npm: dev #2');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverWorkspaceExternalState 过滤系统/IDE 噪声、拒绝跨 Agent/Shell 误攀爬并支持本地便携命令', {
  skip: process.platform === 'win32',
}, async () => {
  assert.equal(isIgnoredUnmanagedCommand('/bin/zsh -l'), true);
  assert.equal(isIgnoredUnmanagedCommand('/Users/roc/go/bin/gopls serve'), true);
  assert.equal(isIgnoredUnmanagedCommand('node /Users/roc/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs'), true);
  assert.equal(isIgnoredUnmanagedCommand('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9222'), true);
  assert.equal(isIgnoredUnmanagedCommand('/Applications/Visual Studio Code.app/Contents/MacOS/Electron --ms-enable-electron-run-as-node'), true);
  assert.equal(isIgnoredUnmanagedCommand('npm run preview'), false);

  const ws = '/tmp/demo-ws';
  const result = await discoverWorkspaceExternalState({
    workspaceFolder: ws,
    items: [],
    ownedPids: [500],
    selfPid: 999999,
    listProcesses: async () => [
      // 合法的 npm -> sh -c -> vite 归并
      { pid: 100, ppid: 1, pgid: 100, stat: 'S', lstart: 'Sun Dec 13 21:00:00 2026', command: '/opt/homebrew/bin/npm run preview' },
      { pid: 101, ppid: 100, pgid: 100, stat: 'S', lstart: 'Sun Dec 13 21:00:00 2026', command: 'sh -c vite preview' },
      { pid: 102, ppid: 101, pgid: 100, stat: 'S', lstart: 'Sun Dec 13 21:00:00 2026', command: '/usr/local/bin/node /tmp/demo-ws/node_modules/.bin/vite preview' },
      // 不可跨过被忽略的 claude 攀爬到外层 npx（应锚定在子进程 402 而非 400）
      { pid: 400, ppid: 1, pgid: 400, stat: 'S', lstart: 'Sun Dec 13 21:00:00 2026', command: 'npx @anthropic-ai/claude-code' },
      { pid: 401, ppid: 400, pgid: 400, stat: 'S', lstart: 'Sun Dec 13 21:00:00 2026', command: 'claude' },
      { pid: 402, ppid: 401, pgid: 400, stat: 'S', lstart: 'Sun Dec 13 21:00:00 2026', command: 'node dev-mock.mjs' },
      // 重挂到 PID 1 但仍属自管 PGID 500 的孙子进程应被排除
      { pid: 505, ppid: 1, pgid: 500, stat: 'S', lstart: 'Sun Dec 13 21:00:00 2026', command: 'node reparented.mjs' },
      // 应被忽略的 LSP 与外部工作区进程
      { pid: 200, ppid: 1, pgid: 200, stat: 'S', lstart: 'Sun Dec 13 21:00:00 2026', command: 'gopls serve' },
      { pid: 300, ppid: 1, pgid: 300, stat: 'S', lstart: 'Sun Dec 13 21:00:00 2026', command: 'node /other/project/server.mjs' },
    ],
    listListening: async () => new Map([
      [102, ['http://127.0.0.1:4173']],
      [402, ['http://127.0.0.1:4180']],
      [505, ['http://127.0.0.1:4190']],
      [200, ['http://127.0.0.1:4174']],
      [300, ['http://127.0.0.1:4175']],
    ]),
    resolveCwds: async () => new Map([
      [100, ws],
      [102, ws],
      [400, ws],
      [402, ws],
      [505, ws],
      [200, ws],
      [300, '/other/project'],
    ]),
  });

  assert.equal(result.unmanaged.length, 2);
  const byPid = new Map(result.unmanaged.map((u) => [u.pid, u]));
  assert.equal(byPid.get(100)?.label, 'npm: preview');
  assert.equal(byPid.get(100)?.compactCommand, 'npm run preview');
  assert.deepEqual(byPid.get(100)?.detectedUrls, ['http://127.0.0.1:4173']);
  // 必须锚定在 402 而非外层 npx (400)，且不含自管 PGID 孙子进程 505
  assert.ok(byPid.has(402));
  assert.equal(byPid.has(400), false);

  // package.json 脚本名按字面量匹配，含 * 通配符的脚本不可误认领其他运行中脚本进程
  const pkgMatch = await discoverWorkspaceExternalState({
    workspaceFolder: ws,
    items: [
      {
        id: 'pkg:build:*',
        source: 'package',
        runnable: true,
        cwd: ws,
        commandPreview: "npm run 'build:*'",
        runSpec: { mode: 'shell', commandLine: "npm run 'build:*'", cwd: ws },
      },
      {
        id: 'pkg:build:prod',
        source: 'package',
        runnable: true,
        cwd: ws,
        commandPreview: 'npm run build:prod',
        runSpec: { mode: 'shell', commandLine: 'npm run build:prod', cwd: ws },
      },
    ],
    ownedPids: [],
    selfPid: 999999,
    listProcesses: async () => [
      { pid: 700, ppid: 1, pgid: 700, stat: 'S', lstart: 'Sun Dec 13 21:00:00 2026', command: 'npm run build:prod' },
    ],
    listListening: async () => new Map(),
    resolveCwds: async () => new Map([[700, ws]]),
  });
  assert.equal(pkgMatch.matched.has('pkg:build:*'), false);
  assert.equal(pkgMatch.matched.get('pkg:build:prod')?.pid, 700);
  assert.equal(byPid.has(505), false);

  // 本地 venv / 大小写敏感二进制路径与含 $ 路径的安全转义
  assert.equal(
    buildPortableTaskCommand('/tmp/demo-ws/.venv/bin/uvicorn main:app', '/tmp/demo-ws', '/tmp/demo-ws'),
    './.venv/bin/uvicorn main:app'
  );
  assert.equal(
    buildPortableTaskCommand('/tmp/demo-ws/bin/MyServer --file /tmp/demo-ws/routes/$id.tsx', '/tmp/demo-ws/sub', '/tmp/demo-ws'),
    '"${workspaceFolder}/bin/MyServer" --file "${workspaceFolder}/routes/\\$id.tsx"'
  );
});

test('工作区未配置的其他活跃进程端到端：自动发现、计入活跃数、stop-all 不误停、一键写入 tasks.json 转正与单条停止', {
  skip: process.platform === 'win32',
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-unmanaged-'));
  mkdirSync(join(dir, 'sub'), { recursive: true });
  const scriptA = join(dir, 'sub/adhoc-a.mjs');
  const scriptB = join(dir, 'adhoc-b.mjs');
  const srvCode = `
    import { createServer } from 'node:http';
    const srv = createServer((_req, res) => res.end('ok'));
    srv.listen(0, '127.0.0.1', () => {
      console.log('ADHOC_UP http://127.0.0.1:' + srv.address().port);
    });
    const bye = () => srv.close(() => process.exit(0));
    process.on('SIGTERM', bye);
    process.on('SIGINT', bye);
  `;
  writeFileSync(scriptA, srvCode);
  writeFileSync(scriptB, srvCode);

  const spawnAdhoc = (script, cwd) => new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [script], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => rejectPromise(new Error(`Adhoc child timed out: ${out}`)), 5000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const m = /ADHOC_UP (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolvePromise({ child, url: m[1] });
      }
    });
    child.once('error', (err) => { clearTimeout(timer); rejectPromise(err); });
  });

  const manager = new ProcessManager({ baseEnv: process.env });
  const srv = await startSidecarServer({ manager, uiHtmlPath, port: 0, token: 'unm-tok' });
  const base = `http://127.0.0.1:${srv.port}`;
  const handles = [];

  try {
    const pA = await spawnAdhoc('./adhoc-a.mjs', join(dir, 'sub'));
    const pB = await spawnAdhoc('./adhoc-b.mjs', dir);
    handles.push(pA.child, pB.child);

    // 1. 即使项目没有任何 .vscode/tasks.json，也能自动发现这两个监听服务并计入活跃数与 SessionStart
    const snapRes = await fetch(`${base}/api/workspace?path=${encodeURIComponent(dir)}`, {
      headers: { 'X-Sidecar-Token': 'unm-tok' },
    });
    const snap = await snapRes.json();
    assert.equal(snap.items.length, 0);
    assert.equal(snap.unmanaged.length, 2);
    const uA = snap.unmanaged.find((u) => u.pid === pA.child.pid);
    const uB = snap.unmanaged.find((u) => u.pid === pB.child.pid);
    assert.ok(uA && uB);
    assert.equal(uA.relativeCwd, 'sub');
    assert.ok(uA.detectedUrls.includes(pA.url));
    assert.equal(manager.getOverview().find((w) => w.workspaceFolder === dir)?.activeCount, 2);

    const hookMsg = buildSessionStartOutput(snap).injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(hookMsg, /unmanaged/);
    assert.ok(hookMsg.includes(pA.url));

    // 2. 顶栏「全部停止」(stop-all) 绝不误停未入库的「其他进程」
    const stopAllRes = await fetch(`${base}/api/workspace/stop-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'unm-tok' },
      body: JSON.stringify({ workspace: dir }),
    });
    assert.equal(stopAllRes.status, 200);
    assert.equal(pA.child.exitCode, null);
    assert.equal(pB.child.exitCode, null);

    // 3. 单条停止未入库进程 pB
    const exitB = new Promise((r) => pB.child.once('close', r));
    const stopBRes = await fetch(`${base}/api/unmanaged/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'unm-tok' },
      body: JSON.stringify({ workspace: dir, id: uB.id }),
    });
    assert.equal(stopBRes.status, 200);
    await exitB;
    assert.equal(pA.child.exitCode, null);

    // 4. 并发两次一键保存 pA 到 .vscode/tasks.json，验证单飞去重不写重复任务且自动转正关联
    const [saveRes1, saveRes2] = await Promise.all([
      fetch(`${base}/api/unmanaged/save-task`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'unm-tok' },
        body: JSON.stringify({ workspace: dir, id: uA.id }),
      }),
      fetch(`${base}/api/unmanaged/save-task`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'unm-tok' },
        body: JSON.stringify({ workspace: dir, id: uA.id }),
      }),
    ]);
    assert.equal(saveRes1.status, 200);
    assert.equal(saveRes2.status, 200);
    const saved = await saveRes1.json();
    assert.ok(saved.taskId);
    assert.equal(saved.snapshot.items.length, 1);
    assert.equal(saved.snapshot.unmanaged.length, 0);
    assert.equal(saved.snapshot.items[0].run.external, true);
    assert.equal(saved.snapshot.items[0].run.pid, pA.child.pid);

    // 5. 转正后可通过标准任务停止接口终止
    const exitA = new Promise((r) => pA.child.once('close', r));
    await manager.stopItem(dir, saved.snapshot.items[0].id);
    await exitA;
  } finally {
    for (const c of handles) {
      if (c.exitCode === null) {
        try { c.kill('SIGKILL'); } catch {}
      }
    }
    await srv.close();
    await manager.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
