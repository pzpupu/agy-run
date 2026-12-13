/**
 * VS Code 工作区配置解析器（.vscode/tasks.json 与 .vscode/launch.json）。
 * 职责：
 * 1. 读取并解析工作区内的 tasks.json 与 launch.json（容错 JSONC）；
 * 2. 合并当前平台覆写字段（osx / linux / windows）并展开标准占位变量；
 * 3. 将 tasks、launch configurations 与 compounds 统一编译为可供进程编排引擎执行的任务定义。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseJsonc } from './jsonc.mjs';

const PLATFORM_KEY = process.platform === 'darwin'
  ? 'osx'
  : process.platform === 'win32'
    ? 'windows'
    : 'linux';

/**
 * 将 shell 参数按当前平台与引用策略安全拼接为命令行片段。
 * Unix 使用 POSIX 单/双引号转义；Windows (cmd.exe) 使用双引号包裹并转义内嵌双引号与尾部反斜杠。
 *
 * @param {string} value 原始参数值
 * @param {'strong'|'weak'|'escape'|undefined} [quoting] 引用策略
 * @param {string} [platform=process.platform] 目标平台标识（便于跨平台单测）
 * @returns {string} 可安全拼接进 shell 命令行的片段
 */
export function quoteShellArg(value, quoting, platform = process.platform) {
  const str = String(value);
  if (platform === 'win32') {
    if (str.length === 0) return '""';
    if (quoting === 'escape') {
      return str.replace(/([\s"&|<>^()%!])/g, '^$1');
    }
    if (!quoting && /^[A-Za-z0-9_./:\\@%+=,-]+$/.test(str)) {
      return str;
    }
    // cmd.exe 不识别 POSIX 单引号，也不把 \" 视为转义引号；按 cmd 引号奇偶态对引号外元字符补 ^ 转义
    const escaped = `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
    let out = '';
    let inQuotes = false;
    for (let i = 0; i < escaped.length; i += 1) {
      const ch = escaped[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
        out += ch;
      } else if (!inQuotes && /[&|<>()^]/.test(ch)) {
        out += `^${ch}`;
      } else {
        out += ch;
      }
    }
    return out;
  }

  if (quoting === 'strong') {
    return `'${str.replace(/'/g, `'\\''`)}'`;
  }
  if (quoting === 'weak') {
    return `"${str.replace(/(["\\$`])/g, '\\$1')}"`;
  }
  if (quoting === 'escape') {
    return str.replace(/([\s"'\\$`!&|;<>()*?[\]{}~])/g, '\\$1');
  }
  // 默认仅在包含空白或 shell 特殊元字符时加单引号
  if (str.length === 0) return "''";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(str)) {
    return str;
  }
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

/**
 * 展开单个字符串中的 VS Code 变量占位符。
 *
 * @param {string} value 原始字符串
 * @param {{workspaceFolder: string, env: Record<string, string | undefined>, inputs: Map<string, string>}} ctx 变量上下文
 * @returns {string} 展开后的字符串
 */
export function expandString(value, ctx) {
  if (typeof value !== 'string' || !value.includes('${')) {
    return value;
  }
  return value.replace(/\$\{([^}]+)\}/g, (match, token) => {
    if (token === 'workspaceFolder' || token === 'workspaceRoot') {
      return ctx.workspaceFolder;
    }
    if (token === 'workspaceFolderBasename' || token === 'workspaceRootFolderName') {
      return basename(ctx.workspaceFolder);
    }
    if (token === 'userHome') {
      return homedir();
    }
    if (token === 'pathSeparator' || token === '/') {
      return sep;
    }
    if (token.startsWith('env:')) {
      const envKey = token.slice(4);
      return ctx.env[envKey] ?? '';
    }
    if (token.startsWith('input:')) {
      const inputId = token.slice(6);
      if (ctx.inputs.has(inputId)) {
        return ctx.inputs.get(inputId);
      }
      return match;
    }
    return match;
  });
}

/**
 * 递归展开数组或对象中的 VS Code 变量占位符。
 *
 * @param {unknown} value 待展开值
 * @param {{workspaceFolder: string, env: Record<string, string | undefined>, inputs: Map<string, string>}} ctx 变量上下文
 * @returns {unknown} 展开后的副本
 */
function expandDeep(value, ctx) {
  if (typeof value === 'string') {
    return expandString(value, ctx);
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandDeep(item, ctx));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = expandDeep(v, ctx);
    }
    return out;
  }
  return value;
}

/**
 * 从配置的 inputs 数组提取默认值映射表。
 *
 * @param {unknown} inputs 原始 inputs 定义
 * @returns {Map<string, string>} inputId -> default
 */
function buildInputsMap(inputs) {
  const map = new Map();
  if (!Array.isArray(inputs)) return map;
  for (const item of inputs) {
    if (item && typeof item.id === 'string' && item.default !== undefined) {
      map.set(item.id, String(item.default));
    }
  }
  return map;
}

/**
 * 解析简单 .env 文件（用于 launch.json 的 envFile 字段）。
 * 忽略注释行与空行，不覆盖调用方已显式声明的环境变量。
 *
 * @param {string} filePath .env 文件绝对路径
 * @returns {Record<string, string>} 键值对
 */
function loadDotEnvFile(filePath) {
  if (!filePath || !existsSync(filePath)) return {};
  const result = {};
  try {
    const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
      const eqIdx = cleaned.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = cleaned.slice(0, eqIdx).trim();
      let val = cleaned.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      }
      if (key) result[key] = val;
    }
  } catch {
    // 读取失败时静默忽略，避免阻断其他配置加载
  }
  return result;
}

