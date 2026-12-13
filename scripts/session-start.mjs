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
  const active = [];
  const failed = [];

  for (const item of items) {
    if (item.kind === 'compound') continue;
    const status = item.run?.status;
    if (status === 'starting' || status === 'ready' || status === 'running') {
      const urlHint = item.run?.detectedUrls?.length ? `, ${item.run.detectedUrls[0]}` : '';
      active.push(`${item.label} (${status}${urlHint})`);
    } else if (status === 'failed') {
      const errHint = item.run?.error ? `: ${item.run.error}` : '';
      failed.push(`${item.label}${errHint}`);
    }
  }

  if (active.length === 0 && failed.length === 0) {
    return {};
  }

  const parts = [`[agy-run] 工作区 ${snap.workspaceName}`];
  if (active.length > 0) parts.push(`运行中服务: ${active.join(', ')}`);
  if (failed.length > 0) parts.push(`最近失败: ${failed.join(', ')}`);
  parts.push('可使用 agy-run_tasks MCP 工具查看实时日志、重启或停止服务（与右侧 快捷命令 面板共享同一进程，勿重复用 run_command 启动同类服务）。');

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
