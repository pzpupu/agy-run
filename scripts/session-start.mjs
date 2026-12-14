#!/usr/bin/env node
/**
 * SessionStart / PreInvocation 生命周期钩子。
 * 职责：
 * 1. SessionStart：在新对话开场时低延迟（<50ms）查询当前工作区（兼容多根工作区）在 agy-run 中的活跃或失败服务；
 *    仅当确实存在运行中或失败任务时注入紧凑状态摘要与纯文本日志路径，其余情况返回 {} 保持零噪音。
 * 2. PreInvocation：仅在每轮开场（invocationNum === 0，兼容 proto3 零值省略）执行；当存在活跃/失败任务且
 *    状态指纹相对本会话上次已注入内容发生变化时才增量同步，状态不变或工作区空闲时直接返回 {}（0 token 增量）。
 * 3. 状态去重指纹存储在 `artifactDirectoryPath/scratch/.agy-run-hook-state.json`（按 conversationId 隔离，
 *    仅存 SHA-256 摘要，空闲时自动清理且无任何空闲落盘），全程 fail-open 永不阻塞会话。
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readRuntimeInfo, requestSidecar } from '../lib/runtime-bridge.mjs';

const MAX_HOOK_WORKSPACES = 4;
const MAX_TRACKED_CONVERSATIONS = 32;
const HOOK_STATE_FILENAME = '.agy-run-hook-state.json';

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
 * 判断 PreInvocation 是否为每轮开场调用（invocationNum === 0）。
 * 兼容 proto3/protojson 默认零值省略行为：未传 invocationNum 视为 0，非 0 整数或非法值直接跳过。
 *
 * @param {Record<string, any>} input Hook stdin 解析对象
 * @returns {boolean}
 */
export function isTurnStartInvocation(input) {
  if (input?.invocationNum === undefined || input?.invocationNum === null) {
    return true;
  }
  return typeof input.invocationNum === 'number'
    && Number.isInteger(input.invocationNum)
    && input.invocationNum === 0;
}

/**
 * 计算已注入状态摘要的 SHA-256 指纹（避免在 scratch 状态文件中重复存储路径或报错原文）。
 *
 * @param {string} message 注入给模型的系统消息文本
 * @returns {string}
 */
function hashMessage(message) {
  return createHash('sha256').update(message, 'utf8').digest('hex');
}

/**
 * 提取当前会话的去重状态文件上下文（仅当 conversationId 与 artifactDirectoryPath 均有效时启用）。
 *
 * @param {Record<string, any>} input Hook stdin 解析对象
 * @returns {{conversationId: string, statePath: string} | null}
 */
function resolveHookStateContext(input) {
  const conversationId = typeof input?.conversationId === 'string' ? input.conversationId.trim() : '';
  const artifactDir = typeof input?.artifactDirectoryPath === 'string' ? input.artifactDirectoryPath.trim() : '';
  if (!conversationId || !artifactDir) {
    return null;
  }
  return {
    conversationId,
    statePath: join(resolve(artifactDir), 'scratch', HOOK_STATE_FILENAME),
  };
}

/**
 * 安全读取去重状态文件中的会话指纹映射（不存在、为软链或格式损坏时返回 null）。
 *
 * @param {string} statePath 状态文件绝对路径
 * @returns {Record<string, string> | null}
 */
function readHookStateMap(statePath) {
  try {
    if (!existsSync(statePath)) return null;
    const st = lstatSync(statePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const map = parsed.conversations;
    if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
    const clean = {};
    for (const [k, v] of Object.entries(map)) {
      if (typeof k === 'string' && k && typeof v === 'string' && v) {
        clean[k] = v;
      }
    }
    return clean;
  } catch {
    return null;
  }
}

/**
 * 以 0600 权限原子写入会话指纹映射；映射为空时直接清理状态文件避免残留。
 *
 * @param {string} statePath 状态文件绝对路径
 * @param {Record<string, string>} conversations 会话 ID -> SHA-256 指纹映射
 */
function writeHookStateMap(statePath, conversations) {
  const keys = Object.keys(conversations);
  if (keys.length === 0) {
    try {
      if (existsSync(statePath)) {
        const st = lstatSync(statePath);
        if (st.isFile() && !st.isSymbolicLink()) {
          unlinkSync(statePath);
        }
      }
    } catch {
      // 忽略清理异常，保持 fail-open
    }
    return;
  }

  // 限制最大记录数，防止极端共享目录场景无限增长
  const bounded = {};
  const keptKeys = keys.slice(-MAX_TRACKED_CONVERSATIONS);
  for (const key of keptKeys) {
    bounded[key] = conversations[key];
  }

  let tmpPath = '';
  try {
    if (existsSync(statePath)) {
      const st = lstatSync(statePath);
      if (st.isSymbolicLink() || !st.isFile()) return;
    }
    mkdirSync(dirname(statePath), { recursive: true });
    tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, JSON.stringify({ conversations: bounded }), { mode: 0o600, encoding: 'utf8' });
    try { chmodSync(tmpPath, 0o600); } catch {}
    renameSync(tmpPath, statePath);
    tmpPath = '';
    try { chmodSync(statePath, 0o600); } catch {}
  } catch {
    if (tmpPath) {
      try { unlinkSync(tmpPath); } catch {}
    }
  }
}

