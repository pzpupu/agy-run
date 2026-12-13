#!/usr/bin/env node
/**
 * VS Code Tasks 零依赖 MCP Server（stdio JSON-RPC 2.0）。
 * 职责：将 Antigravity Agent 的工具调用路由到本地运行中的同一 Sidecar 后端，
 * 使 Agent 与右侧 Tasks UI 面板共享同一套进程生命周期、状态快照与实时日志。
 */

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { requestSidecar } from '../lib/runtime-bridge.mjs';

const SERVER_INFO = {
  name: 'agy-run',
  version: '0.2.0',
};

const SUPPORTED_PROTOCOL_VERSION = '2025-03-26';

export const TOOLS = [
  {
    name: 'list_tasks',
    description: '列出工作区 .vscode/tasks.json 与 .vscode/launch.json 中定义的所有任务、后台服务与组合栈，以及它们在 Tasks UI 面板中的实时运行状态、PID、探测到的本地 URL 与最近报错。',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: '目标项目工作区绝对路径（例如 /Users/roc/Workspace/projects/weft）。',
        },
        reload: {
          type: 'boolean',
          description: '是否强制重新读取磁盘上的 .vscode 配置文件，默认 false。',
        },
      },
      required: ['workspace'],
    },
  },
  {
    name: 'start_task',
    description: '通过共享 Sidecar 启动指定任务、后台服务或组合栈（如 Admin Stack）。启动过程与输出日志会实时同步展示在右侧 Tasks 面板中；默认等待后台服务命中就绪模式或一次性任务完成后返回。',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: '目标项目工作区绝对路径。',
        },
        id: {
          type: 'string',
          description: '完整任务 ID（如 task:control-plane: api / compound:Admin Stack）或唯一任务名称（如 control-plane: api / Admin Stack）。',
        },
        wait: {
          type: 'boolean',
          description: '是否等待任务完成或后台服务就绪后再返回，默认 true；设为 false 则立即受理返回。',
        },
        timeoutSec: {
          type: 'integer',
          description: 'wait=true 时的最长等待秒数（默认 90，最大 180）。',
        },
      },
      required: ['workspace', 'id'],
    },
  },
  {
    name: 'stop_task',
    description: '停止指定任务、后台服务或组合栈（按独立进程组干净清理整个子进程树，同步更新 Tasks 面板状态）。',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: '目标项目工作区绝对路径。',
        },
        id: {
          type: 'string',
          description: '完整任务 ID 或唯一任务名称。',
        },
      },
      required: ['workspace', 'id'],
    },
  },
  {
    name: 'restart_task',
    description: '先干净停止再重新启动指定后台服务或组合栈（修改代码后热重启并等待就绪，面板状态实时同步）。',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: '目标项目工作区绝对路径。',
        },
        id: {
          type: 'string',
          description: '完整任务 ID 或唯一任务名称。',
        },
        wait: {
          type: 'boolean',
          description: '是否等待重新就绪后再返回，默认 true。',
        },
        timeoutSec: {
          type: 'integer',
          description: 'wait=true 时的最长等待秒数（默认 90，最大 180）。',
        },
      },
      required: ['workspace', 'id'],
    },
  },
  {
    name: 'stop_all_tasks',
    description: '停止指定工作区（或省略 workspace 时停止全部工作区）内所有运行中的托管服务。',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: '可选；工作区绝对路径。省略时停止所有工作区的活跃任务。',
        },
      },
    },
  },
  {
    name: 'get_task_logs',
    description: '读取指定任务在 Tasks 面板中实时缓冲的输出日志（自动剥离 ANSI 控制码），支持按流类型与关键字过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: '目标项目工作区绝对路径。',
        },
        id: {
          type: 'string',
          description: '完整任务 ID 或唯一任务名称。',
        },
        tail: {
          type: 'integer',
          description: '返回末尾行数，默认 80，最大 500。',
        },
        stream: {
          type: 'string',
          enum: ['all', 'stdout', 'stderr', 'system'],
          description: '日志流过滤，默认 all。',
        },
        filter: {
          type: 'string',
          description: '可选；按不区分大小写的子串过滤日志行。',
        },
      },
      required: ['workspace', 'id'],
    },
  },
];

