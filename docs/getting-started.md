# Getting Started

**Amadeus Runtime — Agent Hub** · `0.1.0-alpha.1` · 实验性 Alpha

默认示例使用合成数据和确定性模拟模型。运行时不访问外部网络、不读取凭据，不连接真实模型或消息平台。安装前端依赖需要联网。

## 环境要求

- Node.js ≥ 22.5（`engines` 声明要求；SQLite 存储模块依赖 Node.js 内置 `node:sqlite`）
- 已完成离线验证的环境为 **Windows / Node.js 24.15.0**。其他版本和平台尚未认证，包括最低声明版本 22.5。
- npm
- 仓库根目录没有第三方运行时依赖；Web Console 位于 `showcase/console/`，拥有独立依赖，首次安装需要网络

进入包含 `package.json` 的源码根目录，先准备根包。仅含文档和图片的副本无法运行示例。

```bash
npm ci
```

## 首次使用三条路径

### 路径 1：运行本地 Agent

首次体验建议运行下方第二条命令 `npm run demo:local`。第一条用于查看原有聊天流程，两条命令可以独立运行。

```bash
npm run example:local-chat     # Local Channel → 聊天主链 → Mock Provider → 工具执行 → 本地回执
npm run demo:local             # Local Channel → createAgent → 本地工具/合成检索 → 本地回执
```

本地回执中的 `externalConfirmed: false` 表示没有外部平台确认送达。默认示例只完成本地处理。

- 两者都离线运行，不需要真实模型 Key 或平台账号；`npm run example:local-chat` 经测试运行器启动且不转发额外参数，默认使用内存 ChatStore。
- 需要显式启用 Chat SQLite 时，请直接调用示例脚本并传入文件：`node examples/local-chat.mjs --chat-sqlite=<file>`（文件由调用方指定；`npm run example:local-chat` 不会透传该参数；完整 Session SQLite 尚未公开接入）。
- 直接体验独立 Agent Runtime：`npm run example:agent-runtime` 与 `npm run example:agent-runtime:quickstart`。

详见 [本地运行环境](local-runtime.md)、[独立 Agent Runtime](agent-runtime.md) 与 [聊天主链执行流程](runtime/execution-flow.md)。

### 路径 2：用 Web Console 观察执行

Web Console 位于 `showcase/console/`，依赖独立于根目录；首次安装需要网络：

```bash
npm ci --prefix showcase/console
npm run demo:console:local
# 打开 http://127.0.0.1:5187/
```

