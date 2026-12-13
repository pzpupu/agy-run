import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectPythonRunner,
  parseJustfileRecipes,
  parseMakefileTargets,
  parseTaskfileTasks,
} from '../lib/project-discovery.mjs';
import { ProcessManager } from '../lib/process-manager.mjs';
import { loadWorkspaceConfig } from '../lib/vscode-config.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-disc-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('Makefile 自动发现支持 .PHONY、## 注释、配方预览并过滤变量/模式规则/文件产物', () => {
  const targets = parseMakefileTargets(`
.PHONY: dev build test docker/up
APP := demo
CFLAGS ?= -O2

define HELPER_MACRO
fake_target:
\techo should be ignored
endef

dev: ## Start API with hot reload
\t@echo "Booting $(APP)..."
\tair -c .air.toml

## Run full test suite
test:
\tgo test ./...

build: ENV = production
build:
\tgo build -o bin/app ./cmd/api

docker/up:
\tdocker compose up

bin/app: main.go
\tgo build -o bin/app .

main.o: main.c
\tcc -c main.c

_private:
\techo hidden

%.o: %.c
\tcc -c $< -o $@
`);

  assert.deepEqual(targets.map((t) => t.name), ['dev', 'test', 'build', 'docker/up']);
  assert.equal(targets[0].doc, 'Start API with hot reload');
  assert.deepEqual(targets[0].recipes, ['echo "Booting $(APP)..."', 'air -c .air.toml']);
  assert.equal(targets[1].doc, 'Run full test suite');

  withTempDir((dir) => {
    writeFileSync(join(dir, 'Makefile'), `
.PHONY: dev build compose-up compose-bg
dev: ## Start local server
\t@echo "Starting..."
\tuvicorn app.main:app --reload

build:
\tpython3 -m build

compose-up:
\tdocker compose up

compose-bg:
\tdocker compose up -d
`);
    const cfg = loadWorkspaceConfig(dir);
    assert.equal(cfg.warnings.length, 0);
    assert.equal(cfg.files.discovered.length, 1);
    assert.equal(cfg.files.discovered[0].file, 'Makefile');

    const byId = new Map(cfg.items.map((i) => [i.id, i]));
    assert.equal(byId.get('make:dev').kind, 'service');
    assert.equal(byId.get('make:dev').detail, 'Start local server');
    assert.equal(byId.get('make:dev').detailKind, 'description');
    assert.equal(byId.get('make:dev').commandPreview, 'make dev');

    assert.equal(byId.get('make:build').kind, 'task');
    assert.equal(byId.get('make:build').detail, 'python3 -m build');
    assert.equal(byId.get('make:build').detailKind, 'command');

    assert.equal(byId.get('make:compose-up').kind, 'service');
    assert.equal(byId.get('make:compose-bg').kind, 'task');
  });

  // GNUmakefile 显式携带 -f GNUmakefile（兼容 macOS BSD make）
  withTempDir((dir) => {
    writeFileSync(join(dir, 'GNUmakefile'), 'hello:\n\techo hi\n');
    const cfg = loadWorkspaceConfig(dir);
    assert.equal(cfg.items[0].commandPreview, 'make -f GNUmakefile hello');
  });
});

test('justfile 与 Taskfile.yml 自动发现跳过私有项、必填参数配方与不匹配平台', () => {
  const justRecipes = parseJustfileRecipes(`
set dotenv-load
alias d := dev

# Start dev watcher
dev port="3000":
  cargo watch -x "run -- --port {{port}}"

# Requires env argument -> should be skipped
deploy env:
  ./deploy.sh {{env}}

[private]
secret:
  echo no

_internal:
  echo no

[windows]
win-only:
  dir

@test *args:
  cargo test {{args}}
`, 'darwin');

  assert.deepEqual(justRecipes.map((r) => r.name), ['dev', 'test']);
  assert.equal(justRecipes[0].doc, 'Start dev watcher');

  const taskfileTasks = parseTaskfileTasks(`
version: '3'
tasks:
  dev:
    desc: Start dev server
    cmds:
      - air
  lint: golangci-lint run
  _hidden:
    cmds:
      - echo hidden
  helper:
    internal: true
    cmds:
      - echo internal
`);
  assert.deepEqual(taskfileTasks.map((t) => t.name), ['dev', 'lint']);
  assert.equal(taskfileTasks[0].desc, 'Start dev server');
  assert.deepEqual(taskfileTasks[1].cmds, ['golangci-lint run']);
});

