/**
 * Sidecar 本地 HTTP + SSE 服务。
 * 职责：
 * 1. 仅监听 127.0.0.1（使用宿主注入的 ANTIGRAVITY_SIDECAR_WEB_PORT）；
 * 2. 提供前端页面（/）、官方桥梁脚本（/preload.js）及受 token 保护的任务控制与 SSE 实时事件 API；
 * 3. 兼容转发 /_sidecar/* 到 Antigravity agentapi，以支持前端通过 window.sidecar.agent 与当前对话联动。
 */

import { execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { openExternalUrl, stripAnsi } from './process-manager.mjs';

const MAX_BODY_BYTES = 64 * 1024;
const SSE_HEARTBEAT_MS = 20_000;
const SSE_EVICT_DESTROY_MS = 1000;
const EXTERNAL_POLL_MS = 3500;
const WORKSPACE_SYNC_BUDGET_MS = 650;
// Chromium 单源 HTTP/1.1 并发连接上限为 6；服务端硬限 SSE 最多 4 条（前端隐藏页已自动断连），
// 可支持 4 个同时可见面板实时推送，同时稳定保留至少 2 个槽位供页面与并发控制 API 使用
const MAX_SSE_CLIENTS = 4;

// 严格白名单托管前端静态资源（禁止任意路径遍历，且便于启用无 inline-script 的 CSP）
const UI_STATIC_ASSETS = new Map([
  ['/ui/styles.css', { file: 'styles.css', contentType: 'text/css; charset=utf-8' }],
  ['/ui/app.mjs', { file: 'app.mjs', contentType: 'application/javascript; charset=utf-8' }],
  ['/ui/i18n.mjs', { file: 'i18n.mjs', contentType: 'application/javascript; charset=utf-8' }],
  ['/ui/view-model.mjs', { file: 'view-model.mjs', contentType: 'application/javascript; charset=utf-8' }],
]);

// 不设 frame-ancestors 'none'，因为 Antigravity 宿主通过 iframe/webview 嵌入 Sidecar 页面
const UI_HTML_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
].join('; ');

const COMMON_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

/**
 * 定位 Antigravity 官方随宿主分发的 sidecar_sdk/preload.js。
 *
 * @param {Record<string, string | undefined>} env 环境变量
 * @returns {string} preload.js 源码文本（未找到时返回空字符串）
 */
function loadPreloadJs(env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR && join(resolve(env.ANTIGRAVITY_APP_DATA_DIR), 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    env.GEMINI_HOME && join(resolve(env.GEMINI_HOME), 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ].filter(Boolean);
  for (const filePath of candidates) {
    if (existsSync(filePath)) {
      try {
        return readFileSync(filePath, 'utf8');
      } catch {
        // 尝试下一候选路径
      }
    }
  }
  return '';
}

/**
 * 常量时间校验 Sidecar 请求令牌（防止本地其他进程越权触发任务执行）。
 *
 * @param {import('node:http').IncomingMessage} req 请求对象
 * @param {URL} url 解析后的 URL
 * @param {string} expectedToken 宿主下发的 ANTIGRAVITY_SIDECAR_UI_TOKEN
 * @returns {boolean}
 */
function verifyToken(req, url, expectedToken) {
  if (!expectedToken) return true;
  const rawHeader = req.headers['x-sidecar-token'];
  const provided = String((Array.isArray(rawHeader) ? rawHeader[0] : rawHeader) || url.searchParams.get('token') || '');
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 读取并解析有限长度的 JSON 请求体。
 *
 * @param {import('node:http').IncomingMessage} req 请求对象
 * @returns {Promise<Record<string, any>>}
 */
function readJsonBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > MAX_BODY_BYTES) {
        rejectPromise(new Error('请求体超出大小限制'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(raw));
      } catch {
        rejectPromise(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', rejectPromise);
  });
}

/**
 * 异步调用 Antigravity agentapi CLI（供 /_sidecar/* 桥梁端点使用），
 * 避免 preload.js 启动期查询会话元数据时同步阻塞 Sidecar HTTP 事件循环。
 *
 * @param {string[]} args agentapi 子命令参数
 * @param {string | undefined} projectId 可选项目 ID
 * @param {Record<string, string | undefined>} env 宿主环境
 * @returns {Promise<object>}
 */
function execAgentApi(args, projectId, env) {
  const execEnv = { ...env };
  if (projectId) {
    execEnv.ANTIGRAVITY_PROJECT_ID = projectId;
  }
  const exe = env.ANTIGRAVITY_AGENTAPI_EXE;
  const file = exe || 'agentapi';
  const fullArgs = exe ? ['agentapi', ...args] : args;
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(file, fullArgs, {
      encoding: 'utf8',
      env: execEnv,
      timeout: 15_000,
    }, (err, stdout) => {
      if (err) {
        rejectPromise(err);
        return;
      }
      const trimmed = String(stdout || '').trim();
      if (!trimmed) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(trimmed));
      } catch (parseErr) {
        rejectPromise(parseErr);
      }
    });
  });
}

