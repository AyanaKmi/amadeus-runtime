# Amadeus Runtime Web Console

`showcase/console/` 是 Amadeus Runtime 的 Vue 3 + TypeScript + Vite 工程控制台与本地回环服务。它用于观察真实本地执行链、工具调用、合成知识证据与 Runtime 配置，不连接真实远程模型、外部消息平台或生产数据库；另含独立的「能力预览 · 未发行」静态示意页，仅用合成样例说明未发行管理能力的交互边界。

## 功能区

- **Playground**：顶部演示场景目录卡片（模式标签 + 看点 + 预置 Run 状态），提交任务，查看用户输入、最终回答与可展开的执行过程（工具调用、检索证据与运行边界），并标注 Token 来源与本地回执边界；另提供公开规则示例入口。
- **Runs**：Run 列表与状态筛选、执行时间线、工具事实、检索证据、终止原因、本次 Run 的 Prompt 只读预览与原始 Run JSON；桌面端滚动时保持 Run 列表与详情头可见，检查器按详情头与工作台边界限制高度并内部滚动；≤1200px 单列时时间线与检查器各自限高并内部滚动，选择节点不移动页面滚动或焦点。
- **Tools**：显式注册工具、参数 Schema 摘要与只读声明、执行策略、可用性边界与最近调用事实。
- **Knowledge**：合成语料文档、引用定位、检索策略与命中证据实例。
- **Runtime**：当前实例与模式、共享核心/适配器清单、模块与限制、共享 `composeAgentPromptBundle` 的固定 Prompt 分层预览（非单次 Run 快照）。
- **规则示例**（`#/rules-demo`）：订阅规则、任务规则、交付事实三组公开纯规则样例；合成输入、只读确定性结果，不连接宿主或网络。
- **能力预览 · 未发行**（`#/capability-preview`）：静态合成示意页，常驻「未发行管理界面 · 合成示意」标识；展示 P0 能力/场景与 P1 工程节点，窄或矮屏下常驻区压缩为标题与可展开完整说明；场景数据与临时状态仅保存在组件内存，不写入浏览器存储；不连接 Runtime、不读写运行时配置（浏览器外壳可能保存主题偏好）；相关能力未实现、未发行。

## 两种数据模式（明确区分）

| 模式 | 启动方式 | 数据来源 |
|---|---|---|
| **Local Mock Mode** | 由本地控制台服务器（`showcase/console/server/console-server.mjs`）托管构建产物 | 本地回环 HTTP API 后的**真实本地执行**：共享 `src/agent-runtime`（`createAgent`）+ Local Channel + 显式本地工具 + 合成语料检索 + 确定性 Mock Model |
| **Demo Mode** | 静态托管构建产物，或直接 `vite dev` 且未检测到本地 Runtime API | 浏览器端固定合成夹具回放，仅用于静态预览；页面顶部明确标注 Demo Mode |

控制台启动时探测同源 `/api/console/health`。只有收到合法的本地 Runtime JSON 才进入 Local Mock Mode；否则回退到 Demo Mode。`VITE_CONSOLE_DATA_SOURCE=demo` 可强制 Demo Mode，`VITE_CONSOLE_DATA_SOURCE=runtime` 可强制 Runtime 数据源。

> **Mock Model 边界**：Local Mock Mode 中的模型是确定性 Mock Model，不调用真实远程模型；Token 为估算值。工具参数校验、执行/拒绝、证据注入、取消与运行状态转移全部由共享运行时产生。Demo Mode 中的数据全部为静态合成夹具。

## 快速开始

在公开仓库根目录执行：

```bash
npm ci --prefix showcase/console
npm --prefix showcase/console run build
node showcase/console/server/console-server.mjs
# 打开 http://127.0.0.1:5187/
```

也可以在仓库根目录使用脚本：

```bash
npm run demo:console:local   # 构建并启动本地控制台（Local Mock Mode）
npm run demo:console         # 仅启动 Vite 开发服务器（无后端时回退 Demo Mode）
npm run build:console
npm run test:console
```

或在 `showcase/console/` 目录中执行：

```bash
npm ci
npm run dev            # Vite 开发服务器，绑定 127.0.0.1:5187
npm run build          # vue-tsc --noEmit && vite build
npm run preview        # 静态预览，绑定 127.0.0.1:5187（Demo Mode）
npm run demo:local     # 构建并启动本地回环服务器（Local Mock Mode）
npm run serve:local    # 启动本地回环服务器（需已有 dist/）
```

