import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadWorkspaceConfig, quoteShellArg } from '../lib/vscode-config.mjs';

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
