/**
 * Sidecar 与 SessionStart Hook 之间的本地运行时状态桥接。
 * 职责：
 * 1. Sidecar 启动时以 0600 权限原子写入本机回环 port/token/pid 到 runtime.json；
 * 2. SessionStart Hook 通过只读加载该文件并校验进程存活后直连同一 Sidecar；
 * 3. 提供与 runtime.json 同级的纯文本日志镜像目录路径，供 Agent 直接通过只读文件工具查看；
 * 4. Sidecar 退出时仅清理属于自身 PID 的记录，避免重启竞态误删新实例信息。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/**
 * 解析共享 runtime.json 路径（测试可通过 AGY_RUN_RUNTIME_FILE 覆写隔离）。
 *
 * @param {Record<string, string | undefined>} [env=process.env] 环境变量
 * @returns {string} runtime.json 绝对路径
 */
export function resolveRuntimeFilePath(env = process.env) {
  if (env.AGY_RUN_RUNTIME_FILE && env.AGY_RUN_RUNTIME_FILE.trim()) {
    return resolve(env.AGY_RUN_RUNTIME_FILE.trim());
  }
  if (env.ANTIGRAVITY_EXECUTABLE_DATA_DIR && env.ANTIGRAVITY_EXECUTABLE_DATA_DIR.trim()) {
    return join(resolve(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR.trim()), 'runtime.json');
  }
  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR && env.ANTIGRAVITY_APP_DATA_DIR.trim()
    ? resolve(env.ANTIGRAVITY_APP_DATA_DIR.trim())
    : join(homedir(), '.gemini', 'antigravity');
  return join(appDataDir, 'sidecar_data', 'agy-run', 'runner', 'data', 'runtime.json');
}

/**
 * 解析任务纯文本日志镜像目录（位于 runtime.json 同级 logs/ 子目录，测试自动随 AGY_RUN_RUNTIME_FILE 隔离）。
 *
 * @param {Record<string, string | undefined>} [env=process.env] 环境变量
 * @returns {string} 日志目录绝对路径
 */
export function resolveLogDir(env = process.env) {
  return join(dirname(resolveRuntimeFilePath(env)), 'logs');
}

/**
 * 以 0600 权限原子写入当前 Sidecar 运行时连接信息。
 *
 * @param {{port: number, token: string, pid?: number}} info 连接元数据
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {string} 实际写入路径
 */
export function writeRuntimeInfo(info, env = process.env) {
  const filePath = resolveRuntimeFilePath(env);
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const payload = JSON.stringify({
    pid: info.pid ?? process.pid,
    port: info.port,
    token: info.token || '',
    startedAt: Date.now(),
  });

  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, payload, { mode: 0o600, encoding: 'utf8' });
  try { chmodSync(tmpPath, 0o600); } catch {}
  renameSync(tmpPath, filePath);
  try { chmodSync(filePath, 0o600); } catch {}
  return filePath;
}

/**
 * 清理当前进程写入的 runtime.json（仅当记录的 pid 匹配当前进程时删除，防止重启竞态）。
 *
 * @param {number} [expectedPid=process.pid]
 * @param {Record<string, string | undefined>} [env=process.env]
 */
export function clearRuntimeInfo(expectedPid = process.pid, env = process.env) {
  const filePath = resolveRuntimeFilePath(env);
  if (!existsSync(filePath)) return;
  try {
    const existing = JSON.parse(readFileSync(filePath, 'utf8'));
    if (existing?.pid !== expectedPid) return;
    unlinkSync(filePath);
  } catch {
    // 读取或删除失败时忽略
  }
}

/**
 * 检测本地 PID 是否仍然存活。
 *
 * @param {number} pid 进程号
 * @returns {boolean}
 */
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * 读取当前存活的 Sidecar 运行时连接信息。
 *
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {{pid: number, port: number, token: string, startedAt: number} | null}
 */
export function readRuntimeInfo(env = process.env) {
  const filePath = resolveRuntimeFilePath(env);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!Number.isInteger(parsed?.port) || parsed.port <= 0 || parsed.port > 65535) {
      return null;
    }
    if (!isProcessAlive(parsed.pid)) {
      return null;
    }
    return {
      pid: parsed.pid,
      port: parsed.port,
      token: typeof parsed.token === 'string' ? parsed.token : '',
      startedAt: Number(parsed.startedAt || 0),
    };
  } catch {
    return null;
  }
}

/**
 * 向运行中的本地 Sidecar 发起受鉴权的 HTTP JSON 请求。
 *
 * @param {string} pathAndQuery API 路径与查询串（如 /api/workspace?path=...）
 * @param {{method?: string, body?: unknown, timeoutMs?: number, env?: Record<string, string | undefined>}} [options]
 * @returns {Promise<any>}
 */
export async function requestSidecar(pathAndQuery, options = {}) {
  const info = readRuntimeInfo(options.env);
  if (!info) {
    throw new Error('快捷命令 (agy-run) Sidecar 当前未运行，请确认插件已在 Antigravity 中启用。');
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 10_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const headers = {};
    if (info.token) {
      headers['X-Sidecar-Token'] = info.token;
    }
    const init = {
      method: options.method || 'GET',
      headers,
      signal: controller.signal,
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }

    const res = await fetch(`http://127.0.0.1:${info.port}${pathAndQuery}`, init);
    const text = await res.text();
    let data = {};
    if (text) {
      try { data = JSON.parse(text); } catch { data = { raw: text }; }
    }
    if (!res.ok) {
      throw new Error(data?.error || `Sidecar API 返回 HTTP ${res.status}`);
    }
    return data;
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`请求 Sidecar 超时 (${timeoutMs}ms)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
