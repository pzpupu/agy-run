/**
 * 进程编排与任务生命周期管理引擎。
 * 职责：
 * 1. 按工作区维护已解析配置与实时运行态，并监听 .vscode/ 目录变化热刷新；
 * 2. 管理任务依赖链（dependsOn / preLaunchTask / compounds）与并发启动去重；
 * 3. 以独立进程组（PGID）运行子进程并在停止或退出时完整清理进程树，防止端口残留；
 * 4. 实时采集 stdout/stderr 环形日志、检测后台就绪模式与本地服务 URL，并向订阅者广播事件。
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { discoverWorkspaceExternalState, terminateExternalProcessTree } from './external-process.mjs';
import { isAutoDiscoveryWatchFile } from './project-discovery.mjs';
import { appendTaskToWorkspace, loadWorkspaceConfig } from './vscode-config.mjs';

const MAX_LOG_LINES = 1000;
const MAX_DETECTED_URLS = 4;
const DEFAULT_BG_READY_DELAY_MS = 1200;
const BG_MATCHER_TIMEOUT_MS = 90_000;
const STOP_GRACE_MS = 4000;
const LOG_FLUSH_DEBOUNCE_MS = 350;

// 剥离 ANSI 转义序列，用于就绪正则匹配与 URL 抽取
const ANSI_PATTERN = /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
// 匹配常见本地开发服务地址（保留尾随斜杠，再单独剔除句末标点）
const LOCAL_URL_PATTERN = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{1,5})(?:\/[^\s"'<>)\]}]*)?/gi;

// 根目录 IDE 配置子目录集合（出现/替换时需同步重绑对应子目录文件监听器）
const ROOT_WATCH_IDE_DIRS = new Set(['.vscode', '.run', '.idea']);

// 禁止透传给项目业务子进程的 Sidecar 宿主私有凭据变量
const SENSITIVE_ENV_PREFIXES = ['ANTIGRAVITY_SIDECAR_'];
const SENSITIVE_ENV_KEYS = new Set(['ANTIGRAVITY_CSRF_TOKEN']);

/**
 * 移除字符串中的 ANSI 控制码。
 *
 * @param {string} text 原始终端输出
 * @returns {string} 纯文本
 */
export function stripAnsi(text) {
  return String(text).replace(ANSI_PATTERN, '');
}

/**
 * 从单行日志中提取本地服务 URL（将 0.0.0.0 规范化为 127.0.0.1 以便直接打开）。
 *
 * @param {string} line 原始输出行
 * @returns {string[]} 提取到的 URL 列表
 */
export function extractLocalUrls(line) {
  const clean = stripAnsi(line);
  const matches = clean.match(LOCAL_URL_PATTERN);
  if (!matches) return [];
  return matches.map((raw) => raw
    .replace(/[.,;:!?]+$/, '')
    .replace(/^https?:\/\/0\.0\.0\.0/i, (m) => m.replace('0.0.0.0', '127.0.0.1')));
}

/**
 * 过滤掉宿主敏感变量，避免泄露给被启动的业务项目子进程。
 *
 * @param {Record<string, string | undefined>} rawEnv 原始环境变量表
 * @returns {Record<string, string>} 净化后的环境变量副本
 */
function sanitizeChildEnv(rawEnv) {
  const clean = {};
  for (const [k, v] of Object.entries(rawEnv || {})) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_KEYS.has(k)) continue;
    if (SENSITIVE_ENV_PREFIXES.some((prefix) => k.startsWith(prefix))) continue;
    clean[k] = String(v);
  }
  return clean;
}

/**
 * 探测用户交互式登录 Shell 的基础环境变量（解决桌面应用启动 Sidecar 时 PATH 缺失问题）。
 * 失败或超时时自动回退至当前进程环境并补全常用工具目录。
 *
 * @param {Record<string, string | undefined>} [fallbackEnv=process.env] 兜底环境
 * @returns {Record<string, string>} 可用于业务子进程的基础环境
 */