test('pyproject.toml 自动探测工具链并识别任务表、控制台入口、Django/pytest/ruff', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'uv.lock'), 'version = 1\n');
    writeFileSync(join(dir, 'manage.py'), '#!/usr/bin/env python\n');
    writeFileSync(join(dir, 'pyproject.toml'), `
[project]
name = "demo-py"
version = "0.1.0"
dependencies = ["django>=5.0", "pytest>=8.0", "ruff>=0.6"]

[project.scripts]
demo-cli = "demo.cli:main"

[tool.poe.tasks]
dev = { cmd = "uvicorn app.main:app --reload", help = "Start FastAPI dev server" }
_helper = "echo skip"

[tool.pdm.scripts]
pre_build = "rm -rf dist"
build = "python -m build"
post_build = "echo done"

[tool.hatch.envs.docs.scripts]
serve = "mkdocs serve"
`);

    const cfg = loadWorkspaceConfig(dir);
    assert.equal(cfg.warnings.length, 0);
    assert.equal(cfg.files.discovered.some((f) => f.file === 'pyproject.toml'), true);

    const byId = new Map(cfg.items.map((i) => [i.id, i]));
    assert.equal(byId.get('pyproject:dev').commandPreview, 'uv run poe dev');
    assert.equal(byId.get('pyproject:dev').kind, 'service');
    assert.equal(byId.get('pyproject:dev').detail, 'Start FastAPI dev server');
    assert.equal(byId.get('pyproject:dev').detailKind, 'description');

    assert.equal(byId.has('pyproject:_helper'), false);
    assert.equal(byId.has('pyproject:pre_build'), false);
    assert.equal(byId.has('pyproject:post_build'), false);
    assert.equal(byId.get('pyproject:build').commandPreview, 'pdm run build');
    assert.equal(byId.get('pyproject:docs:serve').commandPreview, 'hatch run docs:serve');
    assert.equal(byId.get('pyproject:docs:serve').kind, 'service');

    assert.equal(byId.get('pyproject:demo-cli').commandPreview, 'uv run demo-cli');
    assert.equal(byId.get('pyproject:runserver').commandPreview, 'uv run python manage.py runserver');
    assert.equal(byId.get('pyproject:runserver').kind, 'service');
    assert.equal(byId.get('pyproject:pytest').commandPreview, 'uv run pytest');
    assert.equal(byId.get('pyproject:ruff').commandPreview, 'uv run ruff check .');
  });

  // 校验本地 .venv 与极简 pyproject.toml 兜底 main.py
  withTempDir((dir) => {
    const venvBin = process.platform === 'win32' ? join(dir, '.venv', 'Scripts') : join(dir, '.venv', 'bin');
    mkdirSync(venvBin, { recursive: true });
    writeFileSync(join(venvBin, process.platform === 'win32' ? 'python.exe' : 'python'), '');
    writeFileSync(join(dir, 'main.py'), 'print("ok")\n');
    writeFileSync(join(dir, 'pyproject.toml'), '[project]\nname = "mini"\n');

    const py = detectPythonRunner(dir, {});
    assert.equal(py.runner, 'venv');
    const cfg = loadWorkspaceConfig(dir);
    assert.equal(cfg.items.length, 1);
    assert.equal(cfg.items[0].id, 'pyproject:run');
    assert.match(cfg.items[0].commandPreview, /main\.py$/);
  });

  // 语法损坏的 pyproject.toml 报警告并保留文件入口
  withTempDir((dir) => {
    writeFileSync(join(dir, 'pyproject.toml'), '[project\nname = "broken"');
    const cfg = loadWorkspaceConfig(dir);
    assert.equal(cfg.warnings.length, 1);
    assert.equal(cfg.warnings[0].file, 'pyproject.toml');
    assert.equal(cfg.files.discovered[0].file, 'pyproject.toml');
  });
});

