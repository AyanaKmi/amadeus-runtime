# 本地运行环境：Local Channel + 共享 Agent Runtime

本地示例与 Web Console 共用 Agent 执行核心。工具在本机运行，模型响应来自确定性模拟模型，检索使用合成语料。

**运行条件**　无需真实模型密钥、消息平台或生产数据库。下图展示从输入到本地回执的路径。

```text
Local Channel（规范本地输入）
  → 公开本地主机适配器（showcase-runtime）
    → 共享 Agent Runtime：createAgent（src/agent-runtime）
      → 可选检索：合成语料 BM25-lite → shared collectRetrievalContext
      → 确定性 Mock Model（决定工具调用与回答文本）
      → 显式工具定义 → 共享工具运行时（tool-executor / tool-policy-core）
    → Run 时间线 / 工具事实 / 状态 / 用量估算
  → Local Channel 本地回执
  → 本地控制台 HTTP API（127.0.0.1）→ Vue Web Console
```

## 明确区分：共享核心、公开适配器、Mock

| 层 | 位置 | 性质 |
|---|---|---|
| Agent 执行循环 | `src/agent-runtime/`（`createAgent`） | **共享正式核心**：模型/工具循环、轮次与调用预算、取消、终态、工具事实、结果回填 |
| 工具运行时 | `src/agent-runtime/tool-runtime.js` → `src/bot/chat/tool-executor.js` / `tool-policy-core.js` | **共享正式核心**：参数校验、执行声明、并发/去重、结果采集、取消/超时 |
| Prompt 最小装配 | `src/agent-runtime/prompt-context.js` → `src/bot/prompt/minimal.js` | **共享正式核心**：显式身份、安全、工具与动态上下文分层 |
| 检索证据注入 | `src/agent-runtime/context-contributions.js` | **共享正式核心**：记忆/检索提供方调用、不可信参考数据边界、Top-K 截断 |
| Local Channel | `src/local-channel/` | **公开适配器**：合成本地用户身份、规范化输入、本地回执；不开网络、不接真实平台 |
| 本地主机适配器 | `src/showcase-runtime/` | **公开适配器**：会话/运行内存状态、时间线采集、合成语料、显式本地工具与确定性 Mock Model |
| Mock Model | `src/showcase-runtime/mock-model.js` | **确定性 Mock**：离线决定调用哪个工具以及回答文本；Token 用量为估算值 |
| 合成语料检索 | `src/showcase-runtime/corpus.js` | **公开适配器 / 合成数据**：消费正式 `query-analysis.js` + `lexical-core.js#LexicalCoreIndex` 的合成语料检索；仅作合成知识库演示，不包含 Retrieval Lab 的完整向量/评估链路 |
| Web 控制台 | `showcase/console/` | **公开前端**：Vue 3 + TypeScript + Vite；本地模式消费真实运行 API，静态托管时回退明确标注的 Demo Mode |

> 本仓库没有复制另一套模型重试、工具执行或 Agent 循环：Mock Model 只负责“模型会怎么回答”，工具校验、执行、失败/拒绝、取消、预算与状态全部走 `src/agent-runtime` 的共享实现。

## 本地工具（真实执行，纯本地）

`src/showcase-runtime/tools.js` 通过 `createAgent({ tools })` 显式注册四个本地工具，由共享工具运行时做参数校验与执行：

| 工具 | effect | 行为 | 真实副作用 |
|---|---|---|---|
| `calculator` | `read` | 自研递归下降算术解析（数字、括号、`+ - * /`、一元正负），不使用 `eval`/`Function` | 无；返回 JSON 结果 |
| `read_document` | `read` | 按 id 读取合成语料文档；缺失返回工具错误 | 无 |
| `search_knowledge` | `read` | 在合成语料上执行 BM25-lite 检索 | 无 |
| `save_note` | `write` | 写入进程内合成笔记列表（校验非空、长度上限） | 仅内存；不写磁盘 |

未注册工具（例如 Mock Model 故意请求的 `lookup_inventory`）由共享工具运行时拒绝并记录为策略拒绝；不执行任何 handler。

## 合成语料与检索证据

`src/showcase-runtime/corpus.js` 包含 6 篇**虚构**的“合成工作坊手册”文档（退款、配送、日程、签到、发票、设备），全部为合成数据。每次运行在模型调用前由共享 `createAgent` 调用检索提供方：

1. 对最后一条用户消息做词法检索；
2. 命中项经 `collectRetrievalContext` 归一化、去重、截断；
3. 作为“检索证据（不可信参考数据）”动态段进入 Prompt；
4. 时间线记录真实命中的文档 id、来源、分数与文本；
5. Mock Model 从注入的上下文中提取证据并标注 `[文档 id]（来源）` 引用。

