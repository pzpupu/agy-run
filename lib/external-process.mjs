/**
 * 外部进程探测与安全终止模块（仅限本地当前用户进程，macOS / Linux）。
 * 职责：
 * 1. 按当前 UID 扫描存活进程（含 stat 与 lstart 进程创建时间），先按归一化命令行内存预筛，再对候选 PID 校验 cwd 与监听端口；
 * 2. 严格排除 Sidecar 自身、全部祖先进程（防误伤 Antigravity/宿主 Shell）、僵尸进程及已由 ProcessManager 托管的子进程树；
 * 3. 终止外部进程时二次核验 lstart、cwd 与精确命令（防跨项目/跨时段 PID 复用误杀），仅按 PID 列表发信号，绝不盲杀外部 PGID。
 */

import { execFile } from 'node:child_process';
import { readlinkSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';

const SHELL_WRAPPERS = new Set(['sh', 'zsh', 'bash', 'dash', 'fish']);
// 常见 Shell 选项中会消费后一个参数作为选项值的短参数（避免误把其值当位置参数或命令）
const SHELL_OPTS_WITH_ARG = new Set(['-o', '+o']);
const MAX_DETECTED_URLS = 4;
const MAX_UNMANAGED_PROCESSES = 12;
const EXTERNAL_STOP_GRACE_MS = 4000;
const EXEC_TIMEOUT_MS = 3000;
const PS_LINE_REGEX = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+([\s\S]+)$/;

// 纳入「工作区其他活跃进程」时硬排除的交互式外壳、IDE/LSP 守护进程与浏览器/Agent 基础设施
const IGNORED_UNMANAGED_BINS = new Set([
  'sh', 'zsh', 'bash', 'dash', 'fish', 'csh', 'tcsh', 'login', 'tmux', 'screen', 'sshd', 'sftp-server',
  'gopls', 'tsserver', 'typescript-language-server', 'pyright', 'pyright-langserver', 'pylance',
  'rust-analyzer', 'clangd', 'jdtls', 'kotlin-language-server', 'sourcekit-lsp', 'dart-language-server',
  'eslint_d', 'prettierd', 'watchman', 'fswatch', 'git', 'rg', 'ps', 'lsof', 'tail', 'less', 'vim', 'nvim',
  'antigravity', 'code', 'code-insiders', 'cursor', 'claude', 'codex', 'agy', 'agy-fast-mcp',
  'chrome', 'chromium', 'firefox', 'safari', 'electron',
]);
const IGNORED_UNMANAGED_CMD_PATTERNS = [
  /\/\.gemini\//i,
  /antigravity\.app\//i,
  /visual studio code[^/]*\.app\//i,
  /google chrome[^/]*\.app\//i,
  /microsoft edge[^/]*\.app\//i,
  /cursor\.app\//i,
  /chromium\.app\//i,
  /firefox\.app\//i,
  /safari\.app\//i,
  /\/\.vscode\/extensions\//i,
  /\/\.cursor\/extensions\//i,
  /language[_-]server/i,
  /tsserver\.js/i,
  /mcp[_/-]server/i,
  /vscode-eslint/i,
  /sidecars\/runner\/main\.mjs/i,
];
// 常见开发监听进程（即使未监听 TCP 端口，在工作区内运行时也值得在「其他进程」中呈现）
const WATCHER_BINS = new Set(['nodemon', 'air', 'watchexec', 'reflex', 'entr']);
const WATCHER_CMD_PATTERNS = [
  /(?:^|\s)--watch(?:=|\s|$)/,
  /\btsx\s+watch\b/,
  /\bcargo\s+watch\b/,
  /\bpytest\b[^\n]*\s(?:-f|--looponfail)(?:\s|$)/,
];
// 允许作为监听子进程向上归并宿主的外层构建/包管理启动器
const RUNNER_PARENT_BINS = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'npx', 'deno',
  'go', 'make', 'just', 'task', 'cargo',
  'uv', 'poetry', 'pdm', 'rye', 'hatch', 'pixi', 'pipenv',
  'mvn', 'mvnw', 'gradle', 'gradlew', 'composer',
  'flutter', 'dart', 'docker',
]);

/**
 * 异步执行本地只读系统命令；非零退出、超时或缓冲区溢出时抛出错误，避免消费被截断的半成品输出。
 *
 * @param {string} cmd 可执行文件名
 * @param {string[]} args 参数列表
 * @param {{timeout?: number, env?: Record<string, string | undefined>, allowExitCodeOne?: boolean}} [options]
 * @returns {Promise<string>} stdout 文本
 */
function execFileStrict(cmd, args, options = {}) {
  const timeout = options.timeout ?? EXEC_TIMEOUT_MS;
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(cmd, args, {
      encoding: 'utf8',
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      env: options.env ? { ...process.env, ...options.env } : process.env,
    }, (err, stdout) => {
      if (err) {
        // macOS lsof 在部分目标 PID 已退出或无匹配监听端口时返回退出码 1（同时仍输出其余存活 PID 的完整结果）；
        // 超时（err.killed === true）或缓冲区溢出（ERR_CHILD_PROCESS_STDIO_MAXBUFFER）仍按异常拒绝
        if (options.allowExitCodeOne && !err.killed && err.code === 1) {
          resolvePromise(typeof stdout === 'string' ? stdout : '');
          return;
        }
        rejectPromise(err);
        return;
      }
      resolvePromise(typeof stdout === 'string' ? stdout : '');
    });
  });
}

/**
 * 安全解析目录真实路径（消除 macOS /var -> /private/var 等符号链接差异）。
 *
 * @param {string} targetPath 路径
 * @returns {string}
 */
