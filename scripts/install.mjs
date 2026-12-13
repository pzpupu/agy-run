#!/usr/bin/env node
/**
 * agy-run 跨平台插件生命周期管理工具（安装、开发软链、按需更新、健康自检与干净卸载）。
 * 职责：
 * 1. 将零依赖运行时文件安全安装到 ~/.gemini/config/plugins/agy-run 或项目级 .agents/plugins/agy-run；
 * 2. 提供自毁防护（禁止覆盖源码仓自身）、软链保护与卸载身份校验，杜绝误删无关目录；
 * 3. 提供 doctor 自检（Node 版本、清单校验、SessionStart 干跑与延迟、Sidecar 存活、平台工具检查）；
 * 4. 提供显式按需 update（暂存克隆 + 校验通过后才替换），不执行任何静默后台更新。
 */

import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readRuntimeInfo, resolveAppDataDir } from '../lib/runtime-bridge.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '..');
export const PLUGIN_NAME = 'agy-run';
export const DEFAULT_REPO_URL = 'https://github.com/pzpupu/agy-run.git';

export const RUNTIME_ENTRIES = [
  'plugin.json',
  'hooks.json',
  'LICENSE',
  'README.md',
  'README.zh-CN.md',
  'assets/logo.svg',
  'sidecars',
  'lib',
  'scripts/session-start.mjs',
  'scripts/install.mjs',
];

const REQUIRED_DOCTOR_FILES = [
  'plugin.json',
  'hooks.json',
  'sidecars/runner/sidecar.json',
  'sidecars/runner/main.mjs',
  'sidecars/runner/ui/index.html',
  'scripts/session-start.mjs',
];

/**
 * 兼容跨平台解析当前用户主目录。
 *
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {string}
 */
function getHomeDir(env = process.env) {
  if (process.platform === 'win32') {
    const driveHome = env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : '';
    return env.USERPROFILE || driveHome || env.HOME || homedir();
  }
  return env.HOME || env.USERPROFILE || homedir();
}

/**
 * 规范化路径用于边界比较（Windows 下忽略大小写）。
 *
 * @param {string} p
 * @returns {string}
 */
function toComparePath(p) {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 安全解析路径的规范真实路径：即使目标本身尚不存在，也沿最近已存在祖先目录做 realpathSync，
 * 避免 macOS /tmp -> /private/tmp 等软链父目录绕过同源/包含边界检查。
 *
 * @param {string} p
 * @returns {string}
 */
function safeCanonicalPath(p) {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const tail = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ''));
      cur = parent;
      try {
        return join(realpathSync(cur), ...tail);
      } catch {
        // 继续向上找已存在的祖先目录
      }
    }
  }
}

/**
 * 跨平台安全移除符号链接或 Windows NTFS junction（绝不递归删除软链指向的源目录内容）。
 *
 * @param {string} linkPath
 */
function removeSymlink(linkPath) {
  if (process.platform === 'win32') {
    try {
      rmdirSync(linkPath);
      return;
    } catch {
      unlinkSync(linkPath);
      return;
    }
  }
  unlinkSync(linkPath);
}

/**
 * 判断 child 是否与 parent 相同或位于 parent 目录内部。
 *
 * @param {string} child
 * @param {string} parent
 * @returns {boolean}
 */