检索未命中时不会伪造证据，Mock Model 会明确说明上下文未命中。

## 本地入口一：命令行闭环示例

```bash
node examples/local-channel-agent.mjs
# 或通过根脚本
npm run demo:local
```

该示例通过 Local Channel 输入消息，经由 `createShowcaseRuntime()` -> 共享 `createAgent` 执行以下场景并断言真实结果：

- 工具执行：`请计算 (128 + 46) * 3 / 9，并给出结果。` → `calculator` 真实执行并回填结果 `58`；
- 检索证据：`工作坊通票的退款期限是多久？` → 命中 `doc-refund`，回答引用 `[doc-refund]（handbook/refunds）`；
- 运行治理：请求未知工具 → 共享工具运行时拒绝（`unknown-tool`）；读取 `DOC-404` → 工具返回错误；
- 取消：慢任务等待真实 `AbortSignal`，取消后状态为 `cancelled`，不生成成功回答；
- 写入工具：`save_note` 真实写入内存合成笔记。

离线单元测试：`node test/showcase-runtime-unit.mjs`（或 `npm run test:showcase`）。全部使用合成数据，不访问网络、不读取凭据或环境变量。

## 本地入口二：Web Console 本地真实模式

```bash
npm ci --prefix showcase/console          # 首次安装 Console 依赖
npm --prefix showcase/console run build   # vue-tsc + vite build
node showcase/console/server/console-server.mjs
# 打开 http://127.0.0.1:5187/
```

也可以使用 Console 子项目脚本 `npm --prefix showcase/console run demo:local`（构建并启动服务器）；根 `package.json` 提供等价的 `npm run demo:console:local` 入口。

- 服务器仅绑定 `127.0.0.1`，只提供静态 `dist/` 与本地 JSON API，不访问外部网络；`--no-seed` 启动时不预跑演示场景；
- Run 投影包含正式 `error` 登记信息（`reason-registry`）、`termination` 终止原因、共享 `ToolFact`（含未开始/拒绝/取消/超时/去重等状态）、`usage.origin: 'mock-estimate'`（Token 为 Mock 估算，非 Provider 实际用量）、`delivery.externalConfirmed: false`（仅本地回环回执），以及从实际模型请求捕获的只读 `promptPreview`；
- 启动时用**真实执行**跑 5 个预置演示场景（计算、知识证据、缺失文档、未知工具、取消），因此 Runs 页初始数据也是真实运行产生的时间线；
- 控制台自动探测同源 `/api/console/health`：检测到本地服务器进入 **Local Mock Mode**；静态托管（例如直接打开构建产物或 Vite 开发服务器无后端）回退到明确标注的 **Demo Mode** 静态合成夹具；
- 所有运行状态与时间线来自本次真实执行；运行数据保存在进程内存中，重启服务后重置。

### 控制台区域

| 区域 | 路由 | 作用 |
|---|---|---|
| Playground | `#/playground` | 提交真实任务、选择示例任务、观察运行中/成功/失败/取消；实时轮询本地 Run 时间线；支持取消 |
| Runs | `#/interaction/sessions`、`#/interaction/sessions/<runId>` | Run 列表与状态筛选（含运行中）、详情、真实执行时间线（模型调用、检索证据、工具调用、策略拒绝、错误、取消）、终止原因、执行证据摘要、本次 Run Prompt 只读预览、原始 Run JSON |
| Tools | `#/tools` | 展示实际注册工具、参数 Schema 只读阅读器、执行策略（effect/parallel/dedupe/retryEffect）、可用性边界与共享 ToolFact 最近调用 |
| Knowledge | `#/knowledge` | 展示合成语料文档、语料元数据/引用定位、检索策略与真实检索证据实例（命中 id/来源/分数/定位） |
| Runtime | `#/runtime` | 当前实例与模式（Local Mock Mode / Demo Mode）、共享核心与公开适配器清单、运行限制、共享 Prompt 装配的固定分层预览（非某次 Run 快照） |
| 能力预览（未发行静态示意） | `#/capability-preview` | 仅展示未发行管理能力的合成场景与只读结构示意，不连接本地 Runtime API、不读写运行时配置（浏览器外壳可能保存主题偏好）；场景数据与临时状态仅保存在组件内存，相关能力未实现、未发行 |

控制台不含真实凭据、真实账号、私人聊天或生产数据；不加载外部字体/脚本/网络资源。控制台主题偏好属于全局外壳，仅在用户主动切换主题时保存到浏览器 localStorage；Playground 会话列表仅在其显式收起/展开时保存该 UI 偏好。

### 可演示任务