export function safeRealpath(targetPath) {
  if (!targetPath) return '';
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

/**
 * 将命令行按 Shell 引用规则拆分为参数数组（支持单引号、双引号与反斜杠转义）。
 *
 * @param {string} commandLine 原始命令行
 * @returns {string[]}
 */
export function splitShellTokens(commandLine) {
  const src = String(commandLine || '').trim();
  if (!src) return [];
  const tokens = [];
  let cur = '';
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < src.length && /["\\$`]/.test(src[i + 1])) {
        cur += src[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (ch === '\\' && i + 1 < src.length) {
      cur += src[++i];
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken || cur.length > 0) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (hasToken || cur.length > 0) {
    tokens.push(cur);
  }
  return tokens;
}

/**
 * 在归一化后的参数序列头部解包 env / KEY=VALUE 与外层 sh/zsh/bash -c。
 * 兼容两类输入：
 * - 带引号的原始配置字符串（如 `zsh -lc "npm run dev"`）；
 * - macOS/Linux `ps -o command=` 展开后不带引号的完整 argv（如 `/bin/zsh -c npm run dev`）。
 * 遇到 `--` 或首个非选项位置参数（如 `bash scripts/deploy.sh -c vite`）立即停止探测 `-c`，杜绝误解包脚本自身参数。
 *
 * @param {string[]} rawTokens 已拆分的 token 列表
 * @param {number} [depth=0] 递归深度上限
 * @returns {{tokens: string[], isShellWrapper: boolean}}
 */
function normalizeTokenList(rawTokens, depth = 0) {
  let tokens = [...rawTokens];
  if (tokens.length === 0) return { tokens: [], isShellWrapper: false };

  // 跳过前导 env 与 KEY=VALUE 环境变量赋值
  while (tokens.length > 0) {
    const headBase = basename(tokens[0]).toLowerCase();
    if (headBase === 'env' && tokens.length > 1) {
      tokens = tokens.slice(1);
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]) && tokens.length > 1) {
      tokens = tokens.slice(1);
      continue;
    }
    break;
  }

  if (tokens.length === 0) return { tokens: [], isShellWrapper: false };

  const bin = basename(tokens[0]).replace(/^-/, '').toLowerCase();
  if (SHELL_WRAPPERS.has(bin) && depth < 2) {
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok === '--') break;
      if (SHELL_OPTS_WITH_ARG.has(tok)) {
        i += 1;
        continue;
      }
      if (!tok.startsWith('-') || tok === '-') {
        // 遇到首个非选项位置参数（如脚本路径 scripts/deploy.sh），不再把后续 -c 当作 Shell 参数
        break;
      }
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(tok)) {
        const rest = tokens.slice(i + 1);
        if (rest.length === 0) break;
        // 仅 1 个后续 token 时可能来自带引号命令串（需再按引号拆分），多 token 时来自 ps 无引号输出（须保留全部尾部参数）
        const innerTokens = rest.length === 1 ? splitShellTokens(rest[0]) : rest;
        const inner = normalizeTokenList(innerTokens, depth + 1);
        if (inner.tokens.length > 0) {
          return { tokens: inner.tokens, isShellWrapper: true };
        }
        break;
      }
    }
  }

  return {
    tokens: [basename(tokens[0]).toLowerCase(), ...tokens.slice(1)],
    isShellWrapper: false,
  };
}

/**
 * 归一化命令行文本为可比对的 token 序列。
 *
 * @param {string} rawCommand 原始命令行
 * @returns {{tokens: string[], isShellWrapper: boolean}}
 */
export function normalizeCommandTokens(rawCommand) {
  return normalizeTokenList(splitShellTokens(rawCommand), 0);
}

/**
 * 将单个参数相对工作目录归一化（支持符号链接路径，如 /var -> /private/var 与 ${workspaceFolder}/file）。
 *
 * @param {string} token 参数文本
 * @param {string} cwdReal 真实工作目录路径
 * @param {string} [cwdRaw=''] 配置原始工作目录路径
 * @returns {string}
 */
function normalizeArgToken(token, cwdReal, cwdRaw = '') {
  if (!token) return token;
  if (isAbsolute(token)) {
    const bases = [cwdReal, cwdRaw].filter(Boolean);
    const tokenCandidates = [token, safeRealpath(token)];
    for (const candidate of tokenCandidates) {
      for (const base of bases) {
        if (candidate === base) return '.';
        const rel = relative(base, candidate);
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
          return rel.replace(/^\.\//, '');
        }
      }
    }
  }
  if (token.startsWith('./') && token.length > 2) {
    return token.slice(2);
  }
  return token;
}

/**
 * 多项式时间 O(P*T) 布尔 DP 通配符匹配（精确支持任意 `**` 跨段、`*` 单段与 `?` 单字符组合，无 ReDoS 风险）。
 *
 * @param {string} pattern 通配模式
 * @param {string} text 待匹配文本
 * @returns {boolean}
 */
export function matchSimpleGlob(pattern, text) {
  const pat = pattern.replace(/\*{3,}/g, '**');
  const atoms = [];
  for (let i = 0; i < pat.length; i += 1) {
    if (pat[i] === '*' && pat[i + 1] === '*') {
      atoms.push('**');
      i += 1;
    } else {
      atoms.push(pat[i]);
    }
  }

  const tLen = text.length;
  let dp = new Array(tLen + 1).fill(false);
  dp[0] = true;

  for (const atom of atoms) {
    const next = new Array(tLen + 1).fill(false);
    if (atom === '**') {
      let seen = false;
      for (let j = 0; j <= tLen; j += 1) {
        if (dp[j]) seen = true;
        next[j] = seen;
      }
    } else if (atom === '*') {
      let seen = false;
      for (let j = 0; j <= tLen; j += 1) {
        if (j > 0 && text[j - 1] === '/') seen = false;
        if (dp[j]) seen = true;
        next[j] = seen;
      }
    } else if (atom === '?') {
      for (let j = 1; j <= tLen; j += 1) {
        if (dp[j - 1] && text[j - 1] !== '/') next[j] = true;
      }
    } else {
      for (let j = 1; j <= tLen; j += 1) {
        if (dp[j - 1] && text[j - 1] === atom) next[j] = true;
      }
    }
    dp = next;
  }

  return dp[tLen];
}