function isSameOrInside(child, parent) {
  const c = toComparePath(child);
  const p = toComparePath(parent);
  if (c === p) return true;
  const rel = relative(p, c);
  return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 安全读取路径的 lstat（不存在返回 null）。
 *
 * @param {string} targetPath
 * @returns {import('node:fs').Stats | null}
 */
function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * 读取 JSON 文件，失败返回 null。
 *
 * @param {string} filePath
 * @returns {Record<string, any> | null}
 */
function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 解析全局默认插件目录（支持 AGY_RUN_PLUGIN_DIR 与 GEMINI_HOME）。
 *
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {string}
 */
export function getGlobalPluginDir(env = process.env) {
  if (env.AGY_RUN_PLUGIN_DIR && env.AGY_RUN_PLUGIN_DIR.trim()) {
    return resolve(env.AGY_RUN_PLUGIN_DIR.trim());
  }
  if (env.GEMINI_HOME && env.GEMINI_HOME.trim()) {
    return join(resolve(env.GEMINI_HOME.trim()), 'config', 'plugins', PLUGIN_NAME);
  }
  return join(resolve(getHomeDir(env)), '.gemini', 'config', 'plugins', PLUGIN_NAME);
}

/**
 * 按 CLI 参数推导最终安装目标目录。
 *
 * @param {{target?: string, project?: string}} opts
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {string}
 */
export function resolveTargetDir(opts = {}, env = process.env) {
  if (opts.target && opts.target.trim()) {
    return resolve(opts.target.trim());
  }
  if (opts.project && opts.project.trim()) {
    return join(resolve(opts.project.trim()), '.agents', 'plugins', PLUGIN_NAME);
  }
  return getGlobalPluginDir(env);
}

/**
 * 简单校验 Git 仓库 URL 格式，拒绝以 `-` 开头以防参数注入。
 *
 * @param {string} raw
 * @returns {boolean}
 */
function isValidRepoUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || s.startsWith('-') || /[\0\r\n]/.test(s)) return false;
  return /^(?:https?:\/\/|ssh:\/\/|git:\/\/|file:\/\/|[^@\s/:]+@[^:\s/]+:|\/|\.\.?[\\/]|[A-Za-z]:[\\/])/i.test(s);
}

/**
 * 校验 Git ref（分支或标签名），拒绝非法控制字符与前导 `-`。
 *
 * @param {string} raw
 * @returns {boolean}
 */
function isValidGitRef(raw) {
  const s = String(raw || '').trim();
  return Boolean(s && !s.startsWith('-') && /^[A-Za-z0-9._/-]+$/.test(s) && !s.includes('..'));
}

const VALUE_FLAGS = new Set(['target', 'project', 'repo', 'ref']);

/**
 * 解析命令行参数（对需要值的选项缺失值时立即报错，避免静默回退到全局插件目录）。
 *
 * @param {string[]} argv
 * @returns {{command: string, flags: Record<string, string | boolean>}}
 */
export function parseArgs(argv) {
  const args = [...argv];
  let command = 'install';
  const flags = {};

  if (args.length > 0 && !args[0].startsWith('-')) {
    command = args.shift().toLowerCase();
  }

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === '-h' || tok === '--help') {
      flags.help = true;
      continue;
    }
    if (tok === '--link' || tok === '--force' || tok === '--json' || tok === '--check' || tok === '--no-validate') {
      flags[tok.slice(2)] = true;
      continue;
    }
    if (tok.startsWith('--')) {
      const eqIdx = tok.indexOf('=');
      if (eqIdx > 2) {
        const key = tok.slice(2, eqIdx);
        const val = tok.slice(eqIdx + 1);
        if (VALUE_FLAGS.has(key) && !val.trim()) {
          throw new Error(`Option --${key} requires a non-empty value.`);
        }
        flags[key] = val;
      } else {
        const key = tok.slice(2);
        const next = args[i + 1];
        if (VALUE_FLAGS.has(key)) {
          if (next === undefined || next.startsWith('--') || next === '-h') {
            throw new Error(`Option --${key} requires a value.`);
          }
          flags[key] = next;
          i += 1;
        } else if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    }
  }

  return { command, flags };
}

/**
 * 探测命令是否存在并执行（不走 shell，避免命令注入）。
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {import('node:child_process').SpawnSyncOptions} [opts]
 * @returns {import('node:child_process').SpawnSyncReturns<string>}
 */
function runBin(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: opts.timeout ?? 15_000,
    windowsHide: true,
    ...opts,
  });
}

/**
 * 比较两个标准 x.y.z 版本号。
 *
 * @param {string} a
 * @param {string} b
 * @returns {number | null}
 */