/**
 * 将路径统一归一化到工作区相对路径或绝对路径。
 *
 * @param {string | undefined} rawPath 原始路径
 * @param {string} workspaceFolder 工作区根路径
 * @returns {string} 绝对路径
 */
function resolveWorkspacePath(rawPath, workspaceFolder) {
  if (!rawPath || typeof rawPath !== 'string') return workspaceFolder;
  return isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspaceFolder, rawPath);
}

/**
 * 提取单个或数组形式 problemMatcher 中的后台就绪模式。
 *
 * @param {unknown} rawMatcher tasks.json 中的 problemMatcher 字段
 * @returns {{activeOnStart: boolean, beginsPattern: string | null, endsPattern: string | null} | null}
 */
function extractBackgroundMatcher(rawMatcher) {
  const list = Array.isArray(rawMatcher) ? rawMatcher : rawMatcher ? [rawMatcher] : [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const bg = item.background;
    if (!bg || typeof bg !== 'object') continue;
    const begins = typeof bg.beginsPattern === 'string'
      ? bg.beginsPattern
      : typeof bg.beginsPattern?.regexp === 'string'
        ? bg.beginsPattern.regexp
        : null;
    const ends = typeof bg.endsPattern === 'string'
      ? bg.endsPattern
      : typeof bg.endsPattern?.regexp === 'string'
        ? bg.endsPattern.regexp
        : null;
    if (begins || ends) {
      return {
        activeOnStart: Boolean(bg.activeOnStart),
        beginsPattern: begins,
        endsPattern: ends,
      };
    }
  }
  return null;
}

/**
 * 归一化 task.group 字段。
 *
 * @param {unknown} rawGroup 字符串或对象形式的 group
 * @returns {{kind: string, isDefault: boolean} | null}
 */
function normalizeGroup(rawGroup) {
  if (typeof rawGroup === 'string') {
    return { kind: rawGroup, isDefault: false };
  }
  if (rawGroup && typeof rawGroup === 'object' && typeof rawGroup.kind === 'string') {
    return { kind: rawGroup.kind, isDefault: Boolean(rawGroup.isDefault) };
  }
  return null;
}

/**
 * 规范化任务列表中的 dependsOn 字段为字符串数组。
 *
 * @param {unknown} rawDependsOn 单个标签或标签数组
 * @returns {string[]} 依赖标签列表
 */
function normalizeStringList(rawDependsOn) {
  if (typeof rawDependsOn === 'string' && rawDependsOn.trim()) {
    return [rawDependsOn.trim()];
  }
  if (Array.isArray(rawDependsOn)) {
    return rawDependsOn
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim());
  }
  return [];
}

/**
 * 将 VS Code task 参数项转为字符串数组（用于 process 模式或 shell 拼接）。
 *
 * @param {unknown} rawArgs 参数列表
 * @returns {Array<{value: string, quoting?: 'strong'|'weak'|'escape'}>}
 */
function normalizeTaskArgs(rawArgs) {
  if (!Array.isArray(rawArgs)) return [];
  const list = [];
  for (const arg of rawArgs) {
    if (typeof arg === 'string') {
      list.push({ value: arg });
    } else if (arg && typeof arg === 'object' && arg.value !== undefined) {
      list.push({ value: String(arg.value), quoting: arg.quoting });
    }
  }
  return list;
}

/**
 * 合并当前平台覆写字段（如 osx / linux / windows）以及顶层全局默认 options。
 *
 * @param {Record<string, unknown>} rawTask 原始任务对象
 * @param {Record<string, unknown>} rootOptions 顶层 options
 * @returns {Record<string, unknown>} 合并后的任务配置
 */
function mergePlatformOverrides(rawTask, rootOptions = {}) {
  const platformOverride = rawTask[PLATFORM_KEY];
  const merged = {
    ...rawTask,
    ...(platformOverride && typeof platformOverride === 'object' ? platformOverride : {}),
  };
  const taskOptions = rawTask.options && typeof rawTask.options === 'object' ? rawTask.options : {};
  const platOptions = platformOverride?.options && typeof platformOverride.options === 'object'
    ? platformOverride.options
    : {};
  merged.options = {
    ...rootOptions,
    ...taskOptions,
    ...platOptions,
    env: {
      ...(rootOptions?.env && typeof rootOptions.env === 'object' ? rootOptions.env : {}),
      ...(taskOptions?.env && typeof taskOptions.env === 'object' ? taskOptions.env : {}),
      ...(platOptions?.env && typeof platOptions.env === 'object' ? platOptions.env : {}),
    },
  };
  return merged;
}

/**
 * 将单条 .vscode/tasks.json 任务定义编译为标准执行项。
 *
 * @param {Record<string, unknown>} rawTask 原始任务对象
 * @param {Record<string, unknown>} rootOptions 顶层默认 options
 * @param {{workspaceFolder: string, env: Record<string, string | undefined>, inputs: Map<string, string>}} ctx 上下文
 * @param {Set<string>} usedIds 已使用 ID 集合（防止重复标签冲突）
 * @returns {object} 编译后的任务定义
 */