/**
 * 判断实际进程命令行参数是否与配置任务命令精准匹配（支持 Shell 展开后的通配参数）。
 * 宁漏勿误：可执行文件名必须严格一致，且参数须逐项匹配，杜绝不同参数任务的误关联。
 *
 * @param {string[]} expectedTokens 任务配置归一化后的 tokens
 * @param {string[]} actualTokens 实际进程归一化后的 tokens
 * @param {string} [cwdReal=''] 真实工作目录
 * @param {string} [cwdRaw=''] 原始工作目录
 * @param {{allowGlob?: boolean}} [options]
 * @returns {boolean}
 */
export function matchCommandTokens(expectedTokens, actualTokens, cwdReal = '', cwdRaw = '', options = {}) {
  if (!Array.isArray(expectedTokens) || !Array.isArray(actualTokens)) return false;
  if (expectedTokens.length === 0 || actualTokens.length === 0) return false;
  if (expectedTokens[0] !== actualTokens[0]) return false;

  const allowGlob = options.allowGlob !== false;
  const expArgs = expectedTokens.slice(1).map((t) => normalizeArgToken(t, cwdReal, cwdRaw));
  const actArgs = actualTokens.slice(1).map((t) => normalizeArgToken(t, cwdReal, cwdRaw));

  if (!allowGlob) {
    if (expArgs.length !== actArgs.length) return false;
    for (let i = 0; i < expArgs.length; i += 1) {
      if (expArgs[i] !== actArgs[i]) return false;
    }
    return true;
  }

  const memo = new Map();
  const dfs = (ei, ai) => {
    if (ei === expArgs.length && ai === actArgs.length) return true;
    if (ei === expArgs.length || ai === actArgs.length) return false;
    const key = `${ei}:${ai}`;
    if (memo.has(key)) return memo.get(key);

    const exp = expArgs[ei];
    let ok = false;
    if (exp.includes('*') || exp.includes('?')) {
      if (actArgs[ai] === exp && dfs(ei + 1, ai + 1)) {
        ok = true;
      } else {
        for (let k = ai; k < actArgs.length && matchSimpleGlob(exp, actArgs[k]); k += 1) {
          if (dfs(ei + 1, k + 1)) {
            ok = true;
            break;
          }
        }
      }
    } else if (exp === actArgs[ai]) {
      ok = dfs(ei + 1, ai + 1);
    }

    memo.set(key, ok);
    return ok;
  };

  return dfs(0, 0);
}

/**
 * 读取当前用户的进程快照表（含 stat 与 LC_ALL=C 固定格式的 lstart）；
 * ps 超时或异常退出时抛错，绝不返回被截断的残缺进程表。
 *
 * @returns {Promise<Array<{pid: number, ppid: number, pgid: number, stat: string, lstart: string, command: string}>>}
 */
export async function listUserProcesses() {
  if (process.platform === 'win32') return [];
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
  const args = uid
    ? ['-ww', '-u', uid, '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command=']
    : ['-ww', '-eo', 'pid=,ppid=,pgid=,stat=,lstart=,command='];
  const out = await execFileStrict('ps', args, { env: { LC_ALL: 'C' } });

  const list = [];
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = PS_LINE_REGEX.exec(line);
    if (!m) continue;
    list.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      stat: m[4],
      lstart: m[5].replace(/\s+/g, ' ').trim(),
      command: m[6].trim(),
    });
  }
  return list;
}

/**
 * 判断进程表记录是否已处于僵尸态（Z）。
 */
function isZombieStat(stat) {
  return typeof stat === 'string' && stat.startsWith('Z');
}

/**
 * 基于进程表构建父子关系索引，并收集某一组根 PID 的全部递归后代 PID（不含根自身）。
 *
 * @param {Iterable<number>} rootPids 根 PID 集合
 * @param {Array<{pid: number, ppid: number}>} procList 进程快照列表
 * @returns {number[]}
 */
export function collectDescendantPids(rootPids, procList) {
  const childrenMap = new Map();
  for (const p of procList) {
    let arr = childrenMap.get(p.ppid);
    if (!arr) {
      arr = [];
      childrenMap.set(p.ppid, arr);
    }
    arr.push(p.pid);
  }

  const visited = new Set(rootPids);
  const descendants = [];
  const queue = [...rootPids];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const childPid of childrenMap.get(cur) || []) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      descendants.push(childPid);
      queue.push(childPid);
    }
  }
  return descendants;
}

/**
 * 收集某 PID 自身及其全部祖先 PID（用于硬排除 Sidecar 自身与 Antigravity 宿主进程链）。
 *
 * @param {number} startPid 起始 PID
 * @param {Array<{pid: number, ppid: number}>} procList 进程表
 * @returns {Set<number>}
 */
export function collectAncestorPidSet(startPid, procList) {
  const byPid = new Map(procList.map((p) => [p.pid, p]));
  const set = new Set();
  let cur = startPid;
  let guard = 0;
  while (cur > 0 && !set.has(cur) && guard < 128) {
    set.add(cur);
    const entry = byPid.get(cur);
    if (!entry || entry.ppid <= 0 || entry.ppid === cur) break;
    cur = entry.ppid;
    guard += 1;
  }
  return set;
}

/**
 * 仅针对少量候选 PID 批量查询其当前工作目录（macOS 走单次 lsof，Linux 读 /proc）。
 *
 * @param {number[]} pids 候选 PID 列表
 * @returns {Promise<Map<number, string>>} pid -> realpath(cwd)
 */