- `demo:console:local` 构建并启动本地控制台服务器（仅监听 `127.0.0.1:5187`）；Local Mock Mode 的 Playground / Runs / Tools / Knowledge / Runtime 消费真实本地执行数据，模型为确定性 Mock Model，运行数据仅保存在内存中。
- 只运行 `npm run demo:console`（无后端的 Vite 开发服务器）会回退到明确标注的 Demo Mode 静态合成夹具，仅用于静态预览。
- 控制台另含独立静态路由 `#/capability-preview`（「能力预览 · 未发行」）：仅用合成样例示意未发行管理能力边界，不连接 Runtime、不读写运行时配置（浏览器外壳可能保存主题偏好；仅在用户主动切换主题时写入 localStorage）；场景数据与临时状态仅保存在组件内存，不写入浏览器存储。
- 控制台中的 Token 为估算或合成值（`mock-estimate` / `demo-fixture`），仅用于本地估算与演示；本地回执 `local: true` 不包含外部平台投递。
- 当前 Alpha1 实拍与逐图说明见 [README](../README.md#界面实拍alpha1) 与 [Web Console](console-demo.md)。

详见 [Web Console](console-demo.md) 与 [本地运行环境](local-runtime.md)。

### 路径 3：独立使用一个正式模块

无需启动 Console 或完整应用。`package.json` 的 `exports` 提供 `./agent-runtime`、`./agent-runtime/retrieval-ranking`、`./tools`、`./retrieval`、`./document-rag`、`./storage/chat`、`./delivery`、`./subscriptions/rules`、`./tasks/rules` 与 `./package.json`，其余模块通过仓库内相对路径导入。

| 模块 | 最小用法 | 能力与边界 |
|---|---|---|
| 独立 Agent Runtime | `import { createAgent, createModelPort } from 'amadeus-runtime/agent-runtime'`；示例 `npm run example:agent-runtime:quickstart` | 模型、工具、记忆、检索与身份/安全规则全部由调用方显式传入；`createModelPort(options)` 显式接收连接与凭据，不读取环境变量、不重试或兜底 |
| 工具环境 | `import { createToolEnvironment } from 'amadeus-runtime/tools'`；示例 `npm run example:tools` | 实例级注册表/运行时、显式工具定义与调用隔离；不自动发现全局工具 |
| Chat SQLite | `npm run example:chat-storage`，或 `node examples/local-chat.mjs --chat-sqlite=<file>`（直接调用；`npm run example:local-chat` 不透传参数），或 `import { createPublicChatStore } from 'amadeus-runtime/storage/chat'` 后传 `{ backend: 'sqlite', file }` | 默认内存；SQLite 必须显式提供文件或目录；完整 Session SQLite 仓储与宿主尚未公开接入 |
| 检索核心 | `import { LexicalCoreIndex, runHybridRanking } from 'amadeus-runtime/retrieval'`；示例 `npm run example:retrieval` | 词法/混合排序与查询分析；合成语料与离线评估，不包含答案生成 |
| 交付事实与任务纯规则 | `import { summarizeDeliveryFacts } from 'amadeus-runtime/delivery'`；`import { validateTaskEvent } from 'amadeus-runtime/tasks/rules'`；示例 `npm run example:delivery-facts`、`npm run example:task-rules` | 正式交付结果/尝试/账本/事实投影与任务纯规则；默认不执行真实外部发送，本地回执 `local:true`，`dedupeSource:'confirmed'` 仅表示本地去重确认；不包含 TaskBridge 宿主 |
| 订阅纯规则 | `import { evaluateChange } from 'amadeus-runtime/subscriptions/rules'`；示例 `npm run example:subscription-rules` | 正式纯规则与示例；不包含完整生产订阅引擎 |
| 临时文档 RAG | `import { createPublicDocumentRag } from 'amadeus-runtime/document-rag'`；示例 `npm run example:document-rag` | 调用方显式提供文档、scope 与授权回调；不读取文件、不持久化，不自动访问真实文件或用户数据 |
| MCP 纯核心 | 相对导入 `src/capabilities/mcp/{config,execution,schema-measurement,result-governance}.js` | 纯核心无 SDK 依赖；完整 SDK 客户端宿主、连接传输、fixture server 与动态发现尚未发布；`labs/mcp/` 是需单独安装依赖的可选实验子项目 |

- 需要混合排序时，可单独导入包子路径 `amadeus-runtime/agent-runtime/retrieval-ranking`。
- Skill / Plugin 部分规则可用；动态 PluginLoader / extension-host 尚未发布，不应视为可用入口。
- 真实远程模型、外部平台与外部 MCP 验收不在默认范围；真实模型只由调用方通过显式 `createModelPort({ endpoint, apiKey, model, ... })` 或其他显式 `model` 端口接入，运行时不会自动读取环境变量。
- `npm run test:api` 会运行新公开入口测试（`test/public-api-entries-unit.mjs`）与上述工具/检索/RAG/存储/任务示例。

各模块详细 API 见 [模块地图](module-map.md)；存储、交付与订阅规则见 [本地运行环境](local-runtime.md)；文档处理与 RAG 见 [Document Worker 与文档 RAG](integrations/document-worker.md)；MCP 见 [MCP 纯核心与可选实验](labs/mcp.md)。

## 常见问题

| 现象 | 处理 |
|---|---|
| Node.js 版本过低或 `node:sqlite` 无法加载 | 当前声明要求 Node.js ≥ 22.5，但仅 Windows / Node.js 24.15.0 实测，其它版本未认证；请用 `node -v` 确认并按需升级到已测版本 |
| 运行 Console 提示缺少 `vite` / `vue` 等依赖或构建失败 | 根目录 `npm ci` 不安装 Console 依赖；先执行 `npm ci --prefix showcase/console`（首次安装需要网络）后重试 |
| Python Lab / Document Worker 提示缺少解释器或依赖 | 主路径不依赖 Python；可选实验需要 Python ≥ 3.11 并按对应文档安装可选依赖；缺失时命令会失败或返回明确的依赖错误（如 `DEPENDENCY_MISSING`），不会伪造成功 |
| Chat SQLite 缺少路径或打开被拒 | SQLite 必须显式给出 `--chat-sqlite=<file>`（通过 `node examples/local-chat.mjs --chat-sqlite=<file>`）或 `createPublicChatStore({ backend: 'sqlite', file \| dataDir })`；未提供路径会拒绝（`CHAT_STORAGE_PATH_REQUIRED`），不会读取环境变量或默认数据库 |
| 需要真实模型、外部平台或外部 MCP | 默认不启用、不联网、不读取凭据；真实模型需显式传入 `createModelPort(...)` 或自定义 `model`，真实平台与外部 MCP 不在公开验收范围 |

## 验证（完成首次运行后按需执行）

```bash
npm run smoke
npm run check:public
npm test
```

- 组件与契约：`npm run test:contracts`、`npm run test:runtime`、`npm run test:gateway`、`npm run test:session`、`npm run test:tools`、`npm run test:prompt`、`npm run test:integration`
- Agent Runtime 与本地示例：`npm run test:agent-runtime`、`npm run test:showcase`、`npm run test:local-chat`
- 规则与扩展：`npm run test:rules`、`npm run test:extensions`、`npm run test:api`
- 可选实验：`npm run test:labs`；MCP 实验需先在 `labs/mcp/` 安装独立依赖，再运行 `npm run lab:mcp:test` 与 `npm run lab:mcp:acceptance`；工程案例运行 `npm run test:engineering`，基准运行 `npm run benchmark`
- Web Console：安装 Console 依赖后运行 `npm run test:console`
- 重型隔离验证：`npm run check:release`（`npm run check:release:full` 追加 Console 构建与 `benchmark`）；两者面向维护者 Git 仓库，通过 `git` 建立临时快照与克隆，**不适用于无 `.git` 的源码 ZIP**，发布说明中也仅在具备 Git 仓库并获授权时另行执行。
- 上述命令的验证范围以当前实测环境（Windows / Node.js 24.15.0）为限；未验证的 Node.js 22.5–24.14、Linux CI、真实 GitHub Actions 与真实外部集成见 [贡献指南](contributing.md) 与 [安全边界](security.md)。

## 仓库结构（摘要）

```text
README.md / ARCHITECTURE.md / CHANGELOG.md   # 项目首页、架构总览与变更记录
docs/                                         # 使用、契约、设计与工程案例文档
examples/                                     # smoke、local-chat、local-channel、agent-runtime、规则与跨语言示例
labs/                                         # Python、Retrieval、Embedding、MCP 独立可选子项目
integrations/document-worker/                 # Python 文档处理 Worker
showcase/console/                             # Web Console（Vue 3 + TypeScript + Vite；独立依赖）
src/
  agent-runtime/        # 独立 Agent Runtime（包子路径 amadeus-runtime/agent-runtime）
  local-channel/        # 本地 Channel 适配器（合成身份、本地输入与本地回执）
  showcase-runtime/     # 本地主机适配器、确定性 Mock Model、合成语料与本地工具
  bot/                  # 聊天主链、Prompt、记忆、角色、隐私治理与 Profile 契约
  capabilities/         # 交付事实、工具/扩展基础、MCP 纯核心与临时文档 RAG
  storage/              # Chat、配置、认知、记忆存储与生命周期
  subscriptions/        # 订阅纯规则（事件识别、去重、资格、健康、调度、ACL/可见性）
  tasks/                # 任务事件、状态、来源与通知纯规则
  models/ / identity/ / diagnostics/ / observability/ / credentials/ / runtime/
scripts/                # 公开树自查、快照验证、document-worker 与 retrieval-eval 脚本
test/                   # 离线契约、组件、规则与工程案例测试
```

完整说明见 [模块地图](module-map.md)。

## 进一步阅读

- [ARCHITECTURE.md](../ARCHITECTURE.md)：架构与边界
- [本地运行环境](local-runtime.md)、[Web Console](console-demo.md)、[独立 Agent Runtime](agent-runtime.md)
- [Runtime 公共契约](runtime-contracts.md)、[Model Gateway](runtime/gateway.md)、[Session / Run](runtime/session.md)、[Tool Runtime](runtime/tools.md)、[Prompt Runtime](runtime/prompt.md)
- [源码来源说明](architecture/source-migration.md)、[工程案例与复现基准](engineering/README.md)
- [安全边界](security.md)、[占位与隐私规则](placeholder-policy.md)、[贡献指南](contributing.md)