function compileTask(rawTask, rootOptions, ctx, usedIds) {
  const merged = expandDeep(mergePlatformOverrides(rawTask, rootOptions), ctx);
  const type = typeof merged.type === 'string' ? merged.type : 'shell';
  const rawLabel = typeof merged.label === 'string' && merged.label.trim()
    ? merged.label.trim()
    : type === 'npm' && typeof merged.script === 'string'
      ? `npm: ${merged.script}`
      : typeof merged.command === 'string'
        ? merged.command
        : 'unnamed-task';

  let id = `task:${rawLabel}`;
  if (usedIds.has(id)) {
    let suffix = 2;
    while (usedIds.has(`${id}#${suffix}`)) suffix += 1;
    id = `${id}#${suffix}`;
  }
  usedIds.add(id);

  const dependsLabels = normalizeStringList(merged.dependsOn);
  const dependsOrder = merged.dependsOrder === 'sequence' ? 'sequence' : 'parallel';
  const options = merged.options || {};
  const env = {};
  if (options.env && typeof options.env === 'object') {
    for (const [k, v] of Object.entries(options.env)) {
      if (v !== undefined && v !== null) env[k] = String(v);
    }
  }

  let cwd = resolveWorkspacePath(options.cwd, ctx.workspaceFolder);
  let runSpec = null;
  let commandPreview = '';
  let runnable = true;
  let unsupportedReason = null;

  if (type === 'npm' && typeof merged.script === 'string' && merged.script.trim()) {
    if (typeof merged.path === 'string' && merged.path.trim()) {
      cwd = resolveWorkspacePath(merged.path, ctx.workspaceFolder);
    }
    const npmCmd = `npm run ${quoteShellArg(merged.script.trim())}`;
    runSpec = { mode: 'shell', commandLine: npmCmd, cwd, env, shell: options.shell || null };
    commandPreview = npmCmd;
  } else if (typeof merged.command === 'string' && merged.command.trim()) {
    const cmd = merged.command.trim();
    const args = normalizeTaskArgs(merged.args);
    if (type === 'process') {
      const argValues = args.map((a) => a.value);
      runSpec = { mode: 'process', command: cmd, args: argValues, cwd, env };
      commandPreview = [cmd, ...argValues.map((a) => quoteShellArg(a))].join(' ');
    } else {
      const commandLine = args.length > 0
        ? `${cmd} ${args.map((a) => quoteShellArg(a.value, a.quoting)).join(' ')}`
        : cmd;
      runSpec = { mode: 'shell', commandLine, cwd, env, shell: options.shell || null };
      commandPreview = commandLine;
    }
  } else if (dependsLabels.length > 0) {
    // VS Code 原生复合任务：无自身命令，仅按 dependsOrder 编排依赖任务
    runSpec = { mode: 'compound' };
    commandPreview = `${dependsOrder === 'sequence' ? '串行' : '并行'} · ${dependsLabels.join(', ')}`;
  } else {
    runnable = false;
    unsupportedReason = `任务类型 "${type}" 未提供可执行 command 或 dependsOn`;
  }

  const isCompound = runSpec?.mode === 'compound';
  const isBackground = Boolean(merged.isBackground);
  const kind = isCompound ? 'compound' : isBackground ? 'service' : 'task';

  return {
    id,
    label: rawLabel,
    source: 'tasks',
    kind,
    type,
    detail: typeof merged.detail === 'string' ? merged.detail : '',
    group: normalizeGroup(merged.group),
    isBackground,
    backgroundMatcher: extractBackgroundMatcher(merged.problemMatcher),
    dependsOn: dependsLabels.map((lbl) => `task:${lbl}`),
    dependsLabels,
    dependsOrder,
    cwd,
    relativeCwd: relative(ctx.workspaceFolder, cwd).replace(/\\/g, '/') || '.',
    commandPreview,
    runSpec,
    runnable,
    unsupportedReason,
    openUrl: null,
  };
}

/**
 * 简单拆分 buildFlags 字符串（支持引号内空格）。
 *
 * @param {string | string[] | undefined} flags 原始参数
 * @returns {string[]} 拆分后的参数数组
 */
function splitFlags(flags) {
  if (Array.isArray(flags)) return flags.map(String).filter(Boolean);
  if (typeof flags !== 'string' || !flags.trim()) return [];
  const out = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < flags.length; i += 1) {
    const ch = flags[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        out.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) out.push(current);
  return out;
}

/**
 * 检测 Dart 项目目录是否为 Flutter 工程（通过 pubspec.yaml 依赖判断）。
 *
 * @param {string} cwd 项目目录
 * @returns {boolean}
 */
function isFlutterProject(cwd) {
  const pubspecPath = join(cwd, 'pubspec.yaml');
  if (!existsSync(pubspecPath)) return false;
  try {
    const content = readFileSync(pubspecPath, 'utf8');
    return /^\s*flutter\s*:/m.test(content) && /sdk\s*:\s*flutter/m.test(content);
  } catch {
    return false;
  }
}

/**
 * 将 .vscode/launch.json 的单个 configuration 映射为非调试快速启动项。
 *
 * @param {Record<string, unknown>} rawCfg 原始 launch 配置
 * @param {{workspaceFolder: string, env: Record<string, string | undefined>, inputs: Map<string, string>}} ctx 上下文
 * @param {Set<string>} usedIds 已使用 ID 集合
 * @returns {object} 编译后的启动项定义
 */