export function compareSemver(a, b) {
  const pa = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(a || '').trim());
  const pb = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(b || '').trim());
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i += 1) {
    const na = Number.parseInt(pa[i], 10);
    const nb = Number.parseInt(pb[i], 10);
    if (na !== nb) return na > nb ? 1 : -1;
  }
  return 0;
}

/**
 * 判断源目录是否位于临时 npm/npx 包目录（node_modules）下，避免 `--link` 创建指向易失缓存的悬空软链。
 *
 * @param {string} dirPath
 * @returns {boolean}
 */
export function isEphemeralPackageSource(dirPath) {
  const normalized = resolve(dirPath).replace(/\\/g, '/');
  return /(?:^|\/)node_modules\//.test(normalized);
}

/**
 * 校验源目录确为合法 agy-run 插件目录。
 *
 * @param {string} sourceDir
 * @returns {Record<string, any>}
 */
function assertValidSourcePlugin(sourceDir) {
  const manifest = readJsonSafe(join(sourceDir, 'plugin.json'));
  if (!manifest || manifest.name !== PLUGIN_NAME) {
    throw new Error(`Invalid agy-run source directory (missing plugin.json with name="${PLUGIN_NAME}"): ${sourceDir}`);
  }
  return manifest;
}

/**
 * 将 agy-run 安装（复制或软链）到目标插件目录。
 *
 * @param {{
 *   sourceDir?: string,
 *   targetDir: string,
 *   link?: boolean,
 *   force?: boolean,
 *   validate?: boolean
 * }} options
 * @returns {{mode: 'copy' | 'link', targetDir: string, version: string, validation: {status: string, detail?: string}}}
 */
export function installPlugin({
  sourceDir = REPO_ROOT,
  targetDir,
  link = false,
  force = false,
  validate = true,
}) {
  const srcAbs = safeCanonicalPath(sourceDir);
  const dstAbs = resolve(targetDir);
  const manifest = assertValidSourcePlugin(srcAbs);

  // 禁止在 npx/node_modules 临时缓存目录中误用 --link（缓存被 npm 清理后会导致插件失效）
  if (link && isEphemeralPackageSource(srcAbs) && !force) {
    throw new Error(
      `Refusing to symlink from ephemeral npm/npx package directory (${srcAbs}). ` +
      'Run without --link to copy runtime files, or clone the Git repository for --link development mode.'
    );
  }

  const existingLstat = safeLstat(dstAbs);

  // 软链模式幂等快速通道：若已是同源软链直接验证返回
  if (link && existingLstat?.isSymbolicLink()) {
    const currentTarget = safeCanonicalPath(dstAbs);
    if (toComparePath(currentTarget) === toComparePath(srcAbs)) {
      return {
        mode: 'link',
        targetDir: dstAbs,
        version: String(manifest.version || '0.0.0'),
        validation: validate ? runAgyValidate(dstAbs) : { status: 'skipped' },
      };
    }
  }

  // 自毁防护（覆盖复制与软链两种模式）：禁止目标路径（按已存在祖先 canonicalize 后）与源码仓重合或互为父子
  const dstCanon = existingLstat?.isSymbolicLink()
    ? join(safeCanonicalPath(dirname(dstAbs)), dstAbs.slice(dirname(dstAbs).length).replace(/^[\\/]+/, ''))
    : safeCanonicalPath(dstAbs);
  if (isSameOrInside(dstCanon, srcAbs) || isSameOrInside(srcAbs, dstCanon)) {
    throw new Error(`Refusing to overwrite overlapping source/target directory: ${dstAbs}`);
  }

  mkdirSync(dirname(dstAbs), { recursive: true });

  if (link) {
    if (existingLstat) {
      if (existingLstat.isSymbolicLink()) {
        if (!force) {
          throw new Error(`Target symlink already points elsewhere (${readlinkSync(dstAbs)}). Re-run with --force to replace.`);
        }
        removeSymlink(dstAbs);
      } else {
        if (existsSync(join(dstAbs, '.git')) && !force) {
          throw new Error(`Refusing to delete a git repository at ${dstAbs}. Remove manually or pass --force.`);
        }
        if (!force) {
          throw new Error(`Target directory already exists (${dstAbs}). Re-run with --force to replace with a symlink.`);
        }
        rmSync(dstAbs, { recursive: true, force: true });
      }
    }
    symlinkSync(srcAbs, dstAbs, process.platform === 'win32' ? 'junction' : 'dir');
    return {
      mode: 'link',
      targetDir: dstAbs,
      version: String(manifest.version || '0.0.0'),
      validation: validate ? runAgyValidate(dstAbs) : { status: 'skipped' },
    };
  }

  // 复制安装模式：保护已有开发软链与 Git 仓库，除非显式传 --force
  if (existingLstat?.isSymbolicLink()) {
    const linkTarget = readlinkSync(dstAbs);
    if (!force) {
      throw new Error(
        `Target is currently a symlink (${dstAbs} -> ${linkTarget}). ` +
        'Refusing to replace symlink in copy mode; pass --force to convert to a copied install.'
      );
    }
    removeSymlink(dstAbs);
  } else if (existingLstat) {
    if (existsSync(join(dstAbs, '.git')) && !force) {
      throw new Error(`Refusing to overwrite a git repository at ${dstAbs}. Run \`git pull\` inside it instead or pass --force.`);
    }
    const existingManifest = readJsonSafe(join(dstAbs, 'plugin.json'));
    if (existingManifest?.name !== PLUGIN_NAME && !force) {
      throw new Error(`Target exists and is not an agy-run install: ${dstAbs}. Pass --force to overwrite.`);
    }
    rmSync(dstAbs, { recursive: true, force: true });
  }

  mkdirSync(dstAbs, { recursive: true });
  for (const entry of RUNTIME_ENTRIES) {
    const src = join(srcAbs, entry);
    if (!existsSync(src)) continue;
    const dest = join(dstAbs, entry);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest, { recursive: true });
  }

  return {
    mode: 'copy',
    targetDir: dstAbs,
    version: String(manifest.version || '0.0.0'),
    validation: validate ? runAgyValidate(dstAbs) : { status: 'skipped' },
  };
}

