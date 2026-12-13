/**
 * 多生态零配置项目启动命令自动发现引擎（零运行期依赖、纯静态文件解析）。
 * 职责：
 * 1. 当工作区未配置 .vscode/tasks.json（或为空且无语法错误）时，单次扫描根目录并识别主流项目清单：
 *    package.json、Makefile、justfile、Taskfile.yml、pyproject.toml、Cargo.toml、go.mod、
 *    pom.xml、build.gradle(.kts)、deno.json(c)、composer.json、pubspec.yaml、compose.yml；
 * 2. 自动探测对应工具链与包管理器（pnpm/bun/yarn/npm、uv/poetry/pdm/pixi/rye/hatch/pipenv/.venv、
 *    mvnw/gradlew 等），智能区分常驻「服务」与一次性「命令」；
 * 3. 多生态并存时自动为跨来源重名卡片补充短来源前缀（如 pnpm: build / make: build），同时保持单生态简洁标题；
 * 4. 向 ProcessManager 导出统一的根目录监听白名单，确保发现清单与热重载监听共用单一真相源。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { parseJsonc } from './jsonc.mjs';
import { isBackgroundCommand, quoteShellArg } from './shell-utils.mjs';
import { parseToml } from './toml.mjs';

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_SUBDIR_SCAN = 24;
const MAX_CARGO_WORKSPACE_MEMBERS = 32;

// 根目录监听文件名（小写归一化，供 ProcessManager 文件监听与发现逻辑共用单一真相源）
const AUTO_DISCOVERY_WATCH_LOWER = new Set([
  // Node / JS / TS
  'package.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'npm-shrinkwrap.json',
  // Make / Just / Taskfile
  'makefile',
  'gnumakefile',
  'justfile',
  '.justfile',
  'taskfile.yml',
  'taskfile.yaml',
  // Python
  'pyproject.toml',
  'uv.lock',
  'poetry.lock',
  'pdm.lock',
  'pixi.lock',
  'pipfile',
  'pipfile.lock',
  'manage.py',
  'main.py',
  'app.py',
  // Rust
  'cargo.toml',
  // Go
  'go.mod',
  'main.go',
  // Java / Kotlin (Maven & Gradle)
  'pom.xml',
  'mvnw',
  'mvnw.cmd',
  'build.gradle',
  'build.gradle.kts',
  'gradlew',
  'gradlew.bat',
  // Deno / PHP / Flutter / Docker Compose
  'deno.json',
  'deno.jsonc',
  'composer.json',
  'pubspec.yaml',
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
]);

/**
 * 判断工作区根目录文件名是否属于自动发现监听范围（兼容不同系统大小写）。
 *
 * @param {string} filename 根目录文件基名
 * @returns {boolean}
 */
export function isAutoDiscoveryWatchFile(filename) {
  if (!filename || typeof filename !== 'string') return false;
  return AUTO_DISCOVERY_WATCH_LOWER.has(filename.toLowerCase());
}

/**
 * 安全读取有限大小的 UTF-8 文本文件（跳过目录与超长文件，避免大文件阻塞）。
 *
 * @param {string} filePath 文件绝对路径
 * @returns {string | null} 文件内容（不可读或超限时返回 null）
 */
function readTextBounded(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_MANIFEST_BYTES) return null;
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * 单次读取工作区根目录条目，建立精确名称集合与大小写无关索引（防止 macOS/Windows 大小写误报）。
 *
 * @param {string} workspaceFolder 工作区根绝对路径
 * @returns {{exact: Set<string>, lowerMap: Map<string, string>, dirs: Set<string>}}
 */
function scanRootEntries(workspaceFolder) {
  const exact = new Set();
  const lowerMap = new Map();
  const dirs = new Set();
  try {
    const entries = readdirSync(workspaceFolder, { withFileTypes: true });
    for (const ent of entries) {
      exact.add(ent.name);
      const low = ent.name.toLowerCase();
      if (!lowerMap.has(low)) lowerMap.set(low, ent.name);
      if (ent.isDirectory()) dirs.add(ent.name);
    }
  } catch {
    // 目录不可读时返回空集合
  }
  return { exact, lowerMap, dirs };
}

/**
 * 按候选列表顺序在根目录索引中查找真实存在的精确文件名（先精确匹配，再按小写兜底）。
 *
 * @param {{exact: Set<string>, lowerMap: Map<string, string>}} rootIndex 根目录索引
 * @param {string[]} candidates 候选文件名列表（按优先级排序）
 * @returns {string | null} 磁盘上的真实文件名
 */
function pickRootFile(rootIndex, candidates) {
  for (const name of candidates) {
    if (rootIndex.exact.has(name)) return name;
  }
  for (const name of candidates) {
    const hit = rootIndex.lowerMap.get(name.toLowerCase());
    if (hit) return hit;
  }
  return null;
}

/**
 * 分配不冲突的唯一任务 ID。
 *
 * @param {string} baseId 基础 ID
 * @param {Set<string>} usedIds 已使用 ID 集合
 * @returns {string}
 */
function allocateUniqueId(baseId, usedIds) {
  let id = baseId;
  if (usedIds.has(id)) {
    let suffix = 2;
    while (usedIds.has(`${baseId}#${suffix}`)) suffix += 1;
    id = `${baseId}#${suffix}`;
  }
  usedIds.add(id);
  return id;
}

/**
 * 构造标准的自动发现可执行任务条目。
 *
 * @param {{
 *   id: string,
 *   label: string,
 *   source: string,
 *   sourceFile: string,
 *   type: string,
 *   detail?: string,
 *   detailKind?: 'command' | 'description' | null,
 *   isBackground?: boolean,
 *   cwd: string,
 *   workspaceFolder: string,
 *   commandLine: string,
 *   env?: Record<string, string>,
 * }} spec
 * @returns {object}
 */
function createDiscoveredItem(spec) {
  const isBackground = Boolean(spec.isBackground);
  const relCwd = relative(spec.workspaceFolder, spec.cwd).replace(/\\/g, '/') || '.';
  return {
    id: spec.id,
    label: spec.label,
    source: spec.source,
    sourceFile: spec.sourceFile,
    kind: isBackground ? 'service' : 'task',
    type: spec.type,
    detail: spec.detail || '',
    detailKind: spec.detail ? (spec.detailKind || 'command') : null,
    group: null,
    isBackground,
    backgroundMatcher: null,
    dependsOn: [],
    dependsLabels: [],
    dependsOrder: 'parallel',
    cwd: spec.cwd,
    relativeCwd: relCwd,
    commandPreview: spec.commandLine,
    runSpec: {
      mode: 'shell',
      commandLine: spec.commandLine,
      cwd: spec.cwd,
      env: spec.env ? { ...spec.env } : {},
      shell: null,
    },
    runnable: true,
    unsupportedReason: null,
    openUrl: null,
  };
}

// ---------------------------------------------------------------------------
// 1. Node / package.json
// ---------------------------------------------------------------------------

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
 * 将工作区根目录 package.json 的 scripts 自动编译为可点击任务卡片。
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
  const chosenEntries = filtered.length > 0 ? filtered : validEntries;

  const pm = detectPackageManager(workspaceFolder, pkgJson);
  const items = [];
  for (const [name, scriptCmd] of chosenEntries) {
    const id = allocateUniqueId(`pkg:${name}`, usedIds);
    const commandLine = `${pm} run ${quoteShellArg(name)}`;
    items.push(createDiscoveredItem({
      id,
      label: name,
      source: 'package',
      sourceFile: 'package.json',
      type: pm,
      detail: scriptCmd,
      detailKind: 'command',
      isBackground: isBackgroundCommand(name, scriptCmd),
      cwd: workspaceFolder,
      workspaceFolder,
      commandLine,
    }));
  }
  return items;
}

// ---------------------------------------------------------------------------
// 2. Makefile / makefile / GNUmakefile
// ---------------------------------------------------------------------------

// 未声明 .PHONY 时视为文件构建产物的常见扩展名（不误伤 db.migrate 等点分逻辑目标）
const MAKE_FILE_EXT_RE = /\.(?:o|a|so|dylib|dll|exe|out|bin|c|cc|cpp|cxx|h|hpp|go|rs|py|js|ts|mjs|cjs|jsx|tsx|json|yaml|yml|toml|md|txt|css|scss|html|xml|lock|log|tar|gz|tgz|zip|wasm|pyc|class|jar|war|pdf|png|jpg|svg)$/i;
const MAKE_DIRECTIVE_RE = /^(?:ifeq|ifneq|ifdef|ifndef|else|endif|include|-include|sinclude|export|unexport|override|undefine|vpath)\b/;
const MAKE_TARGET_VAR_RE = /^(?:export\s+|override\s+|private\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*(?:[:+?]?=|::=|!=)/;
const MAKE_BAD_TARGET_CHAR_RE = /[%$()*?[\]{}=;'"`<>|&!\\]/;

/**
 * 剥离 Makefile 行内未转义注释，并提取 `##` 自文档说明。
 *
 * @param {string} line 原始行文本
 * @returns {{code: string, docComment: string}}
 */
function splitMakeComment(line) {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '\\' && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (line[i] === '#') {
      const code = line.slice(0, i);
      const rest = line.slice(i);
      const docMatch = /^##+\s*(.+)$/.exec(rest);
      return { code, docComment: docMatch ? docMatch[1].trim() : '' };
    }
  }
  return { code: line, docComment: '' };
}

/**
 * 在非配方行中定位规则冒号（排除 `:=`、`::=`、`?=`、`+=`、`!=`、`=` 变量赋值）。
 *
 * @param {string} code 去掉注释后的代码部分
 * @returns {{colonIdx: number, colonLen: number} | null}
 */
function findMakeRuleColon(code) {
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '\\' && i + 1 < code.length) {
      i += 1;
      continue;
    }
    if (ch === '=') return null;
    if ((ch === '?' || ch === '+' || ch === '!') && code[i + 1] === '=') return null;
    if (ch === ':') {
      if (code[i + 1] === '=') return null; // :=
      if (code[i + 1] === ':' && code[i + 2] === '=') return null; // ::=
      if (code[i + 1] === ':') return { colonIdx: i, colonLen: 2 }; // :: 双冒号规则
      return { colonIdx: i, colonLen: 1 };
    }
  }
  return null;
}