async function resolveProcessCwds(pids) {
  const map = new Map();
  if (pids.length === 0) return map;

  if (process.platform === 'linux') {
    for (const pid of pids) {
      try {
        map.set(pid, safeRealpath(readlinkSync(`/proc/${pid}/cwd`)));
      } catch {}
    }
    return map;
  }

  if (process.platform === 'darwin') {
    const out = await execFileStrict('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', pids.join(',')], {
      allowExitCodeOne: true,
    });
    let currentPid = null;
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith('p')) {
        currentPid = Number(line.slice(1));
      } else if (line.startsWith('n') && currentPid) {
        const dir = line.slice(1).trim();
        if (dir) map.set(currentPid, safeRealpath(dir));
      }
    }
  }
  return map;
}

/**
 * 将 lsof 输出的 LISTEN 端点（如 127.0.0.1:5173 / [::1]:5173 / *:8080 / [::]:8080）规范化为本机可访问 URL。
 * 仅放行本机回环或通配监听地址，忽略绑定到非本机特定网卡的地址。
 *
 * @param {string} endpoint lsof n 行去掉前缀后的原始端点
 * @returns {{port: number, url: string, preferV4: boolean} | null}
 */
export function parseListeningEndpointToUrl(endpoint) {
  const trimmed = String(endpoint || '').trim();
  const match = /^(.+):(\d+)$/.exec(trimmed);
  if (!match) return null;
  const host = match[1];
  const port = Number(match[2]);
  if (port <= 0 || port > 65535) return null;

  if (host === '*' || host === '0.0.0.0' || host === '127.0.0.1' || host === '[::]' || host === '[::ffff:127.0.0.1]') {
    return { port, url: `http://127.0.0.1:${port}`, preferV4: true };
  }
  if (host === '[::1]') {
    return { port, url: `http://[::1]:${port}`, preferV4: false };
  }
  return null;
}

/**
 * 判断某目录是否严格位于指定工作区根目录或其子目录内部。
 *
 * @param {string} targetCwd 规范化真实路径
 * @param {string} wsReal 工作区规范化真实根路径
 * @returns {boolean}
 */
export function isPathInsideWorkspace(targetCwd, wsReal) {
  if (!targetCwd || !wsReal) return false;
  if (targetCwd === wsReal) return true;
  const prefix = wsReal.endsWith(sep) ? wsReal : `${wsReal}${sep}`;
  return targetCwd.startsWith(prefix);
}

/**
 * 判断外部进程是否属于应忽略的系统外壳、IDE/LSP 守护或 Agent 基础设施进程。
 *
 * @param {string} rawCommand 原始命令行
 * @returns {boolean}
 */
export function isIgnoredUnmanagedCommand(rawCommand) {
  const raw = String(rawCommand || '').trim();
  if (!raw) return true;
  if (IGNORED_UNMANAGED_CMD_PATTERNS.some((re) => re.test(raw))) return true;
  const parsed = normalizeCommandTokens(raw);
  if (parsed.tokens.length === 0) return true;
  if (IGNORED_UNMANAGED_BINS.has(parsed.tokens[0])) return true;
  // 外层仍是纯交互式 Shell 且未解包出内部命令时忽略
  const firstRawBin = basename(splitShellTokens(raw)[0] || '').replace(/^-/, '').toLowerCase();
  if (SHELL_WRAPPERS.has(firstRawBin) && !parsed.isShellWrapper) return true;
  return false;
}

/**
 * 判断外部进程是否属于典型开发监听类命令（如 --watch / nodemon / air）。
 *
 * @param {string} rawCommand 原始命令行
 * @returns {boolean}
 */
export function isDevWatcherCommand(rawCommand) {
  const parsed = normalizeCommandTokens(rawCommand);
  if (parsed.tokens.length === 0) return false;
  if (WATCHER_BINS.has(parsed.tokens[0])) return true;
  return WATCHER_CMD_PATTERNS.some((re) => re.test(String(rawCommand || '')));
}

/**
 * 仅解包外层 sh/zsh/bash -c 外壳并保留原样大小写与前导环境变量赋值（供保存便携任务命令使用）。
 *
 * @param {string[]} rawTokens 原始 token 列表
 * @param {number} [depth=0] 递归深度上限
 * @returns {string[]}
 */
function unwrapShellPreserveTokens(rawTokens, depth = 0) {
  const tokens = [...rawTokens];
  if (tokens.length === 0) return [];
  const bin = basename(tokens[0]).replace(/^-/, '').toLowerCase();
  if (SHELL_WRAPPERS.has(bin) && depth < 2) {
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok === '--') break;
      if (SHELL_OPTS_WITH_ARG.has(tok)) {
        i += 1;
        continue;
      }
      if (!tok.startsWith('-') || tok === '-') break;
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(tok)) {
        const rest = tokens.slice(i + 1);
        if (rest.length === 0) break;
        const inner = rest.length === 1 ? splitShellTokens(rest[0]) : rest;
        const unwrapped = unwrapShellPreserveTokens(inner, depth + 1);
        if (unwrapped.length > 0) return unwrapped;
        break;
      }
    }
  }
  return tokens;
}

/**
 * 将外部进程命令行精简为可便携写入 .vscode/tasks.json 的可读命令：
 * - 工作区内部的本地二进制/venv 路径（如 .venv/bin/uvicorn、bin/MyServer）折叠为相对路径并保留原始大小写；
 * - 工作区外部的绝对可执行路径折叠为原始大小写的 basename；
 * - 含 ${workspaceFolder} 的参数双引号包裹并转义其他 $ 符号，杜绝 POSIX Shell 意外展开。
 *
 * @param {string} rawCommand 原始命令行
 * @param {string} cwdReal 进程真实工作目录
 * @param {string} wsReal 工作区真实根路径
 * @returns {string}
 */
