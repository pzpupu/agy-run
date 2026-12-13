#!/usr/bin/env node
/**
 * SessionStart 生命周期钩子。
 * 职责：在新对话开场时低延迟（<50ms）查询当前工作区（兼容多根工作区）在 agy-run 中的活跃或失败服务；
 * 仅当确实存在运行中或失败任务时注入紧凑状态摘要与纯文本日志路径，其余情况返回 {} 保持零噪音。
 */

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readRuntimeInfo, requestSidecar } from '../lib/runtime-bridge.mjs';

const MAX_HOOK_WORKSPACES = 4;

/**
 * 读取全部 stdin 文本。
 *
 * @returns {Promise<string>}
 */
function readStdin() {
  return new Promise((resolvePromise) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.on('end', () => resolvePromise(raw));
    process.stdin.on('error', () => resolvePromise(''));
  });
}

/**
 * 将单个工作区快照格式化为紧凑摘要行（无活跃/失败项时返回 null）。
 *
 * @param {object} snap Sidecar 工作区快照
 * @returns {string | null}
 */
function formatWorkspaceLine(snap) {
  const items = Array.isArray(snap?.items) ? snap.items : [];
  const unmanaged = Array.isArray(snap?.unmanaged) ? snap.unmanaged : [];
  const active = [];
  const failed = [];

  for (const item of items) {
    if (item.kind === 'compound') continue;
    const status = item.run?.status;
    if (status === 'starting' || status === 'ready' || status === 'running') {
      const details = [item.run?.external ? 'external' : status];
      if (item.run?.external && item.run?.pid) details.push(`PID ${item.run.pid}`);
      if (item.run?.detectedUrls?.length) details.push(item.run.detectedUrls[0]);
      if (item.run?.logFile) details.push(`log: ${item.run.logFile}`);
      active.push(`${item.label} (${details.join(', ')})`);
    } else if (status === 'failed') {
      const details = [];
      if (item.run?.error) details.push(item.run.error);
      if (item.run?.logFile) details.push(`log: ${item.run.logFile}`);
      failed.push(details.length > 0 ? `${item.label} (${details.join(', ')})` : item.label);
    }
  }

  for (const ext of unmanaged) {
    const details = ['unmanaged'];
    if (ext.pid) details.push(`PID ${ext.pid}`);
    if (ext.detectedUrls?.length) details.push(ext.detectedUrls[0]);
    active.push(`${ext.label} (${details.join(', ')})`);
  }

  if (active.length === 0 && failed.length === 0) {
    return null;
  }

  const parts = [`[agy-run] Workspace ${snap.workspaceName}`];
  if (active.length > 0) parts.push(`Running: ${active.join(', ')}`);
  if (failed.length > 0) parts.push(`Failed: ${failed.join(', ')}`);
  return parts.join(' | ');
}

/**
 * 根据单个或多个工作区快照构造 SessionStart 钩子输出。
 *
 * @param {object | object[]} snapOrList 单个或数组形式的 Sidecar 工作区快照
 * @returns {object} 符合 Antigravity protojson 规范的输出对象
 */
export function buildSessionStartOutput(snapOrList) {
  const snaps = Array.isArray(snapOrList) ? snapOrList : snapOrList ? [snapOrList] : [];
  const lines = snaps.map(formatWorkspaceLine).filter(Boolean);
  if (lines.length === 0) {
    return {};
  }

  const guidance = 'Inspect plain-text logs above with read_file; do not re-launch already-running services.';
  const message = lines.length === 1
    ? `${lines[0]} | ${guidance}`
    : `${lines.join('\n')}\n${guidance}`;

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message,
        },
      },
    ],
  };
}

/**
 * 执行 SessionStart Hook 主流程（兼容直接 node 执行与 hooks.json 内联 import 调用）。
 */
export async function runSessionStart() {
  try {
    const raw = await readStdin();
    const input = raw.trim() ? JSON.parse(raw) : {};
    const candidates = [];
    if (Array.isArray(input.workspacePaths)) {
      for (const p of input.workspacePaths) {
        if (typeof p === 'string' && p.trim()) candidates.push(p.trim());
      }
    }
    if (candidates.length === 0 && typeof input.cwd === 'string' && input.cwd.trim()) {
      candidates.push(input.cwd.trim());
    }
    const workspaces = [...new Set(candidates)].slice(0, MAX_HOOK_WORKSPACES);

    if (workspaces.length === 0 || !readRuntimeInfo()) {
      process.stdout.write('{}');
      return;
    }

    const settled = await Promise.allSettled(
      workspaces.map((ws) => requestSidecar(`/api/workspace?path=${encodeURIComponent(ws)}`, {
        timeoutMs: 1200,
      }))
    );
    const snaps = [];
    const seenFolders = new Set();
    for (const r of settled) {
      if (r.status !== 'fulfilled' || !r.value) continue;
      const key = r.value.workspaceFolder || r.value.workspaceName || '';
      if (key && seenFolders.has(key)) continue;
      if (key) seenFolders.add(key);
      snaps.push(r.value);
    }

    process.stdout.write(JSON.stringify(buildSessionStartOutput(snaps)));
  } catch {
    // Hook 永不阻塞会话启动，异常时静默 fail-open
    process.stdout.write('{}');
  }
}

function isDirectMainExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isDirectMainExecution()) {
  void runSessionStart();
}
