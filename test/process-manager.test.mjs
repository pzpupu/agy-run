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

test('ProcessManager 支持直接运行自动发现的 package.json 脚本并响应配置切换热重载', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-pm-pkg-'));
  const logDir = mkdtempSync(join(tmpdir(), 'agy-run-pm-pkg-logs-'));
  writeFileSync(join(dir, 'hello.mjs'), "console.log('PKG_SCRIPT_OK');\n");
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'zero-config-demo',
      scripts: {
        hello: 'node hello.mjs',
      },
    }, null, 2)
  );

  const pm = new ProcessManager({ baseEnv: process.env, logDir, enableExternal: false });
  try {
    const initialSnap = pm.getWorkspaceSnapshot(dir);
    assert.equal(initialSnap.files.packageJson, join(dir, 'package.json'));
    assert.equal(initialSnap.items.length, 1);
    assert.equal(initialSnap.items[0].id, 'pkg:hello');

    const run = await pm.startItem(dir, 'pkg:hello');
    assert.equal(run.status, 'succeeded');
    assert.ok(run.logFile && /hello-[0-9a-f]+\.log$/.test(run.logFile));
    const logs = pm.getLogs(dir, 'pkg:hello');
    assert.equal(logs.some((l) => l.text.includes('PKG_SCRIPT_OK')), true);

    // 监听 workspace-updated：修改 package.json 脚本应触发热刷新，新增 .vscode/tasks.json 应平滑切换优先级
    const waitUpdate = () => new Promise((resolveUpdate, rejectUpdate) => {
      const timer = setTimeout(() => {
        pm.off('workspace-updated', onUpdate);
        rejectUpdate(new Error('等待 workspace-updated 超时'));
      }, 2500);
      const onUpdate = (evt) => {
        if (evt.workspaceFolder === pm.normalizeWorkspace(dir)) {
          clearTimeout(timer);
          pm.off('workspace-updated', onUpdate);
          resolveUpdate();
        }
      };
      pm.on('workspace-updated', onUpdate);
    });

    const pkgUpdated = waitUpdate();
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'zero-config-demo',
        scripts: {
          hello: 'node hello.mjs --v2',
          lint: 'node hello.mjs --lint',
        },
      }, null, 2)
    );
    await pkgUpdated;
    const afterPkgEdit = pm.getWorkspaceSnapshot(dir);
    assert.deepEqual(afterPkgEdit.items.map((i) => i.id), ['pkg:hello', 'pkg:lint']);

    const tasksCreated = waitUpdate();
    mkdirSync(join(dir, '.vscode'), { recursive: true });
    writeFileSync(
      join(dir, '.vscode/tasks.json'),
      JSON.stringify({
        version: '2.0.0',
        tasks: [{ label: 'custom', type: 'shell', command: 'echo ok' }],
      })
    );
    await tasksCreated;
    const afterTasksAdd = pm.getWorkspaceSnapshot(dir);
    assert.equal(afterTasksAdd.files.packageJson, null);
    assert.deepEqual(afterTasksAdd.items.map((i) => i.id), ['task:custom']);

    // 验证 resolveItem 先匹配精确原始 ID（区分尾随空格键名），不误选另一脚本
    rmSync(join(dir, '.vscode/tasks.json'));
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ scripts: { 'build ': 'echo spaced', build: 'echo plain' } })
    );
    pm.getWorkspaceSnapshot(dir, { reload: true });
    assert.equal(pm.resolveItem(dir, 'pkg:build ').id, 'pkg:build ');
    assert.equal(pm.resolveItem(dir, 'pkg:build').id, 'pkg:build');
  } finally {
    await pm.shutdown();
    rmSync(dir, { recursive: true, force: true });
    rmSync(logDir, { recursive: true, force: true });
  }
});