export function buildPortableTaskCommand(rawCommand, cwdReal, wsReal) {
  const tokens = unwrapShellPreserveTokens(splitShellTokens(rawCommand));
  if (tokens.length === 0) return String(rawCommand || '').trim();

  // 找到前导 KEY=VALUE 之后真正的首项可执行程序位置
  let binIdx = 0;
  while (binIdx < tokens.length - 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[binIdx])) {
    binIdx += 1;
  }

  const formatted = tokens.map((tok, idx) => {
    let val = tok;
    if (isAbsolute(val)) {
      const realVal = safeRealpath(val);
      if (cwdReal && isPathInsideWorkspace(realVal, cwdReal)) {
        const rel = relative(cwdReal, realVal);
        val = rel ? `./${rel}` : '.';
      } else if (wsReal && isPathInsideWorkspace(realVal, wsReal)) {
        const rel = relative(wsReal, realVal);
        val = rel ? `\${workspaceFolder}/${rel}` : '${workspaceFolder}';
      } else if (idx === binIdx) {
        val = basename(val);
      }
    }
    if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(val)) return val;
    if (val.includes('${workspaceFolder}')) {
      const escaped = val
        .replace(/([\\"`])/g, '\\$1')
        .replace(/\$(?!\{workspaceFolder\})/g, '\\$');
      return `"${escaped}"`;
    }
    return `'${val.replace(/'/g, `'\\''`)}'`;
  });
  return formatted.join(' ');
}

/**
 * 为未配置的外部进程生成简洁易读的任务标题（如 `npm: preview` / `vite :5173` / `mini-srv`）。
 *
 * @param {string} rawCommand 原始命令行
 * @param {string[]} urls 探测到的监听 URL
 * @returns {string}
 */
export function deriveUnmanagedLabel(rawCommand, urls = []) {
  const { tokens } = normalizeCommandTokens(rawCommand);
  if (tokens.length === 0) return '外部进程';
  const bin = tokens[0];
  if ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') && tokens[1] === 'run' && tokens[2]) {
    return `${bin}: ${tokens[2]}`;
  }
  if ((bin === 'make' || bin === 'just' || bin === 'task') && tokens[1] && !tokens[1].startsWith('-')) {
    return `${bin}: ${tokens[1]}`;
  }
  if (bin === 'deno' && tokens[1] === 'task' && tokens[2]) {
    return `deno: ${tokens[2]}`;
  }
  if ((bin === 'node' || bin === 'python' || bin === 'python3' || bin === 'tsx' || bin === 'deno' || bin === 'bun')) {
    const scriptArg = tokens.slice(1).find((t) => !t.startsWith('-') && t !== '-e');
    if (scriptArg) {
      const base = basename(scriptArg).replace(/\.(?:m?js|cjs|ts|tsx|py)$/i, '');
      if (base && base !== '.') return base;
    }
  }
  const portMatch = urls[0] ? /:(\d+)$/.exec(urls[0]) : null;
  return portMatch ? `${bin} :${portMatch[1]}` : bin;
}

/**
 * 解析 lsof -Fn 输出为按 PID 聚合的本机监听 URL 映射（同端口双栈优先 127.0.0.1，纯 IPv6 保留 [::1]）。
 *
 * @param {string} lsofOutput lsof -Fn 标准输出
 * @returns {Map<number, string[]>}
 */
function parseLsofListeningMap(lsofOutput) {
  const map = new Map();
  const byPidPort = new Map();
  let currentPid = null;
  for (const line of String(lsofOutput || '').split(/\r?\n/)) {
    if (line.startsWith('p')) {
      currentPid = Number(line.slice(1));
    } else if (line.startsWith('n') && currentPid) {
      const parsed = parseListeningEndpointToUrl(line.slice(1));
      if (!parsed) continue;
      let portMap = byPidPort.get(currentPid);
      if (!portMap) {
        portMap = new Map();
        byPidPort.set(currentPid, portMap);
      }
      const existing = portMap.get(parsed.port);
      if (!existing || (!existing.preferV4 && parsed.preferV4)) {
        portMap.set(parsed.port, parsed);
      }
    }
  }
  for (const [pid, portMap] of byPidPort.entries()) {
    const urls = [...portMap.values()].map((v) => v.url).slice(0, MAX_DETECTED_URLS);
    if (urls.length > 0) map.set(pid, urls);
  }
  return map;
}

/**
 * 一次性查询当前用户所有正在监听 TCP 端口的进程（macOS/Linux 单次 lsof 约 10~15ms）。
 *
 * @returns {Promise<Map<number, string[]>>}
 */
export async function listAllUserListeningUrls() {
  if (process.platform === 'win32') return new Map();
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
  const args = uid
    ? ['-nP', '-a', '-u', uid, '-iTCP', '-sTCP:LISTEN', '-Fn']
    : ['-nP', '-a', '-iTCP', '-sTCP:LISTEN', '-Fn'];
  try {
    const out = await execFileStrict('lsof', args, { allowExitCodeOne: true });
    return parseLsofListeningMap(out);
  } catch (err) {
    // 仅在精简 Linux 缺少 lsof 二进制时静默降级；超时/缓冲区溢出抛给上层以保留旧状态
    if (err?.code === 'ENOENT') return new Map();
    throw err;
  }
}

/**
 * 仅针对已确认命中的外部进程树查询本机监听 TCP 端口；按端口去重（同端口双栈优先 127.0.0.1，纯 IPv6 保留 [::1]）。
 *
 * @param {number[]} pids 命中 PID 及其子进程列表
 * @returns {Promise<Map<number, string[]>>} pid -> ['http://...', ...]
 */
async function resolveListeningUrls(pids) {
  if (pids.length === 0 || process.platform === 'win32') return new Map();
  try {
    const out = await execFileStrict('lsof', ['-nP', '-a', '-iTCP', '-sTCP:LISTEN', '-Fn', '-p', pids.join(',')], {
      allowExitCodeOne: true,
    });
    return parseLsofListeningMap(out);
  } catch {
    return new Map();
  }
}

/**
 * 在单次进程表与监听端口扫描内，同时发现：
 * 1. `matched`: 与工作区已配置任务（tasks.json / launch.json）精准匹配的外部进程；
 * 2. `unmanaged`: 工作区目录内未配置但正在监听端口或运行开发监听器的其他活跃进程（自动按进程树去重合并）。
 *
 * @param {{
 *   workspaceFolder: string,
 *   items: object[],
 *   ownedPids: Iterable<number>,
 *   listProcesses?: typeof listUserProcesses,
 *   resolveCwds?: (pids: number[]) => Promise<Map<number, string>>,
 *   listListening?: typeof listAllUserListeningUrls,
 *   resolveUrls?: (pids: number[]) => Promise<Map<number, string[]>>,
 *   selfPid?: number
 * }} params
 * @returns {Promise<{
 *   matched: Map<string, {pid: number, pgid: number, lstart: string, command: string, cwd: string, detectedUrls: string[]}>,
 *   unmanaged: Array<{id: string, label: string, pid: number, pgid: number, lstart: string, command: string, compactCommand: string, cwd: string, relativeCwd: string, detectedUrls: string[]}>
 * }>}
 */
export async function discoverWorkspaceExternalState({
  workspaceFolder,
  items,
  ownedPids = [],
  listProcesses = listUserProcesses,
  resolveCwds = resolveProcessCwds,
  listListening = listAllUserListeningUrls,
  resolveUrls = null,
  selfPid = process.pid,
}) {
  const matched = new Map();
  const unmanaged = [];
  if (process.platform === 'win32' && listProcesses === listUserProcesses) {
    return { matched, unmanaged };
  }

  const wsReal = workspaceFolder ? safeRealpath(workspaceFolder) : '';
  const checkableItems = [];
  for (const item of items || []) {
    if (!item?.runnable || !item.runSpec) continue;
    if (item.runSpec.mode === 'compound' || item.runSpec.mode === 'open-url') continue;
    if (!item.commandPreview || !item.cwd) continue;
    const normalized = normalizeCommandTokens(item.commandPreview);
    if (normalized.tokens.length === 0) continue;
    checkableItems.push({
      item,
      cwdRaw: resolve(item.cwd),
      cwdReal: safeRealpath(item.cwd),
      expectedTokens: normalized.tokens,
      allowGlob: item.source === 'tasks' || item.source === 'launch',
    });
  }

  // 并行读取用户进程表与当前用户本机监听 TCP 端口（总计 2 次只读系统调用）
  const [procList, allListeningMap] = await Promise.all([
    listProcesses(),
    resolveUrls ? Promise.resolve(new Map()) : listListening(),
  ]);
  if (procList.length === 0) return { matched, unmanaged };

  const byPid = new Map(procList.map((p) => [p.pid, p]));

  // 硬排除 Sidecar 自身、全部祖先链及 ProcessManager 自管子进程树（含按 PGID 排除重挂到 PID 1 的托管孙进程）
  const excluded = collectAncestorPidSet(selfPid, procList);
  const ownedRootList = [...ownedPids].filter((p) => Number.isInteger(p) && p > 0);
  const ownedRootSet = new Set(ownedRootList);
  for (const pid of ownedRootList) excluded.add(pid);
  for (const pid of collectDescendantPids(ownedRootList, procList)) excluded.add(pid);
  for (const proc of procList) {
    if (ownedRootSet.has(proc.pgid)) excluded.add(proc.pid);
  }

  /**
   * 从目标进程向上最多越过 1 层非忽略的 sh/zsh -c 外壳，寻找同工作区内的合法外层启动器（如 npm/pnpm/go/make）。
   * 绝不跨越非外壳进程（如 claude/zsh/tmux），防止把外层交互式会话或 Agent 纳入终止范围。
   */
  const findRunnerAncestor = (childPid) => {
    const child = byPid.get(childPid);
    if (!child) return null;
    let cursor = byPid.get(child.ppid);
    for (let hop = 0; hop < 2 && cursor && !excluded.has(cursor.pid) && !isZombieStat(cursor.stat); hop += 1) {
      if (isIgnoredUnmanagedCommand(cursor.command)) break;
      const pNorm = normalizeCommandTokens(cursor.command);
      if (pNorm.tokens.length === 0) break;
      if (!pNorm.isShellWrapper) {
        return RUNNER_PARENT_BINS.has(pNorm.tokens[0]) ? cursor : null;
      }
      // 仅当当前层确为 sh/zsh -c 外壳时才允许再向上看 1 层
      cursor = byPid.get(cursor.ppid);
    }
    return null;
  };

  // 第一阶段：收集「已配置任务命令匹配候选」+「未配置监听/开发监听器候选」
  const candidateMap = new Map();
  const cwdQueryPids = new Set();
  const unmanagedRawPids = new Set();

  for (const proc of procList) {
    if (excluded.has(proc.pid) || isZombieStat(proc.stat)) continue;
    const parsed = normalizeCommandTokens(proc.command);
    if (parsed.tokens.length === 0) continue;

    for (const entry of checkableItems) {
      if (matchCommandTokens(entry.expectedTokens, parsed.tokens, entry.cwdReal, entry.cwdRaw, { allowGlob: entry.allowGlob })) {
        let arr = candidateMap.get(entry.item.id);
        if (!arr) {
          arr = [];
          candidateMap.set(entry.item.id, arr);
        }
        arr.push({ proc, isShellWrapper: parsed.isShellWrapper, cwdReal: entry.cwdReal });
        cwdQueryPids.add(proc.pid);
      }
    }

    if (wsReal && !isIgnoredUnmanagedCommand(proc.command)) {
      const isListening = (allListeningMap.get(proc.pid)?.length || 0) > 0;
      const isWatcher = !parsed.isShellWrapper && isDevWatcherCommand(proc.command);
      if (isListening || isWatcher) {
        unmanagedRawPids.add(proc.pid);
        cwdQueryPids.add(proc.pid);
        const runnerParent = findRunnerAncestor(proc.pid);
        if (runnerParent) {
          cwdQueryPids.add(runnerParent.pid);
        }
      }
    }
  }

  if (cwdQueryPids.size === 0) return { matched, unmanaged };

  // 第二阶段：单次批量校验所有候选 PID 的 cwd
  const cwdByPid = await resolveCwds([...cwdQueryPids]);
  const claimedPids = new Set();
  const chosenByItemId = new Map();

  for (const entry of checkableItems) {
    const cands = (candidateMap.get(entry.item.id) || []).filter(
      (c) => cwdByPid.get(c.proc.pid) === c.cwdReal && !claimedPids.has(c.proc.pid)
    );
    if (cands.length === 0) continue;

    const nonWrapperPids = new Set(cands.filter((c) => !c.isShellWrapper).map((c) => c.proc.pid));
    const wrapperPids = new Set(cands.filter((c) => c.isShellWrapper).map((c) => c.proc.pid));

    cands.sort((a, b) => {
      if (a.isShellWrapper !== b.isShellWrapper) return a.isShellWrapper ? 1 : -1;
      const aHasParent = nonWrapperPids.has(a.proc.ppid) ? 1 : 0;
      const bHasParent = nonWrapperPids.has(b.proc.ppid) ? 1 : 0;
      if (aHasParent !== bHasParent) return aHasParent - bHasParent;
      return a.proc.pid - b.proc.pid;
    });

    const picked = cands[0];
    const treePids = [picked.proc.pid, ...collectDescendantPids([picked.proc.pid], procList)];
    for (const p of treePids) claimedPids.add(p);
    if (!picked.isShellWrapper && wrapperPids.has(picked.proc.ppid)) {
      claimedPids.add(picked.proc.ppid);
    }

    chosenByItemId.set(entry.item.id, {
      proc: picked.proc,
      cwd: picked.cwdReal,
      treePids,
    });
  }

  // 解析已匹配配置任务的监听端口（默认复用 allListeningMap，自定义 resolveUrls 时走注入实现）
  const urlsByPid = resolveUrls && chosenByItemId.size > 0
    ? await resolveUrls([...new Set([...chosenByItemId.values()].flatMap((v) => v.treePids))])
    : allListeningMap;

  for (const [itemId, info] of chosenByItemId.entries()) {
    const urls = [];
    for (const pid of info.treePids) {
      for (const u of urlsByPid.get(pid) || []) {
        if (!urls.includes(u) && urls.length < MAX_DETECTED_URLS) {
          urls.push(u);
        }
      }
    }
    matched.set(itemId, {
      pid: info.proc.pid,
      pgid: info.proc.pgid,
      lstart: info.proc.lstart || '',
      command: info.proc.command,
      cwd: info.cwd,
      detectedUrls: urls,
    });
  }

  // 第三阶段：整理当前工作区内尚未被配置任务认领的「其他活跃进程」（按进程树归并去重）
  if (wsReal && unmanagedRawPids.size > 0) {
    const qualifyingRoots = new Set();
    for (const pid of unmanagedRawPids) {
      if (claimedPids.has(pid)) continue;
      const cwd = cwdByPid.get(pid);
      if (!isPathInsideWorkspace(cwd, wsReal)) continue;

      let anchorPid = pid;
      const runnerParent = findRunnerAncestor(pid);
      if (runnerParent && !claimedPids.has(runnerParent.pid)) {
        const parentCwd = cwdByPid.get(runnerParent.pid);
        if (isPathInsideWorkspace(parentCwd, wsReal)) {
          // 仅当外层启动器的整棵子树与已认领配置任务及受保护排除集完全无交集时才向上归并，防止波及已配置任务或宿主进程
          const parentTree = [runnerParent.pid, ...collectDescendantPids([runnerParent.pid], procList)];
          const hasConflict = parentTree.some((p) => claimedPids.has(p) || excluded.has(p));
          if (!hasConflict) {
            anchorPid = runnerParent.pid;
          }
        }
      }
      qualifyingRoots.add(anchorPid);
    }

    // 去除祖先已在 qualifyingRoots 中的子进程，确保每棵进程树只展示 1 张卡片
    const rootList = [...qualifyingRoots].filter((pid) => {
      let cur = byPid.get(byPid.get(pid)?.ppid);
      let guard = 0;
      while (cur && guard < 32) {
        if (qualifyingRoots.has(cur.pid)) return false;
        cur = byPid.get(cur.ppid);
        guard += 1;
      }
      return true;
    }).sort((a, b) => a - b);

    for (const pid of rootList) {
      if (unmanaged.length >= MAX_UNMANAGED_PROCESSES) break;
      if (claimedPids.has(pid)) continue;
      const proc = byPid.get(pid);
      const cwd = cwdByPid.get(pid);
      if (!proc || !isPathInsideWorkspace(cwd, wsReal)) continue;

      const treePids = [pid, ...collectDescendantPids([pid], procList)];
      for (const p of treePids) claimedPids.add(p);

      const urls = [];
      for (const tp of treePids) {
        for (const u of allListeningMap.get(tp) || []) {
          if (!urls.includes(u) && urls.length < MAX_DETECTED_URLS) {
            urls.push(u);
          }
        }
      }

      const relCwd = relative(wsReal, cwd) || '.';
      unmanaged.push({
        id: `ext:${pid}`,
        label: deriveUnmanagedLabel(proc.command, urls),
        pid,
        pgid: proc.pgid,
        lstart: proc.lstart || '',
        command: proc.command,
        compactCommand: buildPortableTaskCommand(proc.command, cwd, wsReal),
        cwd,
        relativeCwd: relCwd,
        detectedUrls: urls,
      });
    }
  }

  return { matched, unmanaged };
}

/**
 * 为工作区内尚未由 ProcessManager 自管的已配置任务探测匹配的外部运行中进程（兼容旧调用方）。
 */
export async function discoverExternalTasks({
  items,
  ownedPids = [],
  listProcesses = listUserProcesses,
  resolveCwds = resolveProcessCwds,
  resolveUrls = resolveListeningUrls,
  selfPid = process.pid,
}) {
  const { matched } = await discoverWorkspaceExternalState({
    workspaceFolder: '',
    items,
    ownedPids,
    listProcesses,
    resolveCwds,
    resolveUrls,
    selfPid,
  });
  return matched;
}

/**
 * 探测同 UID 目标 PID 是否仍存活（EPERM 视为 PID 已被其他用户复用而非继续存活）。
 *
 * @param {number} pid 进程号
 * @returns {boolean}
 */
function isOwnedPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 安全终止单个外部进程及其递归子进程树（仅按 PID 列表发信号，绝不盲杀外部 PGID）。
 * 安全保障：
 * 1. 拒绝终止 Sidecar 自身及全部祖先进程；
 * 2. 强制核验 lstart、cwd 与精确命令（禁用通配符），防止跨项目/跨时段 PID 复用误杀；
 * 3. 宽限期内逐轮收窄存活集合，SIGKILL 前二次核对进程表 lstart 并补收期间新派生的子进程。
 *
 * @param {number} rootPid 目标外部进程 PID
 * @param {{
 *   graceMs?: number,
 *   expectedCommand?: string,
 *   expectedCwd?: string,
 *   expectedLstart?: string,
 *   listProcesses?: typeof listUserProcesses,
 *   resolveCwds?: (pids: number[]) => Promise<Map<number, string>>,
 *   selfPid?: number
 * }} [options]
 * @returns {Promise<void>}
 */
export async function terminateExternalProcessTree(rootPid, options = {}) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return;
  const selfPid = options.selfPid ?? process.pid;
  const graceMs = options.graceMs ?? EXTERNAL_STOP_GRACE_MS;
  const listProcesses = options.listProcesses || listUserProcesses;
  const resolveCwds = options.resolveCwds || resolveProcessCwds;

  const procList = await listProcesses();
  if (procList.length === 0) {
    throw new Error(`无法读取用户进程表，取消终止外部进程 (PID ${rootPid})`);
  }

  const protectedPids = collectAncestorPidSet(selfPid, procList);
  if (protectedPids.has(rootPid)) {
    throw new Error(`拒绝终止受保护进程 (PID ${rootPid})`);
  }

  const byPid = new Map(procList.map((p) => [p.pid, p]));
  const targetProc = byPid.get(rootPid);
  if (!targetProc || isZombieStat(targetProc.stat)) return;

  // 二次核验 lstart、cwd 与精确命令，杜绝 PID 复用误杀
  if (options.expectedLstart && targetProc.lstart && targetProc.lstart !== options.expectedLstart) {
    return;
  }
  if (options.expectedCwd) {
    const cwdMap = await resolveCwds([rootPid]);
    const actualCwd = cwdMap.get(rootPid);
    if (!actualCwd || actualCwd !== safeRealpath(options.expectedCwd)) {
      return;
    }
  }
  if (options.expectedCommand && targetProc.command !== options.expectedCommand) {
    const expNorm = normalizeCommandTokens(options.expectedCommand).tokens;
    const actNorm = normalizeCommandTokens(targetProc.command).tokens;
    if (!matchCommandTokens(expNorm, actNorm, options.expectedCwd || '', '', { allowGlob: false })) {
      return;
    }
  }

  const descendants = collectDescendantPids([rootPid], procList).filter((p) => !protectedPids.has(p));
  const targetPids = [...new Set([...descendants, rootPid])];
  const initialLstartByPid = new Map();
  for (const pid of targetPids) {
    const rec = byPid.get(pid);
    if (rec && !isZombieStat(rec.stat)) {
      initialLstartByPid.set(pid, rec.lstart || '');
    }
  }

  let remaining = [...initialLstartByPid.keys()];
  for (const pid of remaining) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && remaining.length > 0) {
    await new Promise((r) => setTimeout(r, 80));
    // 每轮永久剔除已退出 PID，防止宽限期内已死子进程 PID 被系统复用后在超时时遭 SIGKILL
    remaining = remaining.filter(isOwnedPidAlive);
    if (remaining.length === 0) return;

    // 快速过滤可能已变僵尸（kill(0) 仍为真但进程已结束）的进程
    try {
      const fresh = await listProcesses();
      const freshByPid = new Map(fresh.map((p) => [p.pid, p]));
      remaining = remaining.filter((pid) => {
        const rec = freshByPid.get(pid);
        if (!rec || isZombieStat(rec.stat)) return false;
        const origStart = initialLstartByPid.get(pid);
        if (origStart && rec.lstart && rec.lstart !== origStart) return false;
        return true;
      });
    } catch {
      // 瞬时 ps 失败时继续等待下轮
    }
  }

  if (remaining.length === 0) return;

  // SIGKILL 前再刷新一次进程表：仅向仍匹配原始 lstart 的进程及其期间新派生的子进程发 SIGKILL
  const freshList = await listProcesses();
  const freshProtected = collectAncestorPidSet(selfPid, freshList);
  const freshByPid = new Map(freshList.map((p) => [p.pid, p]));
  const killSet = new Set();

  for (const pid of remaining) {
    const rec = freshByPid.get(pid);
    if (!rec || isZombieStat(rec.stat) || freshProtected.has(pid)) continue;
    const origStart = initialLstartByPid.get(pid);
    if (origStart && rec.lstart && rec.lstart !== origStart) continue;
    killSet.add(pid);
  }

  // 补收关闭期间由存活根进程新派生的后代进程
  if (killSet.has(rootPid)) {
    for (const childPid of collectDescendantPids([rootPid], freshList)) {
      const rec = freshByPid.get(childPid);
      if (rec && !isZombieStat(rec.stat) && !freshProtected.has(childPid)) {
        killSet.add(childPid);
      }
    }
  }

  const stubborn = [...killSet];
  for (const pid of stubborn) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }

  const killDeadline = Date.now() + 500;
  let afterKill = stubborn;
  while (Date.now() < killDeadline && afterKill.length > 0) {
    await new Promise((r) => setTimeout(r, 60));
    afterKill = afterKill.filter(isOwnedPidAlive);
  }
}