| 任务 | 输入示例 | 预期真实行为 |
|---|---|---|
| 工具执行 | `请计算 (128 + 46) * 3 / 9，并给出结果。` | 模型调用 `calculator`；工具执行返回 `58`；第二轮模型整理结果；时间线记录参数与结果；Local Channel 生成 1 条本地回执 |
| 知识证据 | `工作坊通票的退款期限是多久？` | 命中 `doc-refund`（`handbook/refunds`）；证据注入上下文；回答引用来源；Knowledge 页展示证据实例 |
| 失败治理 | `请调用不存在的工具查询库存。` | 共享工具运行时拒绝未知工具（策略节点）；模型说明未授权操作未执行；无伪造结果 |
| 工具错误 | `请读取不存在的文档 DOC-404。` | `read_document` 返回 `isError`；工具节点标记失败并显示错误；回答说明未找到文档 |
| 取消 | `慢任务取消演示：请等待后回答。` | 运行中点击“取消运行” → AbortSignal 传递 → 状态 `cancelled`，最终回答为空 |
| 写入工具 | `请记录笔记：周五前整理合成演示材料。` | `save_note`（effect=write）写入进程内合成笔记并返回 noteId |
| 运行限制 | `触发工具轮次上限：loop-limit-demo` | 共享运行时在 `maxToolRounds=4` 后以 `AGENT_MAX_TOOL_ROUNDS` 失败；未执行批次标记为拒绝 |

## 本地控制台 API（仅回环）

