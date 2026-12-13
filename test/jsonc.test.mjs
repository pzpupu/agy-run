import test from 'node:test';
import assert from 'node:assert/strict';
import { parseJsonc } from '../lib/jsonc.mjs';

test('parseJsonc 支持注释、尾逗号与 UTF-8 BOM', () => {
  const raw = `\uFEFF{
    // 单行注释
    "version": "2.0.0",
    /* 多行
       块注释 */
    "tasks": [
      {
        "label": "dev",
        "command": "npm run dev", // 行尾注释
      },
    ],
  }`;

  const parsed = parseJsonc(raw);
  assert.equal(parsed.version, '2.0.0');
  assert.equal(parsed.tasks.length, 1);
  assert.equal(parsed.tasks[0].label, 'dev');
});

test('parseJsonc 不破坏字符串中的 URL、正则与伪注释', () => {
  const raw = `{
    "url": "http://127.0.0.1:5173/admin/",
    "pattern": "^([^\\\\s].*\\\\.go):(\\\\d+): /* keep */",
    "trailing": "a, ] still string",
    "quote": "say \\"hi // keep\\""
  }`;

  const parsed = parseJsonc(raw);
  assert.equal(parsed.url, 'http://127.0.0.1:5173/admin/');
  assert.equal(parsed.pattern, '^([^\\s].*\\.go):(\\d+): /* keep */');
  assert.equal(parsed.trailing, 'a, ] still string');
  assert.equal(parsed.quote, 'say "hi // keep"');
});