/**
 * 将工作区快照格式化为简洁高信噪比文本供 Agent 阅读。
 *
 * @param {object} snap 工作区快照
 * @returns {string}
 */
function formatWorkspaceSnapshot(snap) {
  const lines = [`Workspace: ${snap.workspaceName} (${snap.workspaceFolder})`];
  if (snap.warnings?.length) {
    lines.push(`Warnings: ${snap.warnings.map((w) => `${w.file}: ${w.message}`).join('; ')}`);
  }
  if (!snap.items?.length) {
    lines.push('No .vscode/tasks.json or .vscode/launch.json items found.');
    return lines.join('\n');
  }

  for (const item of snap.items) {
    const run = item.run || {};
    const status = run.linkedTask ? `${run.linkedTask.status} (via ${run.linkedTask.label})` : (run.status || 'idle');
    const extras = [];
    if (run.pid) extras.push(`pid=${run.pid}`);
    if (run.detectedUrls?.length) extras.push(`urls=${run.detectedUrls.join(',')}`);
    if (run.error) extras.push(`error=${run.error}`);
    if (run.logCount) extras.push(`logs=${run.logCount}`);
    if (!item.runnable) extras.push(`disabled=${item.unsupportedReason || 'not runnable'}`);
    lines.push(
      `- [${item.kind}] ${item.id} | status=${status}${extras.length ? ` | ${extras.join(' | ')}` : ''} | cmd: ${item.commandPreview}`
    );
  }
  return lines.join('\n');
}

/**
 * 格式化启动/重启结果，附带状态、URL 与关键末尾日志。
 *
 * @param {string} verb 动作标签
 * @param {string} id 任务标识
 * @param {object} result Sidecar 返回体
 * @returns {string}
 */
function formatActionResult(verb, id, result) {
  if (result.accepted) {
    return `${verb} "${id}" 已受理并在后台执行，可在 Tasks 面板查看实时输出或稍后调用 get_task_logs。`;
  }
  const run = result.run || {};
  const lines = [
    `${verb} "${run.id || id}" -> status=${run.status || 'unknown'}${run.pid ? ` pid=${run.pid}` : ''}${run.exitCode !== null && run.exitCode !== undefined ? ` exit=${run.exitCode}` : ''}`,
  ];
  if (run.detectedUrls?.length) {
    lines.push(`URLs: ${run.detectedUrls.join(', ')}`);
  }
  if (run.error) {
    lines.push(`Error: ${run.error}`);
  }
  if (Array.isArray(result.logs) && result.logs.length > 0) {
    lines.push('Recent logs:');
    for (const entry of result.logs) {
      lines.push(`  [${entry.stream}] ${entry.text}`);
    }
  }
  return lines.join('\n');
}

/**
 * 执行具体 MCP 工具调用。
 *
 * @param {string} name 工具名
 * @param {Record<string, any>} args 工具参数
 * @param {{env?: Record<string, string | undefined>}} [ctx]
 * @returns {Promise<{content: Array<{type: 'text', text: string}>, isError?: boolean}>}
 */