function compileLaunchConfig(rawCfg, ctx, usedIds) {
  const platOverride = rawCfg[PLATFORM_KEY];
  const merged = expandDeep(
    {
      ...rawCfg,
      ...(platOverride && typeof platOverride === 'object' ? platOverride : {}),
    },
    ctx
  );

  const name = typeof merged.name === 'string' && merged.name.trim()
    ? merged.name.trim()
    : 'unnamed-launch';
  let id = `launch:${name}`;
  if (usedIds.has(id)) {
    let suffix = 2;
    while (usedIds.has(`${id}#${suffix}`)) suffix += 1;
    id = `${id}#${suffix}`;
  }
  usedIds.add(id);

  const type = typeof merged.type === 'string' ? merged.type : 'unknown';
  const request = typeof merged.request === 'string' ? merged.request : 'launch';
  const cwd = resolveWorkspacePath(merged.cwd, ctx.workspaceFolder);

  // 合并 envFile 与显式 env（显式 env 优先级高于 envFile）
  const envFromFile = typeof merged.envFile === 'string'
    ? loadDotEnvFile(resolveWorkspacePath(merged.envFile, ctx.workspaceFolder))
    : {};
  const env = { ...envFromFile };
  if (merged.env && typeof merged.env === 'object') {
    for (const [k, v] of Object.entries(merged.env)) {
      if (v !== undefined && v !== null) env[k] = String(v);
    }
  }

  const preLaunchTask = typeof merged.preLaunchTask === 'string' && merged.preLaunchTask.trim()
    ? merged.preLaunchTask.trim()
    : null;
  const dependsOn = preLaunchTask ? [`task:${preLaunchTask}`] : [];
  const dependsLabels = preLaunchTask ? [preLaunchTask] : [];
  const args = Array.isArray(merged.args) ? merged.args.map(String) : [];

  let runSpec = null;
  let commandPreview = '';
  let runnable = true;
  let unsupportedReason = null;
  let isBackground = true;
  let openUrl = null;
  let kind = 'service';

  if (request !== 'launch') {
    runnable = false;
    unsupportedReason = `request="${request}" 属于调试附加配置，不支持一键直接启动`;
  } else if (['chrome', 'pwa-chrome', 'msedge', 'pwa-msedge', 'firefox'].includes(type)) {
    openUrl = typeof merged.url === 'string' && merged.url.trim() ? merged.url.trim() : null;
    if (openUrl) {
      isBackground = false;
      kind = 'service';
      runSpec = { mode: 'open-url', url: openUrl, cwd, env };
      commandPreview = preLaunchTask ? `${preLaunchTask} → 打开 ${openUrl}` : `打开 ${openUrl}`;
    } else {
      runnable = false;
      unsupportedReason = `浏览器配置 (${type}) 未指定 url`;
    }
  } else if (type === 'go') {
    const rawProgram = typeof merged.program === 'string' && merged.program.trim()
      ? resolveWorkspacePath(merged.program, cwd)
      : null;
    if (!rawProgram) {
      runnable = false;
      unsupportedReason = 'Go 启动配置缺少 program 字段';
    } else {
      const rel = relative(cwd, rawProgram).replace(/\\/g, '/');
      const target = rel && !rel.startsWith('..') && !isAbsolute(rel)
        ? (rel === '.' ? '.' : `./${rel}`)
        : rawProgram;
      const buildFlags = splitFlags(merged.buildFlags);
      const goArgs = ['run', ...buildFlags, target, ...args];
      runSpec = { mode: 'process', command: 'go', args: goArgs, cwd, env };
      commandPreview = ['go', ...goArgs.map((a) => quoteShellArg(a))].join(' ');
    }
  } else if (type === 'dart') {
    const program = typeof merged.program === 'string' && merged.program.trim()
      ? merged.program.trim()
      : 'lib/main.dart';
    const toolArgs = Array.isArray(merged.toolArgs) ? merged.toolArgs.map(String) : [];
    if (isFlutterProject(cwd)) {
      const flutterArgs = ['run', '-t', program, ...toolArgs, ...args];
      runSpec = { mode: 'process', command: 'flutter', args: flutterArgs, cwd, env };
      commandPreview = ['flutter', ...flutterArgs.map((a) => quoteShellArg(a))].join(' ');
    } else {
      const dartArgs = ['run', ...toolArgs, program, ...args];
      runSpec = { mode: 'process', command: 'dart', args: dartArgs, cwd, env };
      commandPreview = ['dart', ...dartArgs.map((a) => quoteShellArg(a))].join(' ');
    }
  } else if (type === 'node' || type === 'pwa-node' || type === 'node-terminal') {
    const runtimeExec = typeof merged.runtimeExecutable === 'string' && merged.runtimeExecutable.trim()
      ? merged.runtimeExecutable.trim()
      : 'node';
    const runtimeArgs = Array.isArray(merged.runtimeArgs) ? merged.runtimeArgs.map(String) : [];
    const program = typeof merged.program === 'string' && merged.program.trim()
      ? [merged.program.trim()]
      : [];
    if (program.length === 0 && runtimeArgs.length === 0 && typeof merged.command !== 'string') {
      runnable = false;
      unsupportedReason = 'Node 启动配置缺少 program 或 runtimeArgs';
    } else if (typeof merged.command === 'string' && merged.command.trim()) {
      runSpec = { mode: 'shell', commandLine: merged.command.trim(), cwd, env, shell: null };
      commandPreview = merged.command.trim();
    } else {
      const fullArgs = [...runtimeArgs, ...program, ...args];
      runSpec = { mode: 'process', command: runtimeExec, args: fullArgs, cwd, env };
      commandPreview = [runtimeExec, ...fullArgs.map((a) => quoteShellArg(a))].join(' ');
    }
  } else if (type === 'python' || type === 'debugpy') {
    const pyExec = typeof merged.python === 'string' && merged.python.trim()
      ? merged.python.trim()
      : 'python3';
    if (typeof merged.module === 'string' && merged.module.trim()) {
      const pyArgs = ['-m', merged.module.trim(), ...args];
      runSpec = { mode: 'process', command: pyExec, args: pyArgs, cwd, env };
      commandPreview = [pyExec, ...pyArgs.map((a) => quoteShellArg(a))].join(' ');
    } else if (typeof merged.program === 'string' && merged.program.trim()) {
      const pyArgs = [merged.program.trim(), ...args];
      runSpec = { mode: 'process', command: pyExec, args: pyArgs, cwd, env };
      commandPreview = [pyExec, ...pyArgs.map((a) => quoteShellArg(a))].join(' ');
    } else {
      runnable = false;
      unsupportedReason = 'Python 启动配置缺少 program 或 module';
    }
  } else if (typeof merged.runtimeExecutable === 'string' && merged.runtimeExecutable.trim()) {
    const runtimeArgs = Array.isArray(merged.runtimeArgs) ? merged.runtimeArgs.map(String) : [];
    const program = typeof merged.program === 'string' && merged.program.trim() ? [merged.program.trim()] : [];
    const fullArgs = [...runtimeArgs, ...program, ...args];
    runSpec = { mode: 'process', command: merged.runtimeExecutable.trim(), args: fullArgs, cwd, env };
    commandPreview = [merged.runtimeExecutable.trim(), ...fullArgs.map((a) => quoteShellArg(a))].join(' ');
  } else {
    runnable = false;
    unsupportedReason = `暂不支持直接映射 type="${type}" 的调试配置`;
  }

  return {
    id,
    label: name,
    source: 'launch',
    kind,
    type,
    detail: preLaunchTask ? `前置任务: ${preLaunchTask}` : '',
    group: null,
    isBackground,
    backgroundMatcher: null,
    dependsOn,
    dependsLabels,
    dependsOrder: 'sequence',
    cwd,
    relativeCwd: relative(ctx.workspaceFolder, cwd).replace(/\\/g, '/') || '.',
    commandPreview,
    runSpec,
    runnable,
    unsupportedReason,
    openUrl,
  };
}

