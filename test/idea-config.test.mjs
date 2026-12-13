import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeXmlEntities, parseXml, splitIdeaParams } from '../lib/idea-config.mjs';
import { ProcessManager } from '../lib/process-manager.mjs';
import { loadWorkspaceConfig } from '../lib/vscode-config.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-idea-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('parseXml 正确解析实体、注释、CDATA 与嵌套节点', () => {
  assert.equal(decodeXmlEntities('a &amp; b &quot;c&quot; &#10;&#x41;'), 'a & b "c" \nA');
  const tree = parseXml(`
    <?xml version="1.0" encoding="UTF-8"?>
    <!-- <configuration name="fake" /> -->
    <component name="ProjectRunConfigurationManager">
      <configuration name="API &amp; Web" type="ShConfigurationType">
        <option name="SCRIPT_TEXT" value="echo &quot;ok&quot;" />
        <envs><env name="PORT" value="8080" /></envs>
      </configuration>
    </component>
  `);
  const comp = tree.children[0];
  assert.equal(comp.tag, 'component');
  assert.equal(comp.children[0].attrs.name, 'API & Web');
  assert.equal(comp.children[0].children[0].attrs.value, 'echo "ok"');
});

test('loadWorkspaceConfig 完整解析 JetBrains IDEA 各类运行配置、去重优先级与 Compound 组合栈', () => {
  withTempDir((dir) => {
    mkdirSync(join(dir, '.run'), { recursive: true });
    mkdirSync(join(dir, '.idea/runConfigurations'), { recursive: true });
    mkdirSync(join(dir, 'web'), { recursive: true });
    writeFileSync(join(dir, 'web/pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFileSync(join(dir, 'pom.xml'), '<project></project>');

    // 1. .run/*.run.xml（最高优先级）：Spring Boot + Compound + npm + Go + Cargo + Makefile + Docker
    writeFileSync(join(dir, '.run/SpringApi.run.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Spring API" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
    <option name="SPRING_BOOT_MAIN_CLASS" value="com.demo.ApiApplication" />
    <option name="ACTIVE_PROFILES" value="dev" />
    <option name="VM_PARAMETERS" value="-Xmx512m" />
    <envs>
      <env name="DB_HOST" value="127.0.0.1" />
    </envs>
  </configuration>
</component>
`);

    writeFileSync(join(dir, '.run/WebDev.run.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Web Dev" type="js.build_tools.npm" factoryName="npm">
    <package-json value="$PROJECT_DIR$/web/package.json" />
    <command value="run" />
    <scripts><script value="dev" /></scripts>
  </configuration>
</component>
`);

    writeFileSync(join(dir, '.run/FullStack.run.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Full Stack" type="CompoundRunConfigurationType">
    <toRun name="Spring API" type="SpringBootApplicationConfigurationType" />
    <toRun name="Web Dev" type="js.build_tools.npm" />
  </configuration>
</component>
`);

    // 2. .idea/runConfigurations/*.xml：Go、Python FastAPI、Cargo、Maven、Remote（不可启动）
    writeFileSync(join(dir, '.idea/runConfigurations/GoApi.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Go API" type="GoApplicationRunConfiguration">
    <kind value="DIRECTORY" />
    <directory value="$PROJECT_DIR$/cmd/api" />
    <working_directory value="$PROJECT_DIR$" />
    <parameters value="--port 9000" />
  </configuration>
</component>
`);

    writeFileSync(join(dir, '.idea/runConfigurations/FastApi.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="FastAPI" type="Python.FastAPI">
    <option name="file" value="$PROJECT_DIR$/app/main.py" />
    <option name="appName" value="app" />
    <option name="uvicornOptions" value="--reload" />
    <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$" />
  </configuration>
</component>
`);

    writeFileSync(join(dir, '.idea/runConfigurations/CargoRun.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Cargo Server" type="CargoCommandRunConfiguration">
    <option name="command" value="run --bin server" />
    <option name="workingDirectory" value="file://$PROJECT_DIR$" />
  </configuration>
</component>
`);

    writeFileSync(join(dir, '.idea/runConfigurations/RemoteDebug.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Attach JVM" type="Remote" />
</component>
`);

    // 3. .idea/workspace.xml（含注释中的伪 RunManager、重复项、default 模板、temporary 项与有效 Shell/Maven 配置）
    writeFileSync(join(dir, '.idea/workspace.xml'), `
<?xml version="1.0" encoding="UTF-8"?>
<project version="4">
  <!-- <component name="RunManager"><configuration name="CommentedOut" type="ShConfigurationType" /></component> -->
  <component name="RunManager" selected="SpringBootApplicationConfigurationType.Spring API">
    <configuration default="true" type="Application" />
    <configuration name="TempTest" type="ShConfigurationType" temporary="true">
      <option name="EXECUTE_SCRIPT_FILE" value="false" />
      <option name="SCRIPT_TEXT" value="echo temp" />
    </configuration>
    <configuration name="Spring API" type="SpringBootApplicationConfigurationType">
      <option name="SPRING_BOOT_MAIN_CLASS" value="com.demo.OldShadowedClass" />
    </configuration>
    <configuration name="Maven Verify" type="MavenRunConfiguration">
      <MavenSettings>
        <option name="myRunnerParameters">
          <MavenRunnerParameters>
            <option name="workingDirPath" value="$PROJECT_DIR$" />
            <option name="goals"><list><option value="clean" /><option value="test" /></list></option>
            <option name="profilesMap"><map><entry key="ci" value="true" /></map></option>
          </MavenRunnerParameters>
        </option>
      </MavenSettings>
    </configuration>
    <configuration name="CustomPlugin" type="ProprietaryUnknownPlugin" />
  </component>
</project>
`);

    const cfg = loadWorkspaceConfig(dir);
    assert.equal(cfg.warnings.length, 0);
    assert.ok(cfg.files.ideaConfigs.some((f) => f.file === '.run/SpringApi.run.xml'));
    assert.ok(cfg.files.ideaConfigs.some((f) => f.file === '.idea/workspace.xml'));

    const byId = new Map(cfg.items.map((i) => [i.id, i]));
    // 跳过注释伪节点、default、temporary 及 workspace.xml 中未知插件类型
    assert.equal(byId.has('idea:CommentedOut'), false);
    assert.equal(byId.has('idea:TempTest'), false);
    assert.equal(byId.has('idea:CustomPlugin'), false);

    // .run/SpringApi.run.xml 覆盖 workspace.xml 同名配置
    const spring = byId.get('idea:Spring API');
    assert.equal(spring.kind, 'service');
    assert.equal(spring.source, 'idea');
    assert.equal(spring.runSpec.env.DB_HOST, '127.0.0.1');
    assert.equal(spring.runSpec.env.SPRING_PROFILES_ACTIVE, 'dev');
    assert.match(spring.commandPreview, /mvn spring-boot:run/);
    assert.match(spring.commandPreview, /com\.demo\.ApiApplication/);
    assert.match(spring.commandPreview, /-Dspring-boot\.run\.profiles=dev/);

    const webDev = byId.get('idea:Web Dev');
    assert.equal(webDev.commandPreview, 'pnpm run dev');
    assert.equal(webDev.relativeCwd, 'web');
    assert.equal(webDev.kind, 'service');

    const compound = byId.get('idea-compound:Full Stack');
    assert.equal(compound.kind, 'compound');
    assert.equal(compound.runnable, true);
    assert.deepEqual(compound.runSpec.memberIds, ['idea:Spring API', 'idea:Web Dev']);

    const goApi = byId.get('idea:Go API');
    assert.equal(goApi.commandPreview, 'go run ./cmd/api --port 9000');
    assert.equal(goApi.kind, 'service');

    const fastApi = byId.get('idea:FastAPI');
    assert.match(fastApi.commandPreview, /uvicorn app\.main:app --reload$/);
    assert.equal(fastApi.kind, 'service');

    const cargoSrv = byId.get('idea:Cargo Server');
    assert.equal(cargoSrv.commandPreview, 'cargo run --bin server');
    assert.equal(cargoSrv.kind, 'service');

    const mvnVerify = byId.get('idea:Maven Verify');
    assert.equal(mvnVerify.commandPreview, 'mvn clean test -Pci');
    assert.equal(mvnVerify.kind, 'task');

    const remote = byId.get('idea:Attach JVM');
    assert.equal(remote.runnable, false);
    assert.match(remote.unsupportedReason, /远程调试/);
  });
});

test('ProcessManager 支持执行 IDEA Shell/Compound 配置并热监听 .run 目录变更', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-pm-idea-'));
  mkdirSync(join(dir, '.run'), { recursive: true });
  writeFileSync(join(dir, 'run-step.mjs'), "console.log('IDEA_RUN_OK');\n");
  writeFileSync(join(dir, '.run/StepA.run.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Step A" type="ShConfigurationType">
    <option name="EXECUTE_SCRIPT_FILE" value="false" />
    <option name="SCRIPT_TEXT" value="&quot;${process.execPath}&quot; run-step.mjs" />
    <option name="SCRIPT_WORKING_DIRECTORY" value="$PROJECT_DIR$" />
  </configuration>
</component>
`);
  writeFileSync(join(dir, '.run/Stack.run.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Idea Stack" type="CompoundRunConfigurationType">
    <toRun name="Step A" type="ShConfigurationType" />
  </configuration>
</component>
`);

  const pm = new ProcessManager({ baseEnv: process.env, enableExternal: false });
  try {
    const stackRes = await pm.startItem(dir, 'idea-compound:Idea Stack');
    assert.equal(stackRes.status, 'succeeded');
    const logs = pm.getLogs(dir, 'idea:Step A');
    assert.equal(logs.some((l) => l.text.includes('IDEA_RUN_OK')), true);

    // 新增 .run/StepB.run.xml 应触发热重载
    const onReload = new Promise((resolveUpdate, rejectUpdate) => {
      const timer = setTimeout(() => rejectUpdate(new Error('等待 .run 热刷新超时')), 2500);
      const handler = (evt) => {
        if (evt.workspaceFolder === pm.normalizeWorkspace(dir)) {
          clearTimeout(timer);
          pm.off('workspace-updated', handler);
          resolveUpdate();
        }
      };
      pm.on('workspace-updated', handler);
    });

    writeFileSync(join(dir, '.run/StepB.run.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Step B" type="ShConfigurationType">
    <option name="EXECUTE_SCRIPT_FILE" value="false" />
    <option name="SCRIPT_TEXT" value="echo step-b" />
    <option name="SCRIPT_WORKING_DIRECTORY" value="$PROJECT_DIR$" />
  </configuration>
</component>
`);
    await onReload;
    const snap = pm.getWorkspaceSnapshot(dir);
    assert.equal(snap.items.some((i) => i.id === 'idea:Step B'), true);
  } finally {
    await pm.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('IDEA 结构化参数按 process 传参杜绝 Shell 命令替换、深层 XML 不崩溃且 Gradle Application 校验主类一致性', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-run-idea-sec-'));
  mkdirSync(join(dir, '.run'), { recursive: true });

  // 1. Node.js 参数含 $(...) 与 URL & 符号：通过实际执行验证原样直传，绝不触发 Shell 展开
  writeFileSync(join(dir, 'echo-args.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  writeFileSync(join(dir, '.run/NodeArgs.run.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Node Args" type="NodeJSConfigurationType"
    path-to-node="${process.execPath}"
    path-to-js-file="echo-args.mjs"
    application-parameters="--expr &quot;$(printf SHELL_INJECTED)&quot; --url https://example.com?a=1&amp;b=2"
    working-dir="$PROJECT_DIR$" />
</component>
`);

  // 2. 深层嵌套 XML（300 层）：必须安全降级为 warning 而非触发栈溢出
  const deepXml = '<component name="ProjectRunConfigurationManager">' + '<a>'.repeat(300) + '</a>'.repeat(300) + '</component>';
  writeFileSync(join(dir, '.run/Deep.run.xml'), deepXml);

  // 3. Gradle Application 主类匹配与不匹配校验（注释与其他 JavaExec 任务中的 mainClass 不得误放行）
  writeFileSync(join(dir, 'build.gradle.kts'), `
plugins { application }
// mainClass.set("demo.Commented")
tasks.register<JavaExec>("runAlt") {
  mainClass.set("demo.Alternate")
}
application { mainClass.set("demo.Main") }
`);
  writeFileSync(join(dir, '.run/GradleMatch.run.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Gradle Main" type="Application">
    <option name="MAIN_CLASS_NAME" value="demo.Main" />
  </configuration>
</component>
`);
  writeFileSync(join(dir, '.run/GradleMismatch.run.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Gradle Alt" type="Application">
    <option name="MAIN_CLASS_NAME" value="demo.Alternate" />
  </configuration>
</component>
`);
  writeFileSync(join(dir, '.run/GradleCommented.run.xml'), `
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Gradle Commented" type="Application">
    <option name="MAIN_CLASS_NAME" value="demo.Commented" />
  </configuration>
</component>
`);

  // 4. splitIdeaParams 保留 Windows UNC 路径普通反斜杠，仅转义双引号前的反斜杠
  assert.deepEqual(
    splitIdeaParams('"\\\\server\\share\\input.txt" C:\\Users\\demo\\a.txt --msg "say \\"hi\\""'),
    ['\\\\server\\share\\input.txt', 'C:\\Users\\demo\\a.txt', '--msg', 'say "hi"']
  );

  const pm = new ProcessManager({ baseEnv: process.env, enableExternal: false });
  try {
    const cfg = loadWorkspaceConfig(dir);
    assert.ok(cfg.warnings.some((w) => w.file === '.run/Deep.run.xml' && /嵌套深度/.test(w.message)));

    const byId = new Map(cfg.items.map((i) => [i.id, i]));
    assert.equal(byId.get('idea:Gradle Main').runnable, true);
    assert.equal(byId.get('idea:Gradle Main').commandPreview, 'gradle run');
    assert.equal(byId.get('idea:Gradle Alt').runnable, false);
    assert.match(byId.get('idea:Gradle Alt').unsupportedReason, /demo\.Alternate/);
    assert.equal(byId.get('idea:Gradle Commented').runnable, false);

    const nodeCfg = byId.get('idea:Node Args');
    assert.equal(nodeCfg.runSpec.mode, 'process');
    const run = await pm.startItem(dir, 'idea:Node Args');
    assert.equal(run.status, 'succeeded');
    const stdoutLine = pm.getLogs(dir, 'idea:Node Args').find((l) => l.stream === 'stdout');
    assert.ok(stdoutLine);
    assert.deepEqual(JSON.parse(stdoutLine.text), [
      '--expr',
      '$(printf SHELL_INJECTED)',
      '--url',
      'https://example.com?a=1&b=2',
    ]);
  } finally {
    await pm.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