test('Cargo.toml 支持单包服务端识别、纯库跳过 cargo run、多 bin 及 Workspace 成员（含越界路径拦截）', () => {
  // 1. 单包 Web 服务端 crate
  withTempDir((dir) => {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/main.rs'), 'fn main() {}\n');
    writeFileSync(join(dir, 'Cargo.toml'), `
[package]
name = "web-api"
version = "0.1.0"

[dependencies]
axum = "0.8"
`);
    const cfg = loadWorkspaceConfig(dir);
    const byId = new Map(cfg.items.map((i) => [i.id, i]));
    assert.equal(byId.get('cargo:run').commandPreview, 'cargo run');
    assert.equal(byId.get('cargo:run').kind, 'service');
    assert.equal(byId.get('cargo:test').commandPreview, 'cargo test');
    assert.equal(byId.get('cargo:build').commandPreview, 'cargo build');
    assert.equal(byId.get('cargo:check').commandPreview, 'cargo check');
  });

  // 2. 纯 library crate（无 main.rs 与 [[bin]]）不生成会失败的 cargo run
  withTempDir((dir) => {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n');
    writeFileSync(join(dir, 'Cargo.toml'), '[package]\nname = "core-lib"\nversion = "0.1.0"\n');
    const cfg = loadWorkspaceConfig(dir);
    assert.deepEqual(cfg.items.map((i) => i.id), ['cargo:test', 'cargo:build', 'cargo:check']);
  });

  // 2b. 显式 [[bin]] 重命名 src/main.rs 时按路径去重，不生成不存在的包名二进制目标
  withTempDir((dir) => {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/main.rs'), 'fn main() {}\n');
    writeFileSync(join(dir, 'Cargo.toml'), `
[package]
name = "my-package"
version = "0.1.0"

[[bin]]
name = "my-cli"
path = "src/main.rs"
`);
    const cfg = loadWorkspaceConfig(dir);
    assert.deepEqual(cfg.items.map((i) => i.id), ['cargo:run', 'cargo:test', 'cargo:build', 'cargo:check']);
    assert.equal(cfg.items[0].commandPreview, 'cargo run');
  });

  // 3. Cargo Workspace：自动发现子二进制成员并拦截 ../ 越界成员
  withTempDir((dir) => {
    mkdirSync(join(dir, 'crates/api/src'), { recursive: true });
    mkdirSync(join(dir, 'crates/libcore/src'), { recursive: true });
    writeFileSync(join(dir, 'crates/api/src/main.rs'), 'fn main() {}\n');
    writeFileSync(join(dir, 'crates/api/Cargo.toml'), `
[package]
name = "api-srv"
version = "0.1.0"

[dependencies]
tonic = "0.12"
`);
    writeFileSync(join(dir, 'crates/libcore/src/lib.rs'), '');
    writeFileSync(join(dir, 'crates/libcore/Cargo.toml'), '[package]\nname = "libcore"\nversion = "0.1.0"\n');
    writeFileSync(join(dir, 'Cargo.toml'), `
[workspace]
members = ["crates/*", "../outside-escape"]
`);

    const cfg = loadWorkspaceConfig(dir);
    const byId = new Map(cfg.items.map((i) => [i.id, i]));
    assert.equal(byId.get('cargo:run: api-srv').commandPreview, 'cargo run -p api-srv');
    assert.equal(byId.get('cargo:run: api-srv').kind, 'service');
    assert.equal(byId.has('cargo:run: libcore'), false);
    assert.equal(byId.has('cargo:test'), true);
  });
});

