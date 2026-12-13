import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectPackageManager,
  isBackgroundPackageScript,
  loadWorkspaceConfig,
  quoteShellArg,
} from '../lib/vscode-config.mjs';

function withTempWorkspace(setupFn, testFn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-cfg-'));
  try {
    mkdirSync(join(dir, '.vscode'), { recursive: true });
    setupFn(dir);
    return testFn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('loadWorkspaceConfig 正确解析 tasks.json 与 launch.json 完整场景', () => {
  withTempWorkspace(
    (dir) => {
      mkdirSync(join(dir, 'apps/client'), { recursive: true });
      writeFileSync(
        join(dir, 'apps/client/pubspec.yaml'),
        'name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n'
      );

      writeFileSync(
        join(dir, '.vscode/tasks.json'),
        `{
          // 项目任务配置
          "version": "2.0.0",
          "inputs": [{ "id": "port", "type": "promptString", "default": "8080" }],
          "tasks": [
            {
              "label": "infra: up",
              "type": "shell",
              "command": "docker compose up -d --wait",
              "options": { "cwd": "\${workspaceFolder}" },
            },
            {
              "label": "api",
              "type": "shell",
              "command": "go run ./cmd/api",
              "dependsOn": ["infra: up"],
              "isBackground": true,
              "options": {
                "cwd": "\${workspaceFolder}/services/api",
                "env": { "PORT": "\${input:port}", "MODE": "\${env:CUSTOM_MODE}" }
              },
              "problemMatcher": {
                "background": {
                  "activeOnStart": true,
                  "beginsPattern": "starting",
                  "endsPattern": "ready"
                }
              }
            },
            {
              "label": "admin: dev",
              "type": "npm",
              "script": "dev",
              "path": "apps/admin",
              "isBackground": true,
              "problemMatcher": {
                "background": { "endsPattern": "Local:\\\\s+http://" }
              }
            },
            {
              "label": "all-services",
              "dependsOn": ["api", "admin: dev"],
              "dependsOrder": "parallel"
            }
          ]
        }`
      );

      writeFileSync(
        join(dir, '.vscode/launch.json'),
        `{
          "version": "0.2.0",
          "configurations": [
            {
              "name": "API Server",
              "type": "go",
              "request": "launch",
              "program": "\${workspaceFolder}/services/api/cmd/api",
              "cwd": "\${workspaceFolder}/services/api",
              "preLaunchTask": "infra: up"
            },
            {
              "name": "Admin UI",
              "type": "chrome",
              "request": "launch",
              "url": "http://127.0.0.1:5173/admin/",
              "preLaunchTask": "admin: dev"
            },
            {
              "name": "Mobile Client",
              "type": "dart",
              "request": "launch",
              "cwd": "\${workspaceFolder}/apps/client",
              "program": "lib/main.dart"
            },
            {
              "name": "Attach Remote",
              "type": "node",
              "request": "attach",
              "port": 9229
            }
          ],
          "compounds": [
            {
              "name": "Full Stack",
              "configurations": ["API Server", "Admin UI"],
              "stopAll": false
            }
          ]
        }`
      );
    },
    (dir) => {
      const cfg = loadWorkspaceConfig(dir, { CUSTOM_MODE: 'dev' });
      assert.equal(cfg.warnings.length, 0);

      const byId = new Map(cfg.items.map((item) => [item.id, item]));

      const apiTask = byId.get('task:api');
      assert.equal(apiTask.kind, 'service');
      assert.equal(apiTask.isBackground, true);
      assert.deepEqual(apiTask.dependsOn, ['task:infra: up']);
      assert.equal(apiTask.runSpec.env.PORT, '8080');
      assert.equal(apiTask.runSpec.env.MODE, 'dev');
      assert.equal(apiTask.backgroundMatcher.endsPattern, 'ready');

      const npmTask = byId.get('task:admin: dev');
      assert.equal(npmTask.commandPreview, 'npm run dev');
      assert.equal(npmTask.relativeCwd, 'apps/admin');

      const compoundTask = byId.get('task:all-services');
      assert.equal(compoundTask.kind, 'compound');
      assert.equal(compoundTask.runSpec.mode, 'compound');
      assert.deepEqual(compoundTask.dependsOn, ['task:api', 'task:admin: dev']);

      const goLaunch = byId.get('launch:API Server');
      assert.equal(goLaunch.runnable, true);
      assert.equal(goLaunch.runSpec.command, 'go');
      assert.deepEqual(goLaunch.runSpec.args, ['run', './cmd/api']);
      assert.deepEqual(goLaunch.dependsOn, ['task:infra: up']);

      const chromeLaunch = byId.get('launch:Admin UI');
      assert.equal(chromeLaunch.runnable, true);
      assert.equal(chromeLaunch.runSpec.mode, 'open-url');
      assert.equal(chromeLaunch.openUrl, 'http://127.0.0.1:5173/admin/');
      assert.deepEqual(chromeLaunch.dependsOn, ['task:admin: dev']);

      const flutterLaunch = byId.get('launch:Mobile Client');
      assert.equal(flutterLaunch.runSpec.command, 'flutter');
      assert.deepEqual(flutterLaunch.runSpec.args, ['run', '-t', 'lib/main.dart']);

      const attachLaunch = byId.get('launch:Attach Remote');
      assert.equal(attachLaunch.runnable, false);
      assert.match(attachLaunch.unsupportedReason, /attach/);

      const compound = byId.get('compound:Full Stack');
      assert.equal(compound.kind, 'compound');
      assert.deepEqual(compound.runSpec.memberIds, ['launch:API Server', 'launch:Admin UI']);
    }
  );
});

test('loadWorkspaceConfig 单文件语法错误时容错并保留另一文件', () => {
  withTempWorkspace(
    (dir) => {
      writeFileSync(join(dir, '.vscode/tasks.json'), '{ broken json');
      writeFileSync(
        join(dir, '.vscode/launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            { name: 'Script', type: 'node', request: 'launch', program: 'index.js' },
          ],
        })
      );
    },
    (dir) => {
      const cfg = loadWorkspaceConfig(dir);
      assert.equal(cfg.warnings.length, 1);
      assert.equal(cfg.warnings[0].file, '.vscode/tasks.json');
      assert.equal(cfg.items.length, 1);
      assert.equal(cfg.items[0].id, 'launch:Script');
    }
  );
});

