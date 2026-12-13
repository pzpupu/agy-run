/**
 * 零依赖轻量 TOML v1.0 解析器（用于解析 pyproject.toml 与 Cargo.toml）。
 * 职责：
 * 1. 完整支持注释、基础/字面量/多行字符串、数组、内联表、点分键、[table] 与 [[array.of.tables]]；
 * 2. 防御原型链污染（对 __proto__ 等键使用 Object.hasOwn 与 Object.defineProperty 安全读写）；
 * 3. 在语法非法时抛出带行号的 Error，供配置加载器向用户输出清晰告警。
 */

const BARE_KEY_CHAR_RE = /[A-Za-z0-9_-]/;
const MAX_NESTING_DEPTH = 64;

/**
 * 安全设置对象属性（避免 __proto__ 污染原型链，同时保留普通对象语义）。
 *
 * @param {Record<string, unknown>} obj 目标对象
 * @param {string} key 属性名
 * @param {unknown} value 属性值
 */
function safeSetProp(obj, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return;
  }
  obj[key] = value;
}

/**
 * 安全读取对象自有属性。
 *
 * @param {Record<string, unknown>} obj 目标对象
 * @param {string} key 属性名
 * @returns {unknown}
 */
function safeGetProp(obj, key) {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/**
 * 判断对象是否为普通键值表（排除 null 与数组）。
 *
 * @param {unknown} value 待检查值
 * @returns {boolean}
 */
function isPlainTable(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * 将 TOML 文本解析为标准 JavaScript 对象。
 *
 * @param {string} text TOML 源码文本
 * @returns {Record<string, any>} 解析后的根表对象
 */
export function parseToml(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const len = src.length;
  let pos = 0;
  let line = 1;

  const fail = (msg) => {
    throw new Error(`TOML 第 ${line} 行语法错误: ${msg}`);
  };

  const peek = (offset = 0) => (pos + offset < len ? src[pos + offset] : '');

  const advance = () => {
    const ch = src[pos++];
    if (ch === '\n') line += 1;
    return ch;
  };

  const skipSpaces = () => {
    while (pos < len) {
      const ch = src[pos];
      if (ch === ' ' || ch === '\t') {
        pos += 1;
      } else {
        break;
      }
    }
  };

  const skipComment = () => {
    if (src[pos] === '#') {
      while (pos < len && src[pos] !== '\n' && src[pos] !== '\r') {
        pos += 1;
      }
    }
  };

  const skipWsAndComments = () => {
    while (pos < len) {
      const ch = src[pos];
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        pos += 1;
      } else if (ch === '\n') {
        pos += 1;
        line += 1;
      } else if (ch === '#') {
        skipComment();
      } else {
        break;
      }
    }
  };

  const expectLineEnd = () => {
    skipSpaces();
    skipComment();
    if (pos >= len) return;
    if (src[pos] === '\r') {
      pos += 1;
      if (src[pos] === '\n') {
        pos += 1;
        line += 1;
      }
      return;
    }
    if (src[pos] === '\n') {
      pos += 1;
      line += 1;
      return;
    }
    fail(`意外字符 "${src[pos]}"`);
  };

  const readEscapeSequence = () => {
    if (pos >= len) fail('未闭合的字符串转义');
    const esc = advance();
    switch (esc) {
      case 'b': return '\b';
      case 't': return '\t';
      case 'n': return '\n';
      case 'f': return '\f';
      case 'r': return '\r';
      case '"': return '"';
      case '\\': return '\\';
      case 'u':
      case 'U': {
        const digits = esc === 'u' ? 4 : 8;
        const hex = src.slice(pos, pos + digits);
        if (hex.length !== digits || !/^[0-9A-Fa-f]+$/.test(hex)) {
          fail(`非法 Unicode 转义 \\${esc}${hex}`);
        }
        pos += digits;
        const codePoint = parseInt(hex, 16);
        if (codePoint > 0x10FFFF || (codePoint >= 0xD800 && codePoint <= 0xDFFF)) {
          fail(`非法 Unicode 码点 \\${esc}${hex}`);
        }
        return String.fromCodePoint(codePoint);
      }
      default:
        fail(`不支持的转义字符 \\${esc}`);
    }
  };

  const readBasicString = () => {
    const isMultiline = src.slice(pos, pos + 3) === '"""';
    if (isMultiline) {
      pos += 3;
      // 多行字符串紧跟开引号的首个换行需忽略
      if (src[pos] === '\r' && src[pos + 1] === '\n') {
        pos += 2;
        line += 1;
      } else if (src[pos] === '\n') {
        pos += 1;
        line += 1;
      }
      let out = '';
      while (pos < len) {
        if (src.slice(pos, pos + 3) === '"""') {
          let quoteCount = 0;
          while (src[pos + quoteCount] === '"' && quoteCount < 5) quoteCount += 1;
          if (quoteCount >= 3) {
            out += '"'.repeat(quoteCount - 3);
            pos += quoteCount;
            return out;
          }
        }
        const ch = advance();
        if (ch === '\\') {
          // 行尾反斜杠续行：跳过后续所有空白与换行
          let look = pos;
          while (look < len && (src[look] === ' ' || src[look] === '\t')) look += 1;
          if (src[look] === '\r' || src[look] === '\n') {
            while (pos < len && (src[pos] === ' ' || src[pos] === '\t' || src[pos] === '\r' || src[pos] === '\n')) {
              advance();
            }
          } else {
            out += readEscapeSequence();
          }
        } else {
          out += ch;
        }
      }
      fail('未闭合的多行双引号字符串');
    }

    pos += 1; // 跳过 "
    let out = '';
    while (pos < len) {
      const ch = advance();
      if (ch === '"') return out;
      if (ch === '\n' || ch === '\r') fail('单行字符串不允许直接换行');
      if (ch === '\\') {
        out += readEscapeSequence();
      } else {
        out += ch;
      }
    }
    fail('未闭合的双引号字符串');
  };

  const readLiteralString = () => {
    const isMultiline = src.slice(pos, pos + 3) === "'''";
    if (isMultiline) {
      pos += 3;
      if (src[pos] === '\r' && src[pos + 1] === '\n') {
        pos += 2;
        line += 1;
      } else if (src[pos] === '\n') {
        pos += 1;
        line += 1;
      }
      let out = '';
      while (pos < len) {
        if (src.slice(pos, pos + 3) === "'''") {
          let quoteCount = 0;
          while (src[pos + quoteCount] === "'" && quoteCount < 5) quoteCount += 1;
          if (quoteCount >= 3) {
            out += "'".repeat(quoteCount - 3);
            pos += quoteCount;
            return out;
          }
        }
        out += advance();
      }
      fail('未闭合的多行单引号字符串');
    }

    pos += 1; // 跳过 '
    let out = '';
    while (pos < len) {
      const ch = advance();
      if (ch === "'") return out;
      if (ch === '\n' || ch === '\r') fail('单行字面量字符串不允许直接换行');
      out += ch;
    }
    fail('未闭合的单引号字符串');
  };

  const readSimpleKey = () => {
    skipSpaces();
    const ch = peek();
    if (ch === '"') {
      if (src.slice(pos, pos + 3) === '"""') fail('键名不支持多行字符串');
      return readBasicString();
    }
    if (ch === "'") {
      if (src.slice(pos, pos + 3) === "'''") fail('键名不支持多行字面量字符串');
      return readLiteralString();
    }
    const start = pos;
    while (pos < len && BARE_KEY_CHAR_RE.test(src[pos])) {
      pos += 1;
    }
    if (pos === start) fail(`期望键名，遇到 "${ch || 'EOF'}"`);
    return src.slice(start, pos);
  };

  const readKeyPath = () => {
    const segments = [readSimpleKey()];
    while (true) {
      skipSpaces();
      if (peek() !== '.') break;
      pos += 1;
      segments.push(readSimpleKey());
    }
    return segments;
  };

  const readArray = (depth) => {
    if (depth > MAX_NESTING_DEPTH) fail('嵌套深度超出限制');
    pos += 1; // 跳过 [
    const arr = [];
    while (true) {
      skipWsAndComments();
      if (pos >= len) fail('未闭合的数组 "["');
      if (src[pos] === ']') {
        pos += 1;
        return arr;
      }
      arr.push(readValue(depth + 1));
      skipWsAndComments();
      if (pos >= len) fail('未闭合的数组 "["');
      if (src[pos] === ',') {
        pos += 1;
        continue;
      }
      if (src[pos] === ']') {
        pos += 1;
        return arr;
      }
      fail(`数组中期望 "," 或 "]"，遇到 "${src[pos] || 'EOF'}"`);
    }
  };

  const readInlineTable = (depth) => {
    if (depth > MAX_NESTING_DEPTH) fail('嵌套深度超出限制');
    pos += 1; // 跳过 {
    const tbl = {};
    while (true) {
      skipWsAndComments();
      if (pos >= len) fail('未闭合的内联表 "{"');
      if (src[pos] === '}') {
        pos += 1;
        return tbl;
      }
      const keyPath = readKeyPath();
      skipSpaces();
      if (src[pos] !== '=') fail(`内联表中期望 "="，遇到 "${src[pos] || 'EOF'}"`);
      pos += 1;
      skipSpaces();
      const val = readValue(depth + 1);
      assignKeyPath(tbl, keyPath, val);
      skipWsAndComments();
      if (pos >= len) fail('未闭合的内联表 "{"');
      if (src[pos] === ',') {
        pos += 1;
        continue;
      }
      if (src[pos] === '}') {
        pos += 1;
        return tbl;
      }
      fail(`内联表中期望 "," 或 "}"，遇到 "${src[pos] || 'EOF'}"`);
    }
  };

  const readBareValue = () => {
    const start = pos;
    while (pos < len) {
      const ch = src[pos];
      if (ch === '\n' || ch === '\r' || ch === '#' || ch === ',' || ch === ']' || ch === '}') {
        break;
      }
      pos += 1;
    }
    const raw = src.slice(start, pos).trim();
    if (!raw) fail('缺少键值');
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (raw === 'inf' || raw === '+inf') return Infinity;
    if (raw === '-inf') return -Infinity;
    if (raw === 'nan' || raw === '+nan' || raw === '-nan') return NaN;

    // 日期时间（RFC 3339）保留原字符串
    if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/i.test(raw)
      || /^\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw)) {
      return raw;
    }

    // 进制整数（0x / 0o / 0b）
    if (/^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/.test(raw)) {
      return parseInt(raw.slice(2).replace(/_/g, ''), 16);
    }
    if (/^0o[0-7](?:_?[0-7])*$/.test(raw)) {
      return parseInt(raw.slice(2).replace(/_/g, ''), 8);
    }
    if (/^0b[01](?:_?[01])*$/.test(raw)) {
      return parseInt(raw.slice(2).replace(/_/g, ''), 2);
    }

    // 十进制整数
    if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)$/.test(raw)) {
      return Number(raw.replace(/_/g, ''));
    }

    // 浮点数
    if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?$/.test(raw)
      && (raw.includes('.') || /[eE]/.test(raw))) {
      return Number(raw.replace(/_/g, ''));
    }

    fail(`无法识别的 TOML 值 "${raw}"`);
  };

  const readValue = (depth = 0) => {
    skipSpaces();
    if (pos >= len) fail('期望值，遇到文件末尾');
    const ch = src[pos];
    if (ch === '"') return readBasicString();
    if (ch === "'") return readLiteralString();
    if (ch === '[') return readArray(depth);
    if (ch === '{') return readInlineTable(depth);
    return readBareValue();
  };

  const ensureTableAtPath = (root, segments, isArrayTable) => {
    let cursor = root;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      const isLast = i === segments.length - 1;
      const existing = safeGetProp(cursor, seg);

      if (isLast && isArrayTable) {
        if (existing === undefined) {
          const arr = [];
          safeSetProp(cursor, seg, arr);
          const item = {};
          arr.push(item);
          return item;
        }
        if (!Array.isArray(existing)) {
          fail(`表数组 [[${segments.join('.')}]] 与已有非数组字段冲突`);
        }
        const item = {};
        existing.push(item);
        return item;
      }

      if (existing === undefined) {
        const next = {};
        safeSetProp(cursor, seg, next);
        cursor = next;
      } else if (Array.isArray(existing)) {
        if (existing.length === 0 || !isPlainTable(existing[existing.length - 1])) {
          fail(`路径 "${segments.slice(0, i + 1).join('.')}" 无法作为表展开`);
        }
        cursor = existing[existing.length - 1];
      } else if (isPlainTable(existing)) {
        cursor = existing;
      } else {
        fail(`路径 "${segments.slice(0, i + 1).join('.')}" 已被非表值占用`);
      }
    }
    return cursor;
  };

  const assignKeyPath = (target, segments, value) => {
    let cursor = target;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      const existing = safeGetProp(cursor, seg);
      if (existing === undefined) {
        const next = {};
        safeSetProp(cursor, seg, next);
        cursor = next;
      } else if (isPlainTable(existing)) {
        cursor = existing;
      } else {
        fail(`点分键 "${segments.join('.')}" 与已有非表值冲突`);
      }
    }
    safeSetProp(cursor, segments[segments.length - 1], value);
  };

  const root = {};
  let currentTable = root;

  while (pos < len) {
    skipWsAndComments();
    if (pos >= len) break;

    if (src[pos] === '[') {
      const isArrayTable = src[pos + 1] === '[';
      pos += isArrayTable ? 2 : 1;
      const keyPath = readKeyPath();
      skipSpaces();
      if (isArrayTable) {
        if (src[pos] !== ']' || src[pos + 1] !== ']') {
          fail('未闭合的数组表头 "]]"');
        }
        pos += 2;
      } else {
        if (src[pos] !== ']') {
          fail('未闭合的表头 "]"');
        }
        pos += 1;
      }
      expectLineEnd();
      currentTable = ensureTableAtPath(root, keyPath, isArrayTable);
      continue;
    }

    const keyPath = readKeyPath();
    skipSpaces();
    if (src[pos] !== '=') {
      fail(`键 "${keyPath.join('.')}" 后缺少 "="`);
    }
    pos += 1;
    skipSpaces();
    const val = readValue();
    expectLineEnd();
    assignKeyPath(currentTable, keyPath, val);
  }

  return root;
}