/**
 * 读取当前会话上次已注入的状态指纹。
 *
 * @param {{conversationId: string, statePath: string} | null} ctx
 * @returns {string | null}
 */
function readLastInjectedHash(ctx) {
  if (!ctx) return null;
  const map = readHookStateMap(ctx.statePath);
  return map?.[ctx.conversationId] || null;
}

/**
 * 记录当前会话最新注入的状态指纹。
 *
 * @param {{conversationId: string, statePath: string} | null} ctx
 * @param {string} digest
 */
function saveInjectedHash(ctx, digest) {
  if (!ctx || !digest) return;
  const map = readHookStateMap(ctx.statePath) || {};
  if (map[ctx.conversationId] === digest) return;
  // 重新插入以维持 LRU 顺序
  delete map[ctx.conversationId];
  map[ctx.conversationId] = digest;
  writeHookStateMap(ctx.statePath, map);
}

/**
 * 当工作区恢复空闲或 Sidecar 未运行时清理当前会话的旧指纹（仅当已有记录时才触碰磁盘）。
 *
 * @param {{conversationId: string, statePath: string} | null} ctx
 */
function clearInjectedHash(ctx) {
  if (!ctx || !existsSync(ctx.statePath)) return;
  const map = readHookStateMap(ctx.statePath);
  if (!map || !Object.prototype.hasOwnProperty.call(map, ctx.conversationId)) return;
  delete map[ctx.conversationId];
  writeHookStateMap(ctx.statePath, map);
}

/**
 * 提取并去重待查询的工作区根目录列表（最多 MAX_HOOK_WORKSPACES 个）。
 *
 * @param {Record<string, any>} input Hook stdin 解析对象
 * @returns {string[]}
 */
function extractWorkspaces(input) {
  const candidates = [];
  if (Array.isArray(input?.workspacePaths)) {
    for (const p of input.workspacePaths) {
      if (typeof p === 'string' && p.trim()) candidates.push(p.trim());
    }
  }
  if (candidates.length === 0 && typeof input?.cwd === 'string' && input.cwd.trim()) {
    candidates.push(input.cwd.trim());
  }
  return [...new Set(candidates)].slice(0, MAX_HOOK_WORKSPACES);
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
 * 根据单个或多个工作区快照构造 Hook 注入输出（SessionStart 与 PreInvocation 共用）。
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
 * 执行生命周期 Hook 主流程（统一承接 SessionStart 与 PreInvocation）。
 *
 * @param {{defaultEvent?: 'SessionStart' | 'PreInvocation'}} [options]
 * @returns {Promise<void>}
 */
export async function runHook(options = {}) {
  const defaultEvent = options.defaultEvent === 'PreInvocation' ? 'PreInvocation' : 'SessionStart';
  try {
    const raw = await readStdin();
    const input = raw.trim() ? JSON.parse(raw) : {};
    const event = input?.hookEventName === 'PreInvocation'
      ? 'PreInvocation'
      : input?.hookEventName === 'SessionStart'
        ? 'SessionStart'
        : defaultEvent;

    // PreInvocation 仅在每轮开场（invocationNum === 0）执行，工具循环续调直接零 I/O 放行
    if (event === 'PreInvocation' && !isTurnStartInvocation(input)) {
      process.stdout.write('{}');
      return;
    }

    const stateCtx = resolveHookStateContext(input);
    const workspaces = extractWorkspaces(input);
    if (workspaces.length === 0 || !readRuntimeInfo()) {
      clearInjectedHash(stateCtx);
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

    // 所有工作区请求均失败时保持 fail-open，不误清已有状态指纹
    if (snaps.length === 0) {
      process.stdout.write('{}');
      return;
    }

    const output = buildSessionStartOutput(snaps);
    const message = output.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    if (!message) {
      // 无有效活跃或失败任务时保持静默（{}），并清理旧指纹以便后续重新启动时能再次感知
      clearInjectedHash(stateCtx);
      process.stdout.write('{}');
      return;
    }

    const digest = hashMessage(message);
    if (event === 'PreInvocation' && stateCtx && readLastInjectedHash(stateCtx) === digest) {
      process.stdout.write('{}');
      return;
    }

    saveInjectedHash(stateCtx, digest);
    process.stdout.write(JSON.stringify(output));
  } catch {
    // Hook 永不阻塞会话启动或推理轮次，异常时静默 fail-open
    process.stdout.write('{}');
  }
}

/**
 * 执行 SessionStart Hook 主流程（兼容直接 node 执行与 hooks.json 内联 import 调用）。
 */
export async function runSessionStart() {
  return runHook({ defaultEvent: 'SessionStart' });
}

/**
 * 执行 PreInvocation Hook 主流程（每轮开场按变更增量同步活跃/失败任务状态）。
 */
export async function runPreInvocation() {
  return runHook({ defaultEvent: 'PreInvocation' });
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
  void runHook();
}