test('quoteShellArg 在 Unix 与 Windows 平台分别使用正确转义策略', () => {
  assert.equal(quoteShellArg('hello world', undefined, 'darwin'), "'hello world'");
  assert.equal(quoteShellArg("it's", 'strong', 'linux'), "'it'\\''s'");
  assert.equal(quoteShellArg('hello world', undefined, 'win32'), '"hello world"');
  assert.equal(quoteShellArg('C:\\Program Files\\node.exe', undefined, 'win32'), '"C:\\Program Files\\node.exe"');
  assert.equal(quoteShellArg('say "hi"', undefined, 'win32'), '"say \\"hi\\""');
  assert.equal(quoteShellArg('console.log("a & b")', undefined, 'win32'), '"console.log(\\"a ^& b\\")"');
  assert.equal(quoteShellArg('', undefined, 'win32'), '""');
});

test('loadWorkspaceConfig 在无 .vscode/tasks.json 时零配置自动发现 package.json scripts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-pkg-'));
  try {
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'demo-app',
        scripts: {
          '//': 'comment entry should be ignored',
          dev: 'vite --port 5173',
          'docs:dev': 'vitepress dev docs',
          preview: 'vite preview',
          prettier: 'prettier --check .',
          'test:watch': 'node --test --watch',
          'build:dev': 'vite build --mode development',
          prebuild: 'rm -rf dist',
          build: 'tsc -b && vite build',
          postbuild: 'echo done',
          postinstall: 'husky',
          prepare: 'husky',
          'install:plugin': 'node scripts/install.mjs',
          'app:run': 'vite --host',
          seed: 'vite-node scripts/seed.ts',
        },
      }, null, 2)
    );

    const cfg = loadWorkspaceConfig(dir);
    assert.equal(cfg.warnings.length, 0);
    assert.equal(cfg.files.tasksJson, null);
    assert.equal(cfg.files.launchJson, null);
    assert.equal(cfg.files.packageJson, join(dir, 'package.json'));

    const byId = new Map(cfg.items.map((item) => [item.id, item]));
    // 生命周期钩子与成对 pre/post 跳过，但 preview / prettier / install:plugin 必须保留
    assert.equal(byId.has('pkg://'), false);
    assert.equal(byId.has('pkg:prebuild'), false);
    assert.equal(byId.has('pkg:postbuild'), false);
    assert.equal(byId.has('pkg:postinstall'), false);
    assert.equal(byId.has('pkg:prepare'), false);
    assert.equal(byId.has('pkg:preview'), true);
    assert.equal(byId.has('pkg:prettier'), true);
    assert.equal(byId.has('pkg:install:plugin'), true);

    // 校验包管理器与卡片元信息
    const devItem = byId.get('pkg:dev');
    assert.equal(devItem.source, 'package');
    assert.equal(devItem.type, 'pnpm');
    assert.equal(devItem.label, 'dev');
    assert.equal(devItem.detail, 'vite --port 5173');
    assert.equal(devItem.commandPreview, 'pnpm run dev');
    assert.equal(devItem.kind, 'service');
    assert.equal(devItem.isBackground, true);

    // 校验服务 vs 一次性命令分类边界
    assert.equal(byId.get('pkg:docs:dev').kind, 'service');
    assert.equal(byId.get('pkg:preview').kind, 'service');
    assert.equal(byId.get('pkg:test:watch').kind, 'service');
    assert.equal(byId.get('pkg:app:run').kind, 'service');
    assert.equal(byId.get('pkg:build').kind, 'task');
    assert.equal(byId.get('pkg:build:dev').kind, 'task');
    assert.equal(byId.get('pkg:prettier').kind, 'task');
    assert.equal(byId.get('pkg:install:plugin').kind, 'task');
    assert.equal(byId.get('pkg:seed').kind, 'task');

    // packageManager 字段优先级高于锁文件
    assert.equal(detectPackageManager(dir, { packageManager: 'bun@1.2.0' }), 'bun');
    assert.equal(detectPackageManager(dir, {}), 'pnpm');
    assert.equal(isBackgroundPackageScript('db:studio', 'prisma studio'), true);
    assert.equal(isBackgroundPackageScript('check', 'vite --version'), false);

    // 保留带前导/尾随空格的原始脚本键名，不误裁剪为另一条脚本
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        scripts: {
          ' dev ': 'echo spaced',
          dev: 'echo plain',
        },
      })
    );
    const spacedCfg = loadWorkspaceConfig(dir);
    assert.deepEqual(
      spacedCfg.items.map((i) => [i.id, i.commandPreview]),
      [
        ['pkg: dev ', `pnpm run ${quoteShellArg(' dev ')}`],
        ['pkg:dev', 'pnpm run dev'],
      ]
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadWorkspaceConfig 遵循配置优先级：tasks.json 覆盖 package.json，launch.json 与 package.json 可共存', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-pkg-prio-'));
  try {
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'prio-demo',
        scripts: { dev: 'vite', test: 'node --test' },
      })
    );
    mkdirSync(join(dir, '.vscode'), { recursive: true });
    writeFileSync(
      join(dir, '.vscode/launch.json'),
      JSON.stringify({
        version: '0.2.0',
        configurations: [{ name: 'Server', type: 'node', request: 'launch', program: 'index.js' }],
      })
    );

    // 仅有 launch.json 且无 tasks.json 时，应同时加载 launch 配置与 package.json scripts
    const withLaunch = loadWorkspaceConfig(dir);
    assert.equal(withLaunch.files.launchJson, join(dir, '.vscode/launch.json'));
    assert.equal(withLaunch.files.packageJson, join(dir, 'package.json'));
    assert.deepEqual(
      withLaunch.items.map((i) => i.id),
      ['launch:Server', 'pkg:dev', 'pkg:test']
    );

    // 一旦存在有效 .vscode/tasks.json，优先使用显式配置，不再混入 package.json scripts
    writeFileSync(
      join(dir, '.vscode/tasks.json'),
      JSON.stringify({
        version: '2.0.0',
        tasks: [{ label: 'custom', type: 'shell', command: 'echo ok' }],
      })
    );
    const withTasks = loadWorkspaceConfig(dir);
    assert.equal(withTasks.files.tasksJson, join(dir, '.vscode/tasks.json'));
    assert.equal(withTasks.files.packageJson, null);
    assert.deepEqual(
      withTasks.items.map((i) => i.id),
      ['task:custom', 'launch:Server']
    );

    // .vscode/tasks.json 语法损坏时只报警告，不静默回退掩盖错误
    writeFileSync(join(dir, '.vscode/tasks.json'), '{ bad json');
    const brokenTasks = loadWorkspaceConfig(dir);
    assert.equal(brokenTasks.warnings.length, 1);
    assert.equal(brokenTasks.warnings[0].file, '.vscode/tasks.json');
    assert.equal(brokenTasks.files.packageJson, null);

    // 无 .vscode/tasks.json 且 package.json 语法损坏时，给出警告并保留 files.packageJson 入口便于打开修复
    rmSync(join(dir, '.vscode/tasks.json'));
    writeFileSync(join(dir, 'package.json'), '{ broken pkg');
    const brokenPkg = loadWorkspaceConfig(dir);
    assert.equal(brokenPkg.warnings.length, 1);
    assert.equal(brokenPkg.warnings[0].file, 'package.json');
    assert.equal(brokenPkg.files.packageJson, join(dir, 'package.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
