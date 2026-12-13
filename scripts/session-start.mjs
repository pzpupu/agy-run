#!/usr/bin/env node
/**
 * SessionStart 生命周期钩子。
 * 职责：在新对话开场时低延迟（<50ms）查询当前工作区在 Tasks 面板中的活跃或失败服务；
 * 仅当确实存在运行中或失败任务时注入 1-2 行紧凑快照，其余情况返回 {} 保持零噪音。
 */

import { readRuntimeInfo, requestSidecar } from '../lib/runtime-bridge.mjs';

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
 * 根据工作区快照构造 SessionStart 钩子输出。
 *
 * @param {object} snap Sidecar 工作区快照
 * @returns {object} 符合 Antigravity protojson 规范的输出对象
 */
export function buildSessionStartOutput(snap) {
  const items = Array.isArray(snap?.items) ? snap.items : [];
  const unmanaged = Array.isArray(snap?.unmanaged) ? snap.unmanaged : [];
  const active = [];
  const failed = [];

  for (const item of items) {
    if (item.kind === 'compound') continue;
    const status = item.run?.status;
    if (status === 'starting' || status === 'ready' || status === 'running') {
      const details = [item.run?.external ? '外部运行中' : status];
      if (item.run?.external && item.run?.pid) details.push(`PID ${item.run.pid}`);
      if (item.run?.detectedUrls?.length) details.push(item.run.detectedUrls[0]);
      if (item.run?.logFile) details.push(`日志: ${item.run.logFile}`);
      active.push(`${item.label} (${details.join(', ')})`);
    } else if (status === 'failed') {
      const details = [];
      if (item.run?.error) details.push(item.run.error);
      if (item.run?.logFile) details.push(`日志: ${item.run.logFile}`);
      failed.push(details.length > 0 ? `${item.label} (${details.join(', ')})` : item.label);
    }
  }

  for (const ext of unmanaged) {
    const details = ['其他外部进程'];
    if (ext.pid) details.push(`PID ${ext.pid}`);
    if (ext.detectedUrls?.length) details.push(ext.detectedUrls[0]);
    active.push(`${ext.label} (${details.join(', ')})`);
  }

  if (active.length === 0 && failed.length === 0) {
    return {};
  }

  const parts = [`[快捷命令] 工作区 ${snap.workspaceName}`];
  if (active.length > 0) parts.push(`运行中服务: ${active.join(', ')}`);
  if (failed.length > 0) parts.push(`最近失败: ${failed.join(', ')}`);
  parts.push('可直接用 read_file 查看上述纯文本日志；请勿再用命令重复启动已运行的同类服务。');

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: parts.join(' | '),
        },
      },
    ],
  };
}

async function main() {
  try {
    const raw = await readStdin();
    const input = raw.trim() ? JSON.parse(raw) : {};
    const workspace = (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) || input.cwd;
    if (!workspace || !readRuntimeInfo()) {
      process.stdout.write('{}');
      return;
    }

    const snap = await requestSidecar(`/api/workspace?path=${encodeURIComponent(workspace)}`, {
      timeoutMs: 1200,
    });
    process.stdout.write(JSON.stringify(buildSessionStartOutput(snap)));
  } catch {
    // Hook 永不阻塞会话启动，异常时静默 fail-open
    process.stdout.write('{}');
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('session-start.mjs')) {
  void main();
}
