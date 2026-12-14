import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProcessManager } from '../lib/process-manager.mjs';
import { clearRuntimeInfo, readRuntimeInfo, resolveLogDir, resolveRuntimeFilePath, writeRuntimeInfo } from '../lib/runtime-bridge.mjs';
import { startSidecarServer } from '../lib/server.mjs';
import { buildSessionStartOutput, isTurnStartInvocation } from '../scripts/session-start.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const uiHtmlPath = join(repoRoot, 'sidecars/runner/ui/index.html');
const hookEntry = join(repoRoot, 'scripts/session-start.mjs');

function runHookProcess(inputObj, env) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [hookEntry], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let errText = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      rejectPromise(new Error(`Hook process timed out. stderr: ${errText}`));
    }, 10_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { errText += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        assert.equal(code, 0, `Hook exited with ${code}, stderr: ${errText}`);
        resolvePromise(JSON.parse(out));
      } catch (err) {
        rejectPromise(err);
      }
    });
    child.stdin.end(JSON.stringify(inputObj));
  });
}

test('runtime-bridge 以 0600 写入且清理时按 PID 防竞态误删', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agy-run-rt-'));
  const runtimeFile = join(tmpDir, 'runtime.json');
  const env = { ...process.env, AGY_RUN_RUNTIME_FILE: runtimeFile };

  try {
    writeRuntimeInfo({ port: 43210, token: 'tok-xyz', pid: process.pid }, env);
    if (process.platform !== 'win32') {
      const mode = statSync(runtimeFile).mode & 0o777;
      assert.equal(mode, 0o600);
    }
    assert.equal(resolveLogDir(env), join(tmpDir, 'logs'));

    const read = readRuntimeInfo(env);
    assert.equal(read.port, 43210);
    assert.equal(read.token, 'tok-xyz');

    // 其他 PID 尝试清理不应删除当前实例记录
    clearRuntimeInfo(process.pid + 99999, env);
    assert.equal(existsSync(runtimeFile), true);

    // 匹配 PID 后正常清理
    clearRuntimeInfo(process.pid, env);
    assert.equal(existsSync(runtimeFile), false);

    // 校验 GEMINI_HOME 与自定义 PLUGIN_ROOT 目录名推导
    const customGemini = join(tmpDir, 'custom-gemini');
    const customRuntime = join(customGemini, 'antigravity', 'sidecar_data', 'custom-dir-id', 'runner', 'data', 'runtime.json');
    mkdirSync(dirname(customRuntime), { recursive: true });
    writeFileSync(customRuntime, '{}', 'utf8');
    assert.equal(
      resolveRuntimeFilePath({ GEMINI_HOME: customGemini, PLUGIN_ROOT: join(tmpDir, 'custom-dir-id') }),
      customRuntime
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Sidecar 日志镜像、SessionStart 按需注入与源码文件安全解析端到端联动', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agy-run-link-'));
  const wsDir = join(tmpDir, 'demo-app');
  const runtimeFile = join(tmpDir, 'runtime.json');
  mkdirSync(join(wsDir, '.vscode'), { recursive: true });
  mkdirSync(join(wsDir, 'src'), { recursive: true });
  writeFileSync(join(wsDir, 'src/main.go'), 'package main\n');
  writeFileSync(
    join(wsDir, '.vscode/tasks.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [
        {
          label: 'api',
          type: 'shell',
          isBackground: true,
          command: `"${process.execPath}" -e "console.log('\\x1b[32mBOOT_OK\\x1b[0m Local: http://127.0.0.1:19090/'); setInterval(()=>{}, 1000);"`,
          problemMatcher: { background: { endsPattern: 'BOOT_OK' } },
        },
        {
          label: 'broken',
          type: 'shell',
          command: `"${process.execPath}" -e "console.error('boom at src/main.go:1'); process.exit(2);"`,
        },
      ],
    })
  );

  const token = 'link-secret-token';
  const env = { ...process.env, AGY_RUN_RUNTIME_FILE: runtimeFile };
  const manager = new ProcessManager({ baseEnv: process.env, logDir: resolveLogDir(env) });
  const srv = await startSidecarServer({ manager, uiHtmlPath, port: 0, token });
  writeRuntimeInfo({ port: srv.port, token, pid: process.pid }, env);

  try {
    // 1. 无活跃或失败任务时 SessionStart Hook 返回空对象（0 token 零噪音）
    const idleHook = await runHookProcess({ workspacePaths: [wsDir] }, env);
    assert.deepEqual(idleHook, {});

    // 2. 启动后台服务并触发一个失败任务，验证纯文本日志落盘（已剥离 ANSI 且 0600 权限）
    const apiRun = await manager.startItem(wsDir, 'task:api');
    assert.equal(apiRun.status, 'ready');
    assert.ok(apiRun.logFile && existsSync(apiRun.logFile));
    if (process.platform !== 'win32') {
      assert.equal(statSync(apiRun.logFile).mode & 0o777, 0o600);
    }
    const apiLogText = readFileSync(apiRun.logFile, 'utf8');
    assert.match(apiLogText, /BOOT_OK Local: http:\/\/127\.0\.0\.1:19090\//);
    assert.doesNotMatch(apiLogText, /\u001B\[/);

    await assert.rejects(() => manager.startItem(wsDir, 'task:broken'));
    const snap = manager.getWorkspaceSnapshot(wsDir);
    const brokenItem = snap.items.find((i) => i.id === 'task:broken');
    assert.ok(brokenItem?.run?.logFile && existsSync(brokenItem.run.logFile));
    assert.match(readFileSync(brokenItem.run.logFile, 'utf8'), /boom at src\/main\.go:1/);

    // 3. SessionStart Hook 精准注入运行中服务、失败任务及可直接 read_file 的日志路径
    const activeHook = await runHookProcess({ workspacePaths: [wsDir] }, env);
    const injected = activeHook.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(injected, /Running: api \(ready, http:\/\/127\.0\.0\.1:19090\/, log: /);
    assert.match(injected, /Failed: broken \(.*log: /);
    assert.match(injected, /read_file/);
    assert.doesNotMatch(injected, /agy-run_tasks/);

    // 3b. 多根工作区快照合并输出
    const multiOut = buildSessionStartOutput([
      { workspaceName: 'app-a', items: [{ kind: 'service', label: 'api', run: { status: 'running', detectedUrls: ['http://127.0.0.1:8080'] } }], unmanaged: [] },
      { workspaceName: 'app-b', items: [], unmanaged: [{ label: 'worker', pid: 99, detectedUrls: [] }] },
    ]);
    const multiMsg = multiOut.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(multiMsg, /Workspace app-a/);
    assert.match(multiMsg, /Workspace app-b/);

    // 4. 清空日志时同步删除磁盘上的日志文件
    const oldBrokenLog = brokenItem.run.logFile;
    manager.clearLogs(wsDir, 'task:broken');
    assert.equal(existsSync(oldBrokenLog), false);

    // 5. 源码文件解析接口：工作区内放行，越界路径拒绝
    const okFileRes = await fetch(
      `http://127.0.0.1:${srv.port}/api/resolve-file?workspace=${encodeURIComponent(wsDir)}&file=src/main.go`,
      { headers: { 'X-Sidecar-Token': token } }
    );
    const okFile = await okFileRes.json();
    assert.equal(okFile.found, true);
    assert.equal(okFile.path, realpathSync(join(wsDir, 'src/main.go')));

    const escapeRes = await fetch(
      `http://127.0.0.1:${srv.port}/api/resolve-file?workspace=${encodeURIComponent(wsDir)}&file=../../../../etc/hosts`,
      { headers: { 'X-Sidecar-Token': token } }
    );
    const escapeFile = await escapeRes.json();
    assert.equal(escapeFile.found, false);
    assert.equal(escapeFile.path, null);

    // 5b. 工作区内指向外部文件的软链接也必须拒绝
    if (process.platform !== 'win32') {
      const outsideFile = join(tmpDir, 'outside-secret.txt');
      writeFileSync(outsideFile, 'secret\n');
      symlinkSync(outsideFile, join(wsDir, 'src/leak.txt'));
      const symRes = await fetch(
        `http://127.0.0.1:${srv.port}/api/resolve-file?workspace=${encodeURIComponent(wsDir)}&file=src/leak.txt`,
        { headers: { 'X-Sidecar-Token': token } }
      );
      const symBody = await symRes.json();
      assert.equal(symBody.found, false);
      assert.equal(symBody.path, null);
    }

    await manager.stopItem(wsDir, 'task:api');
  } finally {
    clearRuntimeInfo(process.pid, env);
    await srv.close();
    await manager.shutdown();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isTurnStartInvocation 仅放行 invocationNum === 0 及 proto3 零值省略', () => {
  assert.equal(isTurnStartInvocation({ invocationNum: 0 }), true);
  assert.equal(isTurnStartInvocation({}), true);
  assert.equal(isTurnStartInvocation({ invocationNum: undefined }), true);
  assert.equal(isTurnStartInvocation({ invocationNum: null }), true);
  assert.equal(isTurnStartInvocation({ invocationNum: 1 }), false);
  assert.equal(isTurnStartInvocation({ invocationNum: 5 }), false);
  assert.equal(isTurnStartInvocation({ invocationNum: -1 }), false);
  assert.equal(isTurnStartInvocation({ invocationNum: 1.5 }), false);
  assert.equal(isTurnStartInvocation({ invocationNum: '0' }), false);
});

test('PreInvocation 每轮开场增量同步：仅活跃/失败且状态变更时注入，空闲与续调零负担', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agy-run-preinv-'));
  const wsDir = join(tmpDir, 'demo-app');
  const artDir = join(tmpDir, 'artifacts');
  const stateFile = join(artDir, 'scratch', '.agy-run-hook-state.json');
  const runtimeFile = join(tmpDir, 'runtime.json');
  mkdirSync(join(wsDir, '.vscode'), { recursive: true });
  mkdirSync(artDir, { recursive: true });
  const checkScript = join(wsDir, 'check.mjs');
  writeFileSync(checkScript, "console.error('build failed'); process.exit(1);\n");
  writeFileSync(
    join(wsDir, '.vscode/tasks.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [
        {
          label: 'api',
          type: 'shell',
          isBackground: true,
          command: `"${process.execPath}" -e "console.log('BOOT_OK http://127.0.0.1:19191/'); setInterval(()=>{}, 1000);"`,
          problemMatcher: { background: { endsPattern: 'BOOT_OK' } },
        },
        {
          label: 'broken',
          type: 'shell',
          command: `"${process.execPath}" "${checkScript}"`,
        },
      ],
    })
  );

  const token = 'preinv-secret-token';
  const env = { ...process.env, AGY_RUN_RUNTIME_FILE: runtimeFile, PLUGIN_ROOT: repoRoot };
  const manager = new ProcessManager({ baseEnv: process.env, logDir: resolveLogDir(env) });
  const srv = await startSidecarServer({ manager, uiHtmlPath, port: 0, token });
  writeRuntimeInfo({ port: srv.port, token, pid: process.pid }, env);

  const baseInput = {
    conversationId: 'conv-1',
    artifactDirectoryPath: artDir,
    workspacePaths: [wsDir],
  };

  try {
    // 1. 会话开场与第 1 轮开场均空闲：返回 {} 且不在 scratch 目录产生任何状态文件
    const startIdle = await runHookProcess({ ...baseInput, hookEventName: 'SessionStart' }, env);
    assert.deepEqual(startIdle, {});
    const preIdle = await runHookProcess({ ...baseInput, hookEventName: 'PreInvocation', invocationNum: 0 }, env);
    assert.deepEqual(preIdle, {});
    assert.equal(existsSync(stateFile), false);

    // 2. 会话启动后用户新运行服务 api：下一轮开场（invocationNum=0）应立即感知并记录 0600 哈希指纹
    await manager.startItem(wsDir, 'task:api');

    // 2a. 单轮内工具续调（invocationNum > 0）必须直接静默跳过
    const midTurn = await runHookProcess({ ...baseInput, hookEventName: 'PreInvocation', invocationNum: 1 }, env);
    assert.deepEqual(midTurn, {});
    assert.equal(existsSync(stateFile), false);

    // 2b. 每轮开场（invocationNum=0）命中新增运行服务并注入
    const turn2 = await runHookProcess({ ...baseInput, hookEventName: 'PreInvocation', invocationNum: 0 }, env);
    const turn2Msg = turn2.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(turn2Msg, /Running: api \(ready, http:\/\/127\.0\.0\.1:19191\/, log: /);
    assert.equal(existsSync(stateFile), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(stateFile).mode & 0o777, 0o600);
    }

    // 3. 下一轮开场状态未变化：直接返回 {}（兼容 invocationNum=0 显式传值与 proto3 省略零值）
    const turn3 = await runHookProcess({ ...baseInput, hookEventName: 'PreInvocation', invocationNum: 0 }, env);
    assert.deepEqual(turn3, {});
    const turn3Omitted = await runHookProcess({ ...baseInput, hookEventName: 'PreInvocation' }, env);
    assert.deepEqual(turn3Omitted, {});

    // 4. 新会话开场（conv-2）SessionStart 已注入后，紧跟其后的第 1 轮 PreInvocation 不应重复注入
    const conv2Start = await runHookProcess({
      ...baseInput,
      conversationId: 'conv-2',
      hookEventName: 'SessionStart',
    }, env);
    assert.match(conv2Start.injectSteps?.[0]?.systemMessage?.systemMessage || '', /Running: api/);
    const conv2Turn1 = await runHookProcess({
      ...baseInput,
      conversationId: 'conv-2',
      hookEventName: 'PreInvocation',
      invocationNum: 0,
    }, env);
    assert.deepEqual(conv2Turn1, {});

    // 5. 会话中途新增失败任务：状态指纹变化，下一轮开场增量同步最新状态
    await assert.rejects(() => manager.startItem(wsDir, 'task:broken'));
    const turn4 = await runHookProcess({ ...baseInput, hookEventName: 'PreInvocation', invocationNum: 0 }, env);
    const turn4Msg = turn4.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(turn4Msg, /Running: api/);
    assert.match(turn4Msg, /Failed: broken/);

    // 5b. 再次无变化则继续静默
    const turn5 = await runHookProcess({ ...baseInput, hookEventName: 'PreInvocation', invocationNum: 0 }, env);
    assert.deepEqual(turn5, {});

    // 6. 停止服务且失败任务修复重跑成功后恢复真正空闲：返回 {} 并自动清理 conv-1 的指纹记录
    await manager.stopItem(wsDir, 'task:api');
    writeFileSync(checkScript, "console.log('build ok'); process.exit(0);\n");
    await manager.startItem(wsDir, 'task:broken');
    const turn6Idle = await runHookProcess({ ...baseInput, hookEventName: 'PreInvocation', invocationNum: 0 }, env);
    assert.deepEqual(turn6Idle, {});

    // 6b. 清理 conv-2 后整个状态文件应自动删除，不留残余
    const conv2Idle = await runHookProcess({
      ...baseInput,
      conversationId: 'conv-2',
      hookEventName: 'PreInvocation',
      invocationNum: 0,
    }, env);
    assert.deepEqual(conv2Idle, {});
    assert.equal(existsSync(stateFile), false);

    // 7. 空闲后再重新启动服务：验证 hooks.json 真实内联命令入口（invocationNum=1 静默，invocationNum=0 注入）
    await manager.startItem(wsDir, 'task:api');
    const hooksCfg = JSON.parse(readFileSync(join(repoRoot, 'hooks.json'), 'utf8'));
    const preCmd = hooksCfg?.['agy-run-status']?.PreInvocation?.[0]?.command;
    assert.ok(typeof preCmd === 'string' && preCmd.length > 0);
    // 使用 shell: true 让 Node 在 Windows 自动走 cmd /d /s /c + windowsVerbatimArguments，避免把内联引号转义破坏
    const runShellHook = (payload) => new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(preCmd, {
        shell: true,
        cwd: repoRoot,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      let errText = '';
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        rejectPromise(new Error(`Shell hook timed out. stderr: ${errText}`));
      }, 10_000);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { errText += chunk; });
      child.on('error', (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        try {
          assert.equal(code, 0, `Shell hook exited with ${code}, stderr: ${errText}`);
          resolvePromise(JSON.parse(out));
        } catch (err) {
          rejectPromise(err);
        }
      });
      child.stdin.end(JSON.stringify(payload));
    });
    const skippedViaHooksJson = await runShellHook({ ...baseInput, invocationNum: 1 });
    assert.deepEqual(skippedViaHooksJson, {});
    const restartOut = await runShellHook({ ...baseInput, invocationNum: 0 });
    assert.match(restartOut.injectSteps?.[0]?.systemMessage?.systemMessage || '', /Running: api/);

    await manager.stopItem(wsDir, 'task:api');
  } finally {
    clearRuntimeInfo(process.pid, env);
    await srv.close();
    await manager.shutdown();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
