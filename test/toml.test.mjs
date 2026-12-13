import test from 'node:test';
import assert from 'node:assert/strict';
import { parseToml } from '../lib/toml.mjs';

test('parseToml 正确解析 pyproject.toml 与 Cargo.toml 典型语法结构', () => {
  const sample = `\uFEFF# 顶部注释
[package]
name = "demo-srv"
version = "0.2.0"
edition = '2021'
default-run = "api"
autobins = true
port = 8_080
hex = 0x10
ratio = 1.5e2
released = 2026-12-14T01:30:00Z
notes = """
hello \\
  world "quoted"
line2\\n\\u0041"""
raw = '''
C:\\Users\\demo\\file'''

[dependencies]
axum = { version = "0.8", features = ["macros", "ws"] }
serde.version = "1.0"
serde.features = ["derive"]

[[bin]]
name = "api"
path = "src/main.rs"

[[bin]]
name = "worker"
path = "src/bin/worker.rs"

[tool.poe.tasks]
dev = "uvicorn app.main:app --reload"
test = { cmd = "pytest -q", help = "Run unit tests" }
"lint:all" = [
  "ruff check .",
  "mypy .",
]
`;

  const parsed = parseToml(sample);
  assert.equal(parsed.package.name, 'demo-srv');
  assert.equal(parsed.package.edition, '2021');
  assert.equal(parsed.package.autobins, true);
  assert.equal(parsed.package.port, 8080);
  assert.equal(parsed.package.hex, 16);
  assert.equal(parsed.package.ratio, 150);
  assert.equal(parsed.package.released, '2026-12-14T01:30:00Z');
  assert.equal(parsed.package.notes, 'hello world "quoted"\nline2\nA');
  assert.equal(parsed.package.raw, 'C:\\Users\\demo\\file');

  assert.deepEqual(parsed.dependencies.axum, { version: '0.8', features: ['macros', 'ws'] });
  assert.deepEqual(parsed.dependencies.serde, { version: '1.0', features: ['derive'] });
  assert.deepEqual(parsed.bin, [
    { name: 'api', path: 'src/main.rs' },
    { name: 'worker', path: 'src/bin/worker.rs' },
  ]);
  assert.equal(parsed.tool.poe.tasks.dev, 'uvicorn app.main:app --reload');
  assert.deepEqual(parsed.tool.poe.tasks.test, { cmd: 'pytest -q', help: 'Run unit tests' });
  assert.deepEqual(parsed.tool.poe.tasks['lint:all'], ['ruff check .', 'mypy .']);
});

test('parseToml 防御原型链污染并在语法非法时报告带行号错误', () => {
  const parsed = parseToml(`
[__proto__]
polluted = "yes"
`);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.hasOwn(parsed, '__proto__'), true);

  assert.throws(() => parseToml('[package\nname = "x"'), /第 1 行/);
  assert.throws(() => parseToml('a = "unterminated'), /未闭合/);
  assert.throws(() => parseToml('a = [1, 2'), /未闭合/);
  assert.throws(() => parseToml('a = 1\n[a]\nb = 2'), /已被非表值占用/);
});
