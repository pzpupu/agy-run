<div align="center">

<img src="assets/logo.svg" alt="agy-run logo" width="76" />

# agy-run · 快捷命令

**零配置、极简低侵入的 Google Antigravity 侧边栏任务启动台，内置 Agent（模型）自动感知。**

[![GitHub Release](https://img.shields.io/github/v/release/pzpupu/agy-run?style=flat-square&logo=github&logoColor=white&label=release&color=2563EB&labelColor=0F172A)](https://github.com/pzpupu/agy-run/releases)
[![npm](https://img.shields.io/npm/v/agy-run?style=flat-square&logo=npm&logoColor=white&color=CB3837&labelColor=0F172A)](https://www.npmjs.com/package/agy-run)
[![CI](https://img.shields.io/github/actions/workflow/status/pzpupu/agy-run/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI&labelColor=0F172A)](https://github.com/pzpupu/agy-run/actions/workflows/ci.yml)
[![MIT 协议](https://img.shields.io/badge/license-MIT-22C55E?style=flat-square&labelColor=0F172A)](LICENSE)
<br />
[![Antigravity 2.0+](https://img.shields.io/badge/Antigravity-2.0%2B-6366F1?style=flat-square&labelColor=0F172A)](#兼容性说明)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-22C55E?style=flat-square&logo=node.js&logoColor=white&labelColor=0F172A)](#快速开始)
[![零运行期依赖](https://img.shields.io/badge/runtime%20deps-0-38BDF8?style=flat-square&labelColor=0F172A)](#极简低侵入设计)
[![空闲零 Token](https://img.shields.io/badge/idle%20tokens-0-10B981?style=flat-square&labelColor=0F172A)](#极简低侵入设计)
[![支持平台](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-64748B?style=flat-square&labelColor=0F172A)](#兼容性说明)

[English](README.md) · 简体中文 · [极简设计](#极简低侵入设计) · [Agent 自动感知](#agent-自动感知) · [快速开始](#快速开始) · [支持生态](#零配置识别与-ide-兼容) · [安全说明](SECURITY.md) · [更新日志](CHANGELOG.md)

</div>

---

**`agy-run`（中文界面显示「快捷命令」）** 将项目中的可运行服务与常用命令直接接入 **Google Antigravity** 右侧辅助面板——开箱识别 `package.json`、`Makefile`、`pyproject.toml`、`Cargo.toml`、`go.mod`、Maven/Gradle、**JetBrains** 与 **VS Code** 配置，支持**按任务类型 / 按配置种类**双模式切换与官方彩色品牌标识，同时让模型自动感知运行中服务、端口与报错日志，**空闲工作区零 Token 开销**。

<p align="center">
  <img src="assets/demo.gif" alt="agy-run 工作流演示：按任务类型与按配置种类双模式切换、官方彩色品牌标识、多生态与 JetBrains 自动发现、ANSI 实时日志、URL 探测与深浅主题切换" width="94%" />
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

---

## 极简低侵入设计

多数任务/运行器插件会向 Agent 塞入大量 MCP 工具定义、全局提示词规则与沉重依赖。`agy-run` 反其道而行之：**在没有任务运行或报错时彻底隐身，不对模型上下文和项目仓库造成任何负担。**

| 维度 | `agy-run` 占用 | 核心价值 |
| :--- | :---: | :--- |
| **MCP / Rules / Skills** | **`0`** | 零常驻提示词膨胀；模型直接使用内置 `read_file` 读取日志 |
| **运行期依赖与构建步骤** | **`0`** | 纯 Node.js `>= 20` 内置模块 + 原生浏览器脚本，无需 `npm install` 或打包 |
| **空闲上下文开销** | **`0 tokens`** | 空闲项目 Hook 直接返回 `{}`；所有任务停止后输入框状态胶囊自动消失 |
| **后台外网请求与遥测** | **`0`** | 100% 本地 `127.0.0.1` 回环运行，纯静态清单解析，零数据上报 |
| **扩展面总数** | **`1` Sidecar + `1` Hook 脚本** | 1 个本地侧边栏面板 + 1 个 `<50ms` fail-open 钩子脚本（`SessionStart` + 每轮开场 `PreInvocation`） |
| **仓库侵入性** | **零修改** | 无需改动项目文件即可开箱运行；发现阶段绝不执行任何项目 CLI |

---

## Agent 自动感知

无需配置 MCP、无需手动复制粘贴端口或日志，Antigravity 中的模型会自动掌握：**哪些服务已在运行、监听地址是什么、哪个命令刚刚失败，以及纯文本日志路径在哪里。**

```mermaid
flowchart LR
  User["侧边栏面板 / 外部终端"] --> Mgr["agy-run 进程编排引擎"]
  Mgr -->|"剥离 ANSI · 0600 落盘"| Logs["本地纯文本日志"]
  Mgr -->|"仅活跃 / 失败时显示"| Capsule["输入框实时状态胶囊"]
  Mgr -->|"仅活跃 / 失败 (<50ms)"| Hook["SessionStart + PreInvocation 钩子"]
  Capsule --> Agent["Antigravity 模型"]
  Hook --> Agent
  Logs -->|"原生 read_file 直读"| Agent
  Agent -.->|"一键附加 / 发送 / 新建排查"| User
```

### 四重无感联动闭环

1. **输入框实时状态胶囊（有状态才出现）**
   只要当前工作区存在运行中或失败的任务（含外部进程），面板会自动在聊天输入框上方同步一条紧凑状态胶囊（包含服务名、探测端口与日志路径）；全部空闲后自动移除，零视觉与上下文残留。
2. **新对话与每轮开场 `<50ms` 按需增量感知（`SessionStart` + `PreInvocation`）**
   在新对话开场（`SessionStart`）以及每轮用户发言开场（`PreInvocation`，仅在 `invocationNum === 0` 时触发）低延迟查询本地 Sidecar：空闲工作区或状态未变化时直接返回 `{}`（`0 tokens`，按会话 SHA-256 指纹去重）；仅在存在活跃或失败任务且状态变更时注入一行紧凑摘要（即便侧边栏处于折叠态也能感知中途启动的服务或失败命令），避免模型重复拉起已占用端口的服务：
   ```text
   [agy-run] Workspace demo-app | Running: api (ready, http://127.0.0.1:8080, log: .../api-a1b2c3.log) | Failed: test (exit 1, log: .../test-d4e5f6.log) | Inspect plain-text logs above with read_file; do not re-launch already-running services.
   ```
3. **纯文本日志镜像，模型原生 `read_file` 直读**
   所有任务的 stdout / stderr 会实时剥离 ANSI 色彩码并以 `0600` 权限原子落盘为纯文本文件，模型无需任何 MCP 工具即可直接调用内置 `read_file` 定位完整报错堆栈。
4. **跨对话外部进程感知与一键送 AI 排查**
   在 macOS / Linux 下自动识别由其他对话 Agent（`run_command`）或外部终端启动的同工作区服务，精准绑定到对应卡片或归入「其他进程」（支持单条安全停止、重启接管日志及无损保存进 `.vscode/tasks.json`）；在日志控制台支持一键将日志或选中片段附加到输入框、发送到当前对话或新建独立排查对话。

---

## 快速开始

**环境要求：Node.js `>= 20`**（无需 `npm install`，无需构建编译）。

### 一行命令安装

**macOS / Linux：**
```bash
curl -fsSL https://raw.githubusercontent.com/pzpupu/agy-run/main/install.sh | sh
```

**Windows（PowerShell）：**
```powershell
irm https://raw.githubusercontent.com/pzpupu/agy-run/main/install.ps1 | iex
```

**全平台通用（`npx`，无需 `git`）：**
```bash
npx -y agy-run install
```

> [!TIP]
> **在 Antigravity Desktop / IDE 中启用：** 打开 **Customizations → Installed**，确认 **`agy-run`** 已开启，即可在右侧辅助面板打开 **快捷命令**。
>
> 随时运行 **`npx -y agy-run doctor`**（离线：`node ~/.gemini/config/plugins/agy-run/scripts/install.mjs doctor`）检查安装完整性、清单校验与 Sidecar 运行态。

<details>
<summary>更多安装方式（直接 git clone、官方 <code>agy</code> CLI、按项目团队共享、开发软链接、让 Antigravity 自动安装）</summary>

#### 直接克隆到 Antigravity 插件目录
```bash
# macOS / Linux
git clone https://github.com/pzpupu/agy-run.git ~/.gemini/config/plugins/agy-run
```
```powershell
# Windows (PowerShell)
git clone https://github.com/pzpupu/agy-run.git "$env:USERPROFILE\.gemini\config\plugins\agy-run"
```

#### 本地克隆 / 官方 `agy` CLI
```bash
git clone https://github.com/pzpupu/agy-run.git
cd agy-run
node scripts/install.mjs install
# 或使用官方 CLI：
# agy plugin validate --strict . && agy plugin install . && agy plugin enable agy-run
```

#### 按项目安装（适合团队仓库共享）
安装到 `<repo>/.agents/plugins/agy-run`：
```bash
npx -y agy-run install --project /path/to/your-repo
```

#### 开发者软链接模式
前端改动刷新面板即刻生效：
```bash
node scripts/install.mjs install --link
```

#### 直接让 Antigravity 自动安装
```text
请将 https://github.com/pzpupu/agy-run.git 克隆到 ~/.gemini/config/plugins/agy-run，运行 `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs doctor` 验证可用性，并给我启用 agy-run 插件的入口。
```

</details>

---

## 零配置识别与 IDE 兼容

`agy-run` 纯静态解析项目根目录清单与 IDE 运行配置，自动识别包管理器与工具链、区分常驻**服务**与一次性**命令**；多来源并存时自动为重名项补充短来源前缀（如 `pnpm: build` / `make: build`），并在文件编辑时实时热刷新。

| 分类 | 识别文件 | 自动识别亮点 |
| :--- | :--- | :--- |
| **VS Code** | `.vscode/tasks.json`、`.vscode/launch.json` | JSONC 注释与尾逗号、`${workspaceFolder}` / `${env:...}` / `${input:...}`、`osx`/`linux`/`windows` 覆写、`dependsOn` 去重、`problemMatcher.background`、`compounds` 与 Go / Flutter / Dart / Node / Python / 浏览器启动项 |
| **JetBrains** | `.run/*.run.xml`、`.idea/runConfigurations/*.xml`、`.idea/workspace.xml` | 通用覆盖 IntelliJ IDEA、WebStorm、PyCharm、GoLand、RustRover、Android Studio 等：支持 Spring Boot、Java、Maven、Gradle、Shell、npm、Node.js、Go、Python / Django / Flask / FastAPI、Cargo、Makefile、Docker Compose、Flutter / Dart 与 `CompoundRunConfigurationType` 组合栈；跳过 `default`/`temporary`；结构化参数直传 argv 防 Shell 注入 |
| **Node / Deno / PHP** | `package.json`、`deno.json(c)`、`composer.json` | 按 `packageManager` > 锁文件 > `npm` 自动选用 `pnpm`/`bun`/`yarn`/`npm`，过滤内置生命周期与成对 `pre*`/`post*` 钩子 |
| **任务编排工具** | `Makefile`、`makefile`、`GNUmakefile`、`justfile`、`Taskfile.yml` | 支持 `.PHONY`、`##`/`#` 自文档注释与配方预览；自动跳过模式规则、构建产物、私有项与必填参数配方 |
| **Python** | `pyproject.toml` | 探测 `uv`/`poetry`/`pdm`/`pixi`/`rye`/`hatch`/`pipenv`/`.venv`；识别 `poe`/`pdm`/`hatch`/`taskipy`/`rye`/`pixi` 任务表、控制台入口，以及 Django `manage.py runserver`、`pytest`、`ruff`、`mypy` |
| **Rust / Go** | `Cargo.toml`、`go.mod` | 单包、多 `[[bin]]`（按名与路径双重去重）、Cargo Workspace 与服务端依赖自动归类；Go `cmd/*`、根 `main.go` 与 `go test`/`build` |
| **Java / 移动 / 容器** | `pom.xml`、`build.gradle(.kts)`、`pubspec.yaml`、`compose.yml`、`docker-compose.yml` | `./mvnw` 与 `./gradlew` 封装器、Spring Boot / Quarkus、Flutter / Dart（显式 `bin/<file>.dart`）、`docker compose up`/`down` |

> [!NOTE]
> **优先级规则：** 一旦项目显式配置了 `.vscode/tasks.json`，自动发现会平滑退让（运行中的旧服务仍保留可见可停）；`.vscode/launch.json` 与 JetBrains 运行配置则与两者自然共存。
>
> **需要接入新生态或 IDE？**
> - **提交支持请求：** [发起新生态 / IDE 支持 Issue](https://github.com/pzpupu/agy-run/issues/new?template=ecosystem_support.yml)，附上示例配置文件与期望启动命令即可。
> - **直接贡献解析器：** 在 [`lib/project-discovery.mjs`](lib/project-discovery.mjs) 或 [`lib/idea-config.mjs`](lib/idea-config.mjs) 中按零依赖静态解析规范新增适配并补充单测，详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 侧边栏工作台体验

- **双模式顶栏分类与官方品牌标识** — 顶栏支持一键切换**按任务类型**（`组合` / `服务` / `命令`）与**按配置种类**（`VS Code` 聚合 `tasks.json` 与 `launch.json`、`JetBrains` 及 13 类项目清单）并持久化记忆，支持横向滚轮与边缘渐隐；空闲卡片右侧展示 `18px` 官方彩色 LOGO（悬停提示来源），运行中平滑让位给重启/停止按钮。
- **Antigravity 原生双列与自适应网格** — 面板宽度 `>= 540px` 默认开启双列布局（左侧宽日志区 + 右侧紧凑任务栏，支持拖拽分栏与一键切换双列/上下），空闲时自动隐藏空白日志区并按宽度切换 2–4 列网格。
- **活跃任务置顶与触感 UI** — 启动中的任务通过二维 FLIP 动画平滑置顶至「运行中」（重启防闪烁）；内置 `--ar-*` 深浅主题隔离、全量视口自适应悬浮提示、中英文自动切换及 `快捷命令(n)` 标签页胶囊。
- **38px 实时 ANSI 控制台与源码跳转** — ANSI 色彩输出、仅看 `stderr` 过滤、拖拽/双击全宽展开、未运行任务原地启动占位，以及点击日志 `file:line` 直接在 Antigravity `fileView` 打开源码。
- **本地 URL 探测与动态配置入口** — 自动提取输出或监听端口中的 `localhost` / `127.0.0.1` 地址（一键打开 / 复制）；顶栏配置菜单动态汇总全部生效的 `.vscode`、JetBrains 与项目清单文件，一键直达编辑。
- **可靠进程树与连接池治理** — Unix 独立进程组（`PGID`）彻底回收子进程树避免端口残留；双层可见性 SSE 限流（`MAX_SSE_CLIENTS = 4`）防止耗尽浏览器 HTTP/1.1 并发连接槽位。

---

## 日常维护与更新

| 操作 | 命令 |
| :--- | :--- |
| **健康自检** | `npx -y agy-run doctor` *（离线：`node ~/.gemini/config/plugins/agy-run/scripts/install.mjs doctor`）* |
| **仅检查更新（只读）** | `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs update --check` |
| **手动更新至最新版** | `npx -y agy-run@latest install` *（或 `... update`）* |
| **查看安装与 Sidecar 状态** | `npx -y agy-run status` |
| **安全卸载** | `npx -y agy-run uninstall` |

> 在本地克隆仓库内，也可直接使用 `./install.sh <子命令>`（macOS/Linux）或 `.\install.ps1 <子命令>`（Windows）。

---

## 兼容性说明

| 运行环境 | 侧边栏 UI | 托管任务与日志 | 外部进程识别与纳管 |
| :--- | :---: | :---: | :---: |
| **Antigravity Desktop / IDE（macOS）** | 完整支持 | 完整支持（PGID 进程组回收） | 完整支持（`ps` + `lsof`） |
| **Antigravity Desktop / IDE（Linux）** | 完整支持 | 完整支持（PGID 进程组回收） | 完整支持（`ps` + `/proc` + `lsof`） |
| **Antigravity Desktop / IDE（Windows）** | 完整支持 | 完整支持（`taskkill /T /F`） | 优雅降级（仅托管任务） |
| **Antigravity CLI（`agy`）** | 无辅助面板 | Hook 自动静默放行（`{}`） | 不适用 |

---

## 架构与安全

| 模块 | 路径 | 职责 |
| :--- | :--- | :--- |
| **插件清单** | [`plugin.json`](plugin.json) | 符合官方规范的插件元数据，通过 `agy plugin validate --strict` 零警告校验 |
| **UI Sidecar** | [`sidecars/runner/`](sidecars/runner/) | 仅绑定 `127.0.0.1` 的 HTTP + SSE 服务与零构建模块化原生前端 |
| **核心引擎** | [`lib/`](lib/) | JSONC / TOML 解析、多生态清单自动发现、VS Code 与 JetBrains 配置编译、PGID 进程编排、外部进程发现 |
| **生命周期钩子** | [`hooks.json`](hooks.json) → [`scripts/session-start.mjs`](scripts/session-start.mjs) | `<50ms` fail-open `SessionStart` + 每轮开场 `PreInvocation`（`invocationNum === 0`）增量状态注入（空闲或未变更返回 `{}`） |
| **生命周期 CLI** | [`scripts/install.mjs`](scripts/install.mjs) | 跨平台安装、软链接开发模式、按需更新、`doctor` 自检与身份校验卸载 |

`agy-run` 100% 本地运行：恒定时间 `X-Sidecar-Token` 鉴权、子帧隔离与零 `innerHTML` 渲染、`0600` 运行时与日志权限、工作区软链越界校验、结构化 IDE 参数无 Shell 直传，以及终止外部进程前的祖先链 + `lstart` + `cwd` + 命令多重核验。完整安全模型见 [SECURITY.md](SECURITY.md)。

## 本地开发与测试

```bash
npm test          # 运行全部后端、联动、自动发现、JetBrains、前端视图模型与安装器测试
npm run validate  # 执行 `agy plugin validate --strict .` 严格校验
npm run doctor    # 运行本机安装与运行态自检
```

将 [`examples/polyglot/`](examples/polyglot/README.md) 作为工作区打开即可在侧边栏一次性预览全部 15 类配置的分类与官方图标效果。欢迎提 Issue 与 PR，详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 开源协议

[MIT](LICENSE) © 2026 pzpupu