test('go.mod、pom.xml、build.gradle.kts、deno.jsonc、composer.json、pubspec.yaml 与 compose.yml 自动发现', () => {
  // Go
  withTempDir((dir) => {
    mkdirSync(join(dir, 'cmd/api'), { recursive: true });
    mkdirSync(join(dir, 'cmd/migrate'), { recursive: true });
    writeFileSync(join(dir, 'cmd/api/main.go'), 'package main\n');
    writeFileSync(join(dir, 'cmd/migrate/main.go'), 'package main\n');
    writeFileSync(join(dir, 'go.mod'), 'module example.com/app\nrequire github.com/gin-gonic/gin v1.10.0\n');
    const cfg = loadWorkspaceConfig(dir);
    const byId = new Map(cfg.items.map((i) => [i.id, i]));
    assert.equal(byId.get('go:run: api').commandPreview, 'go run ./cmd/api');
    assert.equal(byId.get('go:run: api').kind, 'service');
    assert.equal(byId.get('go:test').commandPreview, 'go test ./...');
    assert.equal(byId.get('go:build').commandPreview, 'go build ./...');
  });

  // Maven & Gradle
  withTempDir((dir) => {
    writeFileSync(join(dir, process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw'), '');
    writeFileSync(join(dir, 'pom.xml'), '<project><dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>');
    const cfg = loadWorkspaceConfig(dir);
    const byId = new Map(cfg.items.map((i) => [i.id, i]));
    const mvnBin = process.platform === 'win32' ? 'mvnw.cmd' : './mvnw';
    assert.equal(byId.get('maven:spring-boot:run').commandPreview, `${mvnBin} spring-boot:run`);
    assert.equal(byId.get('maven:spring-boot:run').kind, 'service');
    assert.equal(byId.get('maven:test').commandPreview, `${mvnBin} test`);
  });

  withTempDir((dir) => {
    writeFileSync(join(dir, 'build.gradle.kts'), 'plugins { id("org.springframework.boot") version "3.3.0" }');
    const cfg = loadWorkspaceConfig(dir);
    const byId = new Map(cfg.items.map((i) => [i.id, i]));
    assert.equal(byId.get('gradle:bootRun').commandPreview, 'gradle bootRun');
    assert.equal(byId.get('gradle:bootRun').kind, 'service');
  });

  // Deno, Composer, Flutter pubspec, Docker Compose
  withTempDir((dir) => {
    writeFileSync(join(dir, 'deno.jsonc'), '{ /* comment */ "tasks": { "dev": "deno serve main.ts", "check": { "command": "deno check .", "description": "Type check" } } }');
    writeFileSync(join(dir, 'composer.json'), JSON.stringify({ scripts: { serve: 'php artisan serve', 'post-install-cmd': 'echo skip' } }));
    writeFileSync(join(dir, 'pubspec.yaml'), 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\n');
    writeFileSync(join(dir, 'compose.yml'), 'services:\n  db:\n    image: postgres:16\n');

    const cfg = loadWorkspaceConfig(dir);
    const byId = new Map(cfg.items.map((i) => [i.id, i]));
    assert.equal(byId.get('deno:dev').commandPreview, 'deno task dev');
    assert.equal(byId.get('deno:dev').kind, 'service');
    assert.equal(byId.get('deno:check').detailKind, 'description');
    assert.equal(byId.get('composer:serve').commandPreview, 'composer run-script serve');
    assert.equal(byId.get('composer:serve').kind, 'service');
    assert.equal(byId.has('composer:post-install-cmd'), false);
    assert.equal(byId.get('pubspec:run').commandPreview, 'flutter run');
    assert.equal(byId.get('pubspec:run').kind, 'service');
    assert.equal(byId.get('compose:up').commandPreview, 'docker compose up');
    assert.equal(byId.get('compose:up').kind, 'service');
    assert.equal(byId.get('compose:down').kind, 'task');
  });

  // 纯 Dart 单入口（文件名与包名不同）：必须显式传递 bin/<file>.dart
  withTempDir((dir) => {
    mkdirSync(join(dir, 'bin'), { recursive: true });
    writeFileSync(join(dir, 'bin/server.dart'), 'void main() {}\n');
    writeFileSync(join(dir, 'pubspec.yaml'), 'name: example\n');
    const cfg = loadWorkspaceConfig(dir);
    const byId = new Map(cfg.items.map((i) => [i.id, i]));
    assert.equal(byId.get('pubspec:run').commandPreview, 'dart run bin/server.dart');
  });
});

test('多生态清单共存时仅对重名标签补短来源前缀消歧，且 .vscode/tasks.json 优先级覆盖全部自动发现', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      scripts: { dev: 'vite', build: 'vite build' },
    }));
    writeFileSync(join(dir, 'Makefile'), '.PHONY: build deploy\nbuild:\n\techo make build\ndeploy:\n\techo deploy\n');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/main.rs'), 'fn main() {}\n');
    writeFileSync(join(dir, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\n');

    const cfg = loadWorkspaceConfig(dir);
    assert.deepEqual(cfg.files.discovered.map((f) => f.file), ['package.json', 'Makefile', 'Cargo.toml']);

    const byId = new Map(cfg.items.map((i) => [i.id, i]));
    // 跨来源重名的 build 自动消歧，非重名的 dev / deploy / check 保持简洁原名
    assert.equal(byId.get('pkg:build').label, 'pnpm: build');
    assert.equal(byId.get('make:build').label, 'make: build');
    assert.equal(byId.get('cargo:build').label, 'cargo: build');
    assert.equal(byId.get('pkg:dev').label, 'dev');
    assert.equal(byId.get('make:deploy').label, 'deploy');
    assert.equal(byId.get('cargo:check').label, 'check');

    // 新增 .vscode/tasks.json 后，自动发现整体退让
    mkdirSync(join(dir, '.vscode'), { recursive: true });
    writeFileSync(join(dir, '.vscode/tasks.json'), JSON.stringify({
      version: '2.0.0',
      tasks: [{ label: 'custom', type: 'shell', command: 'echo ok' }],
    }));
    const withTasks = loadWorkspaceConfig(dir);
    assert.equal(withTasks.files.discovered.length, 0);
    assert.equal(withTasks.files.packageJson, null);
    assert.deepEqual(withTasks.items.map((i) => i.id), ['task:custom']);
  });
});

