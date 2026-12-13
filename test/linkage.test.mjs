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
import { buildSessionStartOutput } from '../scripts/session-start.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const uiHtmlPath = join(repoRoot, 'sidecars/runner/ui/index.html');
const hookEntry = join(repoRoot, 'scripts/session-start.mjs');

function runHookProcess(inputObj, env) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [hookEntry], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      assert.equal(code, 0);
      resolvePromise(JSON.parse(out));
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