- 首次使用 Console 需要单独安装其前端依赖；根目录 `npm ci` 不包含 `showcase/console` 依赖。
- 本地服务器仅绑定 `127.0.0.1`，同时托管 `showcase/console/dist` 与 `/api/console/*` JSON API。
- 启动时自动预置 5 个演示会话/任务，覆盖计算、知识证据、缺失文档、未知工具拒绝、取消与初始任务列表。

## 校验命令

```bash
npm --prefix showcase/console run dev          # Vite 开发服务器（无后端 -> Demo Mode）
npm --prefix showcase/console run build
npm --prefix showcase/console run preview      # 静态预览 -> Demo Mode
npm --prefix showcase/console run typecheck
npm --prefix showcase/console test
npm --prefix showcase/console run verify:browser    # Demo Mode 浏览器验收
npm --prefix showcase/console run verify:live       # Local Mock Mode 真实回环浏览器验收
npm --prefix showcase/console run verify:rules      # 规则示例样例与公开纯规则函数一致性
npm --prefix showcase/console run screenshots       # 静态 Demo 截图
npm --prefix showcase/console run screenshots:live  # 本地真实模式截图
```

浏览器验收脚本依赖 `playwright-core`（`devDependencies`，不随仓库提交浏览器），使用本机已安装的 Chrome / Edge，可用 `--chrome <path>` 或 `CHROME_PATH` 指定浏览器路径。

## 路由

| 页面 | Hash 路由 |
|---|---|
| Playground | `#/playground`，`?conversation=<id>` 选择会话 |
| Runs | `#/interaction/sessions` |
| Run 详情 | `#/interaction/sessions/<runId>` |
| Tools | `#/tools` |
| Knowledge | `#/knowledge` |
| Runtime | `#/runtime` |
| 规则示例（公开纯规则只读） | `#/rules-demo` |
| 能力预览（未发行静态示意） | `#/capability-preview` |

## 目录

```text
showcase/console/
  index.html
  package.json / package-lock.json
  vite.config.ts / vitest.config.ts / tsconfig.json
  public/favicon.svg
  server/
    console-server.mjs        # 本地回环托管 + /api/console/*（真实本地 Runtime）
  scripts/
    lib/browser.mjs           # 本机 Chrome 启动与截图辅助
    verify-browser.mjs        # 静态 Demo Mode 浏览器验收
    verify-live.mjs           # Local Mock Mode 真实回环浏览器验收
    verify-rules-demo.mjs     # 规则示例样例与公开纯规则函数一致性
    screenshots.mjs           # 静态 Demo 截图
    screenshots-live.mjs      # Local Mock Mode 真实截图
  src/
    main.ts / App.vue
    components/               # 通用控制台组件 + StatusPill / RunTimeline / EvidenceHits / SchemaView / PromptLayersView
    data/                     # 数据源契约、Runtime HTTP 数据源、Demo 数据源、场景目录、规则示例固定样例
    pages/                    # Playground / RunExplorer / Tools / Knowledge / Runtime / RulesDemo / CapabilityPreview
    preview/                  # 未发行能力预览的合成场景数据与只读子视图
    router/                   # Hash 路由
    shared/format.ts          # 状态、耗时与时间展示口径
    stores/consoleStore.ts    # 控制台模式、数据源与各视图状态
    styles/                   # tokens / components / ui-kit / shell / console / 页面样式
```

## 数据与风格边界

- 浅色默认、高对比、克制紧凑的工程控制台；使用 `--am-*` 设计 Token 与 `.am-*` 组件类，不引入 shadcn / Tailwind / 大型 UI 框架。
- 所有数据必须可追溯到当前数据源；Demo Mode 不得伪装成真实执行，Local Mock Mode 不展示任何真实凭据、账号、私有人设或生产内容。
- 本地控制台数据保存在进程内存中：不写 SQLite、不访问真实远程模型、真实 MCP 或外部消息平台。
- 浏览器存储仅用于显式 UI 偏好：主题偏好属于全局外壳，仅在用户主动切换主题时保存；Playground 会话列表仅在其显式收起/展开时保存该偏好；能力预览的场景数据与临时状态仅保存在组件内存。
- 详细运行链、API 与场景说明见 [本地运行环境](../../docs/local-runtime.md) 与 [Web Console](../../docs/console-demo.md)。