test('ProcessManager 热监听 Makefile 变更并在 POSIX 下可直接执行 Makefile 目标', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-pm-make-'));
  writeFileSync(join(dir, 'Makefile'), '.PHONY: greet\ngreet:\n\t@echo MAKE_OK_V1\n');

  const pm = new ProcessManager({ baseEnv: process.env, enableExternal: false });
  try {
    const snap1 = pm.getWorkspaceSnapshot(dir);
    assert.deepEqual(snap1.items.map((i) => i.id), ['make:greet']);
    assert.equal(snap1.items[0].sourceFile, 'Makefile');

    if (process.platform !== 'win32') {
      const run = await pm.startItem(dir, 'make:greet');
      assert.equal(run.status, 'succeeded');
      const logs = pm.getLogs(dir, 'make:greet');
      assert.equal(logs.some((l) => l.text.includes('MAKE_OK_V1')), true);
    }

    const updated = new Promise((resolveUpdate, rejectUpdate) => {
      const timer = setTimeout(() => rejectUpdate(new Error('等待 Makefile 热刷新超时')), 2500);
      const onUpdate = (evt) => {
        if (evt.workspaceFolder === pm.normalizeWorkspace(dir)) {
          clearTimeout(timer);
          pm.off('workspace-updated', onUpdate);
          resolveUpdate();
        }
      };
      pm.on('workspace-updated', onUpdate);
    });

    writeFileSync(join(dir, 'Makefile'), '.PHONY: greet lint\ngreet:\n\t@echo MAKE_OK_V2\nlint:\n\t@echo LINT\n');
    await updated;
    const snap2 = pm.getWorkspaceSnapshot(dir);
    assert.deepEqual(snap2.items.map((i) => i.id), ['make:greet', 'make:lint']);
  } finally {
    await pm.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
