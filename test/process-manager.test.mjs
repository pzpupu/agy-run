import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProcessManager, extractLocalUrls } from '../lib/process-manager.mjs';

function makeWorkspace(tasksConfig, launchConfig = null) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-pm-'));
  mkdirSync(join(dir, '.vscode'), { recursive: true });
  writeFileSync(join(dir, '.vscode/tasks.json'), JSON.stringify(tasksConfig, null, 2));
  if (launchConfig) {
    writeFileSync(join(dir, '.vscode/launch.json'), JSON.stringify(launchConfig, null, 2));
  }
  return dir;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('extractLocalUrls 剥离 ANSI 码并规范化 0.0.0.0', () => {
  const urls = extractLocalUrls('  \u001B[32m➜\u001B[0m  Local:   http://0.0.0.0:5173/admin/  ');
  assert.deepEqual(urls, ['http://127.0.0.1:5173/admin/']);
});

test('ProcessManager 支持后台就绪检测、并发依赖去重与 PGID 进程树彻底清理', async () => {
  const dir = makeWorkspace({
    version: '2.0.0',
    tasks: [
      {
        label: 'shared-init',
        type: 'shell',
        command: `"${process.execPath}" -e "const fs=require('fs'); setTimeout(()=>{ fs.appendFileSync('init.log', 'x\\n'); console.log('init done'); }, 180);"`,
      },
      {
        label: 'svc-a',
        type: 'shell',
        dependsOn: ['shared-init'],
        isBackground: true,
        command: `"${process.execPath}" -e "const {spawn}=require('child_process'); const fs=require('fs'); const grand=spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], {stdio:'ignore'}); fs.writeFileSync('grand.pid', String(grand.pid)); console.log('Local: http://127.0.0.1:4321/'); setInterval(()=>{}, 1000);"`,
        problemMatcher: {
          background: {
            activeOnStart: true,
            endsPattern: 'Local:\\s+http://',
          },
        },
      },
      {
        label: 'svc-b',
        type: 'shell',
        dependsOn: ['shared-init'],
        isBackground: true,
        command: `"${process.execPath}" -e "console.log('SVC_B_READY'); setInterval(()=>{}, 1000);"`,
        problemMatcher: {
          background: {
            endsPattern: 'SVC_B_READY',
          },
        },
      },
    ],
  });

  const pm = new ProcessManager({ baseEnv: process.env });
  try {
    // 并发启动 svc-a 与 svc-b，验证共享依赖 shared-init 只执行一次
    const [resA, resB] = await Promise.all([
      pm.startItem(dir, 'task:svc-a'),
      pm.startItem(dir, 'task:svc-b'),
    ]);

    assert.equal(resA.status, 'ready');
    assert.deepEqual(resA.detectedUrls, ['http://127.0.0.1:4321/']);
    assert.equal(resB.status, 'ready');

    const initLines = readFileSync(join(dir, 'init.log'), 'utf8').trim().split('\n');
    assert.equal(initLines.length, 1, '并发共享依赖必须合并为单次执行');

    // 验证停止 svc-a 时，其派生的孙子进程也被进程组一并终止
    const grandPid = Number(readFileSync(join(dir, 'grand.pid'), 'utf8').trim());
    assert.equal(isPidAlive(grandPid), true);

    await pm.stopItem(dir, 'task:svc-a');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(isPidAlive(grandPid), false, '孙子进程应随进程组一同退出，不留孤儿进程');
  } finally {
    await pm.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ProcessManager 支持 launch.json compound + open-url 联动启停与循环依赖拦截', async () => {
  const openedUrls = [];
  const dir = makeWorkspace(
    {
      version: '2.0.0',
      tasks: [
        {
          label: 'web: dev',
          type: 'shell',
          isBackground: true,
          command: `"${process.execPath}" -e "console.log('Local: http://127.0.0.1:5173/admin/'); setInterval(()=>{}, 1000);"`,
          problemMatcher: { background: { endsPattern: 'Local:\\s+http://' } },
        },
        {
          label: 'cyc-a',
          dependsOn: ['cyc-b'],
        },
        {
          label: 'cyc-b',
          dependsOn: ['cyc-a'],
        },
      ],
    },
    {
      version: '0.2.0',
      configurations: [
        {
          name: 'Admin UI',
          type: 'chrome',
          request: 'launch',
          url: 'http://127.0.0.1:5173/admin/',
          preLaunchTask: 'web: dev',
        },
      ],
      compounds: [
        {
          name: 'Dev Stack',
          configurations: ['Admin UI'],
        },
      ],
    }
  );

  const pm = new ProcessManager({
    baseEnv: process.env,
    openUrl: async (url) => { openedUrls.push(url); },
  });

  try {
    const stackRun = await pm.startItem(dir, 'compound:Dev Stack');
    assert.equal(stackRun.status, 'ready');
    assert.deepEqual(openedUrls, ['http://127.0.0.1:5173/admin/']);

    // 停止 compound 应自动停止被 open-url 关联拉起的后台 preLaunchTask（web: dev）
    await pm.stopItem(dir, 'compound:Dev Stack');
    const snap = pm.getWorkspaceSnapshot(dir);
    const webDev = snap.items.find((i) => i.id === 'task:web: dev');
    assert.equal(webDev.run.status, 'stopped');

    // 循环依赖必须明确报错而非死循环
    await assert.rejects(() => pm.startItem(dir, 'task:cyc-a'), /循环依赖/);
  } finally {
    await pm.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ProcessManager 不将 Sidecar 敏感环境变量透传给项目子进程', async () => {
  const dir = makeWorkspace({
    version: '2.0.0',
    tasks: [
      {
        label: 'dump-env',
        type: 'shell',
        command: `"${process.execPath}" -e "console.log(JSON.stringify({tok: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || null, csrf: process.env.ANTIGRAVITY_CSRF_TOKEN || null}))"`,
      },
    ],
  });

  const pm = new ProcessManager({
    baseEnv: {
      ...process.env,
      ANTIGRAVITY_SIDECAR_UI_TOKEN: 'secret-token',
      ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
    },
  });

  try {
    await pm.startItem(dir, 'task:dump-env');
    const logs = pm.getLogs(dir, 'task:dump-env');
    const stdoutLine = logs.find((l) => l.stream === 'stdout');
    assert.ok(stdoutLine);
    const parsed = JSON.parse(stdoutLine.text);
    assert.equal(parsed.tok, null);
    assert.equal(parsed.csrf, null);
  } finally {
    await pm.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
