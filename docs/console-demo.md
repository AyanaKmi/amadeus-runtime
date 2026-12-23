# Web Console

Web Console 位于 `showcase/console/`，采用 Vue 3、TypeScript 和 Vite。五个运行区域分别展示任务、执行记录、工具、知识和运行环境。独立的规则示例页只读，未发行的管理能力仅供静态预览。

所有身份、消息、凭据、路径与 Prompt 都使用占位符或合成数据。先确认运行模式，再查看执行记录。

## 先看这里：60 秒参观路线

首次使用请按[快速入门](getting-started.md)联网安装控制台依赖。随后在源码根目录执行 `npm run demo:console:local`，打开 [`http://127.0.0.1:5187/`](http://127.0.0.1:5187/)。

> 当本地 Runtime 不可用时，界面会回退到 **Demo Mode**。此时展示固定示例。要观察新任务的实际执行，请确认页面显示 **Local Mock Mode**。

1. **Playground**　从「演示场景」进入运行详情，或提交合成任务后展开执行摘要。预置场景包括正常完成、知识证据、缺失文档、未知工具拒绝和用户取消。
2. **Runs**　点选工具或检索节点，在右侧核对参数、结果、策略、错误分类和终态。同页可查看 Prompt 安全只读预览及原始 Run JSON。
3. **Tools / Knowledge / Runtime**：分别查看显式注册工具与执行声明、合成语料及命中证据、共享核心/适配器清单与固定 Prompt 分层预览。
4. **规则示例（`#/rules-demo`）**：查看订阅规则、任务规则、交付事实三组公开纯规则样例；合成输入、真实规则函数输出、只读，不连接宿主或网络。
5. **能力预览 · 未发行（`#/capability-preview`）**：按任务审批、订阅投递、记忆成长、身份授权四个合成场景看未发行管理能力的交互边界，并明确标注「未发行管理界面 · 合成示意」，不连接 Runtime、不保存配置。

> 当前文档截图来自 **Local Mock Mode / Demo Mode 的合成数据**；Electron 桌面壳属于私有开发线，详见[范围说明](scope.md)，其隔离实例实拍见 [README 第 07 节](../README.md#07-功能展示)。

## 演示场景目录

场景目录由共享展示数据定义，只为每个卡片绑定当前数据源实际存在的预置 Run，不生成虚构运行。两种模式能诚实产出的场景不同，目录分别标注：

### Local Mock Mode · 实际执行（5 个预置场景）

| 场景 | 看点 | 实际来源 |
|---|---|---|
| 计算表达式 | 工具调用、参数与结果回填、最终回答 | 本地回环共享 Agent Runtime + Mock Model |
| 通票退款期限 | 合成语料检索命中、证据注入与最终回答 | 同上（合成语料检索） |
| 缺失文档（DOC-404） | 请求不存在的文档仍按边界返回，不伪造资料 | 同上 |
| 未知工具 | 仅允许显式注册工具；未知工具不执行 | 同上（工具治理拒绝） |
| 用户取消 | 取消后保留已完成步骤，不生成最终回答 | 同上（AbortSignal 取消） |

### Demo Mode · 静态回放（5 个固定合成场景）

| 场景 | 看点 | 数据来源 |
|---|---|---|
| 正常完成 | `web_search → read_note → summarize` 全部成功 | 浏览器内固定合成夹具 |
| 模型超时失败 | 工具重试后模型调用超时，保留失败节点与原因 | 固定合成夹具 |
| 用户取消 | 用户停止生成，保留已完成步骤 | 固定合成夹具 |
| 部分完成 | `summarize` 失败，仍输出部分结果并说明缺失步骤 | 固定合成夹具 |
| 策略拒绝 | `send_summary` 被演示策略拒绝，不发起发送 | 固定合成夹具 |

场景卡片同时显示模式标签（`Local Mock · 实际执行` / `Demo Mode · 静态回放`）。若预置 Run 尚未加载，卡片不伪造状态，点击仅填入示例任务；不会把静态回放标成真实执行。

## 公开规则示例（`#/rules-demo`）

只读页面，导航中作为次级入口展示。三组样例全部由本仓库公开纯规则函数计算，输入与显示值固定为合成样例：

| 页签 | 展示内容 | 公开模块 / 示例 |
|---|---|---|
| 订阅规则 | 显示时间前缀变化抑制、规则阻断优先于加分、通知资格 | `amadeus-runtime/subscriptions/rules` · `examples/subscriptions/rules.mjs` |
| 任务规则 | 完成/重复事件流转、通知开关、受信成员查询策略、空 allow 默认关闭与不受信身份拒绝 | `amadeus-runtime/tasks/rules` · `examples/task-rules.mjs` |
| 交付事实 | 部分完成逐项事实、未确认去重降级 unknown、传输 unknown 与可重试失败区分、只读账本汇总 | `amadeus-runtime/delivery` · `examples/delivery-facts/run.mjs` |

页面常驻只读边界：不读取真实账号、聊天、数据库或凭据；不连接 TaskBridge / 订阅引擎 / 发送器宿主；不访问网络；不保存配置；完整运行时宿主接入不在本页范围内。同组合成输入可用 `npm --prefix showcase/console run verify:rules` 复核规则函数输出与页面样例一致。

## 能力预览 · 未发行（静态故事线）

独立路由 `#/capability-preview`，以页面内合成样例展示四个 P0 场景：

- **任务与审批**：任务队列、步骤计划与待审批流程；
- **订阅与投递**：事件阶段、可见性范围与交付状态；
- **记忆与成长**：来源条目、记忆差异与人工复核；
- **身份与授权**：主体、资源请求与四层范围授权。

另可切换到 P1 工程结构视图查看公开模块与未发行边界。

页面常驻「未发行管理界面 · 合成示意」标识，窄或矮屏下常驻区压缩为标识与「完整说明：公开可用范围与未发行边界」展开入口。

预览只可浏览、切换、展开与返回：**不连接 Runtime、不发起网络请求、不保存配置、不执行审批/授权/投递**；场景数据与临时状态仅保存在组件内存，不写入浏览器存储（浏览器外壳可能保存主题偏好）。

相关能力未包含在公开版中，相关能力未实现、未发行。

## 两种运行模式（明确区分）

| 模式 | 触发方式 | 数据来源 |
|---|---|---|
| **Local Mock Mode** | 由本地控制台服务器（`showcase/console/server/console-server.mjs`）托管构建产物 | 本地回环 HTTP API 返回的**真实本地执行数据**：共享 `src/agent-runtime`（`createAgent`）+ Local Channel + 显式本地工具 + 共享检索上下文 + 确定性 Mock Model |
| **Demo Mode** | 静态托管构建产物，或直接 `vite dev` 且未检测到本地 Runtime API | 浏览器内固定合成夹具与静态回放，仅用于静态预览；由顶栏统一标注 Demo Mode |

控制台启动时探测同源 `/api/console/health`；只有收到合法的本地 Runtime JSON 才进入 Local Mock Mode，否则回退 Demo Mode。`VITE_CONSOLE_DATA_SOURCE=demo` 可强制 Demo Mode，`VITE_CONSOLE_DATA_SOURCE=runtime` 可强制 Runtime 数据源。

> **Mock Model 边界**：Local Mock Mode 中模型输出由确定性 Mock Model 产生（不调用真实远程模型，Token 为估算值）；工具参数校验/执行/拒绝、检索证据注入、取消、轮次限制与状态流转来自共享正式核心。Demo Mode 中的全部消息与运行记录均为静态合成夹具。
>
> **数据来源标注**：Run 的 Token 来源显式标记为 `mock-estimate`、`demo-fixture` 或 `not-collected`；均仅用于本地估算与演示。`delivery` 仅表示公共 Local Channel 的本地回环回执（`externalConfirmed: false`），不包含外部平台投递成功。
>
> **Prompt 预览边界**：Runs 页只读展示本次 Run 实际发往共享 `createAgent` 模型的请求预览；Runtime 页展示 `composeAgentPromptBundle` 的固定分层预览，不展示或模拟单次运行的 Prompt 快照。
>
> **主题与浏览器存储**：控制台主题偏好仅在用户主动切换时保存到 localStorage（存储不可用时仅本页生效）；Playground 会话列表仅在其显式收起/展开时保存该 UI 偏好；能力预览的场景数据与临时状态仅保存在组件内存。

## 页面范围与截图说明

本页说明公开版 Web Console；Electron 桌面壳属于私有开发线，详见[范围说明](scope.md)，其隔离实例截图见 [README 第 07 节](../README.md#07-功能展示)。

`docs/assets/rel02/` 下的 Console 图片为**当前合成数据实拍与未发行能力合成示意**：Local Mock Mode / Demo Mode + 合成数据 + 确定性 Mock Model；不含真实账号、凭据或私人数据；目录名 `rel02` 为历史沿路径。能力预览图为「未发行管理界面 · 合成示意」，相关能力未实现、未发行。

| 文件 | 内容 | 替代文本 |
|---|---|---|
| `playground.png` | Playground：演示场景卡片、本地任务对话、最终回答与折叠执行过程摘要 | Playground：本地执行任务，查看最终回答与可展开执行摘要 |
| `run-tool.png` | Run 详情：选择工具节点后的执行时间线与右侧检查器 | Runs 详情：选择工具节点查看执行时间线、工具事实与右侧检查器 |
| `run-evidence.png` | Run 详情：知识/证据场景下的检索证据与执行证据摘要 | Runs 详情：检索证据实例与执行证据摘要 |
| `run-prompt.png` | Run 详情：本次 Run 实际请求的 Prompt 只读分层预览 | Runs 详情：本次 Run 的 Prompt 只读分层预览 |
| `run-governance.png` | Run 详情：未知工具被共享工具运行时拒绝，展示拒绝事实与检查器 | Runs 详情：未知工具调用被拒绝及治理边界 |
| `rules-demo.png` | 公开规则示例页：合成输入与确定性规则判定结果 | 规则示例：公开纯规则的合成输入与判定结果 |
| `knowledge.png` | Knowledge：合成语料文档、引用定位与命中证据实例 | Knowledge：合成语料文档、引用定位与检索证据实例 |
| `tools.png` | Tools：显式注册工具、参数 Schema 摘要与执行策略 | Tools：注册工具、参数 Schema 摘要与执行策略 |
| `runtime.png` | Runtime：实例与模式、共享核心/适配器清单及固定 Prompt 分层预览 | Runtime：实例模式、核心清单与固定 Prompt 分层预览 |
| `capability-preview.png` | 能力预览·未发行：静态合成示意页，常驻「未发行管理界面 · 合成示意」标识 | 能力预览·未发行：静态合成示意页，常驻“未发行管理界面 · 合成示意”标识 |
| `capability-preview-narrow.png` | 能力预览·未发行窄屏（800×640）：常驻区压缩为标识与可展开完整说明入口 | 能力预览窄屏：常驻声明压缩为标识与“完整说明”展开入口 |

## 启动本地真实模式

```bash
npm ci --prefix showcase/console
npm --prefix showcase/console run build
node showcase/console/server/console-server.mjs
# 打开 http://127.0.0.1:5187/
```

- 服务器仅监听 `127.0.0.1`，同时托管 `showcase/console/dist` 与 `/api/console/*` 本地 JSON API；
- 启动时用真实本地执行链预跑 5 个演示场景（计算、知识证据、缺失文档、未知工具、取消），初始列表即真实运行结果；
- 控制台子项目脚本：`npm --prefix showcase/console run demo:local`；公开根脚本：`npm run demo:console:local`。

## 静态 Demo Mode 与校验

```bash
npm --prefix showcase/console run dev          # Vite 开发服务器（仅 127.0.0.1:5187），无后端 -> Demo Mode
npm --prefix showcase/console run build
npm --prefix showcase/console run preview      # 静态预览 -> Demo Mode
npm --prefix showcase/console run typecheck
npm --prefix showcase/console test
npm --prefix showcase/console run verify:rules                    # 规则示例与公开纯规则函数一致性
npm --prefix showcase/console run verify:browser                  # Demo Mode 浏览器验收（本机 Chrome）
npm --prefix showcase/console run verify:live                     # Local Mock Mode 浏览器验收
npm --prefix showcase/console run screenshots                     # Demo Mode 静态截图
npm --prefix showcase/console run screenshots:live -- --out <dir> # Local Mock Mode 截图（含规则示例与未发行预览）
```

浏览器脚本依赖 `playwright-core`（`devDependencies`），**不下载浏览器**；使用本机已安装的 Chrome / Edge（`--chrome <path>` 或 `CHROME_PATH`）。

### 截图复现

```bash
npm --prefix showcase/console run demo:local
# 或：npm --prefix showcase/console run build && node showcase/console/server/console-server.mjs
# 浏览器打开 http://127.0.0.1:5187/

npm --prefix showcase/console run screenshots:live -- --out <dir>
# 如需指定本机 Chrome / Edge：追加 --chrome <path>
```

`screenshots:live` 输出 1440×900、1920×1080、800×640 视口截图及 `manifest.json`；`verify:live` 针对 Local Mock Mode 真实闭环验收，`verify:browser` 针对静态 Demo Mode 验收，两者均不访问外部网络。

## 路由

| 页面 | Hash 路由 |
|---|---|
| Playground | `#/playground`（`?conversation=<id>` 选择会话） |
| Runs | `#/interaction/sessions` |
| Run 详情 | `#/interaction/sessions/<runId>` |
| Tools | `#/tools` |
| Knowledge | `#/knowledge` |
| Runtime | `#/runtime` |
| 公开规则示例 | `#/rules-demo` |
| 能力预览（未发行静态示意） | `#/capability-preview` |

## 目录

```text
showcase/console/
  index.html
  package.json / package-lock.json
  vite.config.ts / vitest.config.ts / tsconfig.json
  public/favicon.svg
  server/
    console-server.mjs        # 本地回环静态托管 + /api/console/*（真实本地 Runtime）
  scripts/
    lib/browser.mjs           # 本机 Chrome 启动、截图与采集辅助
    verify-browser.mjs        # 静态 Demo Mode 浏览器验收
    verify-live.mjs           # Local Mock Mode 真实闭环浏览器验收
    verify-rules-demo.mjs     # 规则示例样例与公开规则函数一致性
    screenshots.mjs           # 静态 Demo 截图
    screenshots-live.mjs      # Local Mock Mode 真实截图
  src/
    main.ts / App.vue
    components/               # 复用通用组件 + StatusPill / RunTimeline / EvidenceHits / SchemaView / PromptLayersView
    data/                     # 类型契约、Runtime/Demo 数据源、场景目录与规则示例固定样例
    pages/                    # Playground / RunExplorer / Tools / Knowledge / Runtime / RulesDemo / CapabilityPreview
    preview/                  # 未发行能力预览的合成场景数据与只读子视图
    router/                   # Hash 路由
    shared/                   # format / presentation / statusMeta / jsonView / JsonReader
    stores/consoleStore.ts    # 共享状态（Playground ↔ Runs ↔ Tools ↔ Knowledge）
    styles/                   # tokens / shell / ui-kit / components / console / shared-display / 各页面样式
docs/assets/rel02/            # 公开截图资产（当前合成数据实拍 + 能力预览合成示意）
  playground.png / run-tool.png / run-evidence.png / run-prompt.png / run-governance.png
  rules-demo.png / knowledge.png / tools.png / runtime.png
  capability-preview.png / capability-preview-narrow.png
```

## 界面展示要点与验收细节

<details>
<summary>展开：Playground / Runs / Tools / Knowledge / Runtime / 模式标识的局部行为</summary>

- **Playground**　顶部保留演示场景目录卡片与「公开规则示例」链接，卡片显示模式标签与看点；当前 Run 的助手消息把执行时间线默认折叠为只读摘要「执行过程 · N 个节点」，运行中消息默认展开。

  最终回答直接显示；保留本地回执（`externalConfirmed` 非外部投递确认）、Token 来源与只读运行边界说明。

  窄屏（≤980px）会话横条在挂载和切换时自动横向滚动自身以露出当前会话，不改变输入焦点与消息区位置；会话列表收起/展开仅在用户主动操作时写入该 UI 偏好。
- **Runs / Run Explorer**　详情顺序为运行标题与状态 → 元数据/统计 → 用户消息与最终回答 → 执行时间线 → 执行证据摘要 → 终止原因与错误 → Prompt 安全只读预览。

  桌面宽度下 Run 列表与详情头部在滚动时保持可见；两栏内选中节点检查器按详情头与工作台边界限制高度并 sticky，超高详情在检查器内部滚动；≤1200px 单列时时间线与检查器各自限高并内部滚动；选择节点不移动页面滚动或焦点。

  列表与 Playground 共享同一份当前数据源状态。
- **Tools**：参数 Schema 摘要常显，原始参数声明 JsonReader 默认折叠；≤980px 时工具列表改为 2 列换行。可用性说明为「当前展示列出显式注册于本地运行实例的工具；参数校验、权限与拒绝由共享工具运行时在调用时判定。」
- **Knowledge**：文档卡片保留一行引用定位 source · id · corpusId；检索证据实例只列出有命中的检索节点，成功运行优先、按时间倒序最多 8 条；证据命中来源使用 locator；窄屏语料事实为 2 列。
- **Runtime**：Prompt 分层说明明确「固定 composeAgentPromptBundle 分层预览，不是某次 Run 的实际快照」；缺失的合成语料元数据字段显示「未提供」。
- **能力预览 · 未发行**：常驻「未发行管理界面 · 合成示意」标识；只可浏览、切换、展开与返回，不发起网络请求，不连接 Runtime，不读写运行时配置。

</details>

## 设计系统与边界

- 浅色默认、蓝白高对比、紧凑工程控制台；复用现有 `--am-*` 语义 Token 与 `.am-*` 组件类，不引入 shadcn / Tailwind / 其他 UI 库；
- 运行数据仅来自当前数据源；Demo Mode 不伪装真实执行，Local Mock Mode 不展示任何真实凭据、账号、私密聊天或生产数据；
- 本地运行数据保存在内存中，不写生产 SQLite；不连接真实远程模型、真实 MCP 或外部消息平台；
- 浏览器存储仅用于显式 UI 偏好：控制台主题偏好（全局外壳，仅用户主动切换时保存）与 Playground 会话列表显式收起/展开偏好；能力预览的场景数据与临时状态仅保存在组件内存。

详细运行链、API 契约与演示场景见 [本地运行环境](local-runtime.md)；范围声明见 [开发进度与公开范围](private-progress.md) 与 [安全边界](security.md)。
