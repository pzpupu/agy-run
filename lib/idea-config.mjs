/**
 * JetBrains / IntelliJ IDEA 运行配置解析器（零依赖、线性时间 XML 解析）。
 * 职责：
 * 1. 按优先级读取工作区内的 `.run/*.run.xml`、`.idea/runConfigurations/*.xml` 及 `.idea/workspace.xml`（RunManager）；
 * 2. 跳过默认模板（default="true"）与临时运行记录（temporary="true"），跨文件去重并展开 `$PROJECT_DIR$` 等路径宏；
 * 3. 将主流 JetBrains 运行配置（Spring Boot / Java / Maven / Gradle / Shell / npm / Node / Go /
 *    Python / Django / Flask / FastAPI / Cargo / Makefile / Docker Compose / Flutter / Dart / Compound）
 *    编译为与 VS Code 任务完全兼容的标准可执行项。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  detectGradleCommand,
  detectMavenCommand,
  detectPackageManager,
  detectPythonRunner,
} from './project-discovery.mjs';
import { isBackgroundCommand, quoteShellArg } from './shell-utils.mjs';

const MAX_IDEA_FILE_BYTES = 512 * 1024;
const MAX_WORKSPACE_XML_BYTES = 6 * 1024 * 1024;
const MAX_RUN_XML_FILES = 64;
const MAX_XML_DEPTH = 128;

/**
 * 解码常见 XML 字符实体与数字字符引用。
 *
 * @param {string} raw 原始 XML 属性或文本值
 * @returns {string}
 */
export function decodeXmlEntities(raw) {
  if (!raw || !raw.includes('&')) return String(raw || '');
  return String(raw).replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, ent) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const cp = parseInt(ent.slice(2), 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : match;
    }
    if (ent.startsWith('#')) {
      const cp = parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : match;
    }
    return match;
  });
}

/**
 * 线性时间轻量 XML 解析器（无 ReDoS 风险，跳过注释/CDATA/声明并保留完整标签树与属性）。
 *
 * @param {string} xml 原始 XML 文本
 * @returns {{tag: string, attrs: Record<string, string>, children: Array<any>, text: string}}
 */
export function parseXml(xml) {
  const src = String(xml || '').replace(/^\uFEFF/, '');
  const len = src.length;
  let pos = 0;

  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];

  const readAttrs = () => {
    const attrs = {};
    while (pos < len) {
      while (pos < len && /\s/.test(src[pos])) pos += 1;
      if (pos >= len || src[pos] === '>' || (src[pos] === '/' && src[pos + 1] === '>')) break;

      const nameStart = pos;
      while (pos < len && !/[\s=/>]/.test(src[pos])) pos += 1;
      const name = src.slice(nameStart, pos);
      if (!name) {
        pos += 1;
        continue;
      }

      while (pos < len && /\s/.test(src[pos])) pos += 1;
      let val = '';
      if (src[pos] === '=') {
        pos += 1;
        while (pos < len && /\s/.test(src[pos])) pos += 1;
        const quote = src[pos];
        if (quote === '"' || quote === "'") {
          pos += 1;
          const valStart = pos;
          while (pos < len && src[pos] !== quote) pos += 1;
          val = decodeXmlEntities(src.slice(valStart, pos));
          if (src[pos] === quote) pos += 1;
        } else {
          const valStart = pos;
          while (pos < len && !/[\s/>]/.test(src[pos])) pos += 1;
          val = decodeXmlEntities(src.slice(valStart, pos));
        }
      }
      attrs[name] = val;
    }
    return attrs;
  };

  while (pos < len) {
    const lt = src.indexOf('<', pos);
    if (lt === -1) {
      const tail = src.slice(pos).trim();
      if (tail) stack[stack.length - 1].text += decodeXmlEntities(tail);
      break;
    }
    if (lt > pos) {
      const chunk = src.slice(pos, lt).trim();
      if (chunk) stack[stack.length - 1].text += decodeXmlEntities(chunk);
    }
    pos = lt;

    // 注释 <!-- ... -->
    if (src.startsWith('<!--', pos)) {
      const end = src.indexOf('-->', pos + 4);
      pos = end === -1 ? len : end + 3;
      continue;
    }
    // CDATA <![CDATA[ ... ]]>
    if (src.startsWith('<![CDATA[', pos)) {
      const end = src.indexOf(']]>', pos + 9);
      const data = end === -1 ? src.slice(pos + 9) : src.slice(pos + 9, end);
      stack[stack.length - 1].text += data;
      pos = end === -1 ? len : end + 3;
      continue;
    }
    // 处理指令 <? ... ?> 或 DOCTYPE <! ... >
    if (src.startsWith('<?', pos)) {
      const end = src.indexOf('?>', pos + 2);
      pos = end === -1 ? len : end + 2;
      continue;
    }
    if (src.startsWith('<!', pos)) {
      const end = src.indexOf('>', pos + 2);
      pos = end === -1 ? len : end + 1;
      continue;
    }

    // 闭合标签 </tag>
    if (src[pos + 1] === '/') {
      const end = src.indexOf('>', pos + 2);
      const closeTag = (end === -1 ? src.slice(pos + 2) : src.slice(pos + 2, end)).trim();
      pos = end === -1 ? len : end + 1;
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tag === closeTag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    // 开始标签 <tag ...> 或自闭合标签 <tag ... />
    pos += 1;
    const tagStart = pos;
    while (pos < len && !/[\s/>]/.test(src[pos])) pos += 1;
    const tag = src.slice(tagStart, pos);
    if (!tag) {
      pos += 1;
      continue;
    }
    const attrs = readAttrs();
    let selfClosing = false;
    if (src[pos] === '/' && src[pos + 1] === '>') {
      selfClosing = true;
      pos += 2;
    } else if (src[pos] === '>') {
      pos += 1;
    }

    const node = { tag, attrs, children: [], text: '' };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) {
      if (stack.length >= MAX_XML_DEPTH) {
        throw new Error(`XML 嵌套深度超出上限 (${MAX_XML_DEPTH})`);
      }
      stack.push(node);
    }
  }

  return root;
}

/**
 * 从大型 `.idea/workspace.xml` 中快速切片提取 `<component name="RunManager">...</component>` 片段，
 * 避免全量解析编辑器历史、书签等无关节点。
 *
 * @param {string} xml workspace.xml 文本
 * @returns {string | null}
 */
