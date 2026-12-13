/**
 * 跨平台 Shell 参数安全引用与后台服务/监听任务启发式判定工具（零依赖）。
 * 职责：
 * 1. 按当前平台与引用策略将参数安全转义为 POSIX Shell 或 Windows cmd.exe 命令行片段；
 * 2. 统一判断多语言/多构建工具命令（Node / Make / Just / Python / Rust / Go / Java / Docker / Flutter 等）
 *    是否属于常驻后台服务或监听模式（决定归入「服务」分组并以 isBackground 启动）。
 */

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

const ONE_SHOT_NAME_PREFIX_RE = /^(?:build|compile|bundle|dist|clean|lint|format|fmt|check|typecheck|type-check|tsc|gen|generate|codegen|migrate|seed|deploy|publish|release|pack|package|install|uninstall|sync|doctor|validate|verify|clippy|analyze|bench|coverage)(?:$|[\s:._-])/;
const BG_NAME_PREFIX_RE = /^(?:dev|start|serve|server|preview|watch|storybook|runserver|bootrun|quarkusdev)(?:$|[\s:._-])/;
const BG_NAME_TOKEN_RE = /(?:^|[\s:._-])(?:watch|serve|server|preview|storybook|studio|runserver|bootrun|quarkusdev)(?:$|[\s:._-])/;
const BG_NAME_DEV_SUFFIX_RE = /[\s:._-]dev$/;

const BG_CMD_PATTERNS = [
  // 通用监听/热更新标志与工具
  /(?:^|\s)(?:--watch(?:=|\s|$)|--hot(?:\s|$))/,
  /\b(?:nodemon|ts-node-dev|webpack-dev-server|start-storybook|http-server|live-server|concurrently)\b/,
  /(?:^|[;&|]\s*)(?:exec\s+)?(?:air|reflex|watchexec|entr|realize|wgo)(?:\s|$)/,
  // JS / TS / Deno 框架服务
  /\b(?:tsx|cargo)\s+watch\b/,
  /\b(?:next|nuxt|astro|remix|react-router|rsbuild|storybook|vitepress|vuepress|wrangler|svelte-kit)\s+(?:dev|start|preview)\b/,
  /\b(?:webpack|rspack)\s+serve\b/,
  /\bdocusaurus\s+start\b/,
  /\bnest\s+start\b/,
  /\bexpo\s+start\b/,
  /\bprisma\s+studio\b/,
  /\bdeno\s+serve\b/,
  /(?:^|\s)vite(?:\s+preview)?(?:\s+(?!build\b|optimize\b|--help\b|--version\b|-h\b|-v\b)|$)/,
  // Python 服务与开发监听
  /\b(?:uvicorn|hypercorn|daphne|gunicorn|granian)\b/,
  /\bmanage\.py\s+runserver\b/,
  /\bflask\b[^\n]*\s+run(?:\s|$)/,
  /\bfastapi\s+(?:dev|run)\b/,
  /\bstreamlit\s+run\b/,
  /\bcelery\b[^\n]*\s+(?:worker|beat)\b/,
  /\b(?:jupyter|jupyter-lab|jupyter-notebook)\s+(?:lab|notebook)\b/,
  /\bmkdocs\s+serve\b/,
  /\bpytest\b[^\n]*\s(?:-f|--looponfail)(?:\s|$)/,
  // Rust / Go / 静态站点服务
  /\b(?:trunk|dx|mdbook|zola|leptos)\s+(?:serve|watch)\b/,
  /\btauri\s+dev\b/,
  /\bhugo\s+server\b/,
  /\bjekyll\s+serve\b/,
  // Java / Kotlin / Flutter / PHP / Ruby / Elixir
  /\b(?:bootRun|spring-boot:run|quarkus:dev|quarkusDev)\b/,
  /\bflutter\s+run\b/,
  /\bphp\s+(?:artisan\s+serve|-S\s)/,
  /\brails\s+(?:s|server)\b/,
  /\bmix\s+phx\.server\b/,
  // Docker Compose 前台启动（排除 -d / --detach 后台一次性拉起）
  /\bdocker(?:\s+|-)compose\b[^\n]*\bup\b(?![^\n]*(?:\s-d\b|\s--detach\b))/,
];

/**
 * 判断自动发现的脚本/目标/命令是否属于常驻后台服务或监听任务（归入「服务」分组并以 isBackground 启动）。
 *
 * @param {string} name 任务/脚本名称
 * @param {string} [commandText=''] 底层执行命令或配方文本
 * @returns {boolean}
 */
export function isBackgroundCommand(name, commandText = '') {
  const normName = String(name || '').trim().toLowerCase();
  const cmd = String(commandText || '').trim();
  if (!normName && !cmd) return false;

  if (normName) {
    if (BG_NAME_TOKEN_RE.test(normName)) return true;
    if (BG_NAME_PREFIX_RE.test(normName)) return true;
    if (BG_NAME_DEV_SUFFIX_RE.test(normName) && !ONE_SHOT_NAME_PREFIX_RE.test(normName)) return true;
  }
  if (cmd && BG_CMD_PATTERNS.some((re) => re.test(cmd))) return true;
  return false;
}

/**
 * 判断 package.json 单条脚本是否属于常驻后台服务/监听任务（向后兼容旧导出名）。
 *
 * @param {string} scriptName 脚本名
 * @param {string} scriptCommand 脚本内容
 * @returns {boolean}
 */
export function isBackgroundPackageScript(scriptName, scriptCommand) {
  return isBackgroundCommand(scriptName, scriptCommand);
}