test('ProcessManager 切换配置后保留仍在运行的旧 package 服务可见可停，并在替换 .vscode 目录后继续热刷新', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-pm-retire-'));
  writeFileSync(join(dir, 'dev.mjs'), "console.log('DEV_ALIVE'); setInterval(() => {}, 1000);\n");
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'retire-demo',
      scripts: {
        dev: 'node dev.mjs',
      },
    }, null, 2)
  );

  const pm = new ProcessManager({ baseEnv: process.env, enableExternal: false });
  const waitUpdate = () => new Promise((resolveUpdate, rejectUpdate) => {
    const timer = setTimeout(() => {
      pm.off('workspace-updated', onUpdate);
      rejectUpdate(new Error('等待 workspace-updated 超时'));
    }, 3000);
    const onUpdate = (evt) => {
      if (evt.workspaceFolder === pm.normalizeWorkspace(dir)) {
        clearTimeout(timer);
        pm.off('workspace-updated', onUpdate);
        resolveUpdate();
      }
    };
    pm.on('workspace-updated', onUpdate);
  });

  try {
    // 1. 启动 package.json 后台服务 pkg:dev
    const started = await pm.startItem(dir, 'pkg:dev');
    assert.equal(started.status, 'running');

    // 2. 运行期间新增 .vscode/tasks.json，pkg:dev 必须继续出现在快照中且可查看日志与停止
    const onSwitch = waitUpdate();
    mkdirSync(join(dir, '.vscode'), { recursive: true });
    writeFileSync(
      join(dir, '.vscode/tasks.json'),
      JSON.stringify({
        version: '2.0.0',
        tasks: [{ label: 'new-task', type: 'shell', command: 'echo v1' }],
      })
    );
    await onSwitch;

    const snapWhileRunning = pm.getWorkspaceSnapshot(dir);
    assert.deepEqual(
      snapWhileRunning.items.map((i) => i.id),
      ['task:new-task', 'pkg:dev']
    );
    const retiredDev = snapWhileRunning.items.find((i) => i.id === 'pkg:dev');
    assert.equal(retiredDev?.run.status, 'running');
    assert.equal(retiredDev?.retired, true);
    // 退役任务不可触发“先停后重启失败”，必须直接拒绝且保持原服务运行
    await assert.rejects(() => pm.restartItem(dir, 'pkg:dev'), /已从当前配置移除/);
    assert.equal(pm.getWorkspaceSnapshot(dir).items.find((i) => i.id === 'pkg:dev')?.run.status, 'running');

    // 3. 停止 pkg:dev 后应自动从快照清理，不再残留失效卡片
    const onPruned = waitUpdate();
    const stopped = await pm.stopItem(dir, 'pkg:dev');
    assert.equal(stopped.status, 'stopped');
    await onPruned;
    const snapAfterStop = pm.getWorkspaceSnapshot(dir);
    assert.deepEqual(snapAfterStop.items.map((i) => i.id), ['task:new-task']);

    // 4. POSIX 下整目录替换 .vscode 后，子监听器应自动重绑并响应后续 tasks.json 编辑
    // （Windows 对被 fs.watch 监听的目录持有锁定句柄，不允许直接删除整个目录）
    if (process.platform !== 'win32') {
      const onReplace = waitUpdate();
      rmSync(join(dir, '.vscode'), { recursive: true, force: true });
      mkdirSync(join(dir, '.vscode'), { recursive: true });
      writeFileSync(
        join(dir, '.vscode/tasks.json'),
        JSON.stringify({
          version: '2.0.0',
          tasks: [{ label: 'replaced-v1', type: 'shell', command: 'echo r1' }],
        })
      );
      await onReplace;
      assert.deepEqual(pm.getWorkspaceSnapshot(dir).items.map((i) => i.id), ['task:replaced-v1']);

      const onEditAfterReplace = waitUpdate();
      writeFileSync(
        join(dir, '.vscode/tasks.json'),
        JSON.stringify({
          version: '2.0.0',
          tasks: [{ label: 'replaced-v2', type: 'shell', command: 'echo r2' }],
        })
      );
      await onEditAfterReplace;
      assert.deepEqual(pm.getWorkspaceSnapshot(dir).items.map((i) => i.id), ['task:replaced-v2']);
    }
  } finally {
    await pm.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