/**
 * 发送 JSON 响应。
 */
function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...COMMON_SECURITY_HEADERS,
  });
  res.end(JSON.stringify(payload));
}

/**
 * 启动 Sidecar Web UI 与控制 API 服务器。
 *
 * @param {{
 *   manager: import('./process-manager.mjs').ProcessManager,
 *   uiHtmlPath: string,
 *   port?: number,
 *   token?: string,
 *   env?: Record<string, string | undefined>,
 *   openUrl?: (url: string) => Promise<void>
 * }} options
 * @returns {Promise<{server: import('node:http').Server, port: number, close: () => Promise<void>}>}
 */
export function startSidecarServer({
  manager,
  uiHtmlPath,
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  env = process.env,
  openUrl = openExternalUrl,
}) {
  const expectedToken = typeof token === 'string' ? token.trim() : '';
  const uiDir = dirname(resolve(uiHtmlPath));
  const preloadJs = loadPreloadJs(env);
  const sseClients = new Set(); // { res, workspaceFolder, heartbeat, cleanup }

  /**
   * 主动驱逐最早建立的 SSE 连接并发送 superseded 事件，避免后台缓存的 iframe 耗尽浏览器 HTTP/1.1 连接池；
   * 若远端已被浏览器冻结导致写入背压滞留，1s 后强制销毁底层 socket 以保证释放连接槽位。
   */
  const evictOldestSseClient = () => {
    const oldest = sseClients.values().next().value;
    if (!oldest) return;
    oldest.cleanup();
    const targetRes = oldest.res;
    try {
      if (!targetRes.destroyed && !targetRes.writableEnded) {
        const destroyTimer = setTimeout(() => {
          if (!targetRes.destroyed && !targetRes.writableFinished) {
            targetRes.destroy();
          }
        }, SSE_EVICT_DESTROY_MS);
        destroyTimer.unref?.();
        const clearDestroy = () => clearTimeout(destroyTimer);
        targetRes.once('finish', clearDestroy);
        targetRes.once('close', clearDestroy);
        targetRes.write('event: superseded\ndata: {}\n\n');
        targetRes.end();
      }
    } catch {
      try { targetRes.destroy(); } catch {}
    }
  };

  const broadcastSse = (workspaceFolder, eventName, payload) => {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...sseClients]) {
      if (client.res.destroyed || client.res.writableEnded) {
        client.cleanup();
        continue;
      }
      if (client.workspaceFolder && workspaceFolder && client.workspaceFolder !== workspaceFolder) {
        // 跨工作区在 status 与 workspace-updated（含其他活跃进程变化）时均同步概览计数，不泄漏日志
        if (eventName === 'status' || eventName === 'workspace-updated') {
          try {
            client.res.write(`event: overview\ndata: ${JSON.stringify({ otherWorkspaces: manager.getOverview().filter((w) => w.workspaceFolder !== client.workspaceFolder && w.activeCount > 0) })}\n\n`);
          } catch {
            client.cleanup();
          }
        }
        continue;
      }
      try {
        client.res.write(frame);
      } catch {
        client.cleanup();
      }
    }
  };

  const onStatus = (evt) => broadcastSse(evt.workspaceFolder, 'status', evt);
  const onLog = (evt) => broadcastSse(evt.workspaceFolder, 'log', evt);
  const onAgentAction = (evt) => broadcastSse(evt.workspaceFolder, 'agent-action', evt);
  const onWorkspaceUpdated = (evt) => {
    try {
      const snapshot = manager.getWorkspaceSnapshot(evt.workspaceFolder);
      broadcastSse(evt.workspaceFolder, 'workspace-updated', snapshot);
    } catch {}
  };

  manager.on('status', onStatus);
  manager.on('log', onLog);
  manager.on('agent-action', onAgentAction);
  manager.on('workspace-updated', onWorkspaceUpdated);

  // 仅当存在活跃 SSE 客户端（面板可见）时低频扫描外部进程，隐藏/关闭时零轮询零开销
  const externalPollTimer = setInterval(() => {
    if (sseClients.size === 0) return;
    const workspaces = new Set();
    for (const client of sseClients) {
      if (client.workspaceFolder) workspaces.add(client.workspaceFolder);
    }
    for (const ws of workspaces) {
      void manager.syncExternalProcesses(ws).catch(() => {});
    }
  }, EXTERNAL_POLL_MS);
  externalPollTimer.unref?.();

  const server = createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { error: 'Invalid URL' });
      return;
    }

    // 静态入口免 token（iframe 加载页面后再通过 window.sidecar.fetch 携带 token 访问 API）
    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        ...COMMON_SECURITY_HEADERS,
      });
      res.end(preloadJs);
      return;
    }

    if (req.method === 'GET' && UI_STATIC_ASSETS.has(url.pathname)) {
      const asset = UI_STATIC_ASSETS.get(url.pathname);
      const assetPath = join(uiDir, asset.file);
      if (!existsSync(assetPath)) {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }
      try {
        const content = readFileSync(assetPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': asset.contentType,
          'Cache-Control': 'no-store',
          ...COMMON_SECURITY_HEADERS,
        });
        res.end(content);
      } catch (err) {
        sendJson(res, 500, { error: `无法读取前端资源: ${err.message}` });
      }
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      try {
        const html = readFileSync(uiHtmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': UI_HTML_CSP,
          ...COMMON_SECURITY_HEADERS,
        });
        res.end(html);
      } catch (err) {
        sendJson(res, 500, { error: `无法读取面板页面: ${err.message}` });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { ok: true });
      return;
    }

    // 所有数据读取、控制指令与 SSE 订阅均须通过令牌校验
    if (!verifyToken(req, url, expectedToken)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    // 兼容 official preload.js 的 /_sidecar/* agentapi 代理路由
    if (req.method === 'POST' && url.pathname.startsWith('/_sidecar/')) {
      try {
        const body = await readJsonBody(req);
        if (url.pathname === '/_sidecar/send-message') {
          const conversationId = String(body.conversationId || '').trim();
          const message = String(body.message || '').trim();
          if (!conversationId) {
            sendJson(res, 400, { error: '当前面板未绑定对话，无法发送消息' });
            return;
          }
          if (!message) {
            sendJson(res, 400, { error: '消息内容不能为空' });
            return;
          }
          const args = ['send-message'];
          if (body.title) args.push('--title', String(body.title));
          args.push(conversationId, message);
          sendJson(res, 200, await execAgentApi(args, body.projectId, env));
          return;
        }
        if (url.pathname === '/_sidecar/new-conversation') {
          const message = String(body.message || '').trim();
          if (!message) {
            sendJson(res, 400, { error: '消息内容不能为空' });
            return;
          }
          const args = ['new-conversation', '--model', String(body.model || 'flash'), message];
          sendJson(res, 200, await execAgentApi(args, body.projectId, env));
          return;
        }
        if (url.pathname === '/_sidecar/get-conversation-metadata') {
          const conversationId = String(body.conversationId || '').trim();
          if (!conversationId) {
            sendJson(res, 400, { error: '缺少 conversationId 参数' });
            return;
          }
          sendJson(res, 200, await execAgentApi(['get-conversation-metadata', conversationId], undefined, env));
          return;
        }
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        return;
      }
    }

    // SSE 实时推送通道
    if (req.method === 'GET' && url.pathname === '/api/events') {
      const rawWs = url.searchParams.get('workspace');
      let normalizedWs = null;
      if (rawWs) {
        try {
          normalizedWs = manager.normalizeWorkspace(rawWs);
        } catch {
          sendJson(res, 400, { error: '无效的工作区路径' });
          return;
        }
      }

      // 已提前断开的请求直接返回，不误驱逐健康客户端
      if (req.destroyed || res.destroyed) {
        return;
      }

      // 超出上限时优先驱逐最早的空闲/缓存连接，始终为普通页面与 API 保留 HTTP/1.1 连接槽位
      while (sseClients.size >= MAX_SSE_CLIENTS) {
        evictOldestSseClient();
      }

      let cleaned = false;
      const client = { res, workspaceFolder: normalizedWs, heartbeat: null, cleanup: () => {} };
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(client.heartbeat);
        sseClients.delete(client);
      };
      client.cleanup = cleanup;

      // 在 writeHead/write 前先挂载断开监听，防止首帧写入即断连时漏清理
      res.on('close', cleanup);
      res.on('error', cleanup);

      try {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          ...COMMON_SECURITY_HEADERS,
        });
        res.write(': connected\n\n');
      } catch {
        cleanup();
        return;
      }

      if (cleaned || res.destroyed || res.writableEnded) {
        cleanup();
        return;
      }

      client.heartbeat = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          cleanup();
          return;
        }
        try {
          res.write(': ping\n\n');
        } catch {
          cleanup();
        }
      }, SSE_HEARTBEAT_MS);
      client.heartbeat.unref?.();

      sseClients.add(client);
      return;
    }

    try {
      if (req.method === 'GET' && url.pathname === '/api/workspace') {
        const wsPath = url.searchParams.get('path');
        const reload = url.searchParams.get('reload') === '1';
        if (!wsPath) {
          sendJson(res, 400, { error: '缺少 path 参数' });
          return;
        }
        if (reload) {
          manager.getWorkspaceSnapshot(wsPath, { reload: true });
        }
        // 为同步外部进程设置短预算上限，避免极端慢 lsof 拖垮 SessionStart (1200ms) 或首屏加载
        let budgetTimer = null;
        try {
          await Promise.race([
            manager.syncExternalProcesses(wsPath).catch(() => {}),
            new Promise((r) => {
              budgetTimer = setTimeout(r, WORKSPACE_SYNC_BUDGET_MS);
              budgetTimer.unref?.();
            }),
          ]);
        } finally {
          clearTimeout(budgetTimer);
        }
        sendJson(res, 200, manager.getWorkspaceSnapshot(wsPath));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/overview') {
        sendJson(res, 200, { workspaces: manager.getOverview() });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/task/logs') {
        const wsPath = url.searchParams.get('workspace');
        const id = url.searchParams.get('id');
        if (!wsPath || !id) {
          sendJson(res, 400, { error: '缺少 workspace 或 id 参数' });
          return;
        }
        const item = manager.resolveItem(wsPath, id);
        let logs = manager.getLogs(wsPath, item.id);
        const stream = url.searchParams.get('stream');
        if (stream && stream !== 'all') {
          logs = logs.filter((l) => l.stream === stream);
        }
        const filter = url.searchParams.get('filter');
        if (filter) {
          const needle = filter.toLowerCase();
          logs = logs.filter((l) => stripAnsi(l.text).toLowerCase().includes(needle));
        }
        const tail = Number(url.searchParams.get('tail') || 0);
        if (Number.isInteger(tail) && tail > 0 && logs.length > tail) {
          logs = logs.slice(-tail);
        }
        if (url.searchParams.get('plain') === '1') {
          logs = logs.map((l) => ({ ...l, text: stripAnsi(l.text) }));
        }
        sendJson(res, 200, { id: item.id, label: item.label, logs });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/resolve-file') {
        const wsPath = url.searchParams.get('workspace');
        const rawFile = url.searchParams.get('file');
        const relCwd = url.searchParams.get('cwd') || '.';
        if (!wsPath || !rawFile) {
          sendJson(res, 400, { error: '缺少 workspace 或 file 参数' });
          return;
        }
        const root = manager.normalizeWorkspace(wsPath);
        let rootReal;
        try {
          rootReal = realpathSync(root);
        } catch {
          sendJson(res, 200, { found: false, path: null });
          return;
        }
        const candidates = isAbsolute(rawFile)
          ? [resolve(rawFile)]
          : [resolve(root, relCwd, rawFile), resolve(root, rawFile)];
        let found = null;
        for (const candidate of candidates) {
          if (!existsSync(candidate)) continue;
          const relLex = relative(root, candidate);
          if (!relLex || relLex.startsWith('..') || isAbsolute(relLex)) continue;
          // 严格 fail-closed 校验 realpath，防止工作区内软链接环或外部软链绕过边界
          let candidateReal;
          try {
            candidateReal = realpathSync(candidate);
          } catch {
            continue;
          }
          const relReal = relative(rootReal, candidateReal);
          if (relReal && !relReal.startsWith('..') && !isAbsolute(relReal)) {
            found = candidateReal;
            break;
          }
        }
        sendJson(res, 200, { found: Boolean(found), path: found });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/workspace/reload') {
        const body = await readJsonBody(req);
        if (!body.workspace) {
          sendJson(res, 400, { error: '缺少 workspace 参数' });
          return;
        }
        manager.getWorkspaceSnapshot(body.workspace, { reload: true });
        await manager.syncExternalProcesses(body.workspace).catch(() => {});
        sendJson(res, 200, manager.getWorkspaceSnapshot(body.workspace));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/task/start') {
        const body = await readJsonBody(req);
        if (!body.workspace || !body.id) {
          sendJson(res, 400, { error: '缺少 workspace 或 id 参数' });
          return;
        }
        const opts = body.actor === 'agent' ? { actor: 'agent' } : {};
        // 启动操作异步返回：立即确认已受理，避免慢依赖（如 docker compose --wait）超时阻塞前端按钮
        // 状态跃迁与错误均通过 SSE 实时推送；若调用方显式传 wait=true 则等待就绪结果并附带末尾日志
        if (body.wait === true) {
          const run = await manager.startItem(body.workspace, body.id, opts);
          const logs = manager.getLogs(body.workspace, run.id)
            .slice(-30)
            .map((l) => ({ ...l, text: stripAnsi(l.text) }));
          sendJson(res, 200, { ok: true, run, logs });
          return;
        }
        manager.startItem(body.workspace, body.id, opts).catch(() => {
          // 错误已记录到 run.error 与日志流并经 SSE 广播
        });
        sendJson(res, 202, { ok: true, accepted: true });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/task/stop') {
        const body = await readJsonBody(req);
        if (!body.workspace || !body.id) {
          sendJson(res, 400, { error: '缺少 workspace 或 id 参数' });
          return;
        }
        const opts = body.actor === 'agent' ? { actor: 'agent' } : {};
        const run = await manager.stopItem(body.workspace, body.id, opts);
        sendJson(res, 200, { ok: true, run });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/task/restart') {
        const body = await readJsonBody(req);
        if (!body.workspace || !body.id) {
          sendJson(res, 400, { error: '缺少 workspace 或 id 参数' });
          return;
        }
        const opts = body.actor === 'agent' ? { actor: 'agent' } : {};
        if (body.wait === true) {
          const run = await manager.restartItem(body.workspace, body.id, opts);
          const logs = manager.getLogs(body.workspace, run.id)
            .slice(-30)
            .map((l) => ({ ...l, text: stripAnsi(l.text) }));
          sendJson(res, 200, { ok: true, run, logs });
          return;
        }
        manager.restartItem(body.workspace, body.id, opts).catch(() => {});
        sendJson(res, 202, { ok: true, accepted: true });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/task/clear-logs') {
        const body = await readJsonBody(req);
        if (!body.workspace || !body.id) {
          sendJson(res, 400, { error: '缺少 workspace 或 id 参数' });
          return;
        }
        manager.clearLogs(body.workspace, body.id);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/workspace/stop-all') {
        const body = await readJsonBody(req);
        await manager.stopAll(body.workspace || null);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/unmanaged/stop') {
        const body = await readJsonBody(req);
        if (!body.workspace || !body.id) {
          sendJson(res, 400, { error: '缺少 workspace 或 id 参数' });
          return;
        }
        const result = await manager.stopUnmanagedProcess(body.workspace, body.id);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/unmanaged/save-task') {
        const body = await readJsonBody(req);
        if (!body.workspace || !body.id) {
          sendJson(res, 400, { error: '缺少 workspace 或 id 参数' });
          return;
        }
        const result = await manager.saveUnmanagedAsTask(body.workspace, body.id, {
          label: body.label,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/open-url') {
        const body = await readJsonBody(req);
        if (!body.url) {
          sendJson(res, 400, { error: '缺少 url 参数' });
          return;
        }
        let parsedUrl;
        try {
          parsedUrl = new URL(String(body.url));
        } catch {
          sendJson(res, 400, { error: '无效的 URL 格式' });
          return;
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          sendJson(res, 400, { error: `仅允许打开 http/https 链接，拒绝协议: ${parsedUrl.protocol}` });
          return;
        }
        await openUrl(parsedUrl.href);
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  return new Promise((resolveServer, rejectServer) => {
    server.once('error', rejectServer);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const boundPort = typeof address === 'object' && address ? address.port : port;
      const close = () => new Promise((done) => {
        clearInterval(externalPollTimer);
        manager.off('status', onStatus);
        manager.off('log', onLog);
        manager.off('agent-action', onAgentAction);
        manager.off('workspace-updated', onWorkspaceUpdated);
        for (const client of [...sseClients]) {
          client.cleanup();
          try { client.res.end(); } catch {}
        }
        server.closeAllConnections?.();
        server.close(() => done());
      });
      resolveServer({ server, port: boundPort, close });
    });
  });
}