由 `showcase/console/server/console-server.mjs` 提供，全部返回 JSON，错误统一 `{ error: { code, message } }`：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/console/health` | 健康探测 `{ ok, service, mode, version }` |
| GET | `/api/console/runtime` | 实例/模式/核心/限制/Prompt 分层摘要（无凭据） |
| GET | `/api/console/runs?status=` | Run 列表 |
| POST | `/api/console/runs` | `{ conversationId?, message }` 启动本地运行（经 Local Channel 规范化输入），返回运行中的 Run |
| GET | `/api/console/runs/:id` | Run 详情（运行中时间线实时增长） |
| POST | `/api/console/runs/:id/cancel` | 通过真实 AbortController 取消运行 |
| GET/POST | `/api/console/conversations` | 会话列表 / 新建合成会话 |
| GET | `/api/console/tools` | 实际注册工具及参数/执行策略 |
| GET | `/api/console/knowledge` | 合成语料文档 |

浏览器端 `RuntimeConsoleDataSource`（`showcase/console/src/data/runtimeSource.ts`）只调用以上接口。

## 正式规则、存储与 RAG 的独立消费入口

除本地演示主链外，本仓库提供以下独立入口（均使用合成输入，不读取真实数据）：

- **Chat SQLite 显式启用**　`node examples/local-chat.mjs` 默认使用内存 ChatStore；直接调用并传入 `node examples/local-chat.mjs --chat-sqlite=<临时文件>` 才使用正式 Chat SQLite 仓储与 `createPublicChatStore`（`npm run example:local-chat` 经测试运行器启动，不转发 `--chat-sqlite` 等额外参数）。

  也可通过包导出 `amadeus-runtime/storage/chat` 使用（示例 `npm run example:chat-storage`）。

  未提供显式路径会拒绝（`CHAT_STORAGE_PATH_REQUIRED`），不会读取环境变量或默认数据库路径；完整 Session SQLite 仓储与宿主尚未公开接入。
- **Retrieval 检索核心**：包导出 `amadeus-runtime/retrieval` 提供查询分析、词法索引、排序融合与检索提供方（示例 `npm run example:retrieval`）；`amadeus-runtime/agent-runtime/retrieval-ranking` 提供 Agent Runtime 混合排序入口。
- **Delivery 事实**：包导出 `amadeus-runtime/delivery` 与 `node examples/delivery-facts/run.mjs` 消费正式 `DeliveryOutcome`/Attempt/Artifact/LedgerView/Facts 纯规则；Local Channel 的 `sendTextBatchWithOutcome` 返回同一正式结果合同，默认不执行真实外部发送，`local:true` 仅表示本地回执，`dedupeSource: 'confirmed'` 仅表示本地去重确认，不包含真实平台送达。
- **订阅纯规则**　包导出 `amadeus-runtime/subscriptions/rules` 与 `node examples/subscriptions/rules.mjs` 消费正式事件识别、去重/规则、来源健康、调度/资格与 ACL/可见性纯模块；`decideVisibility` 对缺少、无效、`null`、未知、缺失、连接级或未解析平台 actor 在可见性开关、Owner、本人与管理员分支判定前按 `PLATFORM_ACTOR_UNSUPPORTED` 失败关闭，只接受可信宿主提供的有效平台 actor；Person 关联单独判定，结构性权限仍要求可信宿主输入。

  公开仓库不含真实宿主接线或真实发送链；所有 profile 的撤销保障需真实宿主接入后另行验证。

  完整订阅引擎（网络、模型摘要、图片渲染、事务调度）不在公开范围。
- **任务纯规则**：包导出 `amadeus-runtime/tasks/rules`（`src/tasks/{task-event-rules,access-policy,notification-delivery,task-state,task-sources}.js`）可独立导入（示例 `npm run example:task-rules`）；`createQueryPolicy` 要求可信的受支持平台身份与 canonical 私有 ChatKey 自聊主体，畸形配置失败关闭；公开配置 `allowAllWhenEmpty` 默认 `false`，显式开启只放行空 allow 列表入口且不绕过 Owner/deny/任务归属；完整 TaskBridge 宿主、完整 External Agent Query 宿主、生产 DATA_DIR 与真实任务配置不公开。
- **临时文档 RAG**：包导出 `amadeus-runtime/document-rag`（`src/capabilities/rag/public-document-rag.js`）是正式 `temporary-document-rag.js` / `citation-locator.js` 的薄消费层，由调用方显式提供文档、scope 与授权回调（`authorize`），不读取文件、不持久化，不自动访问真实文件或用户数据（示例 `npm run example:document-rag`）。
- **MCP 纯核心**：`src/capabilities/mcp/{config,execution,schema-measurement,result-governance}.js` 无 SDK 依赖，可在根 `npm ci` 后直接使用，默认不连接外部服务；完整 SDK 客户端宿主、连接传输、fixture server 与动态发现尚未发布。`labs/mcp/` 是需单独安装依赖的可选实验子项目，与正式纯核心分离（见 [MCP 纯核心与可选实验](labs/mcp.md)）。
- **扩展**：正式实例 Tool Registry、包导出 `amadeus-runtime/tools`（`src/runtime/tool-environment.js`，示例 `npm run example:tools`）与 Skill/Plugin 部分规则（manifest 规范化、SkillManager、能力与 Registry 端口、只读工具管理投影）可显式使用；动态 PluginLoader / extension-host 宿主尚未发布。

## 已知限制

- 本地运行链目前使用**确定性 Mock Model**，不调用真实远程模型；`createModelPort` 已作为独立 Agent Runtime 公开入口提供，但本地演示默认不联网；Mock Model / Mock Provider 的 Token 与 Usage 为估算或合成值（Console 标记 `mock-estimate` / `demo-fixture`），仅用于本地估算与演示；
- 真实远程模型、真实平台与外部 MCP 不在默认验收范围；真实模型只由调用方通过显式 `createModelPort(options)`（连接、模型与凭据全部显式提供，不读取环境变量）或其他显式模型端口接入；
- 状态与会话默认仅保存在内存；`node examples/local-chat.mjs --chat-sqlite=<file>` 可显式启用 Chat SQLite，但 Session SQLite 尚未完整公开接入，也不做多进程并发控制；
- 合成语料检索消费正式检索核心的词法/排序部分，用于展示检索证据注入与引用，不等同于完整 Retrieval Lab；
- Python Lab、Retrieval Lab、MCP SDK 协议实验、Document Worker 仍是独立可选实验，未接入本地主运行链；
- Local Channel 回执仅为本地合成回执（`local: true`），不包含真实外部平台交付；Local Channel 与连接级合成身份不自动获得私人平台业务资源权限；平台适配接口仅提供接入边界，访问既有平台身份资源需另行授权；
- 跨会话记忆召回只从 canonical ChatKey 派生受支持平台主体，连接级、非法或冲突身份不能读取其他身份体系的私人印象；不提供任意连接级身份与其他平台私人记忆的无条件互通；公开版不承诺完整多平台身份统一与授权治理；
- 通用 `MemoryStore` 的成员键碰撞修复只覆盖新写入与可证明的旧数据读取：旧 JSON 仅按内容摘要唯一匹配重构旧引用，无法证明的旧引用以 `complete: false` 失败关闭，无 owner 证据的旧 profile 不归属任何新键；旧 SQLite 碰撞歧义行隔离、不改写不删除，歧义身份的写入/删除被阻断，不自动迁移、不承诺生产数据自动升级，处理策略需 Owner 决策；旧原始数据保留；
- 订阅/任务公开的只是纯规则与示例，不包含完整订阅引擎、TaskBridge 宿主、完整 External Agent Query 宿主或真实宿主接线；Person 关联单独判定，不能据此宣称真实发送链或所有 profile 均有撤销保障；
- 声明要求 Node.js ≥ 22.5；当前仅 Windows / Node.js 24.15.0 实测，其余版本与平台未认证；
- 不含 Electron 桌面壳、生产数据库或真实平台通道。