function extractRunManagerXmlSlice(xml) {
  const len = xml.length;
  let pos = 0;
  let startIdx = -1;
  let openTagEnd = -1;
  let selfClosing = false;

  // 先跳过注释与 CDATA 精准定位真实的 <component name="RunManager"> 起始标签
  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1) return null;
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      pos = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      pos = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<component', lt) && /[\s/>]/.test(xml[lt + 10] || '')) {
      const gt = xml.indexOf('>', lt + 10);
      if (gt === -1) return null;
      const openTag = xml.slice(lt, gt + 1);
      if (/\bname\s*=\s*["']RunManager["']/i.test(openTag)) {
        startIdx = lt;
        openTagEnd = gt + 1;
        selfClosing = openTag.endsWith('/>');
        break;
      }
      pos = gt + 1;
      continue;
    }
    pos = lt + 1;
  }

  if (startIdx === -1) return null;
  if (selfClosing) return xml.slice(startIdx, openTagEnd);

  // 线性扫描匹配对应的闭合 </component>（跳过注释、CDATA 与嵌套 <component>）
  pos = openTagEnd;
  let depth = 1;
  while (pos < len && depth > 0) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1) break;
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      pos = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      pos = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('</component', lt) && /[\s>]/.test(xml[lt + 11] || '>')) {
      const gt = xml.indexOf('>', lt + 11);
      pos = gt === -1 ? len : gt + 1;
      depth -= 1;
      if (depth === 0) return xml.slice(startIdx, pos);
      continue;
    }
    if (xml.startsWith('<component', lt) && /[\s/>]/.test(xml[lt + 10] || '')) {
      const gt = xml.indexOf('>', lt + 10);
      if (gt === -1) break;
      if (xml[gt - 1] !== '/') depth += 1;
      pos = gt + 1;
      continue;
    }
    pos = lt + 1;
  }
  return xml.slice(startIdx);
}

// ---------------------------------------------------------------------------
// XML 节点查询与路径宏辅助函数
// ---------------------------------------------------------------------------

function findChild(node, tag) {
  return (node?.children || []).find((c) => c.tag === tag) || null;
}

function findChildren(node, tag) {
  return (node?.children || []).filter((c) => c.tag === tag);
}

function findDescendant(node, tag) {
  const queue = [...(node?.children || [])];
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i];
    if (cur.tag === tag) return cur;
    if (cur.children?.length) {
      for (const child of cur.children) queue.push(child);
    }
  }
  return null;
}

/**
 * 按 JetBrains ParametersListUtil 规则将参数串拆分为 argv 列表：
 * - 仅对双引号前的连续反斜杠按成对规则转义（2k -> k 个反斜杠 + 切引号；2k+1 -> k 个反斜杠 + 字面量 `"`）；
 * - 普通反斜杠（如 Windows UNC 路径 `\\server\share\file.txt` 或 `C:\dir`）完整原样保留；
 * - 绝不执行 Shell 展开或命令替换。
 *
 * @param {string} raw 原始参数文本
 * @returns {string[]}
 */
export function splitIdeaParams(raw) {
  const src = String(raw || '').trim();
  if (!src) return [];
  const args = [];
  let cur = '';
  let inDouble = false;
  let inSingle = false;
  let hasToken = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        cur += ch;
      }
      continue;
    }

    if (ch === '\\') {
      let slashCount = 0;
      while (i + slashCount < src.length && src[i + slashCount] === '\\') {
        slashCount += 1;
      }
      const nextCh = src[i + slashCount];
      if (nextCh === '"') {
        cur += '\\'.repeat(Math.floor(slashCount / 2));
        hasToken = true;
        if (slashCount % 2 === 1) {
          cur += '"';
          i += slashCount;
        } else {
          i += slashCount - 1;
        }
        continue;
      }
      cur += '\\'.repeat(slashCount);
      hasToken = true;
      i += slashCount - 1;
      continue;
    }

    if (ch === '"') {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }

    if (!inDouble && ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }

    if (!inDouble && /\s/.test(ch)) {
      if (hasToken || cur.length > 0) {
        args.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }

    cur += ch;
    hasToken = true;
  }

  if (hasToken || cur.length > 0) {
    args.push(cur);
  }
  return args;
}

/**
 * 剥离 Gradle 脚本中的 // 与 /* ... *\/ 注释（保留字符串字面量内部字符）。
 */
function stripGradleComments(src) {
  let out = '';
  let quote = null;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
    } else if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      if (i < src.length) out += '\n';
    } else if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i + 1 < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i += 1;
      }
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * 提取顶层 `application { ... }` 代码块内容（严格按花括号深度匹配，忽略嵌套任务块中的 mainClass）。
 */
function extractTopLevelGradleApplicationBlocks(cleanSrc) {
  const blocks = [];
  const topLevelChunks = [];
  let depth = 0;
  let quote = null;
  let topChunkStart = 0;

  for (let i = 0; i < cleanSrc.length; i += 1) {
    const ch = cleanSrc[i];
    if (quote) {
      if (ch === '\\' && i + 1 < cleanSrc.length) i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) {
        const before = cleanSrc.slice(topChunkStart, i);
        topLevelChunks.push(before);
        const isAppBlock = /\bapplication\s*$/.test(before);
        const bodyStart = i + 1;
        depth = 1;
        let j = i + 1;
        let innerQuote = null;
        while (j < cleanSrc.length && depth > 0) {
          const c = cleanSrc[j];
          if (innerQuote) {
            if (c === '\\' && j + 1 < cleanSrc.length) j += 1;
            else if (c === innerQuote) innerQuote = null;
          } else if (c === '"' || c === "'") {
            innerQuote = c;
          } else if (c === '{') {
            depth += 1;
          } else if (c === '}') {
            depth -= 1;
          }
          j += 1;
        }
        if (isAppBlock && depth === 0) {
          blocks.push(cleanSrc.slice(bodyStart, j - 1));
        }
        i = j - 1;
        topChunkStart = j;
        continue;
      }
      depth += 1;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
    }
  }
  if (topChunkStart < cleanSrc.length) {
    topLevelChunks.push(cleanSrc.slice(topChunkStart));
  }
  return { appBlocks: blocks, topLevel: topLevelChunks.join('\n') };
}

/**
 * 检查 Gradle 构建脚本是否在真实非注释作用域中声明了 `application` 插件且其 `mainClass` 与 IDEA 指定主类一致。
 * 仅检查顶层 `application { ... }` 块与顶层 `mainClassName = ...`，忽略注释及其他 `JavaExec` 任务。
 *
 * @param {string} gradleDir Gradle 项目目录
 * @param {string} expectedMainClass IDEA 指定的 MAIN_CLASS_NAME
 * @returns {boolean}
 */