/**
 * 将 .vscode/launch.json 的 compounds 条目编译为组合栈启动项。
 *
 * @param {Record<string, unknown>} rawCompound 原始 compound 配置
 * @param {Map<string, object>} launchByName 已解析的 launch 名称索引
 * @param {Set<string>} usedIds 已使用 ID 集合
 * @returns {object} 编译后的组合栈项
 */
function compileCompound(rawCompound, launchByName, usedIds) {
  const name = typeof rawCompound.name === 'string' && rawCompound.name.trim()
    ? rawCompound.name.trim()
    : 'unnamed-compound';
  let id = `compound:${name}`;
  if (usedIds.has(id)) {
    let suffix = 2;
    while (usedIds.has(`${id}#${suffix}`)) suffix += 1;
    id = `${id}#${suffix}`;
  }
  usedIds.add(id);

  const memberNames = normalizeStringList(rawCompound.configurations);
  const memberIds = [];
  const missingMembers = [];
  for (const cfgName of memberNames) {
    const target = launchByName.get(cfgName);
    if (target) {
      memberIds.push(target.id);
    } else {
      missingMembers.push(cfgName);
    }
  }

  const preLaunchTask = typeof rawCompound.preLaunchTask === 'string' && rawCompound.preLaunchTask.trim()
    ? rawCompound.preLaunchTask.trim()
    : null;
  const dependsOn = preLaunchTask ? [`task:${preLaunchTask}`, ...memberIds] : [...memberIds];

  return {
    id,
    label: name,
    source: 'launch',
    kind: 'compound',
    type: 'compound',
    detail: missingMembers.length > 0 ? `缺少配置: ${missingMembers.join(', ')}` : '',
    group: null,
    isBackground: true,
    backgroundMatcher: null,
    dependsOn,
    dependsLabels: memberNames,
    dependsOrder: 'parallel',
    cwd: '',
    relativeCwd: '.',
    commandPreview: memberNames.join(' + '),
    runSpec: {
      mode: 'compound',
      preLaunchTaskId: preLaunchTask ? `task:${preLaunchTask}` : null,
      memberIds,
      stopAll: rawCompound.stopAll !== false,
    },
    runnable: memberIds.length > 0,
    unsupportedReason: memberIds.length === 0 ? '组合中未匹配到有效 launch 配置' : null,
    openUrl: null,
  };
}

/**
 * 跳过 npm 内置生命周期钩子（用户通常不主动点击，且会随主脚本或安装自动触发）。
 */
const PACKAGE_LIFECYCLE_SCRIPTS = new Set([
  'preinstall', 'postinstall',
  'preuninstall', 'postuninstall',
  'prepublish', 'prepublishOnly',
  'prepack', 'postpack',
  'prepare',
  'preversion', 'postversion',
]);

const ONE_SHOT_SCRIPT_PREFIX_RE = /^(?:build|compile|bundle|dist|clean|lint|format|fmt|check|typecheck|type-check|tsc|gen|generate|codegen|migrate|seed|deploy|publish|release|pack|install|uninstall|sync|doctor|validate)(?:$|[:._-])/;
const BG_SCRIPT_NAME_PREFIX_RE = /^(?:dev|start|serve|server|preview|watch|storybook)(?:$|[:._-])/;
const BG_SCRIPT_NAME_TOKEN_RE = /(?:^|[:._-])(?:watch|serve|server|preview|storybook|studio)(?:$|[:._-])/;
const BG_SCRIPT_DEV_SUFFIX_RE = /[:._-]dev$/;
const BG_SCRIPT_CMD_PATTERNS = [
  /(?:^|\s)(?:--watch(?:=|\s|$)|--hot(?:\s|$))/,
  /\b(?:nodemon|ts-node-dev|webpack-dev-server|start-storybook|http-server|live-server|concurrently)\b/,
  /\b(?:tsx|cargo)\s+watch\b/,
  /\b(?:next|nuxt|astro|remix|react-router|rsbuild|storybook|vitepress|vuepress|wrangler|svelte-kit)\s+(?:dev|start|preview)\b/,
  /\b(?:webpack|rspack)\s+serve\b/,
  /\bdocusaurus\s+start\b/,
  /\bnest\s+start\b/,
  /\bexpo\s+start\b/,
  /\bprisma\s+studio\b/,
  /(?:^|\s)vite(?:\s+preview)?(?:\s+(?!build\b|optimize\b|--help\b|--version\b|-h\b|-v\b)|$)/,
];