/**
 * 静态解析 Makefile 中的可运行目标、自文档注释与配方命令。
 *
 * @param {string} content Makefile 文本内容
 * @returns {Array<{name: string, doc: string, recipes: string[], isPhony: boolean}>}
 */
export function parseMakefileTargets(content) {
  const lines = String(content || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const phonySet = new Set();
  const targetsByName = new Map();
  let inDefine = false;
  let currentTargets = [];
  let pendingDoc = '';

  const joinContinuedLine = (startIdx) => {
    let idx = startIdx;
    let combined = lines[idx];
    while (combined.endsWith('\\') && idx + 1 < lines.length) {
      idx += 1;
      combined = `${combined.slice(0, -1).trimEnd()} ${lines[idx].trimStart()}`;
    }
    return { text: combined, endIdx: idx };
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];

    // 跳过 define ... endef 宏块
    if (inDefine) {
      if (/^\s*endef\b/.test(rawLine)) inDefine = false;
      continue;
    }
    if (/^\s*(?:override\s+|export\s+|private\s+)?define\s+/.test(rawLine)) {
      inDefine = true;
      currentTargets = [];
      pendingDoc = '';
      continue;
    }

    // Tab 缩进配方行：归属到当前规则目标
    if (rawLine.startsWith('\t')) {
      const { text: fullRecipe, endIdx } = joinContinuedLine(i);
      i = endIdx;
      const cleaned = fullRecipe.replace(/^\t+/, '').replace(/^[@+-]+/, '').trim();
      if (cleaned && !cleaned.startsWith('#') && currentTargets.length > 0) {
        for (const tName of currentTargets) {
          targetsByName.get(tName)?.recipes.push(cleaned);
        }
      }
      continue;
    }

    const trimmed = rawLine.trim();
    if (!trimmed) {
      currentTargets = [];
      pendingDoc = '';
      continue;
    }

    // 独立注释行：记录紧邻目标的 `## ` 文档注释
    if (trimmed.startsWith('#')) {
      const docMatch = /^##+\s*(.+)$/.exec(trimmed);
      pendingDoc = docMatch ? docMatch[1].trim() : '';
      currentTargets = [];
      continue;
    }

    const { text: logicalLine, endIdx } = joinContinuedLine(i);
    i = endIdx;

    if (MAKE_DIRECTIVE_RE.test(logicalLine.trimStart())) {
      currentTargets = [];
      pendingDoc = '';
      continue;
    }

    const { code, docComment } = splitMakeComment(logicalLine);
    const colon = findMakeRuleColon(code);
    if (!colon) {
      currentTargets = [];
      pendingDoc = '';
      continue;
    }

    const lhs = code.slice(0, colon.colonIdx).trim();
    const rhs = code.slice(colon.colonIdx + colon.colonLen).trim();

    if (lhs === '.PHONY') {
      for (const tok of rhs.split(/\s+/).filter(Boolean)) {
        phonySet.add(tok);
      }
      currentTargets = [];
      pendingDoc = '';
      continue;
    }

    // 跳过目标局部环境变量赋值（如 `dev: CGO_ENABLED=0`）与静态模式规则（含第二个 `:`）
    if (MAKE_TARGET_VAR_RE.test(rhs)) {
      currentTargets = [];
      pendingDoc = '';
      continue;
    }
    if (rhs.includes(':') && rhs.includes('%')) {
      currentTargets = [];
      pendingDoc = '';
      continue;
    }

    // 支持同行分号内联配方：`target: deps ; cmd`
    let inlineRecipe = '';
    const semiIdx = rhs.indexOf(';');
    if (semiIdx >= 0) {
      inlineRecipe = rhs.slice(semiIdx + 1).replace(/^[@+-]+/, '').trim();
    }

    const rawNames = lhs.split(/\s+/).filter(Boolean);
    const ruleTargets = [];
    for (const rawName of rawNames) {
      if (rawName.startsWith('.') || rawName.startsWith('_')) continue;
      if (MAKE_BAD_TARGET_CHAR_RE.test(rawName)) continue;
      let entry = targetsByName.get(rawName);
      if (!entry) {
        entry = { name: rawName, doc: '', recipes: [], isPhony: false };
        targetsByName.set(rawName, entry);
      }
      const chosenDoc = docComment || pendingDoc;
      if (chosenDoc && !entry.doc) entry.doc = chosenDoc;
      if (inlineRecipe) entry.recipes.push(inlineRecipe);
      ruleTargets.push(rawName);
    }

    currentTargets = ruleTargets;
    pendingDoc = '';
  }

  const results = [];
  for (const entry of targetsByName.values()) {
    entry.isPhony = phonySet.has(entry.name);
    // 非 .PHONY 且像磁盘文件/路径构建产物的目标跳过，避免把 main.o / bin/app 混入快捷命令
    if (!entry.isPhony && (entry.name.includes('/') || MAKE_FILE_EXT_RE.test(entry.name))) {
      continue;
    }
    results.push(entry);
  }
  return results;
}

/**
 * 从配方命令列表中提取最具信息量的单行预览（跳过纯 echo 提示行）。
 *
 * @param {string[]} recipes 配方命令数组
 * @returns {string}
 */
function pickPrimaryRecipePreview(recipes) {
  if (!Array.isArray(recipes) || recipes.length === 0) return '';
  const meaningful = recipes.find((r) => !/^(?:echo|printf|true|:)\b/i.test(r));
  return (meaningful || recipes[0]).replace(/\s+/g, ' ').trim();
}

/**
 * 编译 Makefile 目标为标准任务列表。
 */
function compileMakefile(workspaceFolder, fileName, content, usedIds) {
  const targets = parseMakefileTargets(content);
  const items = [];
  for (const target of targets) {
    const id = allocateUniqueId(`make:${target.name}`, usedIds);
    const commandLine = fileName === 'GNUmakefile'
      ? `make -f GNUmakefile ${quoteShellArg(target.name)}`
      : `make ${quoteShellArg(target.name)}`;
    const allRecipes = target.recipes.join('\n');
    const previewRecipe = pickPrimaryRecipePreview(target.recipes);
    const detail = target.doc || previewRecipe;
    const detailKind = target.doc ? 'description' : (previewRecipe ? 'command' : null);

    items.push(createDiscoveredItem({
      id,
      label: target.name,
      source: 'makefile',
      sourceFile: fileName,
      type: 'make',
      detail,
      detailKind,
      isBackground: isBackgroundCommand(target.name, allRecipes),
      cwd: workspaceFolder,
      workspaceFolder,
      commandLine,
    }));
  }
  return items;
}

// ---------------------------------------------------------------------------
// 3. justfile / Justfile / .justfile
// ---------------------------------------------------------------------------

const JUST_TOP_KEYWORDS = new Set(['set', 'alias', 'export', 'import', 'mod', 'unexport']);

/**
 * 拆分 just recipe 参数列表（保持引号与括号内部完整）。
 *
 * @param {string} rawParams 冒号前的参数声明文本
 * @returns {string[]}
 */
