import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProcessManager } from '../lib/process-manager.mjs';
import { clearRuntimeInfo, readRuntimeInfo, writeRuntimeInfo } from '../lib/runtime-bridge.mjs';
import { startSidecarServer } from '../lib/server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const uiHtmlPath = join(repoRoot, 'sidecars/runner/ui/index.html');
const mcpEntry = join(repoRoot, 'mcp/server.mjs');
const hookEntry = join(repoRoot, 'scripts/session-start.mjs');

/**
 * 通过 stdio 向真实 MCP 子进程收发 JSON-RPC 2.0 消息的轻量测试桩。
 */
function spawnMcpClient(env) {
  const child = spawn(process.execPath, [mcpEntry], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const waiters = new Map();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && waiters.has(msg.id)) {
        const resolveFn = waiters.get(msg.id);
        waiters.delete(msg.id);
        resolveFn(msg);
      }
    }
  });

  let nextId = 1;
  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          rejectPromise(new Error(`MCP request timeout: ${method}`));
        }, 10_000);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    close() {
      child.kill('SIGTERM');
    },
  };
}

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
    const mode = statSync(runtimeFile).mode & 0o777;
    assert.equal(mode, 0o600);

    const read = readRuntimeInfo(env);
    assert.equal(read.port, 43210);
    assert.equal(read.token, 'tok-xyz');

    // 其他 PID 尝试清理不应删除当前实例记录
    clearRuntimeInfo(process.pid + 99999, env);
    assert.equal(existsSync(runtimeFile), true);

    // 匹配 PID 后正常清理
    clearRuntimeInfo(process.pid, env);
    assert.equal(existsSync(runtimeFile), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP Server、Sidecar SSE、SessionStart Hook 与源码文件安全解析端到端联动', async () => {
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
          command: `${process.execPath} -e "console.log('BOOT_OK Local: http://127.0.0.1:19090/'); setInterval(()=>{}, 1000);"`,
          problemMatcher: { background: { endsPattern: 'BOOT_OK' } },
        },
        {
          label: 'broken',
          type: 'shell',
          command: `${process.execPath} -e "console.error('boom at src/main.go:1'); process.exit(2);"`,
        },
      ],
    })
  );

  const token = 'link-secret-token';
  const env = { ...process.env, AGY_RUN_RUNTIME_FILE: runtimeFile };
  const manager = new ProcessManager({ baseEnv: process.env });
  const srv = await startSidecarServer({ manager, uiHtmlPath, port: 0, token });
  writeRuntimeInfo({ port: srv.port, token, pid: process.pid }, env);

  const mcp = spawnMcpClient(env);
  const sseAbort = new AbortController();

  try {
    // 1. 无活跃任务时 SessionStart Hook 应返回空对象（零噪音）
    const idleHook = await runHookProcess({ workspacePaths: [wsDir] }, env);
    assert.deepEqual(idleHook, {});

    // 2. 订阅 Sidecar SSE 监听 Agent 动作与状态同步
    const sseRes = await fetch(`http://127.0.0.1:${srv.port}/api/events?workspace=${encodeURIComponent(wsDir)}`, {
      headers: { 'X-Sidecar-Token': token },
      signal: sseAbort.signal,
    });
    const sseReader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    const pumpSse = (async () => {
      try {
        while (true) {
          const { value, done } = await sseReader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
        }
      } catch {}
    })();

    // 3. MCP 握手与工具列表
    const initResp = await mcp.request('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(initResp.result.serverInfo.name, 'agy-run');

    const listToolsResp = await mcp.request('tools/list');
    const toolNames = listToolsResp.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, ['list_tasks', 'start_task', 'stop_task', 'restart_task', 'stop_all_tasks', 'get_task_logs']);

    // 4. 通过 MCP 启动后台服务（支持直接传 label "api"）
    const startResp = await mcp.request('tools/call', {
      name: 'start_task',
      arguments: { workspace: wsDir, id: 'api', wait: true },
    });
    assert.notEqual(startResp.result.isError, true);
    assert.match(startResp.result.content[0].text, /status=ready/);
    assert.match(startResp.result.content[0].text, /http:\/\/127\.0\.0\.1:19090\//);

    // 5. 读取过滤后的日志
    const logsResp = await mcp.request('tools/call', {
      name: 'get_task_logs',
      arguments: { workspace: wsDir, id: 'api', filter: 'BOOT_OK' },
    });
    assert.match(logsResp.result.content[0].text, /BOOT_OK/);

    // 6. 触发一个失败任务后，验证 SessionStart Hook 同时感知运行中服务与失败任务
    const failResp = await mcp.request('tools/call', {
      name: 'start_task',
      arguments: { workspace: wsDir, id: 'broken', wait: true },
    });
    assert.equal(failResp.result.isError, true);

    const activeHook = await runHookProcess({ workspacePaths: [wsDir] }, env);
    const injected = activeHook.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(injected, /api \(ready, http:\/\/127\.0\.0\.1:19090\/\)/);
    assert.match(injected, /最近失败: broken/);

    // 7. 通过 MCP 重启再停止，并确认 UI SSE 收到 agent-action 联动事件
    const restartResp = await mcp.request('tools/call', {
      name: 'restart_task',
      arguments: { workspace: wsDir, id: 'api', wait: true },
    });
    assert.match(restartResp.result.content[0].text, /status=ready/);

    const stopResp = await mcp.request('tools/call', {
      name: 'stop_task',
      arguments: { workspace: wsDir, id: 'api' },
    });
    assert.match(stopResp.result.content[0].text, /status=stopped/);

    await new Promise((r) => setTimeout(r, 120));
    assert.match(sseBuffer, /event: agent-action/);
    assert.match(sseBuffer, /"action":"start"/);
    assert.match(sseBuffer, /"action":"restart"/);
    assert.match(sseBuffer, /"action":"stop"/);

    // 8. 源码文件解析接口：工作区内放行，越界路径拒绝
    const okFileRes = await fetch(
      `http://127.0.0.1:${srv.port}/api/resolve-file?workspace=${encodeURIComponent(wsDir)}&file=src/main.go`,
      { headers: { 'X-Sidecar-Token': token } }
    );
    const okFile = await okFileRes.json();
    assert.equal(okFile.found, true);
    assert.equal(okFile.path, join(wsDir, 'src/main.go'));

    const escapeRes = await fetch(
      `http://127.0.0.1:${srv.port}/api/resolve-file?workspace=${encodeURIComponent(wsDir)}&file=../../../../etc/hosts`,
      { headers: { 'X-Sidecar-Token': token } }
    );
    const escapeFile = await escapeRes.json();
    assert.equal(escapeFile.found, false);
    assert.equal(escapeFile.path, null);

    sseAbort.abort();
    await pumpSse;
  } finally {
    sseAbort.abort();
    mcp.close();
    clearRuntimeInfo(process.pid, env);
    await srv.close();
    await manager.shutdown();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
