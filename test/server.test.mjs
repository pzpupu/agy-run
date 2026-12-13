import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProcessManager } from '../lib/process-manager.mjs';
import { startSidecarServer } from '../lib/server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const uiHtmlPath = resolve(__dirname, '../sidecars/runner/ui/index.html');

test('Sidecar HTTP 服务校验 token、提供 API 与 SSE 实时推送', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vscode-tasks-srv-'));
  mkdirSync(join(dir, '.vscode'), { recursive: true });
  writeFileSync(
    join(dir, '.vscode/tasks.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [
        {
          label: 'echo-hello',
          type: 'shell',
          command: `${process.execPath} -e "console.log('HELLO_SSE')"`,
        },
      ],
    })
  );

  const token = 'test-secret-token-123';
  const opened = [];
  const manager = new ProcessManager({ baseEnv: process.env });
  const srv = await startSidecarServer({
    manager,
    uiHtmlPath,
    port: 0,
    token,
    openUrl: async (u) => { opened.push(u); },
  });

  const base = `http://127.0.0.1:${srv.port}`;

  try {
    // 1. 静态页面可访问
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /VS Code Tasks/);

    // 2. 无 token 访问 API 被拒绝
    const unauthRes = await fetch(`${base}/api/workspace?path=${encodeURIComponent(dir)}`);
    assert.equal(unauthRes.status, 401);

    // 3. 携带正确 token 可获取快照
    const snapRes = await fetch(`${base}/api/workspace?path=${encodeURIComponent(dir)}`, {
      headers: { 'X-Sidecar-Token': token },
    });
    assert.equal(snapRes.status, 200);
    const snap = await snapRes.json();
    assert.equal(snap.items.length, 1);
    assert.equal(snap.items[0].id, 'task:echo-hello');

    // 4. 订阅 SSE 并触发任务执行，验证能收到实时 log 与 succeeded 状态
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${base}/api/events?workspace=${encodeURIComponent(dir)}`, {
      headers: { 'X-Sidecar-Token': token },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    const startRes = await fetch(`${base}/api/task/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
      body: JSON.stringify({ workspace: dir, id: 'task:echo-hello', wait: true }),
    });
    assert.equal(startRes.status, 200);

    let sseText = '';
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && (!sseText.includes('HELLO_SSE') || !sseText.includes('"succeeded"'))) {
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
    }
    sseAbort.abort();
    assert.match(sseText, /HELLO_SSE/);
    assert.match(sseText, /"succeeded"/);

    // 5. open-url 拒绝非法协议
    const badUrlRes = await fetch(`${base}/api/open-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
      body: JSON.stringify({ url: 'file:///etc/passwd' }),
    });
    assert.equal(badUrlRes.status, 400);
    assert.equal(opened.length, 0);
  } finally {
    await srv.close();
    await manager.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