export async function executeTool(name, args = {}, ctx = {}) {
  const env = ctx.env || process.env;

  try {
    if (name === 'list_tasks') {
      if (!args.workspace) throw new Error('缺少必填参数 workspace');
      const qs = `path=${encodeURIComponent(args.workspace)}${args.reload ? '&reload=1' : ''}`;
      const snap = await requestSidecar(`/api/workspace?${qs}`, { env });
      return { content: [{ type: 'text', text: formatWorkspaceSnapshot(snap) }] };
    }

    if (name === 'start_task' || name === 'restart_task') {
      if (!args.workspace || !args.id) throw new Error('缺少必填参数 workspace 或 id');
      const wait = args.wait !== false;
      const timeoutSec = Math.min(180, Math.max(5, Number(args.timeoutSec || 90)));
      const endpoint = name === 'start_task' ? '/api/task/start' : '/api/task/restart';
      const result = await requestSidecar(endpoint, {
        method: 'POST',
        body: { workspace: args.workspace, id: args.id, wait, actor: 'agent' },
        timeoutMs: wait ? timeoutSec * 1000 : 10_000,
        env,
      });
      const verb = name === 'start_task' ? '启动' : '重启';
      return { content: [{ type: 'text', text: formatActionResult(verb, args.id, result) }] };
    }

    if (name === 'stop_task') {
      if (!args.workspace || !args.id) throw new Error('缺少必填参数 workspace 或 id');
      const result = await requestSidecar('/api/task/stop', {
        method: 'POST',
        body: { workspace: args.workspace, id: args.id, actor: 'agent' },
        timeoutMs: 15_000,
        env,
      });
      return {
        content: [{ type: 'text', text: `已停止 "${result.run?.id || args.id}" (status=${result.run?.status || 'stopped'})` }],
      };
    }

    if (name === 'stop_all_tasks') {
      await requestSidecar('/api/workspace/stop-all', {
        method: 'POST',
        body: { workspace: args.workspace || null },
        timeoutMs: 15_000,
        env,
      });
      return {
        content: [{ type: 'text', text: args.workspace ? `已停止工作区 ${args.workspace} 内全部活跃任务。` : '已停止全部工作区的活跃任务。' }],
      };
    }

    if (name === 'get_task_logs') {
      if (!args.workspace || !args.id) throw new Error('缺少必填参数 workspace 或 id');
      const tail = Math.min(500, Math.max(1, Number(args.tail || 80)));
      const params = new URLSearchParams({
        workspace: String(args.workspace),
        id: String(args.id),
        tail: String(tail),
        plain: '1',
      });
      if (args.stream) params.set('stream', String(args.stream));
      if (args.filter) params.set('filter', String(args.filter));
      const data = await requestSidecar(`/api/task/logs?${params.toString()}`, { env });
      const logs = Array.isArray(data.logs) ? data.logs : [];
      if (logs.length === 0) {
        return { content: [{ type: 'text', text: `任务 "${data.id || args.id}" 暂无匹配日志。` }] };
      }
      const header = `Logs for ${data.id || args.id} (${logs.length} lines):`;
      const body = logs.map((l) => `[${l.stream}] ${l.text}`).join('\n');
      return { content: [{ type: 'text', text: `${header}\n${body}` }] };
    }

    throw new Error(`未知工具: ${name}`);
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
    };
  }
}

/**
 * 处理单条 JSON-RPC 2.0 请求并返回响应对象（通知类消息返回 null）。
 *
 * @param {any} msg 解析后的 JSON-RPC 消息
 * @param {{env?: Record<string, string | undefined>}} [ctx]
 * @returns {Promise<object | null>}
 */
export async function handleRpcMessage(msg, ctx = {}) {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const method = msg.method;

  // 客户端通知无需响应
  if (!hasId) {
    return null;
  }

  if (method === 'initialize') {
    const requestedVersion = typeof msg.params?.protocolVersion === 'string'
      ? msg.params.protocolVersion
      : SUPPORTED_PROTOCOL_VERSION;
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id: msg.id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } };
  }

  if (method === 'tools/call') {
    const toolName = msg.params?.name;
    const toolArgs = msg.params?.arguments || {};
    const result = await executeTool(toolName, toolArgs, ctx);
    return { jsonrpc: '2.0', id: msg.id, result };
  }

  return {
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

/**
 * 启动 stdio MCP 传输循环（换行分隔 JSON-RPC 2.0）。
 */
function startStdioLoop() {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
        continue;
      }
      void handleRpcMessage(parsed).then((resp) => {
        if (resp !== null) {
          process.stdout.write(`${JSON.stringify(resp)}\n`);
        }
      });
    }
  });
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  startStdioLoop();
}