function gradleMainClassMatches(gradleDir, expectedMainClass) {
  for (const fileName of ['build.gradle.kts', 'build.gradle']) {
    const filePath = join(gradleDir, fileName);
    if (!existsSync(filePath)) continue;
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size > MAX_IDEA_FILE_BYTES) continue;
      const clean = stripGradleComments(readFileSync(filePath, 'utf8'));
      const hasAppPlugin = /\b(?:id\s*\(?\s*['"]application['"]|apply\s+plugin\s*:\s*['"]application['"]|\bapplication\b\s*(?:\)|$|\n|\{))/m.test(clean);
      if (!hasAppPlugin) return false;

      const { appBlocks, topLevel } = extractTopLevelGradleApplicationBlocks(clean);
      const declared = [];
      for (const block of appBlocks) {
        for (const m of block.matchAll(/\b(?:mainClass(?:\.set)?|mainClassName)\s*(?:=|\()\s*['"]([^'"]+)['"]/g)) {
          declared.push(m[1].trim());
        }
      }
      for (const m of topLevel.matchAll(/\bmainClassName\s*=\s*['"]([^'"]+)['"]/g)) {
        declared.push(m[1].trim());
      }
      if (declared.length === 0) return false;
      // 取最后生效声明，且必须与 IDEA 指定主类完全一致
      return declared[declared.length - 1] === expectedMainClass;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 收集 `<option name="..." value="..." />` 键值映射表（直接子节点）。
 *
 * @param {object} node XML 节点
 * @returns {Map<string, string>}
 */
function readDirectOptions(node) {
  const map = new Map();
  for (const child of node?.children || []) {
    if (child.tag === 'option' && typeof child.attrs?.name === 'string' && child.attrs.value !== undefined) {
      map.set(child.attrs.name, child.attrs.value);
    }
  }
  return map;
}

/**
 * 读取配置内的 `<envs><env name="K" value="V" /></envs>` 环境变量表。
 */
function readEnvs(cfgNode, expandFn) {
  const env = {};
  const envsNode = findChild(cfgNode, 'envs') || findDescendant(cfgNode, 'envs');
  if (!envsNode) return env;
  for (const child of envsNode.children || []) {
    if (child.tag === 'env' && child.attrs?.name) {
      env[child.attrs.name] = expandFn(child.attrs.value ?? '');
    }
  }
  return env;
}

/**
 * 展开 JetBrains 路径宏（$PROJECT_DIR$ / $MODULE_WORKING_DIR$ / $MODULE_DIR$ / $USER_HOME$ / $FileSep$）。
 *
 * @param {string} raw 原始字符串
 * @param {string} workspaceFolder 工作区根路径
 * @param {string} moduleDir 模块目录路径（兜底为 workspaceFolder）
 * @returns {string}
 */
function expandIdeaMacros(raw, workspaceFolder, moduleDir) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/\$PROJECT_DIR\$/g, workspaceFolder)
    .replace(/\$MODULE_WORKING_DIR\$/g, moduleDir)
    .replace(/\$MODULE_DIR\$/g, moduleDir)
    .replace(/\$USER_HOME\$/g, homedir())
    .replace(/\$FileSep\$/g, sep);
}

/**
 * 将 JetBrains 路径属性（兼容 `file://$PROJECT_DIR$`、宏路径与相对路径）解析为规范绝对路径。
 */
function resolveIdeaPath(rawPath, workspaceFolder, moduleDir, baseDir = workspaceFolder) {
  if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) return baseDir;
  let cleaned = rawPath.trim();
  if (cleaned.startsWith('file://')) {
    cleaned = cleaned.slice(7);
    if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(cleaned)) {
      cleaned = cleaned.slice(1);
    }
  }
  const expanded = expandIdeaMacros(cleaned, workspaceFolder, moduleDir).trim();
  if (!expanded) return baseDir;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
}

/**
 * 根据 `<module name="..." />` 猜测模块子目录（仅当同名子目录真实存在且包含常见构建文件时使用，否则回退根目录）。
 */
function inferIdeaModuleDir(cfgNode, workspaceFolder) {
  const modNode = findChild(cfgNode, 'module');
  const modName = modNode?.attrs?.name?.trim();
  if (!modName) return workspaceFolder;
  const parts = modName.split('.').filter(Boolean);
  const candidates = [
    join(workspaceFolder, modName),
    parts.length > 1 ? join(workspaceFolder, parts[parts.length - 1]) : null,
  ].filter(Boolean);

  for (const cand of candidates) {
    const rel = relative(workspaceFolder, cand);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    if (existsSync(cand) && (
      existsSync(join(cand, 'pom.xml')) ||
      existsSync(join(cand, 'build.gradle')) ||
      existsSync(join(cand, 'build.gradle.kts')) ||
      existsSync(join(cand, 'Cargo.toml')) ||
      existsSync(join(cand, 'package.json')) ||
      existsSync(join(cand, 'go.mod'))
    )) {
      return cand;
    }
  }
  return workspaceFolder;
}

/**
 * 在目录（或向上回退至工作区根目录）检测 Maven / Gradle 构建工具。
 */
function findJavaBuildSystem(cwd, workspaceFolder) {
  const dirs = cwd !== workspaceFolder ? [cwd, workspaceFolder] : [workspaceFolder];
  for (const dir of dirs) {
    if (existsSync(join(dir, 'build.gradle.kts')) || existsSync(join(dir, 'build.gradle'))
      || existsSync(join(dir, 'gradlew')) || existsSync(join(dir, 'gradlew.bat'))) {
      return { kind: 'gradle', dir, cmd: detectGradleCommand(dir) };
    }
    if (existsSync(join(dir, 'pom.xml')) || existsSync(join(dir, 'mvnw')) || existsSync(join(dir, 'mvnw.cmd'))) {
      return { kind: 'maven', dir, cmd: detectMavenCommand(dir) };
    }
  }
  return null;
}

function allocateIdeaId(baseId, usedIds) {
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
 * 将单条 JetBrains `<configuration>` 节点编译为标准 agy-run 任务定义。
 *
 * @param {object} cfgNode XML `<configuration>` 节点
 * @param {{workspaceFolder: string, sourceFile: string, fromWorkspaceXml: boolean}} ctx 上下文
 * @param {Set<string>} usedIds 已使用 ID 集合
 * @returns {object | null} 若在 workspace.xml 中遇到未知插件类型则返回 null 静默跳过
 */
function compileIdeaSingleConfig(cfgNode, ctx, usedIds) {
  const { workspaceFolder, sourceFile, fromWorkspaceXml } = ctx;
  const name = (cfgNode.attrs?.name || '').trim() || 'unnamed-idea';
  const type = (cfgNode.attrs?.type || cfgNode.attrs?.factoryName || 'unknown').trim();
  const moduleDir = inferIdeaModuleDir(cfgNode, workspaceFolder);
  const expand = (val) => expandIdeaMacros(val, workspaceFolder, moduleDir);
  const opts = readDirectOptions(cfgNode);
  const env = readEnvs(cfgNode, expand);

  let cwd = workspaceFolder;
  let commandLine = '';
  let runSpec = null;
  let detail = '';
  let detailKind = null;
  let isBackground = false;
  let runnable = true;
  let unsupportedReason = null;

  const setProcessCommand = (cmd, argList) => {
    runSpec = { mode: 'process', command: cmd, args: argList, cwd, env };
    commandLine = [quoteShellArg(cmd), ...argList.map((a) => quoteShellArg(a))].join(' ');
  };

  const setShellCommand = (cmdLine) => {
    commandLine = cmdLine;
    runSpec = { mode: 'shell', commandLine: cmdLine, cwd, env, shell: null };
  };

  // 1. Shell Script (ShConfigurationType)
  if (type === 'ShConfigurationType') {
    cwd = resolveIdeaPath(opts.get('SCRIPT_WORKING_DIRECTORY'), workspaceFolder, moduleDir);
    const execFileFlag = opts.get('EXECUTE_SCRIPT_FILE');
    const scriptText = expand(opts.get('SCRIPT_TEXT') || '').trim();
    const scriptPathRaw = opts.get('SCRIPT_PATH') || '';
    const scriptOpts = splitIdeaParams(expand(opts.get('SCRIPT_OPTIONS') || ''));
    const interpPath = expand(opts.get('INTERPRETER_PATH') || '').trim();
    const interpOpts = splitIdeaParams(expand(opts.get('INTERPRETER_OPTIONS') || ''));

    if (execFileFlag === 'false' || (!scriptPathRaw && scriptText)) {
      if (!scriptText) {
        runnable = false;
        unsupportedReason = 'IDEA Shell Script 配置缺少脚本内容';
      } else {
        setShellCommand(scriptText);
        isBackground = isBackgroundCommand(name, commandLine);
      }
    } else if (scriptPathRaw) {
      const resolvedScript = resolveIdeaPath(scriptPathRaw, workspaceFolder, moduleDir, cwd);
      const rel = relative(cwd, resolvedScript).replace(/\\/g, '/');
      const displayScript = rel && !rel.startsWith('..') && !isAbsolute(rel)
        ? (rel.startsWith('./') ? rel : `./${rel}`)
        : resolvedScript;
      const parts = [];
      if (interpPath) {
        parts.push(quoteShellArg(interpPath));
        for (const a of interpOpts) parts.push(quoteShellArg(a));
      }
      parts.push(quoteShellArg(displayScript));
      for (const a of scriptOpts) parts.push(quoteShellArg(a));
      setShellCommand(parts.join(' '));
      isBackground = isBackgroundCommand(name, commandLine);
    } else {
      runnable = false;
      unsupportedReason = 'IDEA Shell Script 配置缺少脚本路径或脚本内容';
    }
  }
  // 2. npm / pnpm / yarn / bun (js.build_tools.npm)
  else if (type === 'js.build_tools.npm') {
    const pkgJsonAttr = findChild(cfgNode, 'package-json')?.attrs?.value || opts.get('package-json') || '';
    const pkgJsonPath = pkgJsonAttr ? resolveIdeaPath(pkgJsonAttr, workspaceFolder, moduleDir) : join(workspaceFolder, 'package.json');
    cwd = existsSync(dirname(pkgJsonPath)) ? dirname(pkgJsonPath) : workspaceFolder;

    const pmRaw = (findChild(cfgNode, 'package-manager')?.attrs?.value || '').toLowerCase();
    let pm = '';
    if (pmRaw.includes('pnpm')) pm = 'pnpm';
    else if (pmRaw.includes('yarn')) pm = 'yarn';
    else if (pmRaw.includes('bun')) pm = 'bun';
    else if (pmRaw.includes('npm')) pm = 'npm';
    else pm = detectPackageManager(cwd);

    const npmCmd = (findChild(cfgNode, 'command')?.attrs?.value || 'run').trim();
    const scriptsNode = findChild(cfgNode, 'scripts');
    const scripts = findChildren(scriptsNode, 'script')
      .map((s) => (s.attrs?.value || '').trim())
      .filter(Boolean);
    const extraArgs = splitIdeaParams(expand(findChild(cfgNode, 'arguments')?.attrs?.value || ''));

    if (npmCmd === 'run' && scripts.length > 0) {
      const parts = [pm, 'run', quoteShellArg(scripts[0]), ...extraArgs.map((a) => quoteShellArg(a))];
      setShellCommand(parts.join(' '));
      isBackground = isBackgroundCommand(scripts[0], `${name} ${commandLine}`);
    } else if (npmCmd) {
      const parts = [pm, quoteShellArg(npmCmd), ...extraArgs.map((a) => quoteShellArg(a))];
      setShellCommand(parts.join(' '));
      isBackground = isBackgroundCommand(name, commandLine);
    } else {
      runnable = false;
      unsupportedReason = 'IDEA npm 配置缺少 command 或 script';
    }
  }
  // 3. Node.js (NodeJSConfigurationType) — 直接按 process 模式传参，避免参数触发 Shell 展开
  else if (type === 'NodeJSConfigurationType') {
    cwd = resolveIdeaPath(cfgNode.attrs?.['working-dir'] || opts.get('working-dir'), workspaceFolder, moduleDir);
    const jsFileRaw = cfgNode.attrs?.['path-to-js-file'] || opts.get('path-to-js-file') || '';
    const nodeExec = expand(cfgNode.attrs?.['path-to-node'] || opts.get('path-to-node') || '').trim();
    const nodeParams = splitIdeaParams(expand(cfgNode.attrs?.['node-parameters'] || opts.get('node-parameters') || ''));
    const appParams = splitIdeaParams(expand(cfgNode.attrs?.['application-parameters'] || opts.get('application-parameters') || ''));
    const bin = nodeExec && nodeExec !== 'project' ? nodeExec : 'node';

    if (!jsFileRaw && nodeParams.length === 0) {
      runnable = false;
      unsupportedReason = 'IDEA Node.js 配置缺少 path-to-js-file';
    } else {
      const argList = [...nodeParams];
      if (jsFileRaw) {
        argList.push(expand(jsFileRaw).trim());
      }
      argList.push(...appParams);
      setProcessCommand(bin, argList);
      isBackground = true;
    }
  }
  // 4. Spring Boot (SpringBootApplicationConfigurationType)
  else if (type === 'SpringBootApplicationConfigurationType') {
    const mainClass = (opts.get('SPRING_BOOT_MAIN_CLASS') || '').trim();
    const profiles = (opts.get('ACTIVE_PROFILES') || '').trim();
    const vmParams = expand(opts.get('VM_PARAMETERS') || '').trim();
    const progParams = expand(opts.get('PROGRAM_PARAMETERS') || '').trim();
    cwd = resolveIdeaPath(opts.get('WORKING_DIRECTORY'), workspaceFolder, moduleDir);

    const build = findJavaBuildSystem(cwd, workspaceFolder);
    if (!build) {
      runnable = false;
      unsupportedReason = 'Spring Boot 配置需要项目包含 pom.xml 或 build.gradle 才能脱离 IDEA 启动';
    } else {
      cwd = build.dir;
      if (profiles && !env.SPRING_PROFILES_ACTIVE) {
        env.SPRING_PROFILES_ACTIVE = profiles;
      }
      if (build.kind === 'gradle') {
        const parts = [build.cmd, 'bootRun'];
        if (progParams) parts.push(`--args=${quoteShellArg(progParams)}`);
        setShellCommand(parts.join(' '));
      } else {
        const parts = [build.cmd, 'spring-boot:run'];
        if (mainClass) parts.push(`-Dspring-boot.run.main-class=${quoteShellArg(mainClass)}`);
        if (profiles) parts.push(`-Dspring-boot.run.profiles=${quoteShellArg(profiles)}`);
        if (vmParams) parts.push(`-Dspring-boot.run.jvmArguments=${quoteShellArg(vmParams)}`);
        if (progParams) parts.push(`-Dspring-boot.run.arguments=${quoteShellArg(progParams)}`);
        setShellCommand(parts.join(' '));
      }
      detail = mainClass ? (profiles ? `${mainClass} (${profiles})` : mainClass) : '';
      detailKind = detail ? 'description' : null;
      isBackground = true;
    }
  }
  // 5. Java / Kotlin Application (Application)
  else if (type === 'Application') {
    const mainClass = (opts.get('MAIN_CLASS_NAME') || '').trim();
    const progParams = expand(opts.get('PROGRAM_PARAMETERS') || '').trim();
    cwd = resolveIdeaPath(opts.get('WORKING_DIRECTORY'), workspaceFolder, moduleDir);

    if (!mainClass) {
      runnable = false;
      unsupportedReason = 'IDEA Application 配置缺少 MAIN_CLASS_NAME';
    } else {
      const build = findJavaBuildSystem(cwd, workspaceFolder);
      if (!build) {
        runnable = false;
        unsupportedReason = 'IDEA Java Application 缺少 Maven/Gradle 构建文件，暂无法脱离 IDEA 类路径启动';
      } else {
        cwd = build.dir;
        if (build.kind === 'maven') {
          const parts = [build.cmd, 'compile', 'exec:java', `-Dexec.mainClass=${quoteShellArg(mainClass)}`];
          if (progParams) parts.push(`-Dexec.args=${quoteShellArg(progParams)}`);
          setShellCommand(parts.join(' '));
          detail = mainClass;
          detailKind = 'description';
          isBackground = isBackgroundCommand(name, mainClass) || /(?:Server|Application|App|Service|Gateway)$/.test(mainClass);
        } else if (gradleMainClassMatches(build.dir, mainClass)) {
          const parts = [build.cmd, 'run'];
          if (progParams) parts.push(`--args=${quoteShellArg(progParams)}`);
          setShellCommand(parts.join(' '));
          detail = mainClass;
          detailKind = 'description';
          isBackground = isBackgroundCommand(name, mainClass) || /(?:Server|Application|App|Service|Gateway)$/.test(mainClass);
        } else {
          runnable = false;
          unsupportedReason = `Gradle 构建脚本未将 application.mainClass 配置为 "${mainClass}"，标准 gradle run 无法覆盖主类`;
        }
      }
    }
  }
  // 6. Maven (MavenRunConfiguration)
  else if (type === 'MavenRunConfiguration') {
    const runnerParams = findDescendant(cfgNode, 'MavenRunnerParameters');
    const pOpts = readDirectOptions(runnerParams);
    cwd = resolveIdeaPath(pOpts.get('workingDirPath'), workspaceFolder, moduleDir);
    const goalsOpt = (runnerParams?.children || []).find((c) => c.tag === 'option' && c.attrs?.name === 'goals');
    const goalsList = findChild(goalsOpt, 'list');
    const goals = findChildren(goalsList, 'option')
      .map((o) => expand(o.attrs?.value || '').trim())
      .filter(Boolean);

    const profilesOpt = (runnerParams?.children || []).find((c) => c.tag === 'option' && c.attrs?.name === 'profilesMap');
    const profilesMap = findChild(profilesOpt, 'map');
    const profileArgs = [];
    for (const entry of findChildren(profilesMap, 'entry')) {
      const k = (entry.attrs?.key || '').trim();
      if (!k) continue;
      if (entry.attrs?.value === 'true') profileArgs.push(k);
      else if (entry.attrs?.value === 'false') profileArgs.push(`!${k}`);
    }

    if (goals.length === 0) {
      runnable = false;
      unsupportedReason = 'IDEA Maven 配置未指定 goals';
    } else {
      const mvn = detectMavenCommand(cwd);
      const parts = [mvn, ...goals.map((g) => quoteShellArg(g))];
      if (profileArgs.length > 0) parts.push(`-P${quoteShellArg(profileArgs.join(','))}`);
      setShellCommand(parts.join(' '));
      isBackground = isBackgroundCommand(name, commandLine);
    }
  }
  // 7. Gradle (GradleRunConfiguration)
  else if (type === 'GradleRunConfiguration') {
    const extSettings = findChild(cfgNode, 'ExternalSystemSettings') || findDescendant(cfgNode, 'ExternalSystemSettings');
    const sOpts = readDirectOptions(extSettings);
    cwd = resolveIdeaPath(sOpts.get('externalProjectPath'), workspaceFolder, moduleDir);
    const tasksOpt = (extSettings?.children || []).find((c) => c.tag === 'option' && c.attrs?.name === 'taskNames');
    const tasksList = findChild(tasksOpt, 'list');
    const taskNames = findChildren(tasksList, 'option')
      .map((o) => expand(o.attrs?.value || '').trim())
      .filter(Boolean);
    const scriptParams = splitIdeaParams(expand(sOpts.get('scriptParameters') || ''));

    if (taskNames.length === 0) {
      runnable = false;
      unsupportedReason = 'IDEA Gradle 配置未指定 taskNames';
    } else {
      const gradle = detectGradleCommand(cwd);
      const parts = [gradle, ...taskNames.map((t) => quoteShellArg(t)), ...scriptParams.map((a) => quoteShellArg(a))];
      setShellCommand(parts.join(' '));
      isBackground = isBackgroundCommand(name, commandLine);
    }
  }
  // 8. Go (GoApplicationRunConfiguration)
  else if (type === 'GoApplicationRunConfiguration') {
    const getGoVal = (tag) => findChild(cfgNode, tag)?.attrs?.value || opts.get(tag) || '';
    cwd = resolveIdeaPath(getGoVal('working_directory'), workspaceFolder, moduleDir);
    const goKind = (getGoVal('kind') || 'PACKAGE').toUpperCase();
    const goParams = splitIdeaParams(expand(getGoVal('go_parameters')));
    const progParams = splitIdeaParams(expand(getGoVal('parameters')));

    let target = '';
    if (goKind === 'FILE') {
      const fp = resolveIdeaPath(getGoVal('filePath'), workspaceFolder, moduleDir, cwd);
      const rel = relative(cwd, fp).replace(/\\/g, '/');
      target = rel && !rel.startsWith('..') && !isAbsolute(rel) ? (rel.startsWith('./') ? rel : `./${rel}`) : fp;
    } else if (goKind === 'DIRECTORY') {
      const dp = resolveIdeaPath(getGoVal('directory'), workspaceFolder, moduleDir, cwd);
      const rel = relative(cwd, dp).replace(/\\/g, '/');
      target = !rel || rel === '.' ? '.' : (!rel.startsWith('..') && !isAbsolute(rel) ? `./${rel}` : dp);
    } else {
      target = expand(getGoVal('package')).trim() || '.';
    }

    setProcessCommand('go', ['run', ...goParams, target, ...progParams]);
    isBackground = true;
  }
  // 9. Python (PythonConfigurationType)
  else if (type === 'PythonConfigurationType') {
    cwd = resolveIdeaPath(opts.get('WORKING_DIRECTORY'), workspaceFolder, moduleDir);
    const scriptName = expand(opts.get('SCRIPT_NAME') || '').trim();
    const params = splitIdeaParams(expand(opts.get('PARAMETERS') || ''));
    const isModule = opts.get('MODULE_MODE') === 'true';
    const sdkHome = expand(opts.get('SDK_HOME') || '').trim();
    const pyArgv = sdkHome && existsSync(sdkHome)
      ? [sdkHome]
      : detectPythonRunner(cwd).pythonArgv;

    if (!scriptName) {
      runnable = false;
      unsupportedReason = 'IDEA Python 配置缺少 SCRIPT_NAME';
    } else {
      const argList = [...pyArgv.slice(1)];
      if (isModule) {
        argList.push('-m', scriptName);
      } else {
        const rel = isAbsolute(scriptName) ? relative(cwd, scriptName).replace(/\\/g, '/') : scriptName;
        const target = rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : scriptName;
        argList.push(target);
      }
      argList.push(...params);
      setProcessCommand(pyArgv[0], argList);
      isBackground = isBackgroundCommand(name, commandLine);
    }
  }
  // 10. Django Server (Python.DjangoServer)
  else if (type === 'Python.DjangoServer') {
    cwd = resolveIdeaPath(opts.get('WORKING_DIRECTORY'), workspaceFolder, moduleDir);
    const host = (opts.get('HOST') || '').trim();
    const port = (opts.get('PORT') || '').trim();
    const customParams = splitIdeaParams(expand(opts.get('PARAMETERS') || ''));
    const pyArgv = detectPythonRunner(cwd).pythonArgv;
    const argList = [...pyArgv.slice(1), 'manage.py', 'runserver'];
    if (host && port) argList.push(`${host}:${port}`);
    else if (port) argList.push(port);
    argList.push(...customParams);
    setProcessCommand(pyArgv[0], argList);
    isBackground = true;
  }
  // 11. Flask Server (Python.FlaskServer)
  else if (type === 'Python.FlaskServer') {
    cwd = resolveIdeaPath(opts.get('WORKING_DIRECTORY'), workspaceFolder, moduleDir);
    const target = expand(opts.get('target') || '').trim();
    const addOpts = splitIdeaParams(expand(opts.get('additionalOptions') || ''));
    const py = detectPythonRunner(cwd);
    const baseArgv = py.moduleOrToolArgv('flask');
    const argList = [...baseArgv.slice(1)];
    if (target) argList.push('--app', target);
    argList.push('run', ...addOpts);
    setProcessCommand(baseArgv[0], argList);
    isBackground = true;
  }
  // 12. FastAPI (Python.FastAPI)
  else if (type === 'Python.FastAPI') {
    cwd = resolveIdeaPath(opts.get('WORKING_DIRECTORY'), workspaceFolder, moduleDir);
    const fileRaw = expand(opts.get('file') || '').trim();
    const appName = (opts.get('appName') || 'app').trim();
    const uvicornOpts = splitIdeaParams(expand(opts.get('uvicornOptions') || ''));
    const py = detectPythonRunner(cwd);

    if (!fileRaw) {
      runnable = false;
      unsupportedReason = 'IDEA FastAPI 配置缺少 file 字段';
    } else {
      const rel = isAbsolute(fileRaw) ? relative(cwd, fileRaw).replace(/\\/g, '/') : fileRaw.replace(/\\/g, '/');
      const mod = rel.replace(/^\.\//, '').replace(/\.py$/i, '').replace(/\//g, '.');
      const baseArgv = py.moduleOrToolArgv('uvicorn');
      setProcessCommand(baseArgv[0], [...baseArgv.slice(1), `${mod}:${appName}`, ...uvicornOpts]);
      isBackground = true;
    }
  }
  // 13. Cargo (CargoCommandRunConfiguration)
  else if (type === 'CargoCommandRunConfiguration') {
    cwd = resolveIdeaPath(opts.get('workingDirectory'), workspaceFolder, moduleDir);
    const cargoArgs = splitIdeaParams(expand(opts.get('command') || ''));
    if (cargoArgs.length === 0) {
      runnable = false;
      unsupportedReason = 'IDEA Cargo 配置缺少 command 字段';
    } else {
      setProcessCommand('cargo', cargoArgs);
      isBackground = isBackgroundCommand(name, commandLine);
    }
  }
  // 14. Makefile Target (MakefileTargetRunConfiguration)
  else if (type === 'MakefileTargetRunConfiguration') {
    const mkNode = findChild(cfgNode, 'makefile');
    const filename = expand(mkNode?.attrs?.filename || opts.get('makefile.filename') || '').trim();
    const target = (mkNode?.attrs?.target || opts.get('makefile.target') || '').trim();
    const mkArgs = splitIdeaParams(expand(mkNode?.attrs?.arguments || opts.get('makefile.arguments') || ''));
    if (filename) {
      const resolvedFile = resolveIdeaPath(filename, workspaceFolder, moduleDir);
      cwd = existsSync(dirname(resolvedFile)) ? dirname(resolvedFile) : workspaceFolder;
    }
    if (!target) {
      runnable = false;
      unsupportedReason = 'IDEA Makefile 配置缺少 target';
    } else {
      const argList = [];
      const baseFile = filename ? basename(filename) : '';
      if (baseFile && baseFile !== 'Makefile' && baseFile !== 'makefile') {
        argList.push('-f', baseFile);
      }
      argList.push(target, ...mkArgs);
      setProcessCommand('make', argList);
      isBackground = isBackgroundCommand(target, `${name} ${commandLine}`);
    }
  }
  // 15. Docker Compose (docker-deploy)
  else if (type === 'docker-deploy') {
    const deployment = findChild(cfgNode, 'deployment');
    if (!deployment || deployment.attrs?.type !== 'docker-compose.yml') {
      if (fromWorkspaceXml) return null;
      runnable = false;
      unsupportedReason = `暂不支持直接映射 IDEA Docker 部署类型 "${deployment?.attrs?.type || 'unknown'}"`;
    } else {
      const settings = findChild(deployment, 'settings');
      const dOpts = readDirectOptions(settings);
      const composeFile = expand(dOpts.get('sourceFilePath') || '').trim();
      const upDetach = dOpts.get('upDetach') === 'true';
      const servicesOpt = (settings?.children || []).find((c) => c.tag === 'option' && c.attrs?.name === 'services');
      const servicesList = findChild(servicesOpt, 'list');
      const services = findChildren(servicesList, 'option')
        .map((o) => (o.attrs?.value || '').trim())
        .filter(Boolean);

      const argList = ['compose'];
      if (composeFile && composeFile !== 'docker-compose.yml' && composeFile !== 'compose.yml') {
        argList.push('-f', composeFile);
      }
      argList.push('up');
      if (upDetach) argList.push('-d');
      argList.push(...services);
      setProcessCommand('docker', argList);
      isBackground = !upDetach;
    }
  }
  // 16. Flutter (FlutterRunConfigurationType)
  else if (type === 'FlutterRunConfigurationType') {
    const filePath = expand(opts.get('filePath') || 'lib/main.dart').trim();
    const addArgs = splitIdeaParams(expand(opts.get('additionalArgs') || ''));
    const rel = isAbsolute(filePath) ? relative(cwd, filePath).replace(/\\/g, '/') : filePath;
    const target = rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : filePath;
    const argList = ['run', '-t', target, ...addArgs];
    // Windows 下 flutter 标准入口为 flutter.bat，须走受安全转义的 cmd.exe 外壳；POSIX 走无 Shell 的 process 模式
    if (process.platform === 'win32') {
      setShellCommand(['flutter', ...argList.map((a) => quoteShellArg(a))].join(' '));
    } else {
      setProcessCommand('flutter', argList);
    }
    isBackground = true;
  }
  // 17. Dart (DartCommandLineRunConfigurationType)
  else if (type === 'DartCommandLineRunConfigurationType') {
    cwd = resolveIdeaPath(opts.get('workingDirectory'), workspaceFolder, moduleDir);
    const filePath = expand(opts.get('filePath') || '').trim();
    const dartArgs = splitIdeaParams(expand(opts.get('arguments') || ''));
    if (!filePath) {
      runnable = false;
      unsupportedReason = 'IDEA Dart 配置缺少 filePath';
    } else {
      const rel = isAbsolute(filePath) ? relative(cwd, filePath).replace(/\\/g, '/') : filePath;
      const target = rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : filePath;
      setProcessCommand('dart', ['run', target, ...dartArgs]);
      isBackground = isBackgroundCommand(name, commandLine);
    }
  }
  // 18. Remote JVM Debug (不可直接启动)
  else if (type === 'Remote') {
    runnable = false;
    unsupportedReason = 'IDEA Remote 属于远程调试附加配置，不支持一键直接启动';
  }
  // 其余未知或 IDE 私有插件类型
  else {
    if (fromWorkspaceXml) return null;
    runnable = false;
    unsupportedReason = `暂不支持直接映射 IDEA 类型 "${type}" 的运行配置`;
  }

  const id = allocateIdeaId(`idea:${name}`, usedIds);
  const relCwd = relative(workspaceFolder, cwd).replace(/\\/g, '/') || '.';
  return {
    id,
    label: name,
    source: 'idea',
    sourceFile,
    kind: isBackground ? 'service' : 'task',
    type,
    detail,
    detailKind,
    group: null,
    isBackground,
    backgroundMatcher: null,
    dependsOn: [],
    dependsLabels: [],
    dependsOrder: 'parallel',
    cwd,
    relativeCwd: relCwd,
    commandPreview: commandLine,
    runSpec: runnable ? runSpec : null,
    runnable,
    unsupportedReason,
    openUrl: null,
  };
}

/**
 * 将 JetBrains `CompoundRunConfigurationType` 编译为组合栈任务。
 */
function compileIdeaCompoundConfig(cfgNode, ctx, itemByTypeName, itemByName, usedIds) {
  const name = (cfgNode.attrs?.name || '').trim() || 'unnamed-idea-compound';
  const id = allocateIdeaId(`idea-compound:${name}`, usedIds);
  const toRuns = findChildren(cfgNode, 'toRun');

  const memberNames = [];
  const memberIds = [];
  const missingMembers = [];
  for (const tr of toRuns) {
    const mName = (tr.attrs?.name || '').trim();
    const mType = (tr.attrs?.type || '').trim();
    if (!mName) continue;
    memberNames.push(mName);
    const target = (mType && itemByTypeName.get(`${mType}\0${mName}`)) || itemByName.get(mName);
    if (target) {
      memberIds.push(target.id);
    } else {
      missingMembers.push(mName);
    }
  }

  return {
    id,
    label: name,
    source: 'idea',
    sourceFile: ctx.sourceFile,
    kind: 'compound',
    type: 'CompoundRunConfigurationType',
    detail: missingMembers.length > 0 ? `缺少配置: ${missingMembers.join(', ')}` : '',
    detailKind: missingMembers.length > 0 ? 'description' : null,
    group: null,
    isBackground: true,
    backgroundMatcher: null,
    dependsOn: [...memberIds],
    dependsLabels: memberNames,
    dependsOrder: 'parallel',
    cwd: '',
    relativeCwd: '.',
    commandPreview: memberNames.join(' + '),
    runSpec: {
      mode: 'compound',
      preLaunchTaskId: null,
      memberIds,
      stopAll: true,
    },
    runnable: memberIds.length > 0,
    unsupportedReason: memberIds.length === 0 ? '组合中未匹配到有效 IDEA 运行配置' : null,
    openUrl: null,
  };
}

/**
 * 读取指定目录下的共享 JetBrains 运行配置 XML 文件列表。
 */
function collectXmlFilesInDir(dirPath, suffix) {
  if (!existsSync(dirPath)) return [];
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(suffix))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, MAX_RUN_XML_FILES);
  } catch {
    return [];
  }
}

