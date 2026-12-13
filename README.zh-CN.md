<div align="center">

<img src="assets/logo.svg" alt="agy-run logo" width="76" />

# agy-run · 快捷命令

**零依赖、零配置的 Google Antigravity 侧边栏任务启动工作台（开箱识别 `package.json`、`Makefile`、`pyproject.toml`、`Cargo.toml` 等主流清单，原生兼容 VS Code 与 IntelliJ IDEA 运行配置）**

[![GitHub Release](https://img.shields.io/github/v/release/pzpupu/agy-run?style=flat-square&logo=github&logoColor=white&label=release&color=2563EB&labelColor=0F172A)](https://github.com/pzpupu/agy-run/releases)
[![npm](https://img.shields.io/npm/v/agy-run?style=flat-square&logo=npm&logoColor=white&color=CB3837&labelColor=0F172A)](https://www.npmjs.com/package/agy-run)
[![CI](https://img.shields.io/github/actions/workflow/status/pzpupu/agy-run/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI&labelColor=0F172A)](https://github.com/pzpupu/agy-run/actions/workflows/ci.yml)
[![MIT 协议](https://img.shields.io/badge/license-MIT-22C55E?style=flat-square&labelColor=0F172A)](LICENSE)
<br />
[![Antigravity 2.0+](https://img.shields.io/badge/Antigravity-2.0%2B-6366F1?style=flat-square&labelColor=0F172A)](#兼容性说明)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-22C55E?style=flat-square&logo=node.js&logoColor=white&labelColor=0F172A)](#快速开始)
[![零运行期依赖](https://img.shields.io/badge/runtime%20deps-0-38BDF8?style=flat-square&labelColor=0F172A)](#架构组成)
[![支持平台](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-64748B?style=flat-square&labelColor=0F172A)](#兼容性说明)

[English](README.md) · 简体中文 · [快速开始](#快速开始) · [核心能力](#核心能力) · [安全说明](SECURITY.md) · [更新日志](CHANGELOG.md)

</div>

---

**`agy-run`（中文界面显示「快捷命令」）** 零配置自动识别根目录 `package.json`、`Makefile`、`justfile`、`Taskfile.yml`、`pyproject.toml`、`Cargo.toml`、`go.mod`、`pom.xml`、`build.gradle`、`deno.json`、`composer.json`、`pubspec.yaml`、`compose.yml` 等项目启动命令，并原生兼容 **VS Code**（`.vscode/tasks.json` / `launch.json`）与 **JetBrains / IntelliJ IDEA**（`.run/*.run.xml` / `.idea/runConfigurations/*.xml` / `.idea/workspace.xml`），将其接入 **Google Antigravity** 右侧辅助面板；坚持**零 MCP、零全局 Rules、零 Skills、零运行期依赖、零后台外网请求**的极简低侵入设计。

<p align="center">
  <img src="assets/demo.gif" alt="agy-run 零配置工作流演示：自动识别 package.json scripts、ANSI 实时日志、URL 探测、一键送 AI 排查与深浅主题切换" width="94%" />
</p>

<details>
<summary>查看浅色与深色模式静态预览图</summary>
<br />
<p align="center">
  <img src="assets/preview-light.png" alt="agy-run 浅色模式侧边栏界面" width="46%" />
  &nbsp;&nbsp;
  <img src="assets/preview-dark.png" alt="agy-run 深色模式侧边栏界面" width="46%" />
</p>
</details>

## 为什么选择 `agy-run`？

| 扩展面 | `agy-run` 提供的能力 | 上下文 / Token 开销 |
| :--- | :--- | :--- |
| **UI Sidecar（`1`）** | Antigravity 原生双列/上下布局工作台、宽屏自适应卡片网格、ANSI 实时日志、URL 探测与外部进程安全管理 | 空闲时 `0 tokens` |
| **`SessionStart` Hook（`1`）** | 空闲项目直接返回 `{}`；仅在存在运行中或失败任务时注入 1 行紧凑摘要与纯文本日志路径 | 空闲项目 `0 tokens` |
| **MCP / Rules / Skills（`0`）** | 全部省去——模型可直接用内置 `read_file` 查看剥离 ANSI 后的 `0600` 本地日志文件 | `0` 常驻提示词负担 |

## 快速开始

**环境要求：Node.js `>= 20`**（无需 `npm install`，无需构建编译）。

### 一行命令安装（推荐）

自动将运行文件安装到 `~/.gemini/config/plugins/agy-run`，若本机存在 `agy` CLI 会自动执行严格清单校验：

**macOS / Linux：**
```bash
curl -fsSL https://raw.githubusercontent.com/pzpupu/agy-run/main/install.sh | sh
```

**Windows（PowerShell）：**
```powershell
irm https://raw.githubusercontent.com/pzpupu/agy-run/main/install.ps1 | iex
```

**全平台通用（通过 npm / `npx`，无需 `git`）：**
```bash
npx -y agy-run install
```

> [!TIP]
> **在 Antigravity Desktop / IDE 中启用：** 打开 **Customizations → Installed**，确认 **`agy-run`** 已开启，即可在右侧辅助面板打开面板（中文系统自动显示为 **快捷命令**）。
>
> **随时运行安装与运行态自检：**
> ```bash
> npx -y agy-run doctor
> # 或纯离线运行：
> node ~/.gemini/config/plugins/agy-run/scripts/install.mjs doctor
> ```

<details>
<summary>更多安装方式（直接克隆至插件目录、本地克隆安装、官方 <code>agy</code> CLI、按项目团队共享、开发软链接、让 Antigravity 自动安装）</summary>

#### 直接克隆到 Antigravity 插件目录
```bash
# macOS / Linux
git clone https://github.com/pzpupu/agy-run.git ~/.gemini/config/plugins/agy-run
```

```powershell
# Windows (PowerShell)
git clone https://github.com/pzpupu/agy-run.git "$env:USERPROFILE\.gemini\config\plugins\agy-run"
```

#### 本地克隆 + CLI 安装
```bash
git clone https://github.com/pzpupu/agy-run.git
cd agy-run
node scripts/install.mjs install
```

#### 使用官方 `agy` CLI 安装
```bash
git clone https://github.com/pzpupu/agy-run.git
agy plugin validate --strict ./agy-run
agy plugin install ./agy-run
agy plugin enable agy-run
```

#### 按项目安装（适合团队仓库共享）
安装到 `<repo>/.agents/plugins/agy-run`：
```bash
npx -y agy-run install --project /path/to/your-repo
# 或在本地克隆目录中：
node scripts/install.mjs install --project /path/to/your-repo
```

#### 开发者软链接模式
前端改动刷新面板即刻生效：
```bash
node scripts/install.mjs install --link
```

#### 直接让 Antigravity 自动安装
将以下指令直接发送给 Antigravity：
```text
请将 https://github.com/pzpupu/agy-run.git 克隆到 ~/.gemini/config/plugins/agy-run，运行 `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs doctor` 验证可用性，并给我启用 agy-run 插件的入口。
```

</details>

## 核心能力

- **多生态零配置启动命令自动发现**：无需编写 `.vscode/tasks.json`，打开项目即静态解析根目录主流清单并自动探测对应工具链，智能区分常驻**服务**与一次性**命令**，多来源并存时自动为重名卡片补充短来源前缀（如 `pnpm: build` / `make: build`），编辑清单实时热刷新，新增 `.vscode/tasks.json` 后平滑切回显式配置并保留运行中旧服务可见可停：
  - **Node / Deno / PHP**：`package.json`（自动识别 `pnpm`/`bun`/`yarn`/`npm`，跳过内置生命周期与成对 `pre*`/`post*`）、`deno.json(c)`、`composer.json`；
  - **通用任务编排**：`Makefile` / `GNUmakefile`（支持 `.PHONY`、`##` 自文档注释与配方预览，跳过模式规则与构建产物文件）、`justfile`（跳过 `[private]` 与带必填参数配方）、`Taskfile.yml`；
  - **Python（`pyproject.toml`）**：自动识别 `uv`/`poetry`/`pdm`/`pixi`/`rye`/`hatch`/`pipenv`/`.venv`，支持 `poe`/`pdm`/`hatch`/`taskipy`/`rye`/`pixi` 任务表、`[project.scripts]`/`[tool.poetry.scripts]` 控制台入口，以及 Django `manage.py runserver`、`pytest`、`ruff`、`mypy`；
  - **Rust / Go / Java / Flutter / Docker**：`Cargo.toml`（单 crate、多 `[[bin]]` 与 Workspace 成员识别，按服务端依赖自动归入「服务」）、`go.mod`（`cmd/*` 与根 `main.go`）、`pom.xml`（`./mvnw` + Spring Boot / Quarkus）、`build.gradle(.kts)`（`./gradlew` + `bootRun`）、`pubspec.yaml`（Flutter/Dart）、`compose.yml` / `docker-compose.yml`。
- **JetBrains / IntelliJ IDEA 运行配置原生支持**：自动读取 `.run/*.run.xml`、`.idea/runConfigurations/*.xml` 及 `.idea/workspace.xml`（`RunManager`，跳过 `default`/`temporary` 模板），支持 Spring Boot、Java Application、Maven、Gradle、Shell Script、npm、Node.js、Go、Python / Django / Flask / FastAPI、Cargo、Makefile、Docker Compose、Flutter/Dart 及 `CompoundRunConfigurationType` 组合栈，并实时热监听 `.run/` 与 `.idea/` 变更。
- **完整 VS Code 配置支持**：原生支持 `.vscode/tasks.json` 与 `.vscode/launch.json`，涵盖 JSONC 注释与尾逗号、变量展开（`${workspaceFolder}` / `${env:...}` / `${input:...}`）、平台覆写（`osx`/`linux`/`windows`）、`dependsOn` 并发去重、`problemMatcher.background` 就绪判定、`compounds` 组合栈，以及 Go / Flutter / Dart / Node / Python / Chrome 等快速启动配置。
- **Antigravity 原生双列布局与多维度自适应**：宽面板默认启用与 Antigravity 一致的双列布局（左侧宽日志主区 + 右侧紧凑任务栏，支持水平拖拽调宽与双击全宽展开），首次打开无运行中任务时自动隐藏日志区并全宽展示任务；右上角支持一键切换「双列 / 上下」布局并持久化偏好（`< 540px` 自动回退上下布局）。宽屏列表与上下布局下自动按容器宽度切换 2–4 列自适应网格（单项分组智能并排），配合二维 FLIP 动画消除宽屏留白。
- **活跃任务自动置顶、触感 UI 与全量悬浮提示**：启动中的任务通过二维 FLIP 动画平滑置顶至「运行中」分区（重启防闪回抖动）；采用键帽级视觉层级、左侧紧凑分组计数（`组合栈 (1)`）与视口自适应自定义悬浮提示（覆盖全部按钮且防越界重叠）；内置 `--ar-*` CSS 变量隔离，自动适配浅/深色宿主主题与中英文界面（支持 `?lang=en|zh-CN` 强制切换），标签页胶囊统一显示 `快捷命令(n)` / `agy-run(n)`。
- **38px 实时控制台与原地启动占位**：支持 ANSI 色彩渲染、仅看 `stderr` 过滤、拖拽调尺寸与双击展开、窄宽度分级防重叠顶栏、未运行任务居中占位与原地启动按钮、识别日志 `file:line` 一键在 Antigravity 侧边栏打开源码，以及将日志或选中片段附加到输入框 / 发送当前对话 / 新建独立排查对话。
- **本地服务 URL 探测与快捷访问**：自动提取输出或监听端口中的 `localhost` / `127.0.0.1` 地址，支持系统浏览器一键打开与一键复制地址（带打勾反馈）。
- **低侵入 Agent 状态联动**：
  - 存在活跃或失败任务时，自动在聊天输入框上方同步紧凑运行态胶囊（全部空闲后自动移除）；
  - 任务日志实时剥离 ANSI 并以 `0600` 权限落盘为纯文本，新对话开场仅在存在活跃或失败任务时由 `SessionStart` Hook 注入一行摘要，空闲工作区零噪音。
- **外部进程识别与未配置活跃进程纳管（macOS / Linux）**：自动识别同工作区内由单/多对话 Agent 或外部终端启动的同名任务进程与未写入配置的监听/开发监听进程，支持单条安全停止、重启接管实时日志，以及一键无损追加写入 `.vscode/tasks.json`（保留原有 JSONC 注释）；顶栏「全部停止」仅作用于已配置任务，绝不误停外部临时进程。
- **可靠进程树清理与 SSE 连接池治理**：Unix 按独立进程组（PGID）回收子进程树防止端口残留；前后端双层治理 SSE 连接（`MAX_SSE_CLIENTS = 4` + 隐藏页自动断连），避免耗尽浏览器 HTTP/1.1 并发连接槽位。

## 日常维护与更新

| 操作 | 命令 |
| :--- | :--- |
| **健康自检** | `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs doctor` *（或 `npx -y agy-run doctor`）* |
| **仅检查更新（只读）** | `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs update --check` |
| **手动更新至最新版** | `npx -y agy-run@latest install` *（或 `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs update`）* |
| **查看安装与 Sidecar 状态** | `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs status` *（或 `npx -y agy-run status`）* |
| **安全卸载** | `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs uninstall` *（或 `npx -y agy-run uninstall`）* |

> 在本地克隆仓库内，也可直接使用 `./install.sh <子命令>`（macOS/Linux）或 `.\install.ps1 <子命令>`（Windows）。

## 兼容性说明

| 运行环境 | 侧边栏 UI | 托管任务与日志 | 外部进程识别与纳管 |
| :--- | :---: | :---: | :---: |
| **Antigravity Desktop / IDE（macOS）** | 完整支持 | 完整支持（PGID 进程组回收） | 完整支持（`ps` + `lsof`） |
| **Antigravity Desktop / IDE（Linux）** | 完整支持 | 完整支持（PGID 进程组回收） | 完整支持（`ps` + `/proc` + `lsof`） |
| **Antigravity Desktop / IDE（Windows）** | 完整支持 | 完整支持（`taskkill /T /F`） | 优雅降级（仅托管任务） |
| **Antigravity CLI（`agy`）** | 无辅助面板 | Hook 自动静默放行（`{}`） | 不适用 |

## 架构组成

| 模块 | 路径 | 职责 |
| :--- | :--- | :--- |
| **插件清单** | [`plugin.json`](plugin.json) | 符合官方规范的插件元数据，通过 `agy plugin validate --strict` 零警告校验 |
| **UI Sidecar** | [`sidecars/runner/`](sidecars/runner/) | 仅绑定 `127.0.0.1` 的 HTTP + SSE 服务与零构建模块化前端（`index.html`、`styles.css`、`i18n.js`、`view-model.js`、`app.js`） |
| **核心引擎** | [`lib/`](lib/) | JSONC / TOML 解析、多生态清单自动发现、VS Code 与 JetBrains IDEA 配置编译、PGID 进程编排、外部进程发现与运行时状态桥接 |
| **启动钩子** | [`hooks.json`](hooks.json) → [`scripts/session-start.mjs`](scripts/session-start.mjs) | `<50ms` fail-open `SessionStart` 按需状态注入（空闲工作区返回 `{}`） |
| **生命周期 CLI** | [`scripts/install.mjs`](scripts/install.mjs) | 跨平台安装、软链接开发模式、按需更新、`doctor` 自检与身份校验卸载 |

## 安全与隐私

`agy-run` 100% 本地运行：零运行期依赖、零遥测上报、仅监听 `127.0.0.1`、恒定时间 `X-Sidecar-Token` 鉴权、子帧隔离与零 `innerHTML` 渲染、`0600` 运行时与日志权限、工作区软链越界校验，以及外部进程停止前的祖先链 + `lstart` + `cwd` + 命令多重核验。完整安全模型与漏洞披露方式详见 [SECURITY.md](SECURITY.md)。

## 本地开发与测试

```bash
npm test          # 运行全部后端、联动、前端视图模型与安装器测试
npm run validate  # 执行 `agy plugin validate --strict .` 严格校验
npm run doctor    # 运行本机安装与运行态自检
```

欢迎提 Issue 与 PR，详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 开源协议

[MIT](LICENSE) © 2026 pzpupu
