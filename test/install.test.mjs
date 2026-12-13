import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getStatus,
  installPlugin,
  isEphemeralPackageSource,
  parseArgs,
  REPO_ROOT,
  resolveTargetDir,
  runDoctor,
  RUNTIME_ENTRIES,
  uninstallPlugin,
} from '../scripts/install.mjs';

test('parseArgs 与 resolveTargetDir 支持全局、--project 与 --target 路径推导', () => {
  const parsed = parseArgs(['install', '--project', '/tmp/my-repo', '--link', '--force']);
  assert.equal(parsed.command, 'install');
  assert.equal(parsed.flags.project, '/tmp/my-repo');
  assert.equal(parsed.flags.link, true);
  assert.equal(parsed.flags.force, true);

  const projDir = resolveTargetDir({ project: '/tmp/my-repo' });
  assert.equal(projDir.endsWith(join('.agents', 'plugins', 'agy-run')), true);

  const customGemini = resolveTargetDir({}, { GEMINI_HOME: '/tmp/custom-gemini' });
  assert.equal(customGemini.endsWith(join('config', 'plugins', 'agy-run')), true);

  // 需值参数缺失值时应显式报错，绝不静默回退到全局插件目录
  assert.throws(() => parseArgs(['uninstall', '--target']), /requires a value/);
  assert.throws(() => parseArgs(['install', '--project', '--force']), /requires a value/);
});

