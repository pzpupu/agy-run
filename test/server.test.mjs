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
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-srv-'));
  mkdirSync(join(dir, '.vscode'), { recursive: true });
  writeFileSync(
    join(dir, '.vscode/tasks.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [
        {
          label: 'echo-hello',
          type: 'shell',
          command: `"${process.execPath}" -e "console.log('HELLO_SSE')"`,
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
    // 1. 静态页面与根相对白名单前端脚本可访问，不发送会拦截宿主 SafeContentFrame 的 HTTP CSP 头
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('content-security-policy'), null);
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer');
    const htmlBody = await htmlRes.text();
    assert.match(htmlBody, /agy-run/);
    assert.match(htmlBody, /frame-src 'none'; child-src 'none'/);

    const cssRes = await fetch(`${base}/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/);

    const appJsRes = await fetch(`${base}/app.js`);
    assert.equal(appJsRes.status, 200);
    assert.match(appJsRes.headers.get('content-type') || '', /application\/javascript/);

    // 非白名单静态路径必须被拦截，禁止路径穿越
    const traversalRes = await fetch(`${base}/../main.mjs`, {
      headers: { 'X-Sidecar-Token': token },
    });
    assert.equal(traversalRes.status, 404);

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

    // 6. /_sidecar/send-message 缺少 conversationId 时直接返回 400，避免透传空 recipientId
    const emptyConvRes = await fetch(`${base}/_sidecar/send-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
      body: JSON.stringify({ conversationId: '', message: 'hello' }),
    });
    assert.equal(emptyConvRes.status, 400);
  } finally {
    await srv.close();
    await manager.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sidecar SSE 强制连接数上限并驱逐最早连接，防止耗尽浏览器 HTTP/1.1 连接池', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-sse-cap-'));
  const token = 'cap-secret-token';
  const manager = new ProcessManager({ baseEnv: process.env });
  const srv = await startSidecarServer({ manager, uiHtmlPath, port: 0, token });
  const base = `http://127.0.0.1:${srv.port}`;
  const ctrls = [];

  const openSse = async () => {
    const ctrl = new AbortController();
    ctrls.push(ctrl);
    const res = await fetch(`${base}/api/events?workspace=${encodeURIComponent(dir)}`, {
      headers: { 'X-Sidecar-Token': token },
      signal: ctrl.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    return { ctrl, reader };
  };

  try {
    // 1. 建立 4 条 SSE 后再建立第 5 条，最早的第 1 条应收到 superseded 并自然关闭
    const c1 = await openSse();
    const c2 = await openSse();
    const c3 = await openSse();
    const c4 = await openSse();
    const c5 = await openSse();

    const decoder = new TextDecoder();
    let c1Tail = '';
    while (true) {
      const { value, done } = await c1.reader.read();
      if (value) c1Tail += decoder.decode(value, { stream: true });
      if (done) break;
    }
    assert.match(c1Tail, /event: superseded/);

    // 2. 主动断开 c2 后再建 c6，服务端应精准回收 c2，不会误驱逐仍在活跃的 c3
    c2.ctrl.abort();
    await new Promise((r) => setTimeout(r, 80));
    const c6 = await openSse();

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);

    // 验证 c3 未被误驱逐（在短暂等待内保持挂起而非 EOF）
    const c3Race = await Promise.race([
      c3.reader.read().then((r) => (r.done ? 'closed' : 'data')),
      new Promise((r) => setTimeout(() => r('still-open'), 120)),
    ]);
    assert.equal(c3Race, 'still-open');

    // 清理未读句柄
    void c4;
    void c5;
    void c6;
  } finally {
    for (const c of ctrls) c.abort();
    await srv.close();
    await manager.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
