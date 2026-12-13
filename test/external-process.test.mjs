import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  matchCommandTokens,
  matchSimpleGlob,
  normalizeCommandTokens,
  parseListeningEndpointToUrl,
  terminateExternalProcessTree,
} from '../lib/external-process.mjs';
import { ProcessManager } from '../lib/process-manager.mjs';
import { startSidecarServer } from '../lib/server.mjs';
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
    assert.match(msg, /mini-api \(外部运行中, PID /);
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