/**
 * 卸载已安装的 agy-run 插件目录（带身份校验，防止误删无关路径）。
 *
 * @param {{targetDir: string, force?: boolean}} options
 * @returns {{removed: boolean, targetDir: string, wasSymlink: boolean}}
 */
export function uninstallPlugin({ targetDir, force = false }) {
  const dstAbs = resolve(targetDir);
  const st = safeLstat(dstAbs);
  if (!st) {
    return { removed: false, targetDir: dstAbs, wasSymlink: false };
  }

  if (st.isSymbolicLink()) {
    const linkedManifest = readJsonSafe(join(dstAbs, 'plugin.json'));
    if (linkedManifest && linkedManifest.name !== PLUGIN_NAME && !force) {
      throw new Error(`Refusing to remove symlink pointing to non-agy-run plugin: ${dstAbs}`);
    }
    removeSymlink(dstAbs);
    return { removed: true, targetDir: dstAbs, wasSymlink: true };
  }

  // 防止在源码仓自身路径上误执行卸载
  if (existsSync(join(dstAbs, '.git')) && !force) {
    throw new Error(`Refusing to delete a git repository at ${dstAbs}. Remove manually or pass --force.`);
  }

  const manifest = readJsonSafe(join(dstAbs, 'plugin.json'));
  if (manifest?.name !== PLUGIN_NAME && !force) {
    throw new Error(`Refusing to delete ${dstAbs}: plugin.json does not identify "${PLUGIN_NAME}".`);
  }

  rmSync(dstAbs, { recursive: true, force: true });
  return { removed: true, targetDir: dstAbs, wasSymlink: false };
}

/**
 * 若本机存在 agy CLI，则对目标插件目录执行严格清单校验。
 *
 * @param {string} targetDir
 * @returns {{status: 'pass' | 'fail' | 'skipped', detail: string}}
 */