/**
 * 探测工作区使用的 Node 包管理器（优先读取 package.json 的 packageManager 字段，其次按根目录锁文件识别，默认 npm）。
 *
 * @param {string} workspaceFolder 工作区根绝对路径
 * @param {Record<string, unknown> | null} [pkgJson] 已解析的 package.json 对象
 * @returns {'pnpm' | 'yarn' | 'bun' | 'npm'}
 */
export function detectPackageManager(workspaceFolder, pkgJson = null) {
  const rawField = typeof pkgJson?.packageManager === 'string' ? pkgJson.packageManager.trim() : '';
  const fieldMatch = /^(pnpm|yarn|bun|npm)(?:@|$)/i.exec(rawField);
  if (fieldMatch) {
    return /** @type {'pnpm' | 'yarn' | 'bun' | 'npm'} */ (fieldMatch[1].toLowerCase());
  }
  if (existsSync(join(workspaceFolder, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(workspaceFolder, 'bun.lock')) || existsSync(join(workspaceFolder, 'bun.lockb'))) return 'bun';
  if (existsSync(join(workspaceFolder, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(workspaceFolder, 'package-lock.json')) || existsSync(join(workspaceFolder, 'npm-shrinkwrap.json'))) {
    return 'npm';
  }
  return 'npm';
}

/**
 * 判断 package.json 单条脚本是否属于常驻后台服务/监听任务（归入「服务」分组并以 isBackground 启动）。
 *
 * @param {string} scriptName 脚本名
 * @param {string} scriptCommand 脚本内容
 * @returns {boolean}
 */
export function isBackgroundPackageScript(scriptName, scriptCommand) {
  const name = String(scriptName || '').trim().toLowerCase();
  const cmd = String(scriptCommand || '').trim();
  if (!name) return false;

  if (BG_SCRIPT_NAME_TOKEN_RE.test(name)) return true;
  if (BG_SCRIPT_NAME_PREFIX_RE.test(name)) return true;
  if (BG_SCRIPT_DEV_SUFFIX_RE.test(name) && !ONE_SHOT_SCRIPT_PREFIX_RE.test(name)) return true;
  if (cmd && BG_SCRIPT_CMD_PATTERNS.some((re) => re.test(cmd))) return true;
  return false;
}

/**
 * 将工作区根目录 package.json 的 scripts 自动编译为可点击任务卡片。
 * 跳过内置生命周期脚本及成对的 pre/post 钩子（仅当对应主脚本存在时，避免误伤 preview/prettier 等词）。
 *
 * @param {string} workspaceFolder 工作区根绝对路径
 * @param {Record<string, unknown>} pkgJson 已解析的 package.json 对象
 * @param {Set<string>} usedIds 已使用 ID 集合
 * @returns {object[]}
 */
function compilePackageScripts(workspaceFolder, pkgJson, usedIds) {
  const rawScripts = pkgJson?.scripts;
  if (!rawScripts || typeof rawScripts !== 'object' || Array.isArray(rawScripts)) {
    return [];
  }

  const validEntries = [];
  const validNames = new Set();
  for (const [rawName, rawCmd] of Object.entries(rawScripts)) {
    const name = String(rawName);
    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.startsWith('//')) continue;
    if (typeof rawCmd !== 'string' || !rawCmd.trim()) continue;
    validEntries.push([name, rawCmd.trim()]);
    validNames.add(name);
  }
  if (validEntries.length === 0) return [];

  const filtered = validEntries.filter(([name]) => {
    if (PACKAGE_LIFECYCLE_SCRIPTS.has(name)) return false;
    if (name.startsWith('pre') && name.length > 3 && validNames.has(name.slice(3))) return false;
    if (name.startsWith('post') && name.length > 4 && validNames.has(name.slice(4))) return false;
    return true;
  });
  // 若全部都是生命周期脚本则回退保留，避免存在有效 scripts 时仍显示空态
  const chosenEntries = filtered.length > 0 ? filtered : validEntries;

  const pm = detectPackageManager(workspaceFolder, pkgJson);
  const items = [];
  for (const [name, scriptCmd] of chosenEntries) {
    let id = `pkg:${name}`;
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}#${suffix}`)) suffix += 1;
      id = `${id}#${suffix}`;
    }
    usedIds.add(id);

    const commandLine = `${pm} run ${quoteShellArg(name)}`;
    const isBackground = isBackgroundPackageScript(name, scriptCmd);
    items.push({
      id,
      label: name,
      source: 'package',
      kind: isBackground ? 'service' : 'task',
      type: pm,
      detail: scriptCmd,
      group: null,
      isBackground,
      backgroundMatcher: null,
      dependsOn: [],
      dependsLabels: [],
      dependsOrder: 'parallel',
      cwd: workspaceFolder,
      relativeCwd: '.',
      commandPreview: commandLine,
      runSpec: {
        mode: 'shell',
        commandLine,
        cwd: workspaceFolder,
        env: {},
        shell: null,
      },
      runnable: true,
      unsupportedReason: null,
      openUrl: null,
    });
  }
  return items;
}

/**
 * 加载并解析指定工作区的 .vscode/tasks.json 与 .vscode/launch.json；
 * 当 .vscode/tasks.json 缺失或未定义任务时，自动降级发现根目录 package.json 的 scripts。
 *
 * @param {string} workspaceFolder 工作区根绝对路径
 * @param {Record<string, string | undefined>} [env=process.env] 环境变量上下文
 * @returns {{
 *   workspaceFolder: string,
 *   workspaceName: string,
 *   files: {tasksJson: string | null, launchJson: string | null, packageJson: string | null},
 *   items: object[],
 *   warnings: Array<{file: string, message: string}>
 * }}
 */
