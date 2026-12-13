/**
 * 轻量零依赖 JSONC 解析器。
 * 职责：在保留换行符的前提下剥离单行注释（//）、块注释（/* ... *\/）与悬空尾逗号，
 * 同时避免误伤字符串字面量内的 URL（如 http://...）和转义字符。
 */

/**
 * 剥离 JSONC 文本中的注释，并保持原有行数不变以便 JSON.parse 报错行号准确。
 *
 * @param {string} input 原始 JSONC 文本（支持 UTF-8 BOM）
 * @returns {string} 去除注释后的文本
 */
export function stripJsonComments(input) {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  let out = '';
  let i = 0;
  let inString = false;

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    // 单行注释：跳至行尾，保留换行符
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    // 块注释：仅保留内部换行符以维持行号对齐
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 2;
          break;
        }
        if (text[i] === '\n' || text[i] === '\r') {
          out += text[i];
        }
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * 剥离已去注释 JSON 文本中的对象/数组悬空尾逗号（不触碰字符串内部）。
 *
 * @param {string} text 已去除注释的文本
 * @returns {string} 标准 JSON 文本
 */
export function stripTrailingCommas(text) {
  let out = '';
  let i = 0;
  let inString = false;

  while (i < text.length) {
    const ch = text[i];

    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) {
        j += 1;
      }
      if (text[j] === '}' || text[j] === ']') {
        i += 1;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * 解析 JSONC 字符串为 JS 对象。
 *
 * @param {string} input JSONC 原文
 * @returns {unknown} 解析结果
 * @throws {SyntaxError} 当输入不是合法 JSONC 时抛出标准解析错误
 */
export function parseJsonc(input) {
  const normalized = stripTrailingCommas(stripJsonComments(String(input ?? '')));
  return JSON.parse(normalized);
}