function runAgyValidate(targetDir) {
  const res = runBin('agy', ['plugin', 'validate', '--strict', targetDir]);
  if (res.error && res.error.code === 'ENOENT') {
    return { status: 'skipped', detail: 'agy CLI not found on PATH' };
  }
  if (res.status === 0) {
    return { status: 'pass', detail: 'agy plugin validate --strict passed' };
  }
  const msg = String(res.stderr || res.stdout || res.error?.message || `exit ${res.status}`).trim();
  return { status: 'fail', detail: msg };
}

/**
 * 获取当前安装状态摘要。
 *
 * @param {{targetDir: string, env?: Record<string, string | undefined>}} options
 * @returns {object}
 */
export function getStatus({ targetDir, env = process.env }) {
  const dstAbs = resolve(targetDir);
  const st = safeLstat(dstAbs);
  const installed = Boolean(st);
  const isSymlink = Boolean(st?.isSymbolicLink());
  const linkTarget = isSymlink ? readlinkSync(dstAbs) : null;
  const manifest = installed ? readJsonSafe(join(dstAbs, 'plugin.json')) : null;
  const runtime = readRuntimeInfo({ ...env, PLUGIN_ROOT: dstAbs });

  return {
    installed,
    mode: !installed ? 'none' : isSymlink ? 'link' : 'copy',
    targetDir: dstAbs,
    linkTarget,
    version: manifest?.version || null,
    sidecarRunning: Boolean(runtime),
    sidecarPid: runtime?.pid || null,
    sidecarPort: runtime?.port || null,
  };
}

/**
 * 运行完整安装健康检查（Node、运行时文件、agy 校验、SessionStart 干跑、Sidecar 存活与平台工具）。
 *
 * @param {{targetDir: string, env?: Record<string, string | undefined>}} options
 * @returns {Promise<{ok: boolean, targetDir: string, checks: Array<{name: string, status: 'pass'|'fail'|'info'|'skipped', detail: string}>}>}
 */