function splitJustParams(rawParams) {
  const src = rawParams.trim();
  if (!src) return [];
  const params = [];
  let cur = '';
  let quote = null;
  let parenDepth = 0;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < src.length) {
        cur += src[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      cur += ch;
    } else if (ch === '(') {
      parenDepth += 1;
      cur += ch;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      cur += ch;
    } else if (/\s/.test(ch) && parenDepth === 0) {
      if (cur) {
        params.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) params.push(cur);
  return params;
}

/**
 * 判断 just recipe 是否存在无默认值的必填位置参数（此类配方无法零参数一键点击运行）。
 *
 * @param {string} rawParams 参数段文本
 * @returns {boolean}
 */
function hasRequiredJustParam(rawParams) {
  const params = splitJustParams(rawParams);
  for (const p of params) {
    // 兼容 `name = "default"` 被空格拆开的情况
    if (p === '=' || p.startsWith('=')) continue;
    // `*args` 为 0+ 可选变参，带 `=` 为有默认值参数
    if (p.startsWith('*') || p.includes('=')) continue;
    return true;
  }
  return false;
}

/**
 * 校验 just recipe 平台属性是否匹配当前系统。
 *
 * @param {Set<string>} attrs 收集到的属性集合
 * @param {string} [platform=process.platform]
 * @returns {boolean}
 */
function matchesJustPlatformAttrs(attrs, platform = process.platform) {
  const platAttrs = ['macos', 'linux', 'windows', 'unix'].filter((a) => attrs.has(a));
  if (platAttrs.length === 0) return true;
  if (platform === 'darwin') return platAttrs.includes('macos') || platAttrs.includes('unix');
  if (platform === 'linux') return platAttrs.includes('linux') || platAttrs.includes('unix');
  if (platform === 'win32') return platAttrs.includes('windows');
  return platAttrs.includes('unix');
}

/**
 * 静态解析 justfile 中的无必填参数公开 recipe。
 *
 * @param {string} content justfile 文本内容
 * @param {string} [platform=process.platform]
 * @returns {Array<{name: string, doc: string, recipes: string[]}>}
 */
export function parseJustfileRecipes(content, platform = process.platform) {
  const lines = String(content || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const results = [];
  const seen = new Set();
  let current = null;
  let pendingDoc = '';
  let pendingAttrs = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];

    // 缩进行属于当前 recipe 体
    if (/^[ \t]+/.test(rawLine)) {
      const body = rawLine.trim().replace(/^[@-]+/, '').trim();
      if (current && body && !body.startsWith('#') && !body.startsWith('#!')) {
        current.recipes.push(body);
      }
      continue;
    }

    const trimmed = rawLine.trim();
    if (!trimmed) {
      current = null;
      pendingDoc = '';
      pendingAttrs = new Set();
      continue;
    }

    if (trimmed.startsWith('#')) {
      const docText = trimmed.replace(/^#+\s*/, '').trim();
      if (docText) pendingDoc = docText;
      current = null;
      continue;
    }

    // 属性标签行：[private], [macos], [confirm("...")], [no-cd] 等
    const attrMatch = /^\[([^\]]+)\]\s*$/.exec(trimmed);
    if (attrMatch) {
      for (const part of attrMatch[1].split(',')) {
        const attrName = part.trim().split(/[\s(:]/)[0].toLowerCase();
        if (attrName) pendingAttrs.add(attrName);
      }
      current = null;
      continue;
    }

    // 跳过赋值（:=）与顶层指令（set / alias / export / import / mod）
    const headWord = trimmed.split(/[\s:(]/)[0].toLowerCase();
    if (JUST_TOP_KEYWORDS.has(headWord) || /^[A-Za-z_][A-Za-z0-9_-]*\s*:=/.test(trimmed)) {
      current = null;
      pendingDoc = '';
      pendingAttrs = new Set();
      continue;
    }

    // 解析 recipe 头部：`@?name [params...]: [deps...]`
    const headerMatch = /^@?([A-Za-z_][A-Za-z0-9_-]*)([^:]*):(?!=)/.exec(trimmed);
    if (!headerMatch) {
      current = null;
      pendingDoc = '';
      pendingAttrs = new Set();
      continue;
    }

    const name = headerMatch[1];
    const paramsRaw = headerMatch[2].replace(/\s*=\s*/g, '=').trim();
    const isPrivate = name.startsWith('_') || pendingAttrs.has('private');
    const platformOk = matchesJustPlatformAttrs(pendingAttrs, platform);

    if (!isPrivate && platformOk && !hasRequiredJustParam(paramsRaw) && !seen.has(name)) {
      seen.add(name);
      current = { name, doc: pendingDoc, recipes: [] };
      results.push(current);
    } else {
      current = null;
    }

    pendingDoc = '';
    pendingAttrs = new Set();
  }

  return results;
}

function compileJustfile(workspaceFolder, fileName, content, usedIds) {
  const recipes = parseJustfileRecipes(content);
  const items = [];
  for (const r of recipes) {
    const id = allocateUniqueId(`just:${r.name}`, usedIds);
    const commandLine = `just ${quoteShellArg(r.name)}`;
    const allCmds = r.recipes.join('\n');
    const primary = pickPrimaryRecipePreview(r.recipes);
    const detail = r.doc || primary;
    const detailKind = r.doc ? 'description' : (primary ? 'command' : null);

    items.push(createDiscoveredItem({
      id,
      label: r.name,
      source: 'justfile',
      sourceFile: fileName,
      type: 'just',
      detail,
      detailKind,
      isBackground: isBackgroundCommand(r.name, allCmds),
      cwd: workspaceFolder,
      workspaceFolder,
      commandLine,
    }));
  }
  return items;
}

// ---------------------------------------------------------------------------
// 4. Taskfile.yml / Taskfile.yaml (go-task)
// ---------------------------------------------------------------------------

/**
 * 去除 YAML 标量首尾成对引号。
 */
function unquoteYamlScalar(raw) {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2)
    || (s.startsWith("'") && s.endsWith("'") && s.length >= 2)) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * 轻量解析 Taskfile.yml 的顶层 `tasks:` 区块（零依赖，避免引入完整 YAML 引擎）。
 *
 * @param {string} content Taskfile 文本内容
 * @returns {Array<{name: string, desc: string, cmds: string[]}>}
 */
export function parseTaskfileTasks(content) {
  const lines = String(content || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let inTasks = false;
  let taskIndent = -1;
  let current = null;
  let inCmds = false;
  let cmdsIndent = -1;
  const tasks = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;

    if (!inTasks) {
      if (indent === 0 && /^tasks\s*:\s*(?:#.*)?$/.test(trimmed)) {
        inTasks = true;
      }
      continue;
    }

    if (indent === 0) {
      // 离开顶层 tasks: 区块
      break;
    }

    if (taskIndent === -1) {
      taskIndent = indent;
    }

    if (indent === taskIndent) {
      inCmds = false;
      cmdsIndent = -1;
      const m = /^(['"]?)([A-Za-z0-9_.:-]+)\1\s*:\s*(.*)$/.exec(trimmed);
      if (!m) {
        current = null;
        continue;
      }
      const name = m[2];
      const rest = m[3].replace(/\s+#.*$/, '').trim();
      if (name.startsWith('_')) {
        current = null;
        continue;
      }
      current = { name, desc: '', cmds: [], internal: false };
      if (rest && !rest.startsWith('|') && !rest.startsWith('>')) {
        if (rest.startsWith('[') && rest.endsWith(']')) {
          const inner = rest.slice(1, -1).split(',').map((s) => unquoteYamlScalar(s)).filter(Boolean);
          current.cmds.push(...inner);
        } else if (!rest.startsWith('{')) {
          current.cmds.push(unquoteYamlScalar(rest));
        }
      }
      tasks.push(current);
      continue;
    }

    if (!current || indent < taskIndent) continue;

    if (inCmds && indent > cmdsIndent) {
      const listMatch = /^-\s+(.*)$/.exec(trimmed);
      if (listMatch) {
        const val = listMatch[1].replace(/\s+#.*$/, '').trim();
        const cmdObjMatch = /^cmd\s*:\s*(.+)$/.exec(val);
        if (cmdObjMatch) {
          current.cmds.push(unquoteYamlScalar(cmdObjMatch[1]));
        } else if (val && !val.startsWith('task:') && !val.startsWith('defer:')) {
          current.cmds.push(unquoteYamlScalar(val));
        }
      } else {
        const nestedCmd = /^cmd\s*:\s*(.+)$/.exec(trimmed);
        if (nestedCmd) {
          current.cmds.push(unquoteYamlScalar(nestedCmd[1].replace(/\s+#.*$/, '')));
        }
      }
      continue;
    }

    inCmds = false;
    const propMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!propMatch) continue;
    const key = propMatch[1];
    const val = propMatch[2].replace(/\s+#.*$/, '').trim();

    if (key === 'internal' && val.toLowerCase() === 'true') {
      current.internal = true;
    } else if ((key === 'desc' || key === 'summary') && val && !val.startsWith('|') && !val.startsWith('>')) {
      if (!current.desc) current.desc = unquoteYamlScalar(val);
    } else if (key === 'cmd' && val) {
      current.cmds.push(unquoteYamlScalar(val));
    } else if (key === 'cmds') {
      if (val.startsWith('[') && val.endsWith(']')) {
        const inner = val.slice(1, -1).split(',').map((s) => unquoteYamlScalar(s)).filter(Boolean);
        current.cmds.push(...inner);
      } else if (val) {
        current.cmds.push(unquoteYamlScalar(val));
      } else {
        inCmds = true;
        cmdsIndent = indent;
      }
    }
  }

  return tasks.filter((t) => !t.internal);
}

function compileTaskfile(workspaceFolder, fileName, content, usedIds) {
  const tasks = parseTaskfileTasks(content);
  const items = [];
  for (const t of tasks) {
    const id = allocateUniqueId(`taskfile:${t.name}`, usedIds);
    const commandLine = `task ${quoteShellArg(t.name)}`;
    const allCmds = t.cmds.join('\n');
    const primary = pickPrimaryRecipePreview(t.cmds);
    const detail = t.desc || primary;
    const detailKind = t.desc ? 'description' : (primary ? 'command' : null);

    items.push(createDiscoveredItem({
      id,
      label: t.name,
      source: 'taskfile',
      sourceFile: fileName,
      type: 'task',
      detail,
      detailKind,
      isBackground: isBackgroundCommand(t.name, allCmds),
      cwd: workspaceFolder,
      workspaceFolder,
      commandLine,
    }));
  }
  return items;
}

// ---------------------------------------------------------------------------
// 5. Python / pyproject.toml
// ---------------------------------------------------------------------------

/**
 * 探测 Python 项目工具链与运行器（按锁文件 / pyproject.toml [tool.*] / 本地虚拟环境 / 系统 python 顺序判定）。
 *
 * @param {string} workspaceFolder 工作区根绝对路径
 * @param {Record<string, any> | null} [tomlObj=null] 已解析的 pyproject.toml
 * @param {string} [platform=process.platform] 目标平台
 * @returns {{
 *   runner: string,
 *   runPrefix: string,
 *   pythonCmd: string,
 *   runTool: (toolName: string) => string,
 *   runModuleOrTool: (toolName: string) => string,
 * }}
 */
export function detectPythonRunner(workspaceFolder, tomlObj = null, platform = process.platform) {
  const tool = tomlObj?.tool && typeof tomlObj.tool === 'object' ? tomlObj.tool : {};
  const hasFile = (name) => existsSync(join(workspaceFolder, name));

  const makePrefixRunner = (runner, runPrefix) => {
    const prefixTokens = runPrefix.split(' ');
    return {
      runner,
      runPrefix,
      pythonCmd: `${runPrefix} python`,
      pythonArgv: [...prefixTokens, 'python'],
      runTool: (name) => `${runPrefix} ${quoteShellArg(name, undefined, platform)}`,
      runModuleOrTool: (name) => `${runPrefix} ${quoteShellArg(name, undefined, platform)}`,
      moduleOrToolArgv: (name) => [...prefixTokens, name],
    };
  };

  if (hasFile('uv.lock') || tool.uv) return makePrefixRunner('uv', 'uv run');
  if (hasFile('poetry.lock') || tool.poetry) return makePrefixRunner('poetry', 'poetry run');
  if (hasFile('pdm.lock') || tool.pdm) return makePrefixRunner('pdm', 'pdm run');
  if (hasFile('pixi.lock') || tool.pixi) return makePrefixRunner('pixi', 'pixi run');
  if (tool.rye) return makePrefixRunner('rye', 'rye run');
  if (tool.hatch) return makePrefixRunner('hatch', 'hatch run');
  if (hasFile('Pipfile.lock') || hasFile('Pipfile')) return makePrefixRunner('pipenv', 'pipenv run');

  // 本地虚拟环境探测（.venv / venv）
  for (const venvDir of ['.venv', 'venv']) {
    const pyRel = platform === 'win32'
      ? join(venvDir, 'Scripts', 'python.exe')
      : join(venvDir, 'bin', 'python');
    if (existsSync(join(workspaceFolder, pyRel))) {
      const pyCmd = platform === 'win32' ? pyRel : `./${pyRel}`;
      const binPrefix = platform === 'win32' ? `${venvDir}\\Scripts\\` : `./${venvDir}/bin/`;
      return {
        runner: 'venv',
        runPrefix: '',
        pythonCmd: pyCmd,
        pythonArgv: [pyCmd],
        runTool: (name) => quoteShellArg(`${binPrefix}${name}`, undefined, platform),
        runModuleOrTool: (name) => `${pyCmd} -m ${quoteShellArg(name, undefined, platform)}`,
        moduleOrToolArgv: (name) => [pyCmd, '-m', name],
      };
    }
  }

  const pyCmd = platform === 'win32' ? 'python' : 'python3';
  return {
    runner: 'python',
    runPrefix: '',
    pythonCmd: pyCmd,
    pythonArgv: [pyCmd],
    runTool: (name) => quoteShellArg(name, undefined, platform),
    runModuleOrTool: (name) => `${pyCmd} -m ${quoteShellArg(name, undefined, platform)}`,
    moduleOrToolArgv: (name) => [pyCmd, '-m', name],
  };
}

/**
 * 从 pyproject.toml 收集所有声明的依赖包名（小写且下划线转连字符）。
 *
 * @param {Record<string, any>} tomlObj 已解析的 pyproject.toml
 * @returns {Set<string>}
 */
function extractPyDepNames(tomlObj) {
  const deps = new Set();
  const addReqString = (raw) => {
    if (typeof raw !== 'string') return;
    const m = /^\s*([A-Za-z0-9_.-]+)/.exec(raw);
    if (m) deps.add(m[1].toLowerCase().replace(/_/g, '-'));
  };
  const addReqArray = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (typeof item === 'string') addReqString(item);
    }
  };

  addReqArray(tomlObj?.project?.dependencies);
  if (tomlObj?.project?.['optional-dependencies'] && typeof tomlObj.project['optional-dependencies'] === 'object') {
    for (const arr of Object.values(tomlObj.project['optional-dependencies'])) {
      addReqArray(arr);
    }
  }
  if (tomlObj?.['dependency-groups'] && typeof tomlObj['dependency-groups'] === 'object') {
    for (const arr of Object.values(tomlObj['dependency-groups'])) {
      addReqArray(arr);
    }
  }

  const addPoetryDeps = (tbl) => {
    if (!tbl || typeof tbl !== 'object') return;
    for (const key of Object.keys(tbl)) {
      deps.add(key.toLowerCase().replace(/_/g, '-'));
    }
  };
  addPoetryDeps(tomlObj?.tool?.poetry?.dependencies);
  addPoetryDeps(tomlObj?.tool?.poetry?.['dev-dependencies']);
  if (tomlObj?.tool?.poetry?.group && typeof tomlObj.tool.poetry.group === 'object') {
    for (const grp of Object.values(tomlObj.tool.poetry.group)) {
      addPoetryDeps(grp?.dependencies);
    }
  }
  return deps;
}

/**
 * 提取 pyproject 各类任务表（poe / pdm / hatch / taskipy / rye / pixi）单条定义的描述与底层命令文本。
 *
 * @param {unknown} def 任务定义值
 * @returns {{cmdText: string, help: string}}
 */
function extractPyTaskMeta(def) {
  if (typeof def === 'string') {
    return { cmdText: def.trim(), help: '' };
  }
  if (Array.isArray(def)) {
    const parts = def.map((v) => (typeof v === 'string' ? v.trim() : typeof v?.cmd === 'string' ? v.cmd.trim() : '')).filter(Boolean);
    return { cmdText: parts.join(' && '), help: '' };
  }
  if (def && typeof def === 'object') {
    const help = typeof def.help === 'string'
      ? def.help.trim()
      : typeof def.description === 'string'
        ? def.description.trim()
        : '';
    const rawCmd = def.cmd ?? def.shell ?? def.script ?? def.call ?? def.ref ?? def.composite ?? def.sequence ?? def.chain;
    if (typeof rawCmd === 'string') return { cmdText: rawCmd.trim(), help };
    if (Array.isArray(rawCmd)) {
      const parts = rawCmd.map((v) => {
        if (typeof v === 'string') return v.trim();
        if (v && typeof v === 'object') return String(v.cmd || v.shell || v.ref || '').trim();
        return '';
      }).filter(Boolean);
      return { cmdText: parts.join(' && '), help };
    }
    return { cmdText: '', help };
  }
  return { cmdText: '', help: '' };
}

/**
 * 编译 pyproject.toml 中的显式任务、控制台入口及确定性框架/质量检查命令。
 */
function compilePyproject(workspaceFolder, tomlObj, rootIndex, usedIds) {
  const py = detectPythonRunner(workspaceFolder, tomlObj);
  const items = [];
  const emittedNames = new Set();

  const pushPyTask = ({ name, commandLine, detail = '', detailKind = null, isBackground, type = py.runner }) => {
    const norm = String(name || '').trim();
    if (!norm || norm.startsWith('_')) return;
    emittedNames.add(norm.toLowerCase());
    const id = allocateUniqueId(`pyproject:${norm}`, usedIds);
    items.push(createDiscoveredItem({
      id,
      label: norm,
      source: 'pyproject',
      sourceFile: 'pyproject.toml',
      type,
      detail,
      detailKind: detail ? detailKind : null,
      isBackground,
      cwd: workspaceFolder,
      workspaceFolder,
      commandLine,
    }));
  };

  const tool = tomlObj?.tool && typeof tomlObj.tool === 'object' ? tomlObj.tool : {};

  // 1. Poe the Poet: [tool.poe.tasks]
  if (tool.poe?.tasks && typeof tool.poe.tasks === 'object' && !Array.isArray(tool.poe.tasks)) {
    for (const [name, def] of Object.entries(tool.poe.tasks)) {
      if (name.startsWith('_')) continue;
      const { cmdText, help } = extractPyTaskMeta(def);
      pushPyTask({
        name,
        commandLine: `${py.runTool('poe')} ${quoteShellArg(name)}`,
        detail: help || cmdText,
        detailKind: help ? 'description' : (cmdText ? 'command' : null),
        isBackground: isBackgroundCommand(name, cmdText),
      });
    }
  }

  // 2. PDM: [tool.pdm.scripts]
  if (tool.pdm?.scripts && typeof tool.pdm.scripts === 'object' && !Array.isArray(tool.pdm.scripts)) {
    const pdmNames = new Set(Object.keys(tool.pdm.scripts));
    for (const [name, def] of Object.entries(tool.pdm.scripts)) {
      if (name.startsWith('_')) continue;
      if (name.startsWith('pre_') && pdmNames.has(name.slice(4))) continue;
      if (name.startsWith('post_') && pdmNames.has(name.slice(5))) continue;
      const { cmdText, help } = extractPyTaskMeta(def);
      pushPyTask({
        name,
        commandLine: `pdm run ${quoteShellArg(name)}`,
        detail: help || cmdText,
        detailKind: help ? 'description' : (cmdText ? 'command' : null),
        isBackground: isBackgroundCommand(name, cmdText),
        type: 'pdm',
      });
    }
  }

  // 3. Hatch: [tool.hatch.envs.<env>.scripts]
  if (tool.hatch?.envs && typeof tool.hatch.envs === 'object' && !Array.isArray(tool.hatch.envs)) {
    for (const [envName, envCfg] of Object.entries(tool.hatch.envs)) {
      const scripts = envCfg?.scripts;
      if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) continue;
      for (const [scriptName, def] of Object.entries(scripts)) {
        if (scriptName.startsWith('_')) continue;
        const { cmdText, help } = extractPyTaskMeta(def);
        const taskArg = envName === 'default' ? scriptName : `${envName}:${scriptName}`;
        pushPyTask({
          name: taskArg,
          commandLine: `hatch run ${quoteShellArg(taskArg)}`,
          detail: help || cmdText,
          detailKind: help ? 'description' : (cmdText ? 'command' : null),
          isBackground: isBackgroundCommand(scriptName, cmdText),
          type: 'hatch',
        });
      }
    }
  }

  // 4. Taskipy: [tool.taskipy.tasks]
  if (tool.taskipy?.tasks && typeof tool.taskipy.tasks === 'object' && !Array.isArray(tool.taskipy.tasks)) {
    for (const [name, def] of Object.entries(tool.taskipy.tasks)) {
      if (name.startsWith('_')) continue;
      const { cmdText, help } = extractPyTaskMeta(def);
      pushPyTask({
        name,
        commandLine: `${py.runTool('task')} ${quoteShellArg(name)}`,
        detail: help || cmdText,
        detailKind: help ? 'description' : (cmdText ? 'command' : null),
        isBackground: isBackgroundCommand(name, cmdText),
      });
    }
  }

  // 5. Rye: [tool.rye.scripts]
  if (tool.rye?.scripts && typeof tool.rye.scripts === 'object' && !Array.isArray(tool.rye.scripts)) {
    for (const [name, def] of Object.entries(tool.rye.scripts)) {
      if (name.startsWith('_')) continue;
      const { cmdText, help } = extractPyTaskMeta(def);
      pushPyTask({
        name,
        commandLine: `rye run ${quoteShellArg(name)}`,
        detail: help || cmdText,
        detailKind: help ? 'description' : (cmdText ? 'command' : null),
        isBackground: isBackgroundCommand(name, cmdText),
        type: 'rye',
      });
    }
  }

  // 6. Pixi: [tool.pixi.tasks]
  if (tool.pixi?.tasks && typeof tool.pixi.tasks === 'object' && !Array.isArray(tool.pixi.tasks)) {
    for (const [name, def] of Object.entries(tool.pixi.tasks)) {
      if (name.startsWith('_')) continue;
      const { cmdText, help } = extractPyTaskMeta(def);
      pushPyTask({
        name,
        commandLine: `pixi run ${quoteShellArg(name)}`,
        detail: help || cmdText,
        detailKind: help ? 'description' : (cmdText ? 'command' : null),
        isBackground: isBackgroundCommand(name, cmdText),
        type: 'pixi',
      });
    }
  }

  // 7. 控制台入口脚本：[project.scripts] 与 [tool.poetry.scripts]
  const scriptTables = [tomlObj?.project?.scripts, tool.poetry?.scripts];
  for (const tbl of scriptTables) {
    if (!tbl || typeof tbl !== 'object' || Array.isArray(tbl)) continue;
    for (const [name, target] of Object.entries(tbl)) {
      if (emittedNames.has(name.toLowerCase())) continue;
      const entryPoint = typeof target === 'string'
        ? target.trim()
        : typeof target?.callable === 'string'
          ? target.callable.trim()
          : '';
      pushPyTask({
        name,
        commandLine: py.runTool(name),
        detail: entryPoint,
        detailKind: entryPoint ? 'command' : null,
        isBackground: isBackgroundCommand(name, entryPoint),
      });
    }
  }

  // 8. 确定性框架与质量工具命令（仅在未与显式任务重名时补充）
  const deps = extractPyDepNames(tomlObj);
  if (rootIndex.exact.has('manage.py') && !emittedNames.has('runserver')) {
    pushPyTask({
      name: 'runserver',
      commandLine: `${py.pythonCmd} manage.py runserver`,
      isBackground: true,
    });
  }
  if ((tool.pytest || deps.has('pytest')) && !emittedNames.has('pytest') && !emittedNames.has('test')) {
    pushPyTask({
      name: 'pytest',
      commandLine: py.runModuleOrTool('pytest'),
      isBackground: false,
    });
  }
  if ((tool.ruff || deps.has('ruff')) && !emittedNames.has('ruff') && !emittedNames.has('lint')) {
    pushPyTask({
      name: 'ruff',
      commandLine: `${py.runModuleOrTool('ruff')} check .`,
      isBackground: false,
    });
  }
  if ((tool.mypy || deps.has('mypy')) && !emittedNames.has('mypy') && !emittedNames.has('typecheck')) {
    pushPyTask({
      name: 'mypy',
      commandLine: `${py.runModuleOrTool('mypy')} .`,
      isBackground: false,
    });
  }

  // 兜底：极简 pyproject.toml 未声明任务或工具时，若根目录存在 main.py / app.py 则提供直接运行入口
  if (items.length === 0) {
    const entryPy = rootIndex.exact.has('main.py') ? 'main.py' : rootIndex.exact.has('app.py') ? 'app.py' : null;
    if (entryPy) {
      pushPyTask({
        name: 'run',
        commandLine: `${py.pythonCmd} ${entryPy}`,
        isBackground: false,
      });
    }
  }

  return items;
}

// ---------------------------------------------------------------------------
// 6. Rust / Cargo.toml
// ---------------------------------------------------------------------------

const CARGO_SERVER_DEPS = new Set([
  'axum', 'actix-web', 'rocket', 'warp', 'tonic', 'poem', 'salvo',
  'ntex', 'hyper', 'tower-http', 'trillium', 'tide', 'rouille',
  'axum-server', 'leptos', 'dioxus-web', 'tauri',
]);

/**
 * 判断 Cargo crate 依赖表是否包含常见 Web / RPC 服务端框架。
 */
function hasCargoServerDep(cargoToml, workspaceToml = null) {
  const tables = [
    cargoToml?.dependencies,
    workspaceToml?.workspace?.dependencies,
  ];
  for (const tbl of tables) {
    if (!tbl || typeof tbl !== 'object') continue;
    for (const depName of Object.keys(tbl)) {
      if (CARGO_SERVER_DEPS.has(depName.toLowerCase())) return true;
    }
  }
  return false;
}

function normalizeCargoRelPath(rawPath) {
  return String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+/g, '/');
}

/**
 * 收集单个 Rust crate 目录下的所有可执行 binary 名称（显式 [[bin]] + 自动发现 src/main.rs 与 src/bin/*）。
 * 对齐 Cargo 目标推导规则：同时按二进制名与规范化源路径去重，避免显式 [[bin]] 重命名 src/main.rs 后重复生成不存在的默认包名目标。
 *
 * @param {string} crateDir crate 目录绝对路径
 * @param {Record<string, any>} cargoToml 已解析的 Cargo.toml
 * @returns {string[]}
 */
function discoverCargoBins(crateDir, cargoToml) {
  const pkg = cargoToml?.package;
  const bins = [];
  const seenNames = new Set();
  const claimedPaths = new Set();
  const addBin = (name) => {
    const clean = String(name || '').trim();
    if (!clean || seenNames.has(clean)) return;
    seenNames.add(clean);
    bins.push(clean);
  };

  if (Array.isArray(cargoToml?.bin)) {
    for (const entry of cargoToml.bin) {
      if (!entry || typeof entry !== 'object') continue;
      const binName = typeof entry.name === 'string' ? entry.name.trim() : '';
      if (binName) addBin(binName);
      if (typeof entry.path === 'string' && entry.path.trim()) {
        claimedPaths.add(normalizeCargoRelPath(entry.path));
      } else if (binName) {
        if (binName === pkg?.name && existsSync(join(crateDir, 'src', 'main.rs'))) {
          claimedPaths.add('src/main.rs');
        }
        claimedPaths.add(`src/bin/${binName}.rs`);
        claimedPaths.add(`src/bin/${binName}/main.rs`);
      }
    }
  }

  if (pkg && pkg.autobins !== false) {
    if (!claimedPaths.has('src/main.rs') && existsSync(join(crateDir, 'src', 'main.rs')) && typeof pkg.name === 'string') {
      addBin(pkg.name);
    }
    const srcBinDir = join(crateDir, 'src', 'bin');
    if (existsSync(srcBinDir)) {
      try {
        const entries = readdirSync(srcBinDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of entries.slice(0, MAX_SUBDIR_SCAN)) {
          if (ent.isFile() && ent.name.endsWith('.rs')) {
            if (!claimedPaths.has(`src/bin/${ent.name}`)) {
              addBin(ent.name.slice(0, -3));
            }
          } else if (ent.isDirectory() && existsSync(join(srcBinDir, ent.name, 'main.rs'))) {
            if (!claimedPaths.has(`src/bin/${ent.name}/main.rs`)) {
              addBin(ent.name);
            }
          }
        }
      } catch {}
    }
  }
  return bins;
}

/**
 * 展开 Cargo workspace 的 members 列表（仅支持直接子路径与单层通配符如 `crates/*`，严格限制在工作区内）。
 *
 * @param {string} workspaceFolder 工作区根路径
 * @param {string[]} members workspace.members
 * @param {string[]} excludes workspace.exclude
 * @returns {string[]} 成员目录绝对路径列表
 */
function expandCargoWorkspaceMembers(workspaceFolder, members, excludes) {
  const root = resolve(workspaceFolder);
  const excludeSet = new Set(
    (Array.isArray(excludes) ? excludes : [])
      .filter((e) => typeof e === 'string')
      .map((e) => resolve(root, e))
  );

  const dirs = [];
  const seen = new Set();
  const tryPush = (candidate) => {
    if (dirs.length >= MAX_CARGO_WORKSPACE_MEMBERS) return;
    const abs = resolve(candidate);
    const rel = relative(root, abs);
    if (rel.startsWith('..') || isAbsolute(rel)) return;
    if (excludeSet.has(abs) || seen.has(abs)) return;
    if (!existsSync(join(abs, 'Cargo.toml'))) return;
    seen.add(abs);
    dirs.push(abs);
  };

  for (const rawPattern of Array.isArray(members) ? members : []) {
    if (typeof rawPattern !== 'string' || !rawPattern.trim()) continue;
    const pat = rawPattern.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (pat.endsWith('/*') && !pat.slice(0, -2).includes('*')) {
      const parentDir = resolve(root, pat.slice(0, -2));
      const relParent = relative(root, parentDir);
      if (relParent.startsWith('..') || isAbsolute(relParent)) continue;
      try {
        const subEntries = readdirSync(parentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of subEntries) {
          if (ent.isDirectory()) tryPush(join(parentDir, ent.name));
        }
      } catch {}
    } else if (!pat.includes('*') && !pat.includes('?')) {
      tryPush(resolve(root, pat));
    }
  }
  return dirs;
}

/**
 * 编译 Cargo.toml（支持单 crate、多 [[bin]] 与 Cargo Workspace）为可运行任务。
 */
function compileCargoToml(workspaceFolder, cargoToml, usedIds) {
  const hasPackage = Boolean(cargoToml?.package && typeof cargoToml.package === 'object');
  const hasWorkspace = Boolean(cargoToml?.workspace && typeof cargoToml.workspace === 'object');
  if (!hasPackage && !hasWorkspace) return [];

  const items = [];
  const root = resolve(workspaceFolder);

  const pushCargo = (label, args, isBackground = false) => {
    const id = allocateUniqueId(`cargo:${label}`, usedIds);
    const commandLine = ['cargo', ...args].join(' ');
    items.push(createDiscoveredItem({
      id,
      label,
      source: 'cargo',
      sourceFile: 'Cargo.toml',
      type: 'cargo',
      isBackground,
      cwd: workspaceFolder,
      workspaceFolder,
      commandLine,
    }));
  };

  if (hasPackage) {
    const bins = discoverCargoBins(workspaceFolder, cargoToml);
    const isServer = hasCargoServerDep(cargoToml, cargoToml);
    const defaultRun = typeof cargoToml.package['default-run'] === 'string'
      ? cargoToml.package['default-run'].trim()
      : '';

    if (bins.length === 1) {
      pushCargo('run', ['run'], isServer || isBackgroundCommand(bins[0], ''));
    } else if (bins.length > 1) {
      if (defaultRun) {
        pushCargo('run', ['run'], isServer || isBackgroundCommand(defaultRun, ''));
      }
      for (const binName of bins) {
        if (defaultRun && binName === defaultRun) continue;
        pushCargo(
          `run: ${binName}`,
          ['run', '--bin', quoteShellArg(binName)],
          isServer || isBackgroundCommand(binName, '')
        );
      }
    }
  }

  if (hasWorkspace) {
    const memberDirs = expandCargoWorkspaceMembers(
      workspaceFolder,
      cargoToml.workspace.members,
      cargoToml.workspace.exclude
    );
    for (const memberDir of memberDirs) {
      if (memberDir === root) continue;
      const memberRaw = readTextBounded(join(memberDir, 'Cargo.toml'));
      if (!memberRaw) continue;
      let memberToml;
      try {
        memberToml = parseToml(memberRaw);
      } catch {
        continue;
      }
      const pkgName = typeof memberToml?.package?.name === 'string' ? memberToml.package.name.trim() : '';
      if (!pkgName) continue;
      const bins = discoverCargoBins(memberDir, memberToml);
      if (bins.length === 0) continue;
      const isServer = hasCargoServerDep(memberToml, cargoToml);
      if (bins.length === 1) {
        pushCargo(
          `run: ${pkgName}`,
          ['run', '-p', quoteShellArg(pkgName)],
          isServer || isBackgroundCommand(pkgName, '')
        );
      } else {
        for (const binName of bins) {
          pushCargo(
            `run: ${binName}`,
            ['run', '-p', quoteShellArg(pkgName), '--bin', quoteShellArg(binName)],
            isServer || isBackgroundCommand(binName, '')
          );
        }
      }
    }
  }

  pushCargo('test', ['test'], false);
  pushCargo('build', ['build'], false);
  pushCargo('check', ['check'], false);

  return items;
}

// ---------------------------------------------------------------------------
// 7. Go / go.mod
// ---------------------------------------------------------------------------

const GO_SERVER_MODULE_RE = /(?:github\.com\/(?:gin-gonic\/gin|labstack\/echo|gofiber\/fiber|go-chi\/chi|gorilla\/mux|cloudwego\/hertz|go-kratos\/kratos|beego\/beego|valyala\/fasthttp|zeromicro\/go-zero)|google\.golang\.org\/grpc)\b/i;
const GO_SERVICE_CMD_NAME_RE = /(?:^|[-_])(?:api|server|srv|web|http|grpc|gateway|gw|proxy|worker|daemon|bot|agent|service|svc|backend|app)(?:$|[-_])/i;

function dirHasNonTestGoFile(dirPath) {
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    return entries.some((e) => e.isFile() && e.name.endsWith('.go') && !e.name.endsWith('_test.go'));
  } catch {
    return false;
  }
}

function compileGoMod(workspaceFolder, content, rootIndex, usedIds) {
  if (!/^\s*module\s+\S+/m.test(content)) return [];

  const isServerMod = GO_SERVER_MODULE_RE.test(content);
  const items = [];

  const pushGo = (label, commandLine, isBackground = false) => {
    const id = allocateUniqueId(`go:${label}`, usedIds);
    items.push(createDiscoveredItem({
      id,
      label,
      source: 'go',
      sourceFile: 'go.mod',
      type: 'go',
      isBackground,
      cwd: workspaceFolder,
      workspaceFolder,
      commandLine,
    }));
  };

  // 扫描标准 Go 布局 cmd/<name>/
  if (rootIndex.dirs.has('cmd')) {
    const cmdDir = join(workspaceFolder, 'cmd');
    try {
      const subDirs = readdirSync(cmdDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, MAX_SUBDIR_SCAN);
      for (const sub of subDirs) {
        if (!dirHasNonTestGoFile(join(cmdDir, sub.name))) continue;
        const target = quoteShellArg(`./cmd/${sub.name}`);
        const isSvc = isServerMod || GO_SERVICE_CMD_NAME_RE.test(sub.name) || isBackgroundCommand(sub.name, '');
        pushGo(`run: ${sub.name}`, `go run ${target}`, isSvc);
      }
    } catch {}
  }

  if (rootIndex.exact.has('main.go')) {
    pushGo('run', 'go run .', isServerMod);
  }

  pushGo('test', 'go test ./...', false);
  pushGo('build', 'go build ./...', false);
  return items;
}

// ---------------------------------------------------------------------------
// 8. Maven (pom.xml) & Gradle (build.gradle / build.gradle.kts)
// ---------------------------------------------------------------------------

/**
 * 解析项目目录中的 Maven 可执行命令（优先使用 ./mvnw 或 Windows mvnw.cmd）。
 *
 * @param {string} dir 目录路径
 * @param {string} [platform=process.platform]
 * @returns {string}
 */
export function detectMavenCommand(dir, platform = process.platform) {
  if (platform === 'win32') {
    if (existsSync(join(dir, 'mvnw.cmd'))) return 'mvnw.cmd';
    return 'mvn';
  }
  if (existsSync(join(dir, 'mvnw'))) return './mvnw';
  return 'mvn';
}

/**
 * 解析项目目录中的 Gradle 可执行命令（优先使用 ./gradlew 或 Windows gradlew.bat）。
 *
 * @param {string} dir 目录路径
 * @param {string} [platform=process.platform]
 * @returns {string}
 */
export function detectGradleCommand(dir, platform = process.platform) {
  if (platform === 'win32') {
    if (existsSync(join(dir, 'gradlew.bat'))) return 'gradlew.bat';
    return 'gradle';
  }
  if (existsSync(join(dir, 'gradlew'))) return './gradlew';
  return 'gradle';
}

function compileMavenPom(workspaceFolder, content, usedIds) {
  if (!/<project\b/i.test(content)) return [];
  const mvn = detectMavenCommand(workspaceFolder);
  const items = [];

  const pushMvn = (label, goals, isBackground = false) => {
    const id = allocateUniqueId(`maven:${label}`, usedIds);
    items.push(createDiscoveredItem({
      id,
      label,
      source: 'maven',
      sourceFile: 'pom.xml',
      type: 'maven',
      isBackground,
      cwd: workspaceFolder,
      workspaceFolder,
      commandLine: `${mvn} ${goals}`,
    }));
  };

  if (/spring-boot-starter|spring-boot-maven-plugin/i.test(content)) {
    pushMvn('spring-boot:run', 'spring-boot:run', true);
  }
  if (/quarkus-maven-plugin/i.test(content)) {
    pushMvn('quarkus:dev', 'quarkus:dev', true);
  }
  pushMvn('test', 'test', false);
  pushMvn('package', 'package', false);
  return items;
}

function compileGradleBuild(workspaceFolder, fileName, content, usedIds) {
  const gradle = detectGradleCommand(workspaceFolder);
  const items = [];

  const pushGradle = (label, taskArg, isBackground = false) => {
    const id = allocateUniqueId(`gradle:${label}`, usedIds);
    items.push(createDiscoveredItem({
      id,
      label,
      source: 'gradle',
      sourceFile: fileName,
      type: 'gradle',
      isBackground,
      cwd: workspaceFolder,
      workspaceFolder,
      commandLine: `${gradle} ${taskArg}`,
    }));
  };

  const hasSpringBoot = /org\.springframework\.boot|spring-boot-gradle-plugin/i.test(content);
  const hasQuarkus = /io\.quarkus/i.test(content);
  const hasAppPlugin = /\b(?:id\s*\(?\s*['"]application['"]|apply\s+plugin\s*:\s*['"]application['"]|application\s*\{)/.test(content);

  if (hasSpringBoot) {
    pushGradle('bootRun', 'bootRun', true);
  } else if (hasQuarkus) {
    pushGradle('quarkusDev', 'quarkusDev', true);
  } else if (hasAppPlugin) {
    pushGradle('run', 'run', false);
  }

  pushGradle('test', 'test', false);
  pushGradle('build', 'build', false);
  return items;
}

// ---------------------------------------------------------------------------
// 9. Deno (deno.json / deno.jsonc)
// ---------------------------------------------------------------------------

function compileDenoTasks(workspaceFolder, fileName, parsed, usedIds) {
  const rawTasks = parsed?.tasks;
  if (!rawTasks || typeof rawTasks !== 'object' || Array.isArray(rawTasks)) return [];

  const items = [];
  for (const [rawName, def] of Object.entries(rawTasks)) {
    const name = String(rawName).trim();
    if (!name || name.startsWith('//')) continue;
    let cmd = '';
    let desc = '';
    if (typeof def === 'string') {
      cmd = def.trim();
    } else if (def && typeof def === 'object') {
      if (typeof def.command === 'string') cmd = def.command.trim();
      if (typeof def.description === 'string') desc = def.description.trim();
    }
    if (!cmd && !desc) continue;

    const id = allocateUniqueId(`deno:${name}`, usedIds);
    items.push(createDiscoveredItem({
      id,
      label: name,
      source: 'deno',
      sourceFile: fileName,
      type: 'deno',
      detail: desc || cmd,
      detailKind: desc ? 'description' : 'command',
      isBackground: isBackgroundCommand(name, cmd),
      cwd: workspaceFolder,
      workspaceFolder,
      commandLine: `deno task ${quoteShellArg(name)}`,
    }));
  }
  return items;
}

// ---------------------------------------------------------------------------
// 10. PHP / composer.json
// ---------------------------------------------------------------------------

const COMPOSER_LIFECYCLE_SCRIPTS = new Set([
  'pre-install-cmd', 'post-install-cmd',
  'pre-update-cmd', 'post-update-cmd',
  'pre-status-cmd', 'post-status-cmd',
  'pre-archive-cmd', 'post-archive-cmd',
  'pre-autoload-dump', 'post-autoload-dump',
  'post-root-package-install', 'post-create-project-cmd',
  'pre-operations-exec', 'pre-command-run',
  'pre-package-install', 'post-package-install',
  'pre-package-update', 'post-package-update',
  'pre-package-uninstall', 'post-package-uninstall',
  'pre-file-download', 'post-file-download',
  'pre-pool-create',
]);

function compileComposerScripts(workspaceFolder, parsed, usedIds) {
  const rawScripts = parsed?.scripts;
  if (!rawScripts || typeof rawScripts !== 'object' || Array.isArray(rawScripts)) return [];

  const items = [];
  for (const [rawName, def] of Object.entries(rawScripts)) {
    const name = String(rawName).trim();
    if (!name || COMPOSER_LIFECYCLE_SCRIPTS.has(name)) continue;
    const cmdText = typeof def === 'string'
      ? def.trim()
      : Array.isArray(def)
        ? def.filter((s) => typeof s === 'string').map((s) => s.trim()).filter(Boolean).join(' && ')
        : '';
    if (!cmdText) continue;

    const id = allocateUniqueId(`composer:${name}`, usedIds);
    items.push(createDiscoveredItem({
      id,
      label: name,
      source: 'composer',
      sourceFile: 'composer.json',
      type: 'composer',
      detail: cmdText,
      detailKind: 'command',
      isBackground: isBackgroundCommand(name, cmdText),
      cwd: workspaceFolder,
      workspaceFolder,
      commandLine: `composer run-script ${quoteShellArg(name)}`,
    }));
  }
  return items;
}

// ---------------------------------------------------------------------------
// 11. Flutter / Dart (pubspec.yaml)
// ---------------------------------------------------------------------------

function compilePubspec(workspaceFolder, content, rootIndex, usedIds) {
  if (!/^\s*name\s*:/m.test(content)) return [];
  const isFlutter = /^\s*flutter\s*:/m.test(content) && /sdk\s*:\s*flutter/m.test(content);
  const items = [];

  const pushPub = (label, commandLine, isBackground = false) => {
    const id = allocateUniqueId(`pubspec:${label}`, usedIds);
    items.push(createDiscoveredItem({
      id,
      label,
      source: 'pubspec',
      sourceFile: 'pubspec.yaml',
      type: isFlutter ? 'flutter' : 'dart',
      isBackground,
      cwd: workspaceFolder,
      workspaceFolder,
      commandLine,
    }));
  };

  if (isFlutter) {
    pushPub('run', 'flutter run', true);
    pushPub('test', 'flutter test', false);
    pushPub('analyze', 'flutter analyze', false);
    return items;
  }

  if (rootIndex.dirs.has('bin')) {
    try {
      const dartBins = readdirSync(join(workspaceFolder, 'bin'), { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.dart'))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, MAX_SUBDIR_SCAN);
      if (dartBins.length === 1) {
        pushPub('run', `dart run ${quoteShellArg(`bin/${dartBins[0].name}`)}`, false);
      } else if (dartBins.length > 1) {
        for (const f of dartBins) {
          const stem = f.name.slice(0, -5);
          pushPub(`run: ${stem}`, `dart run ${quoteShellArg(`bin/${f.name}`)}`, false);
        }
      }
    } catch {}
  }

  pushPub('test', 'dart test', false);
  pushPub('analyze', 'dart analyze', false);
  return items;
}

// ---------------------------------------------------------------------------
// 12. Docker Compose (compose.yaml / docker-compose.yml 等)
// ---------------------------------------------------------------------------

function compileDockerCompose(workspaceFolder, fileName, content, usedIds) {
  if (!/^services\s*:/m.test(content)) return [];
  const items = [];
  items.push(createDiscoveredItem({
    id: allocateUniqueId('compose:up', usedIds),
    label: 'compose: up',
    source: 'compose',
    sourceFile: fileName,
    type: 'docker',
    isBackground: true,
    cwd: workspaceFolder,
    workspaceFolder,
    commandLine: 'docker compose up',
  }));
  items.push(createDiscoveredItem({
    id: allocateUniqueId('compose:down', usedIds),
    label: 'compose: down',
    source: 'compose',
    sourceFile: fileName,
    type: 'docker',
    isBackground: false,
    cwd: workspaceFolder,
    workspaceFolder,
    commandLine: 'docker compose down',
  }));
  return items;
}

// ---------------------------------------------------------------------------
// 多来源重名标签消歧 & 统一自动发现入口
// ---------------------------------------------------------------------------

const SOURCE_SHORT_TAG = {
  package: 'npm',
  makefile: 'make',
  justfile: 'just',
  taskfile: 'task',
  pyproject: 'py',
  cargo: 'cargo',
  go: 'go',
  maven: 'mvn',
  gradle: 'gradle',
  deno: 'deno',
  composer: 'composer',
  pubspec: 'dart',
  compose: 'compose',
  idea: 'idea',
};

/**
 * 当同一工作区存在多个来源且产生同名标签（大小写无关）时，仅对冲突项补齐短来源前缀（如 `pnpm: build` 与 `make: build`），
 * 保持单来源与非冲突标签简洁可读，同时便于按名称唯一解析。
 *
 * @param {object[]} items 已编译的任务列表
 */
export function disambiguateItemLabels(items) {
  const byLowerLabel = new Map();
  for (const item of items) {
    if (!item || item.source === 'tasks' || item.source === 'launch') continue;
    const key = String(item.label || '').trim().toLowerCase();
    if (!key) continue;
    let bucket = byLowerLabel.get(key);
    if (!bucket) {
      bucket = [];
      byLowerLabel.set(key, bucket);
    }
    bucket.push(item);
  }

  for (const bucket of byLowerLabel.values()) {
    if (bucket.length < 2) continue;
    const sources = new Set(bucket.map((i) => i.source));
    if (sources.size < 2) continue;
    for (const item of bucket) {
      const tag = item.source === 'package' || item.source === 'pubspec'
        ? (item.type || SOURCE_SHORT_TAG[item.source] || item.source)
        : (SOURCE_SHORT_TAG[item.source] || item.type || item.source);
      const lowerLabel = item.label.toLowerCase();
      if (lowerLabel.startsWith(`${tag.toLowerCase()}:`) || lowerLabel.startsWith(`${tag.toLowerCase()} `)) {
        continue;
      }
      item.label = `${tag}: ${item.label}`;
    }
  }
}

/**
 * 自动发现工作区根目录中全部主流项目清单的启动与常用命令。
 *
 * @param {string} workspaceFolder 工作区根绝对路径
 * @param {Set<string>} usedIds 已使用 ID 集合（就地更新）
 * @returns {{
 *   items: object[],
 *   discoveredFiles: Array<{source: string, file: string, path: string}>,
 *   packageJsonPath: string | null,
 *   warnings: Array<{file: string, message: string}>
 * }}
 */
export function discoverProjectTasks(workspaceFolder, usedIds) {
  const root = resolve(workspaceFolder);
  const rootIndex = scanRootEntries(root);
  const items = [];
  const discoveredFiles = [];
  const warnings = [];
  let packageJsonPath = null;

  const recordFile = (source, file, path) => {
    discoveredFiles.push({ source, file, path });
  };

  // 1. package.json
  const pkgFile = pickRootFile(rootIndex, ['package.json']);
  if (pkgFile) {
    const pkgPath = join(root, pkgFile);
    const raw = readTextBounded(pkgPath);
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const pkgItems = compilePackageScripts(root, parsed, usedIds);
          if (pkgItems.length > 0) {
            items.push(...pkgItems);
            packageJsonPath = pkgPath;
            recordFile('package', pkgFile, pkgPath);
          }
        }
      } catch (err) {
        packageJsonPath = pkgPath;
        recordFile('package', pkgFile, pkgPath);
        warnings.push({
          file: pkgFile,
          message: `解析失败: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // 2. Makefile / makefile / GNUmakefile
  const makeFile = pickRootFile(rootIndex, ['GNUmakefile', 'makefile', 'Makefile']);
  if (makeFile) {
    const makePath = join(root, makeFile);
    const raw = readTextBounded(makePath);
    if (raw !== null) {
      const makeItems = compileMakefile(root, makeFile, raw, usedIds);
      if (makeItems.length > 0) {
        items.push(...makeItems);
        recordFile('makefile', makeFile, makePath);
      }
    }
  }

  // 3. justfile / Justfile / .justfile
  const justFile = pickRootFile(rootIndex, ['justfile', 'Justfile', '.justfile']);
  if (justFile) {
    const justPath = join(root, justFile);
    const raw = readTextBounded(justPath);
    if (raw !== null) {
      const justItems = compileJustfile(root, justFile, raw, usedIds);
      if (justItems.length > 0) {
        items.push(...justItems);
        recordFile('justfile', justFile, justPath);
      }
    }
  }

  // 4. Taskfile.yml / Taskfile.yaml
  const taskFile = pickRootFile(rootIndex, ['Taskfile.yml', 'Taskfile.yaml', 'taskfile.yml', 'taskfile.yaml']);
  if (taskFile) {
    const taskPath = join(root, taskFile);
    const raw = readTextBounded(taskPath);
    if (raw !== null) {
      const tfItems = compileTaskfile(root, taskFile, raw, usedIds);
      if (tfItems.length > 0) {
        items.push(...tfItems);
        recordFile('taskfile', taskFile, taskPath);
      }
    }
  }

  // 5. pyproject.toml
  const pyFile = pickRootFile(rootIndex, ['pyproject.toml']);
  if (pyFile) {
    const pyPath = join(root, pyFile);
    const raw = readTextBounded(pyPath);
    if (raw !== null) {
      try {
        const parsed = parseToml(raw);
        const pyItems = compilePyproject(root, parsed, rootIndex, usedIds);
        if (pyItems.length > 0) {
          items.push(...pyItems);
          recordFile('pyproject', pyFile, pyPath);
        }
      } catch (err) {
        recordFile('pyproject', pyFile, pyPath);
        warnings.push({
          file: pyFile,
          message: `解析失败: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // 6. Cargo.toml
  const cargoFile = pickRootFile(rootIndex, ['Cargo.toml']);
  if (cargoFile) {
    const cargoPath = join(root, cargoFile);
    const raw = readTextBounded(cargoPath);
    if (raw !== null) {
      try {
        const parsed = parseToml(raw);
        const cargoItems = compileCargoToml(root, parsed, usedIds);
        if (cargoItems.length > 0) {
          items.push(...cargoItems);
          recordFile('cargo', cargoFile, cargoPath);
        }
      } catch (err) {
        recordFile('cargo', cargoFile, cargoPath);
        warnings.push({
          file: cargoFile,
          message: `解析失败: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // 7. go.mod
  const goFile = pickRootFile(rootIndex, ['go.mod']);
  if (goFile) {
    const goPath = join(root, goFile);
    const raw = readTextBounded(goPath);
    if (raw !== null) {
      const goItems = compileGoMod(root, raw, rootIndex, usedIds);
      if (goItems.length > 0) {
        items.push(...goItems);
        recordFile('go', goFile, goPath);
      }
    }
  }

  // 8. pom.xml (Maven)
  const pomFile = pickRootFile(rootIndex, ['pom.xml']);
  if (pomFile) {
    const pomPath = join(root, pomFile);
    const raw = readTextBounded(pomPath);
    if (raw !== null) {
      const mvnItems = compileMavenPom(root, raw, usedIds);
      if (mvnItems.length > 0) {
        items.push(...mvnItems);
        recordFile('maven', pomFile, pomPath);
      }
    }
  }

  // 9. build.gradle.kts / build.gradle (Gradle)
  const gradleFile = pickRootFile(rootIndex, ['build.gradle.kts', 'build.gradle']);
  if (gradleFile) {
    const gradlePath = join(root, gradleFile);
    const raw = readTextBounded(gradlePath);
    if (raw !== null) {
      const gradleItems = compileGradleBuild(root, gradleFile, raw, usedIds);
      if (gradleItems.length > 0) {
        items.push(...gradleItems);
        recordFile('gradle', gradleFile, gradlePath);
      }
    }
  }

  // 10. deno.json / deno.jsonc
  const denoFile = pickRootFile(rootIndex, ['deno.json', 'deno.jsonc']);
  if (denoFile) {
    const denoPath = join(root, denoFile);
    const raw = readTextBounded(denoPath);
    if (raw !== null) {
      try {
        const parsed = parseJsonc(raw);
        const denoItems = compileDenoTasks(root, denoFile, parsed, usedIds);
        if (denoItems.length > 0) {
          items.push(...denoItems);
          recordFile('deno', denoFile, denoPath);
        }
      } catch (err) {
        recordFile('deno', denoFile, denoPath);
        warnings.push({
          file: denoFile,
          message: `解析失败: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // 11. composer.json
  const composerFile = pickRootFile(rootIndex, ['composer.json']);
  if (composerFile) {
    const composerPath = join(root, composerFile);
    const raw = readTextBounded(composerPath);
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const compItems = compileComposerScripts(root, parsed, usedIds);
          if (compItems.length > 0) {
            items.push(...compItems);
            recordFile('composer', composerFile, composerPath);
          }
        }
      } catch (err) {
        recordFile('composer', composerFile, composerPath);
        warnings.push({
          file: composerFile,
          message: `解析失败: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // 12. pubspec.yaml (Flutter / Dart)
  const pubFile = pickRootFile(rootIndex, ['pubspec.yaml']);
  if (pubFile) {
    const pubPath = join(root, pubFile);
    const raw = readTextBounded(pubPath);
    if (raw !== null) {
      const pubItems = compilePubspec(root, raw, rootIndex, usedIds);
      if (pubItems.length > 0) {
        items.push(...pubItems);
        recordFile('pubspec', pubFile, pubPath);
      }
    }
  }

  // 13. compose.yaml / compose.yml / docker-compose.yaml / docker-compose.yml
  const composeFile = pickRootFile(rootIndex, ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']);
  if (composeFile) {
    const composePath = join(root, composeFile);
    const raw = readTextBounded(composePath);
    if (raw !== null) {
      const composeItems = compileDockerCompose(root, composeFile, raw, usedIds);
      if (composeItems.length > 0) {
        items.push(...composeItems);
        recordFile('compose', composeFile, composePath);
      }
    }
  }

  return {
    items,
    discoveredFiles,
    packageJsonPath,
    warnings,
  };
}