/**
 * 扫描并编译工作区内的全部 JetBrains / IntelliJ IDEA 运行配置。
 * 优先级：`.run/*.run.xml` > `.idea/runConfigurations/*.xml` > `.idea/workspace.xml`（RunManager）。
 *
 * @param {string} workspaceFolder 工作区根绝对路径
 * @param {Set<string>} usedIds 已使用 ID 集合（就地更新）
 * @returns {{
 *   items: object[],
 *   ideaFiles: Array<{file: string, path: string}>,
 *   warnings: Array<{file: string, message: string}>
 * }}
 */
export function loadIdeaConfigurations(workspaceFolder, usedIds) {
  const root = resolve(workspaceFolder);
  const rawRecords = []; // { node, sourceFile, absPath, fromWorkspaceXml }
  const seenKeys = new Set(); // `${type}\0${name}`
  const ideaFilesMap = new Map(); // absPath -> { file, path }
  const warnings = [];

  const registerConfigNodes = (rootNode, sourceFile, absPath, fromWorkspaceXml) => {
    const components = [];
    for (const child of rootNode.children || []) {
      if (child.tag === 'component') {
        components.push(child);
      } else if (child.tag === 'project') {
        for (const sub of child.children || []) {
          if (sub.tag === 'component') components.push(sub);
        }
      } else if (child.tag === 'configuration') {
        components.push({ children: [child] });
      }
    }

    let addedAny = false;
    for (const comp of components) {
      for (const cfg of findChildren(comp, 'configuration')) {
        if (cfg.attrs?.default === 'true' || cfg.attrs?.temporary === 'true') continue;
        const name = (cfg.attrs?.name || '').trim();
        const type = (cfg.attrs?.type || cfg.attrs?.factoryName || '').trim();
        if (!name || !type) continue;
        const dedupeKey = `${type}\0${name}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        rawRecords.push({ node: cfg, sourceFile, absPath, fromWorkspaceXml });
        addedAny = true;
      }
    }
    return addedAny;
  };

  // 1. `.run/*.run.xml`（现代 JetBrains 默认共享配置目录）
  const dotRunDir = join(root, '.run');
  for (const fileName of collectXmlFilesInDir(dotRunDir, '.run.xml')) {
    const absPath = join(dotRunDir, fileName);
    const relFile = `.run/${fileName}`;
    try {
      const st = statSync(absPath);
      if (!st.isFile() || st.size > MAX_IDEA_FILE_BYTES) continue;
      const xml = readFileSync(absPath, 'utf8');
      if (registerConfigNodes(parseXml(xml), relFile, absPath, false)) {
        ideaFilesMap.set(absPath, { file: relFile, path: absPath });
      }
    } catch (err) {
      warnings.push({
        file: relFile,
        message: `解析失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 2. `.idea/runConfigurations/*.xml`（传统 JetBrains 共享配置目录）
  const ideaRunCfgDir = join(root, '.idea', 'runConfigurations');
  for (const fileName of collectXmlFilesInDir(ideaRunCfgDir, '.xml')) {
    const absPath = join(ideaRunCfgDir, fileName);
    const relFile = `.idea/runConfigurations/${fileName}`;
    try {
      const st = statSync(absPath);
      if (!st.isFile() || st.size > MAX_IDEA_FILE_BYTES) continue;
      const xml = readFileSync(absPath, 'utf8');
      if (registerConfigNodes(parseXml(xml), relFile, absPath, false)) {
        ideaFilesMap.set(absPath, { file: relFile, path: absPath });
      }
    } catch (err) {
      warnings.push({
        file: relFile,
        message: `解析失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 3. `.idea/workspace.xml`（仅提取 RunManager 组件）
  const workspaceXmlPath = join(root, '.idea', 'workspace.xml');
  if (existsSync(workspaceXmlPath)) {
    try {
      const st = statSync(workspaceXmlPath);
      if (st.isFile() && st.size <= MAX_WORKSPACE_XML_BYTES) {
        const xml = readFileSync(workspaceXmlPath, 'utf8');
        const slice = extractRunManagerXmlSlice(xml);
        if (slice) {
          if (registerConfigNodes(parseXml(slice), '.idea/workspace.xml', workspaceXmlPath, true)) {
            ideaFilesMap.set(workspaceXmlPath, { file: '.idea/workspace.xml', path: workspaceXmlPath });
          }
        }
      }
    } catch (err) {
      warnings.push({
        file: '.idea/workspace.xml',
        message: `解析失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (rawRecords.length === 0) {
    return { items: [], ideaFiles: [...ideaFilesMap.values()], warnings };
  }

  // 先编译单项配置，再编译 CompoundRunConfigurationType（确保组合栈能准确引用成员 ID）
  const singleItems = [];
  const itemByTypeName = new Map();
  const itemByName = new Map();
  const compoundRecords = [];
  const usedAbsPaths = new Set();

  for (const rec of rawRecords) {
    const type = (rec.node.attrs?.type || '').trim();
    if (type === 'CompoundRunConfigurationType') {
      compoundRecords.push(rec);
      continue;
    }
    try {
      const compiled = compileIdeaSingleConfig(
        rec.node,
        { workspaceFolder: root, sourceFile: rec.sourceFile, fromWorkspaceXml: rec.fromWorkspaceXml },
        usedIds
      );
      if (!compiled) continue;
      singleItems.push(compiled);
      usedAbsPaths.add(rec.absPath);
      itemByTypeName.set(`${type}\0${compiled.label}`, compiled);
      if (!itemByName.has(compiled.label)) itemByName.set(compiled.label, compiled);
    } catch (err) {
      warnings.push({
        file: rec.sourceFile,
        message: `解析失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const compoundItems = [];
  for (const rec of compoundRecords) {
    try {
      const compiled = compileIdeaCompoundConfig(
        rec.node,
        { workspaceFolder: root, sourceFile: rec.sourceFile },
        itemByTypeName,
        itemByName,
        usedIds
      );
      compoundItems.push(compiled);
      usedAbsPaths.add(rec.absPath);
    } catch (err) {
      warnings.push({
        file: rec.sourceFile,
        message: `解析失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const activeIdeaFiles = [...ideaFilesMap.values()].filter((f) => usedAbsPaths.has(f.path));

  return {
    items: [...compoundItems, ...singleItems],
    ideaFiles: activeIdeaFiles,
    warnings,
  };
}