export async function runDoctor({ targetDir, env = process.env }) {
  const dstAbs = resolve(targetDir);
  const checks = [];

  // 1. Node.js 版本
  const major = Number(process.versions.node.split('.')[0] || 0);
  checks.push({
    name: 'node_version',
    status: major >= 20 ? 'pass' : 'fail',
    detail: `Node.js ${process.versions.node} (requires >= 20.0.0)`,
  });

  // 2. 运行时文件与清单完整性
  const st = safeLstat(dstAbs);
  if (!st) {
    checks.push({
      name: 'install_files',
      status: 'fail',
      detail: `Plugin directory not found: ${dstAbs}`,
    });
  } else {
    const missing = REQUIRED_DOCTOR_FILES.filter((rel) => !existsSync(join(dstAbs, rel)));
    const manifest = readJsonSafe(join(dstAbs, 'plugin.json'));
    const sidecarCfg = readJsonSafe(join(dstAbs, 'sidecars/runner/sidecar.json'));
    const hooksCfg = readJsonSafe(join(dstAbs, 'hooks.json'));
    if (missing.length > 0) {
      checks.push({
        name: 'install_files',
        status: 'fail',
        detail: `Missing required files: ${missing.join(', ')}`,
      });
    } else if (!manifest || manifest.name !== PLUGIN_NAME || !sidecarCfg || !hooksCfg) {
      checks.push({
        name: 'install_files',
        status: 'fail',
        detail: 'Invalid plugin.json, sidecar.json, or hooks.json',
      });
    } else {
      const modeLabel = st.isSymbolicLink() ? `symlink -> ${readlinkSync(dstAbs)}` : 'copied install';
      checks.push({
        name: 'install_files',
        status: 'pass',
        detail: `v${manifest.version || 'unknown'} (${modeLabel})`,
      });
    }
  }

  // 3. 官方 agy plugin validate --strict
  if (st) {
    const val = runAgyValidate(dstAbs);
    checks.push({ name: 'agy_validate', status: val.status, detail: val.detail });
  }

  // 4. SessionStart Hook 真实干跑与延迟检查
  const hookScript = join(dstAbs, 'scripts/session-start.mjs');
  if (existsSync(hookScript)) {
    const t0 = Date.now();
    const res = runBin(process.execPath, [hookScript], {
      input: '{}',
      cwd: dstAbs,
      timeout: 4000,
      env: { ...env, PLUGIN_ROOT: dstAbs },
    });
    const elapsed = Date.now() - t0;
    let parsedOk = false;
    try {
      const parsed = JSON.parse(String(res.stdout || '').trim());
      parsedOk = parsed && typeof parsed === 'object' && !Array.isArray(parsed);
    } catch {
      parsedOk = false;
    }
    checks.push({
      name: 'session_start_hook',
      status: res.status === 0 && parsedOk ? 'pass' : 'fail',
      detail: res.status === 0 && parsedOk
        ? `Valid JSON output in ${elapsed}ms`
        : `Hook failed (exit ${res.status}): ${String(res.stderr || res.stdout || '').trim() || 'invalid JSON'}`,
    });
  }

  // 5. Sidecar 运行态与 /healthz 探测
  const runtime = readRuntimeInfo({ ...env, PLUGIN_ROOT: dstAbs });
  if (!runtime) {
    checks.push({
      name: 'sidecar_runtime',
      status: 'info',
      detail: 'Sidecar is not running (expected until enabled in Antigravity Desktop/IDE)',
    });
  } else {
    try {
      const res = await fetch(`http://127.0.0.1:${runtime.port}/healthz`, {
        signal: AbortSignal.timeout(1500),
      });
      checks.push({
        name: 'sidecar_runtime',
        status: res.ok ? 'pass' : 'fail',
        detail: res.ok
          ? `Healthy on 127.0.0.1:${runtime.port} (PID ${runtime.pid})`
          : `Unhealthy HTTP ${res.status} on 127.0.0.1:${runtime.port}`,
      });
    } catch (err) {
      checks.push({
        name: 'sidecar_runtime',
        status: 'fail',
        detail: `Failed to reach 127.0.0.1:${runtime.port}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 6. 平台工具能力（外部进程发现）
  if (process.platform === 'win32') {
    checks.push({
      name: 'platform_tools',
      status: 'info',
      detail: 'Windows detected: managed tasks work normally; external OS process discovery degrades gracefully',
    });
  } else {
    const psOk = runBin('ps', ['-p', String(process.pid), '-o', 'pid=']).status === 0;
    const lsofRes = runBin('lsof', ['-v']);
    const lsofOk = !lsofRes.error;
    checks.push({
      name: 'platform_tools',
      status: psOk ? 'pass' : 'info',
      detail: psOk
        ? (lsofOk ? 'ps & lsof available (full external process & port discovery)' : 'ps available; lsof missing (port discovery degraded)')
        : 'ps unavailable (external process discovery degraded)',
    });
  }

  const ok = checks.every((c) => c.status !== 'fail');
  return { ok, targetDir: dstAbs, checks };
}

/**
 * 显式按需更新（仅用户主动执行 `update` 时联网，不进行静默后台覆盖）。
 * 先克隆到隔离临时目录并执行清单与 Hook 冒烟验证，全部通过后再覆盖安装。
 *
 * @param {{
 *   targetDir: string,
 *   repoUrl?: string,
 *   ref?: string,
 *   checkOnly?: boolean,
 *   force?: boolean
 * }} options
 */
async function runUpdate({
  targetDir,
  repoUrl = process.env.AGY_RUN_REPO || DEFAULT_REPO_URL,
  ref = process.env.AGY_RUN_REF || '',
  checkOnly = false,
  force = false,
}) {
  if (!isValidRepoUrl(repoUrl)) {
    throw new Error(`Invalid repository URL: ${repoUrl}`);
  }
  if (ref && !isValidGitRef(ref)) {
    throw new Error(`Invalid git ref: ${ref}`);
  }

  const dstAbs = resolve(targetDir);
  const st = safeLstat(dstAbs);
  const currentManifest = st ? readJsonSafe(join(dstAbs, 'plugin.json')) : null;
  const currentVersion = currentManifest?.version || 'not installed';

  if (st?.isSymbolicLink() && !checkOnly) {
    throw new Error(
      `Refusing to overwrite symlinked dev install (${dstAbs} -> ${readlinkSync(dstAbs)}). ` +
      'Run `git pull` inside your source repository instead.'
    );
  }
  if (!checkOnly && existsSync(join(dstAbs, '.git')) && !force) {
    throw new Error(
      `Refusing to overwrite git repository at ${dstAbs}. Run \`git pull\` inside it instead or pass --force.`
    );
  }

  if (checkOnly) {
    const tagsRes = runBin('git', ['ls-remote', '--tags', '--refs', '--', repoUrl], { timeout: 15_000 });
    if (tagsRes.status !== 0) {
      throw new Error(`git ls-remote failed: ${String(tagsRes.stderr || tagsRes.error?.message || '').trim()}`);
    }
    const tags = String(tagsRes.stdout || '')
      .split(/\r?\n/)
      .map((line) => line.split('\t')[1] || '')
      .map((r) => r.replace(/^refs\/tags\//, ''))
      .filter((t) => /^v?\d+\.\d+\.\d+$/.test(t))
      .sort((a, b) => compareSemver(b, a) ?? 0);
    const latestTag = tags[0] || null;
    return {
      checked: true,
      currentVersion,
      latestTag,
      upToDate: latestTag ? (compareSemver(currentVersion, latestTag) ?? -1) >= 0 : null,
      repoUrl,
    };
  }

  const stagingParent = mkdtempSync(join(tmpdir(), 'agy-run-update-'));
  const stagingDir = join(stagingParent, 'repo');
  try {
    const cloneArgs = [
      'clone',
      '--depth', '1',
      '-c', 'core.autocrlf=false',
      '-c', 'core.eol=lf',
    ];
    if (ref) cloneArgs.push('--branch', ref);
    cloneArgs.push('--', repoUrl, stagingDir);

    const cloneRes = runBin('git', cloneArgs, { timeout: 60_000 });
    if (cloneRes.status !== 0) {
      throw new Error(`git clone failed: ${String(cloneRes.stderr || cloneRes.error?.message || '').trim()}`);
    }

    const nextManifest = assertValidSourcePlugin(stagingDir);
    // 隔离 AGY_RUN_RUNTIME_FILE，避免宿主机旧版异常 Sidecar 状态阻断更新自愈
    const stageDoctor = await runDoctor({
      targetDir: stagingDir,
      env: { ...process.env, AGY_RUN_RUNTIME_FILE: join(stagingParent, 'unused-runtime.json') },
    });
    if (!stageDoctor.ok) {
      const failed = stageDoctor.checks.filter((c) => c.status === 'fail').map((c) => `${c.name}: ${c.detail}`);
      throw new Error(`Staged version failed verification: ${failed.join('; ')}`);
    }

    const result = installPlugin({
      sourceDir: stagingDir,
      targetDir: dstAbs,
      link: false,
      force,
      validate: true,
    });
    return {
      updated: true,
      previousVersion: currentVersion,
      version: nextManifest.version || result.version,
      targetDir: dstAbs,
      validation: result.validation,
    };
  } finally {
    rmSync(stagingParent, { recursive: true, force: true });
  }
}

function printHelp() {
  console.log(`agy-run plugin CLI

Usage:
  npx -y agy-run <command> [options]
  node scripts/install.mjs <command> [options]

Commands:
  install     Copy (or --link) agy-run into the Antigravity plugins directory
  update      Fetch and verify the latest version from GitHub, then replace installed files
  status      Show installation mode, version, and live Sidecar status
  doctor      Run health checks (Node, manifest, agy validate, SessionStart hook, Sidecar)
  uninstall   Safely remove the installed agy-run plugin directory

Options:
  --target <dir>     Custom install target directory
  --project <repo>   Install into <repo>/.agents/plugins/agy-run (team/project scoped)
  --link             Symlink the local repository instead of copying (for development)
  --check            With 'update': check remote release tags without modifying local files
  --repo <url>       With 'update': custom Git repository URL
  --ref <branch|tag> With 'update': specific branch or tag
  --force            Allow replacing existing symlinks or mismatched directories
  --json             Output machine-readable JSON (for 'status' and 'doctor')
  -h, --help         Show this help message`);
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || command === 'help') {
    printHelp();
    return;
  }

  const targetDir = resolveTargetDir({
    target: typeof flags.target === 'string' ? flags.target : undefined,
    project: typeof flags.project === 'string' ? flags.project : undefined,
  });

  if (command === 'install') {
    const res = installPlugin({
      sourceDir: REPO_ROOT,
      targetDir,
      link: Boolean(flags.link),
      force: Boolean(flags.force),
      validate: !flags['no-validate'],
    });
    console.log(`[agy-run] Installed v${res.version} (${res.mode}) -> ${res.targetDir}`);
    if (res.validation.status === 'pass') {
      console.log(`[agy-run] ${res.validation.detail}`);
    } else if (res.validation.status === 'fail') {
      console.error(`[agy-run] Validation warning: ${res.validation.detail}`);
      process.exitCode = 1;
      return;
    }
    console.log('[agy-run] Next step: Enable "agy-run" in Antigravity Desktop/IDE (Customizations -> Installed) or run `agy plugin enable agy-run`.');
    return;
  }

  if (command === 'uninstall') {
    const res = uninstallPlugin({ targetDir, force: Boolean(flags.force) });
    if (!res.removed) {
      console.log(`[agy-run] Nothing installed at ${res.targetDir}`);
      return;
    }
    console.log(`[agy-run] Removed ${res.wasSymlink ? 'symlink' : 'plugin directory'}: ${res.targetDir}`);
    const dataDir = join(resolveAppDataDir(), 'sidecar_data', PLUGIN_NAME);
    if (existsSync(dataDir)) {
      console.log(`[agy-run] Note: runtime logs remain at ${dataDir} (remove manually if desired).`);
    }
    return;
  }

  if (command === 'status') {
    const st = getStatus({ targetDir });
    if (flags.json) {
      console.log(JSON.stringify(st, null, 2));
      return;
    }
    console.log(`Target:  ${st.targetDir}`);
    console.log(`Status:  ${st.installed ? `installed (${st.mode}${st.linkTarget ? ` -> ${st.linkTarget}` : ''})` : 'not installed'}`);
    if (st.version) console.log(`Version: ${st.version}`);
    console.log(`Sidecar: ${st.sidecarRunning ? `running on 127.0.0.1:${st.sidecarPort} (PID ${st.sidecarPid})` : 'not running'}`);
    return;
  }

  if (command === 'doctor') {
    const report = await runDoctor({ targetDir });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`[agy-run] Doctor report for ${report.targetDir}`);
      for (const c of report.checks) {
        const icon = c.status === 'pass' ? 'PASS' : c.status === 'fail' ? 'FAIL' : c.status.toUpperCase();
        console.log(`  [${icon}] ${c.name}: ${c.detail}`);
      }
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === 'update') {
    const res = await runUpdate({
      targetDir,
      repoUrl: typeof flags.repo === 'string' ? flags.repo : undefined,
      ref: typeof flags.ref === 'string' ? flags.ref : undefined,
      checkOnly: Boolean(flags.check),
      force: Boolean(flags.force),
    });
    if (res.checked) {
      console.log(`[agy-run] Installed: ${res.currentVersion} | Latest release tag: ${res.latestTag || 'none (tracking main)'}`);
      return;
    }
    console.log(`[agy-run] Updated ${res.previousVersion} -> v${res.version} (${res.targetDir})`);
    return;
  }

  console.error(`[agy-run] Unknown command: ${command}`);
  printHelp();
  process.exitCode = 1;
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
  main().catch((err) => {
    console.error(`[agy-run] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