export function resolveLoginShellEnv(fallbackEnv = process.env) {
  const base = sanitizeChildEnv(fallbackEnv);
  if (process.platform === 'win32') {
    return base;
  }

  const userShell = base.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  try {
    const out = execFileSync(userShell, ['-lc', 'env -0'], {
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      env: base,
    });
    const parsed = {};
    for (const entry of out.split('\0')) {
      if (!entry) continue;
      const eq = entry.indexOf('=');
      if (eq <= 0) continue;
      parsed[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    if (parsed.PATH) {
      return sanitizeChildEnv({ ...base, ...parsed });
    }
  } catch {
    // 探测失败时静默降级至补全 PATH 策略
  }

  // 兜底补齐常见开发工具路径
  const home = homedir();
  const extraDirs = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, 'go', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.volta', 'bin'),
  ];
  const existing = (base.PATH || '').split(':').filter(Boolean);
  const mergedPath = [...new Set([...existing, ...extraDirs.filter((d) => existsSync(d))])].join(':');
  return { ...base, PATH: mergedPath };
}

/**
 * 校验并打开 http/https URL（防止非网页协议被误执行）。
 *
 * @param {string} rawUrl 目标 URL
 * @returns {Promise<void>}
 */
export function openExternalUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅允许打开 http/https 链接，拒绝协议: ${parsed.protocol}`);
  }
  const url = parsed.href;
  return new Promise((resolvePromise, rejectPromise) => {
    // Windows 下绕开 cmd.exe /c start，避免 URL 中的 `&` 查询参数被 cmd 截断或触发命令注入
    const cmd = process.platform === 'darwin'
      ? 'open'
      : process.platform === 'win32'
        ? 'rundll32.exe'
        : 'xdg-open';
    const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
    execFile(cmd, args, { timeout: 5000, windowsHide: true }, (err) => {
      if (err) rejectPromise(err);
      else resolvePromise();
    });
  });
}

/**
 * 创建初始任务运行态对象。
 *
 * @param {string} id 任务唯一 ID
 * @returns {object}
 */
function createEmptyRunState(id) {
  return {
    id,
    status: 'idle',
    pid: null,
    startedAt: null,
    endedAt: null,
    exitCode: null,
    signal: null,
    error: null,
    detectedUrls: [],
    logs: [],
    logSeq: 0,
    logFile: null,
    logFlushTimer: null,
    external: null,
    retiredItem: null,
    stateVersion: 0,
    child: null,
    inFlightStart: null,
    compoundStarting: false,
    stopPromise: null,
    readyResolve: null,
    readyReject: null,
    readyTimer: null,
    stopRequested: false,
  };
}

/**
 * 判断某状态是否表示进程/任务当前活跃（占用系统资源或正在拉起）。
 *
 * @param {string} status 运行状态
 * @returns {boolean}
 */
export function isActiveStatus(status) {
  return status === 'starting' || status === 'ready' || status === 'running' || status === 'stopping';
}

/**
 * 跨工作区任务与进程编排管理器。
 * 事件：
 * - `status`: `{ workspaceFolder, id, run }`
 * - `log`: `{ workspaceFolder, id, entry }`
 * - `workspace-updated`: `{ workspaceFolder }`
 */
export class ProcessManager extends EventEmitter {
  #baseEnv;
  #workspaces = new Map(); // normalizedPath -> { config, runs, unmanaged, rootWatcher, vscodeWatcher, debounceTimer, externalScanPromise, configVersion, unmanagedVersion }
  #openUrlImpl;
  #logDir;
  #enableExternal;
  #discoverWorkspaceExternal;
  #terminateExternal;

  /**
   * @param {{
   *   baseEnv?: Record<string, string>,
   *   openUrl?: (url: string) => Promise<void>,
   *   logDir?: string | null,
   *   enableExternal?: boolean,
   *   discoverExternal?: (params: object) => Promise<Map<string, object>>,
   *   discoverWorkspaceExternal?: typeof discoverWorkspaceExternalState,
   *   terminateExternal?: typeof terminateExternalProcessTree
   * }} [options]
   */
  constructor(options = {}) {
    super();
    this.#baseEnv = options.baseEnv ? sanitizeChildEnv(options.baseEnv) : resolveLoginShellEnv();
    this.#openUrlImpl = options.openUrl || openExternalUrl;
    this.#logDir = options.logDir ? resolve(options.logDir) : null;
    this.#enableExternal = options.enableExternal !== false;
    if (options.discoverWorkspaceExternal) {
      this.#discoverWorkspaceExternal = options.discoverWorkspaceExternal;
    } else if (options.discoverExternal) {
      this.#discoverWorkspaceExternal = async (params) => ({
        matched: await options.discoverExternal(params),
        unmanaged: [],
      });
    } else {
      this.#discoverWorkspaceExternal = discoverWorkspaceExternalState;
    }
    this.#terminateExternal = options.terminateExternal || terminateExternalProcessTree;
  }

  /**
   * 为指定工作区任务生成安全、无路径穿越风险的纯文本日志镜像路径。
   *
   * @param {string} workspaceFolder 规范化工作区根路径
   * @param {string} itemId 任务 ID
   * @returns {string | null} 日志文件绝对路径（未启用日志镜像时返回 null）
   */
  #buildLogFilePath(workspaceFolder, itemId) {
    if (!this.#logDir) return null;
    const hash = createHash('sha1').update(`${workspaceFolder}\0${itemId}`).digest('hex').slice(0, 10);
    const slug = String(itemId)
      .replace(/^(?:task|launch|compound|pkg|make|just|taskfile|pyproject|cargo|go|maven|gradle|deno|composer|pubspec|compose|idea|idea-compound):/, '')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'task';
    return join(this.#logDir, `${slug}-${hash}.log`);
  }

  /**
   * 将内存环形缓冲中的纯文本日志（已剥离 ANSI）以 0600 权限原子落盘，供模型直接 read_file 查看。
   *
   * @param {object} ws 工作区状态
   * @param {object} run 运行态
   */
  #flushLogFile(ws, run) {
    if (!this.#logDir) return;
    clearTimeout(run.logFlushTimer);
    run.logFlushTimer = null;
    if (run.logs.length === 0) return;

    const targetPath = this.#buildLogFilePath(ws.config.workspaceFolder, run.id);
    if (!targetPath) return;
    try {
      mkdirSync(this.#logDir, { recursive: true, mode: 0o700 });
      const content = `${run.logs.map((l) => stripAnsi(l.text)).join('\n')}\n`;
      const tmpPath = `${targetPath}.${process.pid}.tmp`;
      writeFileSync(tmpPath, content, { mode: 0o600, encoding: 'utf8' });
      try { chmodSync(tmpPath, 0o600); } catch {}
      renameSync(tmpPath, targetPath);
      try { chmodSync(targetPath, 0o600); } catch {}
      run.logFile = targetPath;
    } catch {
      // 日志落盘失败不阻断任务执行与实时 SSE
    }
  }

  /**
   * 防抖触发纯文本日志落盘，高频构建输出下合并磁盘写入。
   *
   * @param {object} ws 工作区状态
   * @param {object} run 运行态
   */
  #scheduleLogFlush(ws, run) {
    if (!this.#logDir || run.logFlushTimer) return;
    run.logFlushTimer = setTimeout(() => {
      run.logFlushTimer = null;
      this.#flushLogFile(ws, run);
    }, LOG_FLUSH_DEBOUNCE_MS);
    run.logFlushTimer.unref?.();
  }

  /**
   * 规范化工作区绝对路径。
   *
   * @param {string} workspaceFolder 原始路径或 file:// URI
   * @returns {string} 绝对路径
   */
  normalizeWorkspace(workspaceFolder) {
    if (!workspaceFolder || typeof workspaceFolder !== 'string') {
      throw new Error('缺少有效的工作区路径');
    }
    let raw = workspaceFolder.trim();
    if (raw.startsWith('file://')) {
      raw = decodeURIComponent(new URL(raw).pathname);
      if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(raw)) {
        raw = raw.slice(1);
      }
    }
    return resolve(raw);
  }

  /**
   * 确保工作区已加载配置并建立 .vscode/ 与根目录 package.json 文件监听。
   *
   * @param {string} workspaceFolder 工作区路径
   * @param {{forceReload?: boolean}} [options]
   * @returns {{config: object, runs: Map<string, object>, rootWatcher: object | null, vscodeWatcher: object | null, debounceTimer: any}}
   */
  #ensureWorkspace(workspaceFolder, { forceReload = false } = {}) {
    const root = this.normalizeWorkspace(workspaceFolder);
    let ws = this.#workspaces.get(root);
    if (!ws) {
      const config = loadWorkspaceConfig(root, this.#baseEnv);
      const runs = new Map();
      for (const item of config.items) {
        runs.set(item.id, createEmptyRunState(item.id));
      }
      ws = {
        config,
        runs,
        unmanaged: new Map(),
        rootWatcher: null,
        subdirWatchers: new Map(),
        pendingSubdirRebind: false,
        debounceTimer: null,
        externalScanPromise: null,
        configVersion: 1,
        unmanagedVersion: 0,
      };
      this.#workspaces.set(root, ws);
      this.#attachWatcher(root, ws);
    } else if (forceReload) {
      this.#reloadWorkspaceInternal(root, ws);
    }
    return ws;
  }

  /**
   * 重新解析工作区的 .vscode 配置（或在缺失 tasks.json 时解析 package.json），同时保留现有运行中任务的进程与日志态。
   *
   * @param {string} root 规范化工作区根路径
   * @param {object} ws 工作区状态对象
   */
  #reloadWorkspaceInternal(root, ws) {
    const nextConfig = loadWorkspaceConfig(root, this.#baseEnv);
    const configSignature = (cfg) => JSON.stringify({
      files: cfg?.files || {},
      warnings: cfg?.warnings || [],
      items: (cfg?.items || []).map((i) => [
        i.id,
        i.label,
        i.source,
        i.sourceFile || '',
        i.detail,
        i.detailKind || '',
        i.commandPreview,
        i.cwd,
        i.isBackground,
        i.runnable,
        i.dependsOn,
      ]),
    });
    const changed = configSignature(ws.config) !== configSignature(nextConfig);

    const prevById = new Map((ws.config?.items || []).map((item) => [item.id, item]));
    const nextIds = new Set(nextConfig.items.map((item) => item.id));
    for (const item of nextConfig.items) {
      let run = ws.runs.get(item.id);
      if (!run) {
        run = createEmptyRunState(item.id);
        ws.runs.set(item.id, run);
      }
      run.retiredItem = null;
    }
    // 保留仍在自管活跃/终止中的已移除配置项及其定义快照（确保切换配置后仍可见、可看日志、可停止）
    for (const [id, run] of ws.runs.entries()) {
      if (nextIds.has(id)) continue;
      if (isActiveStatus(run.status) || run.child || run.stopPromise) {
        if (!run.retiredItem) {
          run.retiredItem = prevById.get(id) || null;
        }
      } else {
        ws.runs.delete(id);
      }
    }
    ws.config = nextConfig;
    if (changed) {
      ws.configVersion = (ws.configVersion || 0) + 1;
      this.emit('workspace-updated', { workspaceFolder: root });
    }
  }

  /**
   * 同步单个 IDE 配置子目录监听器（目录创建时补挂，移除或替换时重建，确保热刷新不绑定失效 inode）。
   *
   * @param {object} ws 工作区状态
   * @param {string} key 监听器键名
   * @param {string} dirPath 目标子目录绝对路径
   * @param {(name: string) => boolean} shouldTrigger 文件名过滤函数
   * @param {() => void} scheduleReload 防抖重载触发器
   * @param {{forceRebind?: boolean, onFilename?: (name: string) => void}} [options]
   */
  #syncOneSubdirWatcher(ws, key, dirPath, shouldTrigger, scheduleReload, { forceRebind = false, onFilename = null } = {}) {
    const existing = ws.subdirWatchers.get(key);
    if (forceRebind && existing) {
      try { existing.close(); } catch {}
      ws.subdirWatchers.delete(key);
    }
    if (!existsSync(dirPath)) {
      const stale = ws.subdirWatchers.get(key);
      if (stale) {
        try { stale.close(); } catch {}
        ws.subdirWatchers.delete(key);
      }
      return;
    }
    if (ws.subdirWatchers.has(key)) return;

    try {
      const watcher = watch(dirPath, { persistent: false }, (_eventType, filename) => {
        const name = typeof filename === 'string' ? filename : '';
        if (onFilename) onFilename(name);
        if (name && !shouldTrigger(name)) return;
        scheduleReload();
      });
      watcher.on('error', () => {
        try { watcher.close(); } catch {}
        if (ws.subdirWatchers.get(key) === watcher) {
          ws.subdirWatchers.delete(key);
        }
      });
      ws.subdirWatchers.set(key, watcher);
    } catch {
      ws.subdirWatchers.delete(key);
    }
  }

  /**
   * 同步工作区 .vscode/、.run/、.idea/ 及 .idea/runConfigurations/ 子目录监听器。
   *
   * @param {string} root 工作区根路径
   * @param {object} ws 工作区状态
   * @param {() => void} scheduleReload 防抖重载触发器
   * @param {{forceRebind?: boolean}} [options]
   */
  #syncSubdirWatchers(root, ws, scheduleReload, { forceRebind = false } = {}) {
    this.#syncOneSubdirWatcher(
      ws,
      '.vscode',
      join(root, '.vscode'),
      (name) => name === 'tasks.json' || name === 'launch.json',
      scheduleReload,
      { forceRebind }
    );
    this.#syncOneSubdirWatcher(
      ws,
      '.run',
      join(root, '.run'),
      (name) => name.toLowerCase().endsWith('.xml'),
      scheduleReload,
      { forceRebind }
    );
    this.#syncOneSubdirWatcher(
      ws,
      '.idea',
      join(root, '.idea'),
      (name) => name === 'workspace.xml' || name === 'runConfigurations',
      scheduleReload,
      {
        forceRebind,
        onFilename: (name) => {
          if (!name || name === 'runConfigurations') {
            ws.pendingSubdirRebind = true;
          }
        },
      }
    );
    this.#syncOneSubdirWatcher(
      ws,
      '.idea/runConfigurations',
      join(root, '.idea', 'runConfigurations'),
      (name) => name.toLowerCase().endsWith('.xml'),
      scheduleReload,
      { forceRebind }
    );
  }

  /**
   * 为工作区根目录与 IDE 配置目录挂载非递归防抖文件监听器，配置与项目清单变更时自动刷新。
   *
   * @param {string} root 工作区根路径
   * @param {object} ws 工作区状态
   */
  #attachWatcher(root, ws) {
    if (!existsSync(root)) return;

    const scheduleReload = () => {
      clearTimeout(ws.debounceTimer);
      ws.debounceTimer = setTimeout(() => {
        const forceRebind = Boolean(ws.pendingSubdirRebind);
        ws.pendingSubdirRebind = false;
        this.#syncSubdirWatchers(root, ws, scheduleReload, { forceRebind });
        this.#reloadWorkspaceInternal(root, ws);
      }, 250);
      ws.debounceTimer.unref?.();
    };

    try {
      ws.rootWatcher = watch(root, { persistent: false }, (_eventType, filename) => {
        const name = typeof filename === 'string' ? filename : '';
        if (name) {
          if (ROOT_WATCH_IDE_DIRS.has(name)) {
            ws.pendingSubdirRebind = true;
            scheduleReload();
            return;
          }
          if (!isAutoDiscoveryWatchFile(name)) {
            return;
          }
          // 若当前工作区已由 .vscode/tasks.json 显式托管任务，则忽略根目录清单/锁文件变动避免无意义重算
          const hasConfiguredTasks = ws.config.items.some((item) => item.source === 'tasks');
          if (hasConfiguredTasks) {
            return;
          }
        } else {
          ws.pendingSubdirRebind = true;
        }
        scheduleReload();
      });
      ws.rootWatcher.on('error', () => {
        try { ws.rootWatcher?.close(); } catch {}
        ws.rootWatcher = null;
      });
    } catch {
      ws.rootWatcher = null;
    }

    this.#syncSubdirWatchers(root, ws, scheduleReload);
  }

  /**
   * 计算单条 RunState 的有效对外状态（自管活跃态优先，其次是已探测到的外部进程）。
   *
   * @param {object | undefined} run 运行态
   * @returns {string}
   */
  #effectiveRunStatus(run) {
    if (!run) return 'idle';
    if (isActiveStatus(run.status)) return run.status;
    if (run.external) return 'running';
    return run.status;
  }

  /**
   * 序列化单个运行态（剥离内部进程句柄与定时器，仅返回前端可消费字段）。
   *
   * @param {object} item 任务定义
   * @param {object} ws 工作区状态
   * @returns {object}
   */
  #serializeRunState(item, ws) {
    const run = ws.runs.get(item.id) || createEmptyRunState(item.id);
    if (item.runSpec?.mode === 'compound') {
      return this.#deriveCompoundRunState(item, ws, run);
    }
    // 浏览器 open-url 项若依赖了后台 preLaunchTask（如 Admin UI -> admin: dev），透出关联后台状态
    let linkedTask = null;
    if (item.runSpec?.mode === 'open-url' && item.dependsOn.length > 0) {
      const depId = item.dependsOn[0];
      const depItem = ws.config.items.find((i) => i.id === depId);
      const depRun = ws.runs.get(depId);
      if (depItem && depRun) {
        const depExternal = !isActiveStatus(depRun.status) && Boolean(depRun.external);
        const depUrls = depExternal
          ? [...(depRun.external?.detectedUrls || [])]
          : [...depRun.detectedUrls];
        linkedTask = {
          id: depItem.id,
          label: depItem.label,
          status: this.#effectiveRunStatus(depRun),
          external: depExternal,
          detectedUrls: depUrls,
        };
      }
    }

    const isExternalActive = !isActiveStatus(run.status) && Boolean(run.external);
    const urls = isExternalActive
      ? [...(run.external.detectedUrls || [])]
      : [...run.detectedUrls];
    if (item.openUrl && !urls.includes(item.openUrl)) {
      urls.unshift(item.openUrl);
    }

    if (isExternalActive) {
      return {
        id: item.id,
        status: 'running',
        pid: run.external.pid,
        startedAt: run.external.detectedAt,
        endedAt: null,
        exitCode: null,
        signal: null,
        error: null,
        external: true,
        externalCommand: run.external.command,
        detectedUrls: urls,
        logCount: run.logs.length,
        logFile: null,
        linkedTask,
      };
    }

    return {
      id: item.id,
      status: run.status,
      pid: run.pid,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      exitCode: run.exitCode,
      signal: run.signal,
      error: run.error,
      external: false,
      detectedUrls: urls,
      logCount: run.logs.length,
      logFile: run.logFile,
      linkedTask,
    };
  }

  /**
   * 从成员运行态实时派生复合任务/组合栈（Compound）的聚合状态。
   *
   * @param {object} item compound 任务定义
   * @param {object} ws 工作区状态
   * @param {object} selfRun compound 自身记录
   * @returns {object}
   */
  #deriveCompoundRunState(item, ws, selfRun) {
    const memberIds = this.#collectCompoundDirectTargets(item);
    const memberStates = memberIds.map((id) => {
      const target = ws.config.items.find((i) => i.id === id);
      const targetRun = ws.runs.get(id);
      let status = this.#effectiveRunStatus(targetRun);
      let external = Boolean(targetRun && !isActiveStatus(targetRun.status) && targetRun.external);
      // 若成员是 open-url 项且依赖后台 preLaunchTask（如 Admin UI -> admin: dev），直接以关联后台任务状态代表运行态
      if (target?.runSpec?.mode === 'open-url' && target.dependsOn.length > 0) {
        const dep = ws.config.items.find((i) => i.id === target.dependsOn[0]);
        const linkedRun = ws.runs.get(target.dependsOn[0]);
        if (dep?.isBackground && linkedRun) {
          status = this.#effectiveRunStatus(linkedRun);
          external = !isActiveStatus(linkedRun.status) && Boolean(linkedRun.external);
        }
      }
      return { id, label: target?.label || id, status, external };
    });

    const urls = new Set();
    for (const id of memberIds) {
      const target = ws.config.items.find((i) => i.id === id);
      const targetRun = ws.runs.get(id);
      if (target?.openUrl) urls.add(target.openUrl);
      const targetUrls = targetRun && !isActiveStatus(targetRun.status) && targetRun.external
        ? (targetRun.external.detectedUrls || [])
        : (targetRun?.detectedUrls || []);
      for (const u of targetUrls) urls.add(u);
      if (target?.runSpec?.mode === 'open-url' && target.dependsOn.length > 0) {
        const depRun = ws.runs.get(target.dependsOn[0]);
        const depUrls = depRun && !isActiveStatus(depRun.status) && depRun.external
          ? (depRun.external.detectedUrls || [])
          : (depRun?.detectedUrls || []);
        for (const u of depUrls) urls.add(u);
      }
    }

    let status = 'idle';
    if (selfRun.status === 'stopping') {
      status = 'stopping';
    } else if (selfRun.compoundStarting || memberStates.some((m) => m.status === 'starting')) {
      status = 'starting';
    } else if (memberStates.length > 0 && memberStates.every((m) => m.status === 'ready' || m.status === 'running' || m.status === 'succeeded')) {
      status = memberStates.some((m) => m.status === 'ready' || m.status === 'running') ? 'ready' : 'succeeded';
    } else if (memberStates.some((m) => m.status === 'ready' || m.status === 'running')) {
      status = 'running';
    } else if (selfRun.status === 'failed' || memberStates.some((m) => m.status === 'failed')) {
      status = 'failed';
    } else if (selfRun.status === 'stopped' || memberStates.some((m) => m.status === 'stopped')) {
      status = 'stopped';
    }

    return {
      id: item.id,
      status,
      pid: null,
      startedAt: selfRun.startedAt,
      endedAt: selfRun.endedAt,
      exitCode: null,
      signal: null,
      error: selfRun.error,
      external: memberStates.some((m) => m.external),
      detectedUrls: [...urls].slice(0, MAX_DETECTED_URLS),
      logCount: selfRun.logs.length,
      members: memberStates,
    };
  }

  /**
   * 收集复合任务直接面向的成员 ID（不含仅一次性的前置任务）。
   *
   * @param {object} item compound 任务定义
   * @returns {string[]}
   */
  #collectCompoundDirectTargets(item) {
    if (Array.isArray(item.runSpec?.memberIds) && item.runSpec.memberIds.length > 0) {
      return item.runSpec.memberIds;
    }
    return item.dependsOn || [];
  }

  /**
   * 收集停止一个 compound 时应同步停止的所有后台目标 ID。
   *
   * @param {object} item compound 定义
   * @param {object} ws 工作区状态
   * @param {Set<string>} visited 防止循环引用
   * @returns {string[]}
   */
  #collectStoppableIds(item, ws, visited = new Set()) {
    if (!item || visited.has(item.id)) return [];
    visited.add(item.id);

    const targets = [];
    if (item.runSpec?.mode === 'compound') {
      for (const memberId of this.#collectCompoundDirectTargets(item)) {
        const member = ws.config.items.find((i) => i.id === memberId);
        targets.push(...this.#collectStoppableIds(member, ws, visited));
      }
      return targets;
    }

    if (item.runSpec?.mode === 'open-url') {
      // 浏览器打开项本身无驻留进程，停止时联动停止其后台 preLaunchTask（如 admin: dev）
      for (const depId of item.dependsOn || []) {
        const dep = ws.config.items.find((i) => i.id === depId);
        if (dep?.isBackground) {
          targets.push(dep.id);
        }
      }
      return targets;
    }

    targets.push(item.id);
    return targets;
  }

  /**
   * 汇总工作区当前对外可见的任务定义（包含仍在活跃/终止中的已移除旧配置任务，避免切换配置后进程失联）。
   *
   * @param {object} ws 工作区状态
   * @returns {object[]}
   */
  #getVisibleItems(ws) {
    const visible = [...ws.config.items];
    const activeIds = new Set(visible.map((item) => item.id));
    for (const [id, run] of ws.runs.entries()) {
      if (activeIds.has(id) || !run.retiredItem) continue;
      if (isActiveStatus(run.status) || run.child || run.stopPromise) {
        visible.push(run.retiredItem);
      }
    }
    return visible;
  }

  /**
   * 在已退役任务彻底退出后清理残留运行态并通知前端移除对应卡片。
   *
   * @param {object} ws 工作区状态
   * @param {object} run 运行态
   */
  #pruneRetiredRunIfDone(ws, run) {
    if (!run?.retiredItem) return;
    if (ws.config.items.some((item) => item.id === run.id)) {
      run.retiredItem = null;
      return;
    }
    if (!run.child && !run.stopPromise && !isActiveStatus(run.status)) {
      run.retiredItem = null;
      ws.runs.delete(run.id);
      this.emit('workspace-updated', { workspaceFolder: ws.config.workspaceFolder });
    }
  }

  /**
   * 按完整 ID 或唯一 label 解析任务条目（方便 Agent 通过自然名称或精确 ID 调用）。
   *
   * @param {string} workspaceFolder 工作区路径
   * @param {string} idOrLabel 完整 ID（如 task:api）或展示名称（如 api / Admin Stack）
   * @returns {object} 匹配到的任务定义
   */
  resolveItem(workspaceFolder, idOrLabel) {
    const ws = this.#ensureWorkspace(workspaceFolder);
    const rawKey = String(idOrLabel ?? '');
    const key = rawKey.trim();
    if (!key) {
      throw new Error('缺少任务 ID 或名称');
    }
    const candidates = this.#getVisibleItems(ws);
    const exact = candidates.find((i) => i.id === rawKey) || candidates.find((i) => i.id === key);
    if (exact) return exact;

    const byLabel = candidates.filter((i) => i.label === key);
    if (byLabel.length === 1) return byLabel[0];
    if (byLabel.length > 1) {
      throw new Error(`名称 "${key}" 存在多个同名项，请使用精确 ID: ${byLabel.map((i) => i.id).join(', ')}`);
    }

    const lower = key.toLowerCase();
    const ciMatches = candidates.filter((i) => i.label.toLowerCase() === lower);
    if (ciMatches.length === 1) return ciMatches[0];
    if (ciMatches.length > 1) {
      throw new Error(`名称 "${key}" 存在多个匹配项，请使用精确 ID: ${ciMatches.map((i) => i.id).join(', ')}`);
    }

    const available = candidates.map((i) => i.id).join(', ');
    throw new Error(`未找到任务 "${key}"${available ? `；可用项: ${available}` : ''}`);
  }

  /**
   * 获取指定工作区的完整视图快照。
   *
   * @param {string} workspaceFolder 工作区路径
   * @param {{reload?: boolean}} [options]
   * @returns {object}
   */
  getWorkspaceSnapshot(workspaceFolder, { reload = false } = {}) {
    const ws = this.#ensureWorkspace(workspaceFolder, { forceReload: reload });
    const configuredIds = new Set(ws.config.items.map((item) => item.id));
    const items = this.#getVisibleItems(ws).map((item) => ({
      id: item.id,
      label: item.label,
      source: item.source,
      sourceFile: item.sourceFile || null,
      kind: item.kind,
      type: item.type,
      detail: item.detail,
      detailKind: item.detailKind || null,
      group: item.group,
      isBackground: item.isBackground,
      dependsOn: item.dependsOn,
      dependsLabels: item.dependsLabels,
      dependsOrder: item.dependsOrder,
      relativeCwd: item.relativeCwd,
      commandPreview: item.commandPreview,
      runnable: item.runnable,
      unsupportedReason: item.unsupportedReason,
      openUrl: item.openUrl,
      retired: !configuredIds.has(item.id),
      run: this.#serializeRunState(item, ws),
    }));

    const unmanaged = [...ws.unmanaged.values()].map((entry) => ({
      id: entry.id,
      label: entry.label,
      pid: entry.pid,
      command: entry.command,
      compactCommand: entry.compactCommand,
      relativeCwd: entry.relativeCwd,
      status: entry.stopping ? 'stopping' : 'running',
      startedAt: entry.detectedAt,
      detectedUrls: [...(entry.detectedUrls || [])],
    }));

    return {
      workspaceFolder: ws.config.workspaceFolder,
      workspaceName: ws.config.workspaceName,
      files: ws.config.files,
      warnings: ws.config.warnings,
      items,
      unmanaged,
      otherWorkspaces: this.getOverview().filter((w) => w.workspaceFolder !== ws.config.workspaceFolder && w.activeCount > 0),
    };
  }

  /**
   * 汇总所有已加载工作区的活跃进程计数。
   *
   * @returns {Array<{workspaceFolder: string, workspaceName: string, activeCount: number}>}
   */
  getOverview() {
    const list = [];
    for (const [root, ws] of this.#workspaces.entries()) {
      let activeCount = 0;
      for (const [id, run] of ws.runs.entries()) {
        const item = ws.config.items.find((i) => i.id === id) || run.retiredItem;
        if (item?.runSpec?.mode === 'compound') continue;
        if (isActiveStatus(run.status) || Boolean(run.external)) activeCount += 1;
      }
      activeCount += ws.unmanaged.size;
      list.push({
        workspaceFolder: root,
        workspaceName: ws.config.workspaceName,
        activeCount,
      });
    }
    return list;
  }

  /**
   * 获取某项任务的日志缓冲副本。
   *
   * @param {string} workspaceFolder 工作区路径
   * @param {string} id 任务 ID
   * @returns {Array<{seq: number, ts: number, stream: string, text: string}>}
   */
  getLogs(workspaceFolder, id) {
    const ws = this.#ensureWorkspace(workspaceFolder);
    const run = ws.runs.get(id);
    return run ? [...run.logs] : [];
  }

  /**
   * 清空某项任务的日志缓冲。
   *
   * @param {string} workspaceFolder 工作区路径
   * @param {string} id 任务 ID
   */
  clearLogs(workspaceFolder, id) {
    const ws = this.#ensureWorkspace(workspaceFolder);
    const run = ws.runs.get(id);
    if (!run) return;
    clearTimeout(run.logFlushTimer);
    run.logFlushTimer = null;
    run.logs = [];
    if (run.logFile) {
      try { unlinkSync(run.logFile); } catch {}
      run.logFile = null;
    }
    this.#emitStatus(ws, id);
  }

  /**
   * 写入一条日志到环形缓冲并向事件监听者广播。
   *
   * @param {object} ws 工作区状态
   * @param {object} run 运行态
   * @param {'stdout'|'stderr'|'system'} stream 流类型
   * @param {string} text 行文本
   */
  #appendLog(ws, run, stream, text) {
    const entry = {
      seq: ++run.logSeq,
      ts: Date.now(),
      stream,
      text,
    };
    run.logs.push(entry);
    if (run.logs.length > MAX_LOG_LINES) {
      run.logs.splice(0, run.logs.length - MAX_LOG_LINES);
    }
    this.#scheduleLogFlush(ws, run);
    this.emit('log', {
      workspaceFolder: ws.config.workspaceFolder,
      id: run.id,
      entry,
    });
  }

  /**
   * 广播任务状态变化（同时刷新依赖它的 compound/open-url 视图态）。
   *
   * @param {object} ws 工作区状态
   * @param {string} id 任务 ID
   */
  #emitStatus(ws, id) {
    const run = ws.runs.get(id);
    if (run && (run.status === 'ready' || run.status === 'running' || run.status === 'succeeded' || run.status === 'failed' || run.status === 'stopped')) {
      this.#flushLogFile(ws, run);
    }
    const item = ws.config.items.find((i) => i.id === id) || run?.retiredItem || null;
    if (item) {
      this.emit('status', {
        workspaceFolder: ws.config.workspaceFolder,
        id,
        run: this.#serializeRunState(item, ws),
      });
    }
    // 同步通知引用了当前任务的 compound 或 open-url 项刷新派生状态
    for (const other of ws.config.items) {
      if (other.id === id) continue;
      if (
        other.runSpec?.mode === 'compound' ||
        (other.runSpec?.mode === 'open-url' && other.dependsOn.includes(id))
      ) {
        this.emit('status', {
          workspaceFolder: ws.config.workspaceFolder,
          id: other.id,
          run: this.#serializeRunState(other, ws),
        });
      }
    }
  }

  /**
   * 汇总所有已加载工作区当前自管子进程的 PID 集合。
   *
   * @returns {Set<number>}
   */
  #collectOwnedPidSet() {
    const owned = new Set();
    for (const otherWs of this.#workspaces.values()) {
      for (const run of otherWs.runs.values()) {
        if (run.pid) owned.add(run.pid);
      }
    }
    return owned;
  }

  /**
   * 按需扫描指定工作区匹配配置命令的外部运行进程（如 Agent run_command 或用户终端启动的服务），
   * 单工作区并发调用自动合并（single-flight），通过 per-run stateVersion 与二次 ownedPids 校验防止陈旧扫描覆盖并发启停。
   *
   * @param {string} workspaceFolder 工作区路径
   * @returns {Promise<boolean>} 是否产生了状态变化
   */
  async syncExternalProcesses(workspaceFolder) {
    if (!this.#enableExternal) return false;
    const ws = this.#ensureWorkspace(workspaceFolder);
    if (ws.externalScanPromise && ws.externalScanVersion === ws.configVersion) {
      return ws.externalScanPromise;
    }

    const scanConfigVersion = ws.configVersion;
    const scanUnmanagedVersion = ws.unmanagedVersion;
    const scanPromise = (async () => {
      const ownedBefore = this.#collectOwnedPidSet();
      const versionsBefore = new Map();
      const eligibleItems = [];

      for (const item of ws.config.items) {
        let run = ws.runs.get(item.id);
        if (!run) {
          run = createEmptyRunState(item.id);
          ws.runs.set(item.id, run);
        }
        versionsBefore.set(item.id, run.stateVersion);
        if (!isActiveStatus(run.status) && !run.inFlightStart && !run.stopPromise) {
          eligibleItems.push(item);
        }
      }

      let detected = new Map();
      let detectedUnmanaged = [];
      try {
        const result = await this.#discoverWorkspaceExternal({
          workspaceFolder: ws.config.workspaceFolder,
          items: eligibleItems,
          ownedPids: ownedBefore,
        });
        detected = result?.matched instanceof Map ? result.matched : new Map();
        detectedUnmanaged = Array.isArray(result?.unmanaged) ? result.unmanaged : [];
      } catch {
        // ps/lsof 瞬时超时或失败时保持现有外部运行态不变，不误清空
        return false;
      }

      // 扫描期间若配置已重载，丢弃本次旧配置扫描结果
      if (ws.configVersion !== scanConfigVersion) {
        return false;
      }

      const ownedNow = this.#collectOwnedPidSet();
      const changedIds = [];
      for (const item of ws.config.items) {
        if (item.runSpec?.mode === 'compound' || item.runSpec?.mode === 'open-url') continue;
        const run = ws.runs.get(item.id);
        if (!run) continue;

        // 扫描期间若发生过启停/退出/重启（stateVersion 递增）或正在启停，跳过本次陈旧结果
        if (
          run.stateVersion !== versionsBefore.get(item.id) ||
          isActiveStatus(run.status) ||
          run.inFlightStart ||
          run.stopPromise
        ) {
          continue;
        }

        const rawMatch = detected.get(item.id) || null;
        const match = rawMatch && !ownedNow.has(rawMatch.pid) ? rawMatch : null;
        const prev = run.external;
        if (match) {
          const samePid = prev && prev.pid === match.pid && prev.lstart === (match.lstart || '');
          const sameUrls = prev && JSON.stringify(prev.detectedUrls || []) === JSON.stringify(match.detectedUrls || []);
          const sameCmd = prev && prev.command === match.command;
          if (!samePid || !sameUrls || !sameCmd) {
            run.external = {
              pid: match.pid,
              pgid: match.pgid,
              lstart: match.lstart || '',
              command: match.command,
              cwd: match.cwd,
              detectedUrls: match.detectedUrls || [],
              detectedAt: samePid ? prev.detectedAt : Date.now(),
            };
            changedIds.push(item.id);
          }
        } else if (prev) {
          run.external = null;
          // 外部进程自然退出后，若此前残留过更早的失败状态则回退为 idle，避免误复活旧报错
          if (run.status === 'failed') {
            run.status = 'idle';
            run.error = null;
          }
          changedIds.push(item.id);
        }
      }

      // 同步「其他活跃进程」列表（若扫描期间触发了手动停止则跳过本次陈旧快照，防复活已停 PID）
      let unmanagedChanged = false;
      if (ws.unmanagedVersion === scanUnmanagedVersion) {
        const nextUnmanaged = new Map();
        // 保留仍在停止中的条目，防止并发停止期间 UI 闪烁
        for (const [id, existing] of ws.unmanaged.entries()) {
          if (existing.stopping || existing.stopPromise) {
            nextUnmanaged.set(id, existing);
          }
        }
        for (const item of detectedUnmanaged) {
          if (ownedNow.has(item.pid)) continue;
          const prev = ws.unmanaged.get(item.id);
          if (prev?.stopping || prev?.stopPromise) continue;
          const sameProc = prev && prev.pid === item.pid && prev.lstart === (item.lstart || '');
          nextUnmanaged.set(item.id, {
            ...item,
            detectedAt: sameProc ? prev.detectedAt : Date.now(),
            stopping: false,
            stopPromise: null,
          });
        }

        if (nextUnmanaged.size !== ws.unmanaged.size) {
          unmanagedChanged = true;
        } else {
          for (const [id, nextEntry] of nextUnmanaged.entries()) {
            const prev = ws.unmanaged.get(id);
            if (
              !prev ||
              prev.pid !== nextEntry.pid ||
              prev.lstart !== nextEntry.lstart ||
              prev.command !== nextEntry.command ||
              prev.stopping !== nextEntry.stopping ||
              JSON.stringify(prev.detectedUrls || []) !== JSON.stringify(nextEntry.detectedUrls || [])
            ) {
              unmanagedChanged = true;
              break;
            }
          }
        }

        if (unmanagedChanged) {
          ws.unmanaged = nextUnmanaged;
        }
      }

      if (unmanagedChanged) {
        this.emit('workspace-updated', { workspaceFolder: ws.config.workspaceFolder });
      } else {
        for (const id of changedIds) {
          this.#emitStatus(ws, id);
        }
      }
      return changedIds.length > 0 || unmanagedChanged;
    })().finally(() => {
      if (ws.externalScanPromise === scanPromise) {
        ws.externalScanPromise = null;
      }
    });

    ws.externalScanVersion = scanConfigVersion;
    ws.externalScanPromise = scanPromise;
    return scanPromise;
  }

  /**
   * 停止单个未写入 .vscode/tasks.json 的工作区外部活跃进程（不通过 stopAll 批量触发）。
   *
   * @param {string} workspaceFolder 工作区路径
   * @param {string} id 外部进程 ID（形如 ext:<pid>）
   * @returns {Promise<{ok: true, id: string, pid: number}>}
   */
  async stopUnmanagedProcess(workspaceFolder, id) {
    const ws = this.#ensureWorkspace(workspaceFolder);
    const key = String(id || '').trim();
    const entry = ws.unmanaged.get(key);
    if (!entry) {
      throw new Error(`未找到外部活跃进程: ${key}`);
    }
    if (entry.stopPromise) {
      await entry.stopPromise;
      return { ok: true, id: key, pid: entry.pid };
    }

    entry.stopping = true;
    ws.unmanagedVersion += 1;
    this.emit('workspace-updated', { workspaceFolder: ws.config.workspaceFolder });

    const stopPromise = (async () => {
      try {
        await this.#terminateExternal(entry.pid, {
          expectedCommand: entry.command,
          expectedCwd: entry.cwd,
          expectedLstart: entry.lstart,
        });
        ws.unmanaged.delete(key);
        ws.unmanagedVersion += 1;
        this.emit('workspace-updated', { workspaceFolder: ws.config.workspaceFolder });
      } catch (err) {
        entry.stopping = false;
        ws.unmanagedVersion += 1;
        this.emit('workspace-updated', { workspaceFolder: ws.config.workspaceFolder });
        throw err;
      } finally {
        if (entry.stopPromise === stopPromise) {
          entry.stopPromise = null;
        }
      }
    })();

    entry.stopPromise = stopPromise;
    await stopPromise;
    return { ok: true, id: key, pid: entry.pid };
  }

  /**
   * 将工作区中识别到的其他活跃进程保存为 `.vscode/tasks.json` 永久后台任务，并立即热重载关联运行态。
   *
   * @param {string} workspaceFolder 工作区路径
   * @param {string} id 外部进程 ID（形如 ext:<pid>）
   * @param {{label?: string}} [options]
   * @returns {Promise<{filePath: string, task: object, snapshot: object}>}
   */
  async saveUnmanagedAsTask(workspaceFolder, id, options = {}) {
    const ws = this.#ensureWorkspace(workspaceFolder);
    const key = String(id || '').trim();
    const entry = ws.unmanaged.get(key);
    if (!entry) {
      throw new Error(`未找到外部活跃进程: ${key}`);
    }
    if (entry.stopping || entry.stopPromise) {
      throw new Error('该外部进程正在停止中，无法保存为任务');
    }
    // 同条目并发保存请求单飞合并，避免向 .vscode/tasks.json 写入重复任务
    if (entry.savePromise) {
      return entry.savePromise;
    }

    const savePromise = (async () => {
      const { filePath, task } = appendTaskToWorkspace(ws.config.workspaceFolder, {
        label: options.label || entry.label,
        command: entry.compactCommand || entry.command,
        relativeCwd: entry.relativeCwd,
        isBackground: true,
      });

      clearTimeout(ws.debounceTimer);
      this.#reloadWorkspaceInternal(ws.config.workspaceFolder, ws);
      const compiledItem = ws.config.items.find((i) => i.source === 'tasks' && i.label === task.label);
      const taskId = compiledItem?.id || `task:${task.label}`;
      await this.syncExternalProcesses(ws.config.workspaceFolder).catch(() => {});
      return {
        filePath,
        task,
        taskId,
        snapshot: this.getWorkspaceSnapshot(ws.config.workspaceFolder),
      };
    })().finally(() => {
      if (entry.savePromise === savePromise) {
        entry.savePromise = null;
      }
    });

    entry.savePromise = savePromise;
    return savePromise;
  }

  /**
   * 启动指定任务、服务或组合栈。
   * 异步语义：
   * - 对一次性任务：等待任务执行完毕后 resolve（失败时 reject）；
   * - 对后台服务：等待就绪（匹配 problemMatcher.background.endsPattern 或短暂稳定存活）后 resolve，服务继续在后台运行；
   * - 对复合任务/组合栈：编排全部依赖与成员并等待其就绪。
   *
   * @param {string} workspaceFolder 工作区路径
   * @param {string} id 任务 ID
   * @param {{asDependency?: boolean, visiting?: Set<string>}} [opts]
   * @returns {Promise<object>} 启动后的运行态快照
   */
  async startItem(workspaceFolder, id, opts = {}) {
    const ws = this.#ensureWorkspace(workspaceFolder);
    const item = this.resolveItem(workspaceFolder, id);
    const resolvedId = item.id;
    if (!item.runnable || !item.runSpec) {
      throw new Error(item.unsupportedReason || `任务 "${item.label}" 不可直接启动`);
    }

    const visiting = opts.visiting || new Set();
    if (visiting.has(resolvedId)) {
      throw new Error(`检测到循环依赖: ${[...visiting, resolvedId].join(' -> ')}`);
    }

    let run = ws.runs.get(resolvedId);
    if (!run) {
      run = createEmptyRunState(resolvedId);
      ws.runs.set(resolvedId, run);
    }

    // 记录由 Agent 触发的动作，便于 UI 面板同步高亮跟随
    if (opts.actor === 'agent' && !opts.asDependency) {
      this.emit('agent-action', {
        workspaceFolder: ws.config.workspaceFolder,
        id: resolvedId,
        label: item.label,
        action: 'start',
      });
    }

    // 同一任务已有进行中的停止流程时先等待其彻底结束，避免新旧状态互相覆写
    if (run.stopPromise) {
      await run.stopPromise.catch(() => {});
    }

    // 同一任务已有进行中的启动流程时直接合并等待，避免重复拉起（如多服务共享 infra: up）
    if (run.inFlightStart) {
      return run.inFlightStart;
    }

    // 后台服务若已处于自管运行态直接复用；若缓存为外部运行态则先确认 PID 仍存活再决定复用
    if (item.isBackground && item.runSpec.mode !== 'compound') {
      if (run.status === 'ready' || run.status === 'running') {
        return this.#serializeRunState(item, ws);
      }
      if (run.external) {
        let stillAlive = false;
        try {
          process.kill(run.external.pid, 0);
          stillAlive = true;
        } catch {
          stillAlive = false;
        }
        if (stillAlive) {
          return this.#serializeRunState(item, ws);
        }
        run.external = null;
      }
    }

    run.external = null;
    run.stateVersion += 1;

    const nextVisiting = new Set(visiting);
    nextVisiting.add(resolvedId);

    const startPromise = (async () => {
      try {
        if (item.runSpec.mode === 'compound') {
          return await this.#runCompound(ws, item, run, nextVisiting);
        }

        // 先按顺序或并行执行前置依赖（dependsOn / preLaunchTask）
        if (item.dependsOn.length > 0) {
          run.status = 'starting';
          run.startedAt = Date.now();
          run.endedAt = null;
          run.error = null;
          run.stopRequested = false;
          this.#appendLog(ws, run, 'system', `等待前置任务: ${item.dependsLabels.join(', ')}`);
          this.#emitStatus(ws, item.id);
          try {
            await this.#runDependencies(ws, item.dependsOn, item.dependsOrder, nextVisiting);
          } catch (err) {
            run.status = run.stopRequested ? 'stopped' : 'failed';
            run.error = err instanceof Error ? err.message : String(err);
            run.endedAt = Date.now();
            this.#appendLog(ws, run, 'stderr', `前置任务失败: ${run.error}`);
            this.#emitStatus(ws, item.id);
            throw err;
          }
          if (run.stopRequested) {
            run.status = 'stopped';
            run.endedAt = Date.now();
            this.#appendLog(ws, run, 'system', '任务在前置等待阶段已取消');
            this.#emitStatus(ws, item.id);
            throw new Error(`任务 "${item.label}" 已取消`);
          }
        }

        if (item.runSpec.mode === 'open-url') {
          return await this.#runOpenUrl(ws, item, run);
        }

        return await this.#spawnProcess(ws, item, run);
      } finally {
        if (run.inFlightStart === startPromise) {
          run.inFlightStart = null;
        }
      }
    })();

    run.inFlightStart = startPromise;
    return startPromise;
  }

  /**
   * 按 dependsOrder 执行一组前置依赖项。
   *
   * @param {object} ws 工作区状态
   * @param {string[]} depIds 依赖 ID 列表
   * @param {'sequence'|'parallel'} order 执行顺序
   * @param {Set<string>} visiting 环检测集合
   */
  async #runDependencies(ws, depIds, order, visiting) {
    if (order === 'sequence') {
      for (const depId of depIds) {
        await this.startItem(ws.config.workspaceFolder, depId, { asDependency: true, visiting });
      }
      return;
    }
    await Promise.all(
      depIds.map((depId) => this.startItem(ws.config.workspaceFolder, depId, { asDependency: true, visiting }))
    );
  }

  /**
   * 执行复合任务或 launch.json compounds 组合栈。
   *
   * @param {object} ws 工作区状态
   * @param {object} item 复合定义
   * @param {object} run 运行态
   * @param {Set<string>} visiting 环检测集合
   * @returns {Promise<object>}
   */
  async #runCompound(ws, item, run, visiting) {
    run.startedAt = Date.now();
    run.endedAt = null;
    run.error = null;
    run.status = 'starting';
    run.compoundStarting = true;
    this.#appendLog(ws, run, 'system', `启动组合 "${item.label}" (${item.dependsLabels.join(', ')})`);
    this.#emitStatus(ws, item.id);

    try {
      if (item.runSpec.preLaunchTaskId) {
        await this.startItem(ws.config.workspaceFolder, item.runSpec.preLaunchTaskId, { asDependency: true, visiting });
      }
      const targets = this.#collectCompoundDirectTargets(item);
      await this.#runDependencies(ws, targets, item.dependsOrder, visiting);
      run.compoundStarting = false;
      run.error = null;
      this.#appendLog(ws, run, 'system', `组合 "${item.label}" 已全部拉起`);
    } catch (err) {
      run.compoundStarting = false;
      run.error = err instanceof Error ? err.message : String(err);
      run.status = 'failed';
      this.#appendLog(ws, run, 'stderr', `组合启动失败: ${run.error}`);
      this.#emitStatus(ws, item.id);
      throw err;
    }

    this.#emitStatus(ws, item.id);
    return this.#serializeRunState(item, ws);
  }

  /**
   * 执行浏览器 URL 打开类配置（如 Chrome launch.json 项）。
   *
   * @param {object} ws 工作区状态
   * @param {object} item 任务定义
   * @param {object} run 运行态
   * @returns {Promise<object>}
   */
  async #runOpenUrl(ws, item, run) {
    run.startedAt = Date.now();
    run.endedAt = null;
    run.error = null;
    run.status = 'running';
    if (!run.detectedUrls.includes(item.runSpec.url)) {
      run.detectedUrls.unshift(item.runSpec.url);
    }
    this.#appendLog(ws, run, 'system', `打开浏览器: ${item.runSpec.url}`);
    this.#emitStatus(ws, item.id);

    try {
      await this.#openUrlImpl(item.runSpec.url);
      run.status = 'succeeded';
      run.exitCode = 0;
      run.endedAt = Date.now();
      this.#emitStatus(ws, item.id);
      return this.#serializeRunState(item, ws);
    } catch (err) {
      run.status = 'failed';
      run.error = err instanceof Error ? err.message : String(err);
      run.endedAt = Date.now();
      this.#appendLog(ws, run, 'stderr', `打开浏览器失败: ${run.error}`);
      this.#emitStatus(ws, item.id);
      throw err;
    }
  }

  /**
   * 实际派生 OS 子进程并管理其就绪判定与退出生命周期。
   *
   * @param {object} ws 工作区状态
   * @param {object} item 任务定义
   * @param {object} run 运行态
   * @returns {Promise<object>}
   */
  #spawnProcess(ws, item, run) {
    const spec = item.runSpec;
    const childEnv = {
      ...this.#baseEnv,
      ...spec.env,
      FORCE_COLOR: spec.env?.FORCE_COLOR ?? '1',
    };

    if (!existsSync(spec.cwd)) {
      run.status = 'failed';
      run.error = `工作目录不存在: ${spec.cwd}`;
      run.endedAt = Date.now();
      this.#appendLog(ws, run, 'stderr', run.error);
      this.#emitStatus(ws, item.id);
      return Promise.reject(new Error(run.error));
    }

    run.status = item.isBackground ? 'starting' : 'running';
    run.startedAt = Date.now();
    run.endedAt = null;
    run.exitCode = null;
    run.signal = null;
    run.error = null;
    run.detectedUrls = [];
    run.stopRequested = false;

    const headerCmd = spec.mode === 'shell' ? spec.commandLine : `${spec.command} ${spec.args.join(' ')}`.trim();
    this.#appendLog(ws, run, 'system', `$ ${headerCmd}  (cwd: ${item.relativeCwd})`);
    this.#emitStatus(ws, item.id);

    // 编译可选后台就绪正则（非法正则安全降级为默认延时就绪）
    let endsRegex = null;
    if (item.isBackground && item.backgroundMatcher?.endsPattern) {
      try {
        endsRegex = new RegExp(item.backgroundMatcher.endsPattern);
      } catch {
        this.#appendLog(ws, run, 'system', `警告: problemMatcher.background.endsPattern 不是合法正则，已降级为默认就绪判定`);
      }
    }

    let spawnCmd;
    let spawnArgs;
    let windowsVerbatimArguments = false;
    if (spec.mode === 'shell') {
      if (process.platform === 'win32') {
        const useDefaultCmd = !spec.shell?.executable && !Array.isArray(spec.shell?.args);
        spawnCmd = spec.shell?.executable || process.env.ComSpec || 'cmd.exe';
        if (useDefaultCmd) {
          // 对齐 Node shell:true 语义：用外层双引号 + windowsVerbatimArguments 防止 libuv 把内嵌引号转义为 \"
          spawnArgs = ['/d', '/s', '/c', `"${spec.commandLine}"`];
          windowsVerbatimArguments = true;
        } else {
          spawnArgs = Array.isArray(spec.shell?.args)
            ? [...spec.shell.args, spec.commandLine]
            : ['/d', '/s', '/c', spec.commandLine];
        }
      } else {
        spawnCmd = spec.shell?.executable || (existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh');
        spawnArgs = Array.isArray(spec.shell?.args)
          ? [...spec.shell.args, spec.commandLine]
          : ['-c', spec.commandLine];
      }
    } else {
      spawnCmd = spec.command;
      spawnArgs = spec.args;
    }

    return new Promise((resolveStart, rejectStart) => {
      let settled = false;
      const settleOk = () => {
        if (settled) return;
        settled = true;
        clearTimeout(run.readyTimer);
        run.readyTimer = null;
        resolveStart(this.#serializeRunState(item, ws));
      };
      const settleErr = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(run.readyTimer);
        run.readyTimer = null;
        rejectStart(err);
      };

      let child;
      try {
        child = spawn(spawnCmd, spawnArgs, {
          cwd: spec.cwd,
          env: childEnv,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments,
        });
      } catch (err) {
        run.status = 'failed';
        run.error = err instanceof Error ? err.message : String(err);
        run.endedAt = Date.now();
        this.#appendLog(ws, run, 'stderr', `启动失败: ${run.error}`);
        this.#emitStatus(ws, item.id);
        settleErr(err);
        return;
      }

      run.child = child;
      run.pid = child.pid ?? null;
      this.#emitStatus(ws, item.id);

      const handleLine = (stream, line) => {
        this.#appendLog(ws, run, stream, line);

        // 自动探测输出中的本地 URL
        const urls = extractLocalUrls(line);
        let urlAdded = false;
        for (const u of urls) {
          if (!run.detectedUrls.includes(u)) {
            run.detectedUrls.push(u);
            if (run.detectedUrls.length > MAX_DETECTED_URLS) {
              run.detectedUrls.shift();
            }
            urlAdded = true;
          }
        }

        // 检查后台服务就绪正则
        if (item.isBackground && endsRegex && run.status === 'starting') {
          if (endsRegex.test(stripAnsi(line))) {
            run.status = 'ready';
            this.#emitStatus(ws, item.id);
            settleOk();
            return;
          }
        }

        if (urlAdded) {
          this.#emitStatus(ws, item.id);
        }
      };

      // 按行切片缓冲 stdout / stderr，避免半行 JSON 或 URL 被拆断
      const wireStream = (readable, streamName) => {
        if (!readable) return;
        let carry = '';
        readable.setEncoding('utf8');
        readable.on('data', (chunk) => {
          carry += chunk;
          const parts = carry.split(/\r?\n/);
          carry = parts.pop() ?? '';
          for (const line of parts) {
            handleLine(streamName, line);
          }
        });
        readable.on('end', () => {
          if (carry) {
            handleLine(streamName, carry);
            carry = '';
          }
        });
      };

      wireStream(child.stdout, 'stdout');
      wireStream(child.stderr, 'stderr');

      if (item.isBackground) {
        if (endsRegex) {
          // 配置了就绪正则但长时间未命中时放行等待方，避免下游永久卡死
          run.readyTimer = setTimeout(() => {
            if (run.child === child && run.status === 'starting') {
              run.status = 'running';
              this.#appendLog(ws, run, 'system', '提示: 等待就绪模式超时，任务仍在后台运行');
              this.#emitStatus(ws, item.id);
              settleOk();
            }
          }, BG_MATCHER_TIMEOUT_MS);
        } else {
          // 未配置就绪正则的后台服务：稳定存活短暂窗口即视为 running
          run.readyTimer = setTimeout(() => {
            if (run.child === child && run.status === 'starting') {
              run.status = 'running';
              this.#emitStatus(ws, item.id);
              settleOk();
            }
          }, DEFAULT_BG_READY_DELAY_MS);
        }
        run.readyTimer.unref?.();
      }

      child.on('error', (err) => {
        if (run.child !== child) return;
        run.child = null;
        run.pid = null;
        run.status = 'failed';
        run.error = err.code === 'ENOENT' ? `找不到可执行命令 "${spawnCmd}"` : err.message;
        run.endedAt = Date.now();
        this.#appendLog(ws, run, 'stderr', `进程启动异常: ${run.error}`);
        this.#emitStatus(ws, item.id);
        settleErr(new Error(run.error));
        this.#pruneRetiredRunIfDone(ws, run);
      });

      child.on('close', (code, signal) => {
        if (run.child !== child) return;
        clearTimeout(run.readyTimer);
        run.readyTimer = null;
        run.child = null;
        run.pid = null;
        run.exitCode = code;
        run.signal = signal;
        run.endedAt = Date.now();
        run.stateVersion += 1;

        if (run.stopRequested) {
          run.status = 'stopped';
          run.error = null;
          this.#appendLog(ws, run, 'system', `Process stopped (${signal || `exit ${code}`})`);
          this.#emitStatus(ws, item.id);
          settleErr(new Error(`任务 "${item.label}" 已被停止`));
          this.#pruneRetiredRunIfDone(ws, run);
          return;
        }

        if (code === 0) {
          run.status = 'succeeded';
          run.error = null;
          this.#appendLog(ws, run, 'system', 'Process exited (code 0)');
          this.#emitStatus(ws, item.id);
          settleOk();
        } else {
          run.status = 'failed';
          run.error = signal ? `Process terminated by ${signal}` : `Process exited with code ${code}`;
          this.#appendLog(ws, run, 'stderr', run.error);
          this.#emitStatus(ws, item.id);
          settleErr(new Error(`任务 "${item.label}" ${run.error}`));
        }
        this.#pruneRetiredRunIfDone(ws, run);
      });
    });
  }

  /**
   * 停止单个任务或组合栈（按进程组终止整个子进程树）。
   *
   * @param {string} workspaceFolder 工作区路径
   * @param {string} id 任务 ID
   * @returns {Promise<object>} 停止后的运行态
   */
  async stopItem(workspaceFolder, id, opts = {}) {
    const ws = this.#ensureWorkspace(workspaceFolder);
    let item = null;
    try {
      item = this.resolveItem(workspaceFolder, id);
    } catch {
      const orphanRun = ws.runs.get(id);
      if (orphanRun?.child) {
        await this.#terminateRun(ws, orphanRun);
        return { id, status: 'stopped' };
      }
      throw new Error(`未找到任务: ${id}`);
    }

    if (opts.actor === 'agent') {
      this.emit('agent-action', {
        workspaceFolder: ws.config.workspaceFolder,
        id: item.id,
        label: item.label,
        action: 'stop',
      });
    }

    if (item.runSpec?.mode === 'compound' || item.runSpec?.mode === 'open-url') {
      const targetIds = [...new Set(this.#collectStoppableIds(item, ws))];
      const selfRun = ws.runs.get(item.id);
      if (selfRun) {
        selfRun.status = 'stopping';
        selfRun.stateVersion += 1;
        this.#emitStatus(ws, item.id);
      }
      try {
        await Promise.all(
          targetIds.map((targetId) => {
            const run = ws.runs.get(targetId);
            return run ? this.#terminateRun(ws, run) : Promise.resolve();
          })
        );
      } catch (err) {
        if (selfRun) {
          selfRun.status = 'failed';
          selfRun.error = err instanceof Error ? err.message : String(err);
          selfRun.endedAt = Date.now();
          this.#appendLog(ws, selfRun, 'stderr', `停止组合失败: ${selfRun.error}`);
          this.#emitStatus(ws, item.id);
        }
        throw err;
      }
      if (selfRun) {
        selfRun.status = 'stopped';
        selfRun.endedAt = Date.now();
        this.#appendLog(ws, selfRun, 'system', `组合 "${item.label}" 已停止`);
        this.#emitStatus(ws, item.id);
      }
      return this.#serializeRunState(item, ws);
    }

    const run = ws.runs.get(item.id);
    if (run) {
      await this.#terminateRun(ws, run);
      if (!ws.runs.has(item.id)) {
        return { id: item.id, status: run.status || 'stopped' };
      }
    }
    return this.#serializeRunState(item, ws);
  }

  /**
   * 终止单个 RunState 对应的 OS 进程组，并等待退出或强制 SIGKILL。
   *
   * @param {object} ws 工作区状态
   * @param {object} run 运行态
   * @returns {Promise<void>}
   */
  #terminateRun(ws, run) {
    if (run.stopPromise) {
      return run.stopPromise;
    }
    if (!run.child) {
      if (run.external) {
        const ext = run.external;
        // 立刻清空 run.external 并递增版本，防止并发 startItem 或滞后扫描误复用/复活
        run.external = null;
        run.stateVersion += 1;
        run.stopRequested = true;
        run.status = 'stopping';
        this.#emitStatus(ws, run.id);

        const extStopPromise = (async () => {
          try {
            await this.#terminateExternal(ext.pid, {
              expectedCommand: ext.command,
              expectedCwd: ext.cwd,
              expectedLstart: ext.lstart,
            });
            if (run.stopPromise === extStopPromise && !run.child) {
              run.status = 'stopped';
              run.endedAt = Date.now();
              run.error = null;
              run.stateVersion += 1;
              this.#appendLog(ws, run, 'system', `已停止外部进程 (PID ${ext.pid})`);
              this.#emitStatus(ws, run.id);
            }
          } catch (err) {
            if (run.stopPromise === extStopPromise && !run.child) {
              run.external = ext;
              run.status = 'idle';
              run.error = err instanceof Error ? err.message : String(err);
              run.stateVersion += 1;
              this.#appendLog(ws, run, 'stderr', `停止外部进程失败: ${run.error}`);
              this.#emitStatus(ws, run.id);
            }
            throw err;
          } finally {
            if (run.stopPromise === extStopPromise) {
              run.stopPromise = null;
            }
          }
        })();
        run.stopPromise = extStopPromise;
        return extStopPromise;
      }
      run.stopRequested = true;
      if (isActiveStatus(run.status)) {
        run.status = 'stopped';
        run.endedAt = Date.now();
        run.stateVersion += 1;
        this.#emitStatus(ws, run.id);
      }
      return Promise.resolve();
    }

    const child = run.child;
    const pid = child.pid;
    run.stopRequested = true;
    run.status = 'stopping';
    clearTimeout(run.readyTimer);
    run.readyTimer = null;
    this.#emitStatus(ws, run.id);

    const stopPromise = new Promise((resolveStop) => {
      let killTimer = null;
      const onDone = () => {
        clearTimeout(killTimer);
        if (run.stopPromise === stopPromise) {
          run.stopPromise = null;
        }
        this.#pruneRetiredRunIfDone(ws, run);
        resolveStop();
      };

      child.once('close', onDone);

      if (process.platform === 'win32') {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {});
      } else {
        // 向整个进程组发送 SIGTERM，确保 shell/go run/npm run 派生的孙子进程一并退出
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          try { child.kill('SIGTERM'); } catch {}
        }
        killTimer = setTimeout(() => {
          if (run.child === child) {
            try {
              process.kill(-pid, 'SIGKILL');
            } catch {
              try { child.kill('SIGKILL'); } catch {}
            }
          }
        }, STOP_GRACE_MS);
        killTimer.unref?.();
      }
    });

    run.stopPromise = stopPromise;
    return stopPromise;
  }

  /**
   * 重启指定任务或组合栈（等待完整停止后再重新启动）。
   *
   * @param {string} workspaceFolder 工作区路径
   * @param {string} id 任务 ID
   * @returns {Promise<object>}
   */
  async restartItem(workspaceFolder, id, opts = {}) {
    const ws = this.#ensureWorkspace(workspaceFolder);
    const item = this.resolveItem(workspaceFolder, id);
    if (!ws.config.items.some((i) => i.id === item.id)) {
      throw new Error(`任务 "${item.label}" 已从当前配置移除，无法重启，请直接停止`);
    }
    if (opts.actor === 'agent') {
      this.emit('agent-action', {
        workspaceFolder: this.normalizeWorkspace(workspaceFolder),
        id: item.id,
        label: item.label,
        action: 'restart',
      });
    }
    await this.stopItem(workspaceFolder, item.id);
    return this.startItem(workspaceFolder, item.id);
  }

  /**
   * 停止指定工作区（或全部工作区）内的所有活跃任务。
   * 注意：Sidecar 自身退出（shutdown）时必须传 includeExternal: false，绝不误停外部终端或 Agent 进程。
   *
   * @param {string | null} [workspaceFolder=null] 为空时停止所有工作区
   * @param {{includeExternal?: boolean}} [options]
   * @returns {Promise<void>}
   */
  async stopAll(workspaceFolder = null, { includeExternal = true } = {}) {
    const roots = workspaceFolder
      ? [this.normalizeWorkspace(workspaceFolder)]
      : [...this.#workspaces.keys()];

    const jobs = [];
    for (const root of roots) {
      const ws = this.#workspaces.get(root);
      if (!ws) continue;
      for (const run of ws.runs.values()) {
        if (run.child || (includeExternal && run.external)) {
          jobs.push(this.#terminateRun(ws, run));
        }
      }
    }
    await Promise.all(jobs);
  }

  /**
   * Sidecar 进程关闭时的统一清理钩子：关闭文件监听并仅终止 Sidecar 自身托管的子进程。
   *
   * @returns {Promise<void>}
   */
  async shutdown() {
    for (const ws of this.#workspaces.values()) {
      clearTimeout(ws.debounceTimer);
      try { ws.rootWatcher?.close(); } catch {}
      ws.rootWatcher = null;
      for (const watcher of ws.subdirWatchers.values()) {
        try { watcher.close(); } catch {}
      }
      ws.subdirWatchers.clear();
      for (const run of ws.runs.values()) {
        clearTimeout(run.logFlushTimer);
        run.logFlushTimer = null;
      }
    }
    await this.stopAll(null, { includeExternal: false });
  }
}