export function loadWorkspaceConfig(workspaceFolder, env = process.env) {
  const root = resolve(workspaceFolder);
  const vscodeDir = join(root, '.vscode');
  const tasksPath = join(vscodeDir, 'tasks.json');
  const launchPath = join(vscodeDir, 'launch.json');
  const packagePath = join(root, 'package.json');

  const items = [];
  const warnings = [];
  const usedIds = new Set();
  const hasTasksFile = existsSync(tasksPath);
  const hasLaunchFile = existsSync(launchPath);
  let tasksLoadedCount = 0;
  let tasksParseFailed = false;
  let usedPackageJson = false;

  // 1. 解析 .vscode/tasks.json
  if (hasTasksFile) {
    try {
      const parsed = parseJsonc(readFileSync(tasksPath, 'utf8'));
      const inputs = buildInputsMap(parsed?.inputs);
      const ctx = { workspaceFolder: root, env, inputs };
      const rootOptions = parsed?.options && typeof parsed.options === 'object' ? parsed.options : {};
      const tasks = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
      for (const rawTask of tasks) {
        if (!rawTask || typeof rawTask !== 'object') continue;
        items.push(compileTask(rawTask, rootOptions, ctx, usedIds));
        tasksLoadedCount += 1;
      }
    } catch (err) {
      tasksParseFailed = true;
      warnings.push({
        file: '.vscode/tasks.json',
        message: `解析失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 2. 解析 .vscode/launch.json（configurations + compounds）
  if (hasLaunchFile) {
    try {
      const parsed = parseJsonc(readFileSync(launchPath, 'utf8'));
      const inputs = buildInputsMap(parsed?.inputs);
      const ctx = { workspaceFolder: root, env, inputs };
      const launchItems = [];
      const launchByName = new Map();

      const configs = Array.isArray(parsed?.configurations) ? parsed.configurations : [];
      for (const rawCfg of configs) {
        if (!rawCfg || typeof rawCfg !== 'object') continue;
        const compiled = compileLaunchConfig(rawCfg, ctx, usedIds);
        launchItems.push(compiled);
        if (!launchByName.has(compiled.label)) {
          launchByName.set(compiled.label, compiled);
        }
      }

      const compounds = Array.isArray(parsed?.compounds) ? parsed.compounds : [];
      const compoundItems = [];
      for (const rawCompound of compounds) {
        if (!rawCompound || typeof rawCompound !== 'object') continue;
        compoundItems.push(compileCompound(rawCompound, launchByName, usedIds));
      }

      // 组合栈置前，单项启动配置随后，保持直观层级
      items.push(...compoundItems, ...launchItems);
    } catch (err) {
      warnings.push({
        file: '.vscode/launch.json',
        message: `解析失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 3. 零配置自动发现：未配置 .vscode/tasks.json（或为空且无语法错误）时读取根目录 package.json scripts
  if (tasksLoadedCount === 0 && !tasksParseFailed && existsSync(packagePath)) {
    try {
      const parsedPkg = JSON.parse(readFileSync(packagePath, 'utf8'));
      if (parsedPkg && typeof parsedPkg === 'object' && !Array.isArray(parsedPkg)) {
        const pkgItems = compilePackageScripts(root, parsedPkg, usedIds);
        if (pkgItems.length > 0) {
          items.push(...pkgItems);
          usedPackageJson = true;
        }
      }
    } catch (err) {
      usedPackageJson = true;
      warnings.push({
        file: 'package.json',
        message: `解析失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return {
    workspaceFolder: root,
    workspaceName: basename(root),
    files: {
      tasksJson: hasTasksFile ? tasksPath : null,
      launchJson: hasLaunchFile ? launchPath : null,
      packageJson: usedPackageJson ? packagePath : null,
    },
    items,
    warnings,
  };
}

/**
 * 在保留 JSONC 注释的前提下，定位顶层 `"tasks": [ ... ]` 数组的起止下标与末尾元素位置。
 *
 * @param {string} rawText 原始 JSONC 文本
 * @returns {{openIdx: number, closeIdx: number, lastNonWsIdx: number, lastNonWsChar: string} | null}
 */
function locateTasksArrayBounds(rawText) {
  const len = rawText.length;
  let i = 0;
  let braceDepth = 0;

  const skipWsAndComments = () => {
    while (i < len) {
      const ch = rawText[i];
      if (/\s/.test(ch)) {
        i += 1;
      } else if (ch === '/' && rawText[i + 1] === '/') {
        i += 2;
        while (i < len && rawText[i] !== '\n') i += 1;
      } else if (ch === '/' && rawText[i + 1] === '*') {
        i += 2;
        while (i + 1 < len && !(rawText[i] === '*' && rawText[i + 1] === '/')) i += 1;
        i = Math.min(len, i + 2);
      } else {
        break;
      }
    }
  };

  const readString = () => {
    const start = i;
    i += 1; // skip opening "
    while (i < len) {
      if (rawText[i] === '\\') {
        i += 2;
        continue;
      }
      if (rawText[i] === '"') {
        i += 1;
        return rawText.slice(start, i);
      }
      i += 1;
    }
    return rawText.slice(start);
  };

  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;
    const ch = rawText[i];
    if (ch === '{') {
      braceDepth += 1;
      i += 1;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
    } else if (ch === '"') {
      const token = readString();
      if (braceDepth === 1 && token === '"tasks"') {
        skipWsAndComments();
        if (rawText[i] !== ':') continue;
        i += 1;
        skipWsAndComments();
        if (rawText[i] !== '[') return null;

        const openIdx = i;
        let bracketDepth = 1;
        let lastNonWsIdx = -1;
        let lastNonWsChar = '';
        i += 1;

        while (i < len && bracketDepth > 0) {
          skipWsAndComments();
          if (i >= len) return null;
          const c = rawText[i];
          if (c === '"') {
            readString();
            lastNonWsIdx = i - 1;
            lastNonWsChar = '"';
            continue;
          }
          if (c === '[') {
            bracketDepth += 1;
            lastNonWsIdx = i;
            lastNonWsChar = c;
            i += 1;
          } else if (c === ']') {
            bracketDepth -= 1;
            if (bracketDepth === 0) {
              return { openIdx, closeIdx: i, lastNonWsIdx, lastNonWsChar };
            }
            lastNonWsIdx = i;
            lastNonWsChar = c;
            i += 1;
          } else {
            lastNonWsIdx = i;
            lastNonWsChar = c;
            i += 1;
          }
        }
        return null;
      }
    } else {
      i += 1;
    }
  }
  return null;
}

/**
 * 将外部发现的命令安全追加写入工作区的 `.vscode/tasks.json`（保留已有 JSONC 注释并原子落盘）。
 *
 * @param {string} workspaceFolder 工作区根路径
 * @param {{label: string, command: string, relativeCwd?: string, isBackground?: boolean}} taskInput
 * @returns {{filePath: string, task: object}}
 */
export function appendTaskToWorkspace(workspaceFolder, taskInput) {
  const root = resolve(workspaceFolder);
  const vscodeDir = join(root, '.vscode');
  const tasksPath = join(vscodeDir, 'tasks.json');

  const rawCommand = String(taskInput?.command || '').trim();
  if (!rawCommand) {
    throw new Error('缺少可保存的命令内容');
  }

  let baseLabel = String(taskInput?.label || '').trim() || 'external-task';
  const relCwdRaw = String(taskInput?.relativeCwd || '.').trim();
  let safeRelCwd = '.';
  if (relCwdRaw && relCwdRaw !== '.') {
    const resolvedCwd = resolve(root, relCwdRaw);
    const rel = relative(root, resolvedCwd);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      safeRelCwd = rel.replace(/\\/g, '/');
    }
  }

  const existingExists = existsSync(tasksPath);
  const existingRaw = existingExists ? readFileSync(tasksPath, 'utf8') : null;
  const parsed = existingRaw !== null ? parseJsonc(existingRaw) : { version: '2.0.0', tasks: [] };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('.vscode/tasks.json 顶层必须为 JSON 对象');
  }

  // 与 compileTask 保持一致提取显式与隐式标签（如 type=npm + script -> "npm: <script>"），杜绝 ID 碰撞
  const existingLabels = new Set();
  for (const t of Array.isArray(parsed.tasks) ? parsed.tasks : []) {
    if (!t || typeof t !== 'object') continue;
    const lbl = typeof t.label === 'string' && t.label.trim()
      ? t.label.trim()
      : t.type === 'npm' && typeof t.script === 'string' && t.script.trim()
        ? `npm: ${t.script.trim()}`
        : typeof t.command === 'string' && t.command.trim()
          ? t.command.trim()
          : '';
    if (lbl) existingLabels.add(lbl);
  }
  let finalLabel = baseLabel;
  if (existingLabels.has(finalLabel)) {
    let suffix = 2;
    while (existingLabels.has(`${baseLabel} #${suffix}`)) suffix += 1;
    finalLabel = `${baseLabel} #${suffix}`;
  }

  const newTask = {
    label: finalLabel,
    type: 'shell',
    command: rawCommand,
    isBackground: taskInput?.isBackground !== false,
    ...(safeRelCwd !== '.' ? { options: { cwd: `\${workspaceFolder}/${safeRelCwd}` } } : {}),
    problemMatcher: [],
  };

  let nextText = '';
  if (existingRaw !== null) {
    const bounds = locateTasksArrayBounds(existingRaw);
    if (bounds) {
      const formatted = JSON.stringify(newTask, null, 2)
        .split('\n')
        .map((line) => `    ${line}`)
        .join('\n');
      const hasItems = bounds.lastNonWsIdx > bounds.openIdx;
      const needsComma = hasItems && bounds.lastNonWsChar !== ',';
      if (needsComma) {
        const commaPos = bounds.lastNonWsIdx + 1;
        nextText =
          `${existingRaw.slice(0, commaPos)},` +
          `${existingRaw.slice(commaPos, bounds.closeIdx).replace(/[ \t]*$/, '')}` +
          `\n${formatted}\n  ` +
          `${existingRaw.slice(bounds.closeIdx)}`;
      } else {
        const beforeClose = existingRaw.slice(0, bounds.closeIdx).replace(/[ \t]*$/, '');
        const sepNl = beforeClose.endsWith('\n') ? '' : '\n';
        nextText = `${beforeClose}${sepNl}${formatted}\n  ${existingRaw.slice(bounds.closeIdx)}`;
      }
      // 落盘前强校验写出的 JSONC 可正常解析，防止边界语法破坏现有配置
      parseJsonc(nextText);
    }
  }

  if (!nextText) {
    const nextObj = {
      version: parsed.version || '2.0.0',
      ...parsed,
      tasks: [...(Array.isArray(parsed.tasks) ? parsed.tasks : []), newTask],
    };
    nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
  }

  mkdirSync(vscodeDir, { recursive: true });
  const tmpPath = `${tasksPath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmpPath, nextText, 'utf8');
    renameSync(tmpPath, tasksPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }
  return { filePath: tasksPath, task: newTask };
}