test('installPlugin、runDoctor 与 uninstallPlugin 具备自毁防护、软链保护与身份校验', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agy-run-inst-'));
  const copyTarget = join(tmpDir, 'copy-install');
  const linkTarget = join(tmpDir, 'link-install');
  const foreignDir = join(tmpDir, 'foreign-dir');
  mkdirSync(foreignDir, { recursive: true });
  writeFileSync(join(foreignDir, 'plugin.json'), JSON.stringify({ name: 'other-plugin' }));

  try {
    // 1. 拒绝覆盖源码仓自身、父目录或内部子目录（复制与软链模式均受自毁防护）
    assert.throws(
      () => installPlugin({ sourceDir: REPO_ROOT, targetDir: REPO_ROOT, validate: false }),
      /overlapping/
    );
    assert.throws(
      () => installPlugin({ sourceDir: REPO_ROOT, targetDir: join(REPO_ROOT, 'sub-target'), validate: false }),
      /overlapping/
    );
    assert.throws(
      () => installPlugin({ sourceDir: REPO_ROOT, targetDir: join(REPO_ROOT, '..'), link: true, force: true, validate: false }),
      /overlapping/
    );

    // 1b. 复制模式拒绝覆盖包含 .git 的独立仓库目录（防止 update/install 误删开发仓）
    const gitTarget = join(tmpDir, 'git-checkout');
    mkdirSync(join(gitTarget, '.git'), { recursive: true });
    writeFileSync(join(gitTarget, 'plugin.json'), JSON.stringify({ name: 'agy-run', version: '0.1.0' }));
    assert.throws(
      () => installPlugin({ sourceDir: REPO_ROOT, targetDir: gitTarget, validate: false }),
      /git repository/
    );

    // 2. 正常复制安装仅包含运行时文件，不含 .git 与 test/
    const copied = installPlugin({ sourceDir: REPO_ROOT, targetDir: copyTarget, validate: false });
    assert.equal(copied.mode, 'copy');
    assert.equal(existsSync(join(copyTarget, 'plugin.json')), true);
    assert.equal(existsSync(join(copyTarget, 'LICENSE')), true);
    assert.equal(existsSync(join(copyTarget, 'README.md')), true);
    assert.equal(existsSync(join(copyTarget, 'README.zh-CN.md')), true);
    assert.equal(existsSync(join(copyTarget, 'sidecars/runner/ui/app.js')), true);
    assert.equal(existsSync(join(copyTarget, 'assets/logo.svg')), true);
    assert.equal(existsSync(join(copyTarget, 'assets/preview-light.png')), false);
    assert.equal(existsSync(join(copyTarget, 'scripts/install.mjs')), true);
    assert.equal(existsSync(join(copyTarget, 'test')), false);
    assert.equal(existsSync(join(copyTarget, '.git')), false);

    // 3. 在复制安装目录运行 doctor 自检应全部通过（使用隔离 runtime 文件避免受宿主机状态干扰）
    const doc = await runDoctor({
      targetDir: copyTarget,
      env: { ...process.env, AGY_RUN_RUNTIME_FILE: join(tmpDir, 'missing-runtime.json') },
    });
    assert.equal(doc.ok, true, JSON.stringify(doc.checks));
    assert.equal(doc.checks.find((c) => c.name === 'install_files')?.status, 'pass');
    assert.equal(doc.checks.find((c) => c.name === 'session_start_hook')?.status, 'pass');

    // 4. 软链安装模式：幂等且受复制模式保护（默认拒绝静默覆盖开发软链）
    const linked = installPlugin({ sourceDir: REPO_ROOT, targetDir: linkTarget, link: true, validate: false });
    assert.equal(linked.mode, 'link');
    assert.equal(lstatSync(linkTarget).isSymbolicLink(), true);

    const linkedAgain = installPlugin({ sourceDir: REPO_ROOT, targetDir: linkTarget, link: true, validate: false });
    assert.equal(linkedAgain.mode, 'link');

    assert.throws(
      () => installPlugin({ sourceDir: REPO_ROOT, targetDir: linkTarget, link: false, validate: false }),
      /symlink/
    );

    const st = getStatus({
      targetDir: linkTarget,
      env: { ...process.env, AGY_RUN_RUNTIME_FILE: join(tmpDir, 'missing-runtime.json') },
    });
    assert.equal(st.installed, true);
    assert.equal(st.mode, 'link');

    // 5. 卸载身份校验：拒绝误删非 agy-run 目录，允许清理合法安装与软链
    assert.throws(() => uninstallPlugin({ targetDir: foreignDir }), /does not identify/);
    assert.equal(existsSync(foreignDir), true);

    const rmLink = uninstallPlugin({ targetDir: linkTarget });
    assert.equal(rmLink.removed, true);
    assert.equal(rmLink.wasSymlink, true);
    assert.equal(existsSync(linkTarget), false);
    // 原仓库完好无损
    assert.equal(existsSync(join(REPO_ROOT, 'plugin.json')), true);

    const rmCopy = uninstallPlugin({ targetDir: copyTarget });
    assert.equal(rmCopy.removed, true);
    assert.equal(existsSync(copyTarget), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('npm 分发配置完备且拒绝从 npx/node_modules 临时目录创建 --link 软链', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.bin?.['agy-run'], './scripts/install.mjs');
  assert.equal(pkg.publishConfig?.access, 'public');
  assert.ok(Array.isArray(pkg.files));
  for (const entry of RUNTIME_ENTRIES) {
    const top = entry.split('/')[0];
    const covered = pkg.files.some((f) => f === entry || f === `${top}/` || f === top);
    assert.equal(covered, true, `package.json files missing runtime entry: ${entry}`);
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'agy-run-npx-'));
  const fakeNpxPkg = join(tmpDir, 'node_modules', 'agy-run');
  const linkDest = join(tmpDir, 'linked-dest');
  try {
    installPlugin({ sourceDir: REPO_ROOT, targetDir: fakeNpxPkg, validate: false });
    assert.equal(isEphemeralPackageSource(fakeNpxPkg), true);
    assert.throws(
      () => installPlugin({ sourceDir: fakeNpxPkg, targetDir: linkDest, link: true, validate: false }),
      /ephemeral/
    );

    // 复制安装模式在 npx 临时目录中应正常工作
    const okCopy = installPlugin({ sourceDir: fakeNpxPkg, targetDir: linkDest, link: false, validate: false });
    assert.equal(okCopy.mode, 'copy');
    assert.equal(existsSync(join(linkDest, 'plugin.json')), true);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
