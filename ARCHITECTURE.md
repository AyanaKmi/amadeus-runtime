# 架构总览

Amadeus Runtime — Agent Hub 是一个本地优先、契约优先的 Node.js Agent 运行时。共享核心管理执行规则，适配器负责输入、输出和展示。

| 层次 | 职责 |
| --- | --- |
| 共享核心 | Agent 循环、模型调用、Prompt 装配、工具策略、存储与运行观测 |
| 公开适配器 | 本地渠道、演示宿主与界面，复用核心规则 |
| 默认示例与测试 | 离线运行，只使用合成数据与占位符 |

`amadeus-runtime` · `0.1.0-alpha.1` · 声明要求 **Node.js ≥ 22.5**。目前仅在 Windows / Node.js 24.15.0 实测，其他版本及平台尚未认证。

[分层与代码边界](#分层与代码边界) · [包入口](#包入口与导入方式) · [执行链路](#3-一次-agent-执行的完整链路) · [安全与隔离](#6-安全与隔离原则)

## 1. 设计目标与边界

- **显式输入**：身份、安全文本、模型、工具、记忆/检索来源与限制都由调用方提供；独立 Agent Runtime 只使用显式输入，不读取环境变量、全局配置或凭据库，不自动发现工具。
- **契约与实现分离**：模型配置校验、Prompt 分层、预算解析、策略决策、存储 schema 与失败分类都可以独立导入和离线测试，便于替换 Provider、存储或宿主。
- **失败关闭与有界输出**：未知工具、未授权调用、非法配置组合与缺失凭据返回固定错误码；错误、日志与 Trace 只保留白名单元数据，不携带 Prompt 正文、工具参数、原始响应体或凭据值。
- **共享核心 + 独立适配器**：`src/agent-runtime/`、`src/runtime/`、`src/bot/`、`src/models/`、`src/storage/`、`src/capabilities/`、`src/observability/` 构成共享核心；`src/local-channel/`、`src/showcase-runtime/` 与 `showcase/console/` 是可替换的公开适配器。
- **本地优先**：根仓库没有第三方运行时依赖；SQLite 模块使用 Node.js 内置 `node:sqlite`，数据库路径必须由调用方显式提供。
- **实验性接口**：当前为 `0.1.0-alpha.1`，包导出与模块结构可能调整；默认验证只覆盖离线契约、合成数据与本地 Mock/Stub，未覆盖真实远程模型或外部平台验收。

## 2. 产品整体架构

```mermaid
flowchart TB
    UI["Web Console / Host App"] --> ADAPTER["Public host adapters<br/>Local Channel · Showcase Runtime"]
    ADAPTER --> AGENT["Agent Runtime<br/>createAgent loop"]
    AGENT --> PROMPT["Prompt assembly<br/>shared L1–L5 core"]
    AGENT --> MODEL["Model port / Model Gateway"]
    AGENT --> TOOLS["Tool runtime<br/>schema · policy · executor"]
    AGENT --> CONTEXT["Memory + retrieval context"]
    AGENT --> STATE["Explicit storage<br/>Chat · Memory · Cognition SQLite"]
    AGENT --> OBS["Run facts<br/>events · usage · ToolFact"]
    OBS --> TRACE["Trace / Logger"]
    RULES["Delivery / Subscription / Task rules"] -. independent pure modules .-> UI
    LABS["Optional labs & workers"] -. separate processes .-> UI
```

### 分层与代码边界

| 层 | 主要位置 | 职责 |
|---|---|---|
| 独立 Agent Runtime | `src/agent-runtime/` | `createAgent` 多轮模型/工具循环、显式模型端口、Prompt 组合、记忆/检索上下文注入、限制与取消 |
| 共享 Prompt 核心 | `src/bot/prompt/` | L1–L5 分层、B0–B5 桶与 segment 契约、来源/信任规则、Profile 合并、装配与后处理管线 |
| 共享聊天主链 | `src/bot/chat/` | ChatStore、唤醒扫描、会话注册、回合驱动、聊天 Agent Loop、工具守卫/执行、缓存与策略核心 |
| 低层 Runtime 契约与组件 | `src/runtime/` | Config/Path/Credential/Trace/Logger Port、`createRuntimeContext`、Model Gateway、Session/Run、Tool Runtime、Prompt Runtime、model-execution 边界 |
| 模型配置与能力元数据 | `src/models/` | 配置目录、组合校验、有效配置预览、请求构造、预算下限、价格与能力/思考参数 |
| 能力与纯规则 | `src/capabilities/{delivery,mcp,rag,extensions}/`、`src/subscriptions/`、`src/tasks/` | 交付事实、MCP 纯核心、临时文档 RAG、Skill/扩展注册、订阅与任务规则 |
| 状态与存储 | `src/storage/` | 配置、Chat、记忆、认知文档 SQLite 仓储；备份、完整性、观测与生命周期 |
| 身份与证据记忆 | `src/identity/`、`src/bot/{memory,growth,review,roles,privacy,profile}/` | 账号/会话引用、Person 服务与治理、记忆存取/召回、证据成长与审核策略、角色/人格/隐私 schema |
| 可观测性 | `src/observability/`、`src/diagnostics/` | 有界 Trace 与落盘、日志脱敏、模型请求观测、用量计价、失败原因登记 |
| 公开适配器与界面 | `src/local-channel/`、`src/showcase-runtime/`、`showcase/console/` | 本地合成输入/回执、内存演示宿主与合成语料/工具/Mock Model、Vue 控制台 |
| 可选实验与集成 | `labs/python/`、`labs/retrieval/`、`labs/embedding/`、`labs/mcp/`、`integrations/document-worker/` | 独立 Python/检索/Embedding/MCP 实验和 Document Worker；需要单独安装依赖或本地模型 |

### 包入口与导入方式

`package.json` 的 `exports` 提供以下入口：

| 子路径 | 目标 |
|---|---|
| `amadeus-runtime/agent-runtime` | `src/agent-runtime/index.js` |
| `amadeus-runtime/agent-runtime/retrieval-ranking` | `src/agent-runtime/retrieval-ranking.js` |
| `amadeus-runtime/tools` | `src/runtime/tool-environment.js` |
| `amadeus-runtime/retrieval` | `src/retrieval/index.js` |
| `amadeus-runtime/document-rag` | `src/capabilities/rag/index.js` |
| `amadeus-runtime/storage/chat` | `src/storage/chat/public-store.js` |
| `amadeus-runtime/delivery` | `src/capabilities/delivery/index.js` |
| `amadeus-runtime/subscriptions/rules` | `src/subscriptions/rules.js` |
| `amadeus-runtime/tasks/rules` | `src/tasks/rules.js` |
| `amadeus-runtime/package.json` | `package.json` |

其余模块通过相对路径从 `./src/...` 导入。完整模块清单与最小示例见 [模块地图](docs/module-map.md)。

## 3. 一次 Agent 执行的完整链路

本节沿一次执行说明各模块何时介入。排查问题时，可以按现象直接定位到相应环节。

| 关注点 | 对应章节 |
| --- | --- |
| 输入来源、模型选择和请求内容 | 3.1 输入、3.2 模型、3.3 Prompt |
| 工具是否获准执行、何时停止 | 3.4 工具、3.5 预算与取消 |
| 数据保存、证据来源与事后核对 | 3.6 状态与记忆、3.7 检索、3.8 运行记录 |

```mermaid
flowchart TD
    INPUT["agent.run({ messages, signal, onEvent })"] --> NORM["normalize history<br/>trim by message/token budget"]
    NORM --> CTX["memory recall + retrieval evidence<br/>untrusted reference data"]
    CTX --> PROMPT["compose prompt bundle L1–L5<br/>tool definitions + dynamic segments"]
    PROMPT --> MODEL["model(request)"]
    MODEL -->|toolCalls| TOOL["tool batch<br/>validate → policy → execute"]
    TOOL -->|role: tool results| NEXT["append tool messages<br/>update usage + ToolFact"]
    NEXT --> MODEL
    MODEL -->|final text| RESULT["AgentRunResult<br/>text · messages · toolCalls · usage · stats"]
    RESULT --> EVENTS["onEvent: run-start / round-start /<br/>tool-start / tool-end / run-end"]
```

### 3.1 输入如何进入 Agent

独立 Agent Runtime 的入口是 `createAgent(config)`，返回冻结的 `{ run, close }`：

```js
import { createAgent } from 'amadeus-runtime/agent-runtime';

const agent = createAgent({
  identity: { name: 'Assistant', text: 'You are a synthetic offline assistant.', lead: 'Answer from supplied context.' },
  safety: 'Use only synthetic data supplied by the caller.',
  model: async (request) => ({ content: 'ok', finishReason: 'stop', usage: { promptTokens: 4, completionTokens: 1, totalTokens: 5 } })
});

const result = await agent.run({ messages: [{ role: 'user', content: 'hello' }] });
```

- 必填配置为 `identity`、`safety` 与 `model`；`tools`、`memory`、`retrieval`、`limits` 可选。配置非法时抛出 `TypeError`，`code` 为 `AGENT_CONFIG_INVALID`。
- `run({ messages, signal, runId, onEvent })` 的消息只接受 `user`、`assistant`、`tool` 角色；`system`、`developer` 或未知角色会被拒绝并抛出 `AGENT_INVALID_MESSAGE`。历史消息会被规范化为安全字段并裁剪，系统消息由运行时统一装配。
- 运行时不会把调用方的 `messages` 直接当作系统指令；每轮结束后 `result.messages` 只包含规范化后的非 `system` 历史。
- **本地演示链路**　Local Channel 的 `ingress.submit()` 把合成输入规范化为本地消息；Showcase Runtime 把消息与历史交给共享 `createAgent`，再把本地回执写回 Local Channel。

  命令行示例见 `examples/local-channel-agent.mjs`。
- **低层聊天主链**　仓库同时保留一条直接消费 `ChatStore` 的多轮聊天主链（`src/bot/chat/agent-runner.js`、`turn-runner.js`、`sessions.js`、`wake-scan.js` 等），由 `examples/local-chat.mjs` 离线驱动。

  它与独立 Agent Runtime 共用 Prompt、工具策略/执行和模型边界等正式核心。

### 3.2 模型如何接入

模型连接有两层用法，均要求调用方显式提供连接信息：

1. **独立 Agent Runtime**：`model` 可以是 `async (request) => response` 函数，或带 `complete(request)` / `execute(request)` 方法的对象。请求包含 `messages`、`tools`、`toolChoice`、`temperature`、`maxTokens`、`signal` 与从 1 开始的 `round`。
   - 响应可以是规范形状 `{ content, toolCalls, finishReason, usage }` 或 OpenAI 兼容形状；`normalizeModelResponse()` 只保留内容、工具调用、结束原因、可选 `model` 与映射后的 usage，原始响应壳层、headers 与密钥不会越过边界。
   - `createModelPort(options)` 返回单次尝试的 `complete(request)`，可从 `amadeus-runtime/agent-runtime` 导入。所有端点、模型、凭据、超时与传输选项来自显式 `options`；**不读取环境变量或配置，不重试、不兜底、不做多 Provider fallback**。
2. **低层 Runtime**：`src/runtime/index.js` 提供 `createModelGateway({ runtime, registry, providers, retry, budget })` 与 `createProviderRegistry`、`createMockProvider`、`createOpenAICompatibleProvider`。
   - Provider 显式注册；内置 Mock Provider 与最小 OpenAI-compatible Chat Completions HTTP Provider（仅 `stream:false`）。
   - Gateway 通过 `runtime.credentials.resolve()` 获取凭据，只对有限的可重试错误做有界重试；它**不执行工具**，重试只重新调用模型生成。
   - 模型配置目录、三态组合校验（`VALID` / `INVALID` / `INDETERMINATE`）、有效配置预览与用途预算位于 `src/models/`；组合失败不会被伪装为通过。
   - 默认测试与示例使用 Mock Provider、确定性模型函数或本机 HTTP Stub，不发起真实远程模型验收。

### 3.3 Prompt 如何装配

Prompt 装配复用 `src/bot/prompt/` 的共享契约，不维护第二套分层规则：

- **L1–L5 分层**：L1 `identity`（身份/角色）、L2 `safety`（安全/权限边界）、L3 `tools`（工具说明）、L4 `personal`（资料/个性化）、L5 `dynamic`（本轮动态上下文，映射为 `user` 角色）。
- **B0–B5 桶与 segment 契约**：每个片段有来源、信任级别、顺序、作用域与编辑策略；`composePromptLayer`、`promptLayersText`、`promptLayerSegmentRanges` 负责渲染并将可见 segment 映射回文本字符区间。
- **独立 Agent Runtime**　`composeAgentPromptBundle` 关闭平台默认内容，只使用调用方提供的 `identity` / `safety` / 工具输入 / 动态片段。

  `buildRuntimeDynamicSegments` 把记忆召回与检索证据包装为带固定边界说明的不可信参考数据；`buildAgentMessageList` 生成 `[system 分层, 历史消息, 动态 user]`。

  历史先按 `maxHistoryMessages` / `maxHistoryTokens` 裁剪；若设置 `maxInputTokens`，会先扣除系统层、动态段与工具定义占用，剩余预算不足时直接失败为 `AGENT_INPUT_BUDGET_EXCEEDED`。
- **低层 Prompt Runtime**　`src/runtime/prompt/index.js` 提供 `createPromptAssembler`、`assemblePrompt`、`buildModelRequest`。

  它读取 Session 历史与调用方传入的模型可见工具定义，校验工具调用/结果配对，严格限制 L1–L4 来源与信任（L2 安全层只接受受信的 `runtime` / `default`），按字符预算裁剪并输出不含正文的诊断（`estimated:'chars'`）。
- **Profile 与后处理**：`src/bot/prompt/contract/profiles.js`、`resolve/merge.js` 和 `postprocess/pipeline.js` 提供 Profile 多层合并、内容哈希与固定顺序后处理阶段（expression → skill-hook → review）。
- 公开示例只使用 `<PERSONA_PROMPT>`、`<SYSTEM_PROMPT>` 等占位符，不包含真实人设或真实 Prompt。

### 3.4 工具如何注册和执行

- **独立 Agent Runtime**　工具只来自 `createAgent({ tools })` 的显式数组，不读取全局 Registry。

  每个工具声明 `id`（或 `name`，匹配 `[A-Za-z0-9_-]{1,64}`、同一 Agent 内唯一）、`description`、`parameters`（JSON Schema 子集）、可选 `execution`（`effect: 'read' | 'write'`、`parallel`、`dedupe`、`retryEffect`）与 `run(args, context)`。
  - `createAgentToolRuntime` 复用共享 `src/bot/chat/tool-executor.js` 与 `tool-policy-core.js` 的参数校验、执行声明、并发/去重、超时/取消与结果采集逻辑。
  - 模型只看到 `{ type: 'function', function: { name, description, parameters } }` 投影；handler、执行声明与信任信息不进入模型请求。
  - 未知工具、参数无效、超出调用预算的调用不会执行 handler，而是返回错误结果并记录事实；结果按 `maxToolResultChars` 截断，以带 `tool_call_id` 的 `role: 'tool'` 消息回填，再进入下一轮模型调用。
- **低层 Tool Runtime**（`src/runtime/tools/index.js`）：
  - `createToolRegistry()` 默认把注册定义标为不可信，只有 `register(def, { trusted: true })` 才可信；`projectModelDefinitions` 只输出可信定义的 `name/description/parameters`，不暴露 handler 或策略。
  - `createToolPolicy` 返回 `ALLOW` / `DENY` / `REQUIRE_APPROVAL`；读类默认允许，写/外部/未知副作用默认拒绝，`deny` 优先。`createApprovalPort` 的一次性审批绑定调用、工具、Run/Session 与参数哈希。
  - `createToolExecutor` 为每次执行创建独立 Invocation；审批未通过、策略拒绝、参数错误时 handler 调用次数为 0。副作用矩阵决定是否允许重试、缓存、去重与并行；写/外部/未知副作用工具在 handler 运行期间持有全局独占锁。
- **实例工具环境**　`src/runtime/tool-environment.js`（包导出 `amadeus-runtime/tools`）组合实例 Registry、显式 `configProvider`、策略解析器、工具服务与调用准备/执行辅助；适合需要与低层 Runtime 对齐的宿主使用，示例见 `examples/tool-environment.mjs`。

  扩展注册基础位于 `src/capabilities/extensions/`（manifest、`SkillManager`、`SkillRegistry`、`CapabilityRegistry`、`createToolRegistry`、`createToolRegistryPort` 与只读工具管理投影）；动态 `PluginLoader` 与 `extension-host` 当前不在公开入口中。

### 3.5 执行预算与取消如何生效

`createAgent` 的 `limits` 控制执行边界；非法或越界值抛出 `AGENT_CONFIG_INVALID`。

| 限制 | 默认值 | 生效方式 |
|---|---:|---|
| `maxRounds` | 8 | 模型调用轮数；达到上限仍在请求工具或下一轮时返回 `status: 'max-rounds'` 与 `AGENT_MAX_ROUNDS` |
| `maxToolRounds` | 4 | 工具批次轮数；达到上限不执行新批次，返回 `status: 'max-tool-rounds'` 与 `AGENT_MAX_TOOL_ROUNDS` |
| `maxToolCallsPerRound` | 8 | 单批次最多实际执行的工具调用数；超出调用标记 `rejected` / `limit-exceeded`，handler 不执行 |
| `maxTotalToolCalls` | 32 | 单次 run 的工具调用总数上限，与单批上限共同限制每批可执行数量 |
| `maxParallel` | 4 | 工具批次并发执行上限 |
| `toolTimeoutMs` | 0 | 单工具超时毫秒数；`0` 表示不启用；超时结果不重试 |
| `maxToolResultChars` | 8000 | 工具结果字符上限；超出会截断并在事实中标记 `truncated`；`0` 表示不截断 |
| `maxHistoryMessages` / `maxHistoryTokens` | `null` | 历史消息裁剪上限；被丢弃条数计入 `stats.historyDropped` |
| `maxInputTokens` | `null` | 固定系统层、动态段与工具定义之外的输入预算；不足时返回 `AGENT_INPUT_BUDGET_EXCEEDED` |
| `maxRetrievalItems` | 5 | 注入动态上下文的检索证据条数上限（1–20） |
| `temperature` / `maxTokens` | `null` / 0 | 原样传给模型端口；`0` 表示不指定输出 token |

- **预算解析**　低层 `src/runtime/model-execution/` 的 `resolveBudget({ purposeId, model, budgetIntent, profile })` 按“显式 intent > 用途 profile > 模型输出下限”解析，并预检响应字节上限（默认上限 256 KiB）。

  Model Gateway 在调用前拒绝超硬顶请求，在调用后按输出 token / 响应字节检查并映射为 `BUDGET_EXHAUSTED`。
- **取消传播**　`agent.run({ signal })` 的 `AbortSignal` 会传给模型请求、记忆召回、检索提供方与工具 `context.signal`。

  运行前已取消时直接返回取消结果；运行中取消返回 `status: 'cancelled'`、`cancelled: true`、`ok: false` 与 `error.code: 'AGENT_CANCELLED'`，并保留已经产生的消息、工具事实与 usage。

  工具 handler 需要自行监听 `signal` 才能及时中止正在进行的副作用。
- **低层生命周期**　`runtime.abort()` 停止接收新 Run 并传播到在途 Run/Invocation；`run.cancel()` / `run.abortRun()` 只作用于该 Run；`invocation.abort()` / `dispose()` 或 `invocation.context.abort()` 只作用于当前 Invocation，**不会升级为 Run 取消**。

  Run 终态不可覆盖，重复 `finish` 幂等，迟到结果不改变终态；每次 Invocation 有独立 Trace span 语义。

### 3.6 状态、记忆与 SQLite 如何连接

- **独立 Agent Runtime 无持久化状态**：一次 `run()` 的工作历史、工具事实与 usage 只存在于本次调用；`agent.close()` 后拒绝新运行（`AGENT_CLOSED`）。
- **Session 与 Chat**：低层 `createSessionManager({ runtime })` 管理内存 Session、独立历史与同一 Session 单活动 Run；完整 Session SQLite 仓储与宿主当前未公开，公开仓库提供内存 Session Repository（`src/storage/sessions/in-memory-repository.js`）。
- **Chat SQLite 显式启用**　`createPublicChatStore({ backend: 'memory' | 'sqlite', file, dataDir })` 默认使用内存仓储；只有显式指定 `backend: 'sqlite'` 并提供 `file` 或 `dataDir` 时才打开正式 Chat SQLite（schema、建表与升级、`ChatRepository`、`ForwardRepository`）。

  重新打开同一文件可恢复状态；调用方负责关闭并清理目录。

  示例：`node examples/local-chat.mjs --chat-sqlite=<TMP>/chat.db`。
- **记忆**　`src/bot/memory/` 提供 `MemoryStore`、受控召回、更新计划与维护操作，repository 由调用方注入。

  SQLite 版通过 `openMemoryStorageSync({ file | dataDir })` + `MemoryRepository` 连接；`JsonMemoryRepository` 提供行为一致的 JSON 适配器供调用方选择。

  `createAgent({ memory })` 只消费调用方显式传入的字符串、数组、`{ recall }` 或函数，包装为不可信参考数据。

  通用 `MemoryStore` 的非数字成员键已改为无碰撞编码；旧 JSON 仅在内容摘要唯一匹配等可证明条件下重构旧引用（否则 `complete: false` 失败关闭，无 owner 证据旧 profile 不归属），旧 SQLite 碰撞歧义行隔离不改写不删除并阻断歧义身份写入/删除，不自动迁移、不承诺生产数据自动升级。
- **认知与证据成长**　`src/bot/growth/schema.js` 定义材料、经历、认识、角色/人格提案等状态结构与证据撤回级联；`GrowthService`、`GrowthFileStore`、`review/evidence.js`、`GrowthReviewService`、`src/storage/cognition/` 的 `CognitionRepository` 与 `SqliteDocumentStore` 提供事务适配、CAS/历史与 SQLite 文档存储。

  `openCognitionStorageSync({ file | dataDir })` 是显式打开入口。
- **身份与人格策略**　`src/identity/` 提供引用、`PersonService`（repository 注入）、治理快照、称呼/Tag/声明与解析服务；`src/bot/roles/`、`bot/privacy/`、`bot/profile/` 提供角色/人格策略、隐私设置、资料与工作流 profile schema。

  公开仓库不包含真实身份数据、Person 持久化 Repository 或完整人格控制面。
- **配置存储**　`src/storage/config/` 用 SQLite 的 `config_current` / `config_revisions` 持久化当前权威配置与修订，并提供敏感路径脱敏与显式导出辅助；公开聊天示例使用的 `src/runtime/public-config.js` 是独立的内存配置适配器，不读取外部配置文件。

  备份/恢复、完整性检查、容量投影与保留生命周期位于 `src/storage/backup.js`、`integrity.js`、`observability.js` 与 `src/storage/lifecycle/`，均需显式路径。
- **清理责任**：`runtime.close()` 只 abort/finish、排空 Trace 与日志并关闭存储句柄，**不删除数据目录**；所有 SQLite 文件与临时目录由调用方清理。

### 3.7 检索证据如何进入结果

1. **提供方输入**：`createAgent({ retrieval })` 接受显式 `items` 数组、字符串、`{ search }`、`{ retrieve }`、可选 `rank` 方法或函数。
2. **召回与处理**：模型调用前，运行时以最后一条 `user` 消息为 query 调用 `collectRetrievalContext`；提供方返回的候选会被规范化、去重，并按 `maxRetrievalItems` 截断。默认保持词法/稠密候选的确定性顺序；显式传入 `rank` 或使用 `amadeus-runtime/agent-runtime/retrieval-ranking` 的 `createRankedRetrievalProvider` 时，由正式混合排序核心（`src/bot/corpus/hybrid-ranking.js`）排序。
3. **进入 Prompt 与结果**：命中项作为“检索证据（不可信参考数据）”写入 L5 动态段，带 `[id]（source）` 标签，不成为系统指令；命中内容进入模型输入并反映在最终回答中。`result.toolCalls` 记录工具事实；Showcase Runtime 时间线另外记录命中的文档、来源、分数与文本。
4. **降级语义**：检索或记忆提供方失败时记为 `warnings`（`retrieval-failed` / `memory-recall-failed`）并继续运行；调用方取消则传播为取消结果。
5. **正式检索核心与 RAG**：`src/bot/corpus/` 提供查询分析、BM25 词法核心、融合排序、标识符保护与访问辅助，并通过包导出 `amadeus-runtime/retrieval` 与 `amadeus-runtime/agent-runtime/retrieval-ranking` 暴露（示例 `examples/retrieval.mjs`）；`src/showcase-runtime/corpus.js` 消费词法核心检索合成语料。`src/capabilities/rag/public-document-rag.js`（包导出 `amadeus-runtime/document-rag`）是正式临时文档 RAG 与引用定位的薄消费层：调用方显式提供已提取文档、`scope: { chatKey, sessionId }` 与 `authorize` 回调，`addDocument` / `addExtractedDocument` / `search` 返回正式结果与 `citation` / `label`，不读取文件、不持久化、不调用答案生成模型（示例 `examples/document-rag.mjs`）。

### 3.8 运行事实如何被观察

- **返回值事实**：`AgentRunResult` 包含 `ok`、`status`（`completed` / `cancelled` / `failed` / `max-rounds` / `max-tool-rounds`）、`finishReason`、`text`、`messages`、`toolCalls`、`usage`、`stats`，以及可选 `error`、`warnings` 与 `runId`。
- **ToolFact**：每次工具调用记录 `callId`、`name`、`status`、`ok`、`effect`、`started`、`deduped`、`cancelled`、`timedOut`、`notStarted`、`execMs`、可选 `reason` 与 `truncated`。
- **事件流**　`createAgent({ onEvent })` 或 `agent.run({ onEvent })` 接收 `run-start`、`round-start`、`tool-start`（含 `callId` / `name` / `args`）、`tool-end`（携带事实与结果内容）、`run-end`、`run-error`；观察者抛错不会中断运行。

  Showcase Runtime 用这些事实驱动时间线：模型、检索证据、工具、策略拒绝、错误、取消、终态、用量来源与本地回执。
- **低层 Trace 与日志**　`createRuntimeContext` 为每个实例创建独立的 `trace` 与 `logger` 端口；`run.span()`、`run.modelCall()`、`run.toolCall()`、`run.finish()` 写入有界 span，`rt.trace.readRuns()` / `readRun()` 查询。

  Trace 只接受白名单元数据（provider、model、invocationId、errorCode、usage、durationMs 等），不写 Prompt、工具参数、响应正文或凭据；写入失败按 `failOpen` 策略记录日志或抛出 `TRACE_WRITE_FAILED`。
- **低层可观测模块**：`src/observability/` 提供 `TraceStore`、`trace-bridge`、日志脱敏、模型请求观测、操作上下文、AI 任务/用途目录与用量计价；`src/diagnostics/reason-registry.js` 统一失败原因分类。示例与验证见 `examples/runtime-integration.mjs`、`node test/runtime-trace-meta-unit.mjs` 与 [工程案例与复现基准](docs/engineering/README.md)。
- **Web Console 数据源**　本地服务器仅绑定 `127.0.0.1`，通过 `/api/console/*` 暴露当前内存 Run 时间线、工具、知识与运行时信息；`Local Mock Mode` 消费真实本地执行数据，静态托管时回退到明确标注的 `Demo Mode`。

  Mock Model 的 Token 是估算值（`mock-estimate`），仅用于本地估算与演示。

## 4. 交付、订阅与任务规则的独立使用

```mermaid
flowchart TB
    FACTS["Run / Tool facts"] --> DELIVERY["Delivery rules<br/>outcome · states · facts · ledger"]
    SENDER["Sender adapter<br/>Local Channel in public tree"] --> DELIVERY
    DELIVERY --> OUTCOME["Delivery facts<br/>sent / deduped / partial / failed / unknown"]
    INPUTS["Explicit events, sources, policy, caller"] --> SUBSCRIPTION["Subscription rules<br/>detect · classify · eligibility · health · schedule · ACL"]
    SUBSCRIPTION --> DECISION["Eligibility / notification decision"]
    DECISION -. caller invokes .-> SENDER
    TASKS["Task rules<br/>event validation · state · notification policy"] -. separate pure rules .-> DECISION
```

- **Delivery 规则**（`src/capabilities/delivery/`，包导出 `amadeus-runtime/delivery`）：`states.js`、`outcome.js`、`attempt-contract.js`、`facts.js`、`ledger-view.js`、`artifact-result.js` 是平台中立的纯函数集合。
  - `normalizeSendBatchResult` / `outcomeFromError` / `trustedDeliveryOutcome` 把发送结果或错误归一为 `sent` / `deduped` / `partial` / `failed` / `unknown`；`deliveryAttemptDisposition` 为持久恢复提供固定判定；`summarizeDeliveryFacts` 与 `deliveryOutcomeProjection` 聚合 Run 级事实与终态字段；`ledger-view.js` 提供账本投影；`artifact-result.js` 分类产物投递结果。
  - Local Channel 的 `createLocalSender().sendTextBatchWithOutcome()` 复用同一 `DeliveryOutcome` 形状，但回执始终 `local: true`，`dedupeSource: 'confirmed'` 只表示本地内存去重确认，不包含外部平台送达。
  - 独立运行示例：`node examples/delivery-facts/run.mjs`（或 `npm run example:delivery-facts`）。公开树不包含真实发送器、重试队列或外部平台确认。
- **Subscription 规则**（`src/subscriptions/`，包导出 `amadeus-runtime/subscriptions/rules`）：`detect.js`（变化检测与去重）、`classify.js`（结构/内容事件分类）、`processing.js`（规则打分）、`eligibility.js`（资格/通知类型/模型模式）、`health.js`（来源健康）、`schedule-policy.js` / `scheduler-plan.js` / `time-plan.js`（间隔、调度扫描与时窗）、`access.js` / `visibility.js`（ACL 与可见性）可独立导入。纯函数只消费调用方提供的可信 actor、事件、订阅定义、来源状态、策略与时间戳，默认失败关闭；`decideVisibility` 对缺少、无效、`null`、未知、缺失、连接级或未解析平台身份在可见性开关、Owner、本人与管理员分支判定前按 `PLATFORM_ACTOR_UNSUPPORTED` 拒绝；Person 关联单独判定；结构性权限仍要求可信宿主输入。公开仓库不含真实宿主接线或真实发送链；所有 profile 的撤销保障需真实宿主接入后另行验证；可见性不替代管理权/ACL/工具授权。
  - 独立运行示例：`node examples/subscriptions/rules.mjs`（或 `npm run example:subscription-rules`）。
  - `store.js` 提供显式文件路径的 SQLite 事件存储组件；完整订阅引擎（网络抓取、模型摘要、图片渲染与事务调度宿主）不随公开树提供，不能把纯规则示例当作完整订阅服务。
- **Task 规则**（`src/tasks/`，包导出 `amadeus-runtime/tasks/rules`）：`task-event-rules.js` 校验任务事件、限制大小并脱敏元数据，提供通知文案/查询辅助；`task-state.js` 定义任务状态与受控转换；`notification-delivery.js` / `notification-settings.js` 决定通知与恢复结果；`task-sources.js` 登记任务来源；`access-policy.js` 提供查询访问策略 `createQueryPolicy(cfg, actor)`，要求可信的受支持平台身份与 canonical 私有 ChatKey 自聊主体，畸形配置失败关闭；`allowAllWhenEmpty` 默认 `false`，显式开启只在 allow 为空时放开入口准入且不绕过 Owner/deny/任务归属。示例与聚焦测试见 `npm run example:task-rules` 与 `npm run test:rules`；完整 TaskBridge 宿主、外部任务来源接入与完整 External Agent Query 宿主不在公开仓库中。
- **组合方式**：宿主或应用从 Run/Tool 事实调用 Delivery 规则得到可验证的投递事实，用 Subscription/Task 规则决定“是否通知/如何通知”，再由自己的发送适配器执行；公开仓库只提供这些规则与 Local Channel 本地回执，不包含跨模块生产编排宿主。

## 5. 可选实验与外部集成

| 组件 | 位置 | 公开能力与边界 |
|---|---|---|
| Python Lab | `labs/python/` | 独立 Python ≥ 3.11 包：Embedding Core、CLI、stdio JSONL Worker（`ta01-lab-protocol-1`）、指标与可选 FastAPI/ONNX；不附带模型权重、不自动下载、不接入 Node 运行时 |
| Retrieval Lab | `labs/retrieval/` | 真实检索算法与离线合成评估流水线（候选召回、词法/稠密排序、融合、标识符保护、Top-K 与指标）；不是完整 RAG，无答案生成与 reranker，确定性 fixture 向量仅用于链路测试 |
| Embedding Lab 与能力包 | `labs/embedding/`、`src/capabilities/embedding/` | Worker 生命周期实验与 workspace 包 `@amadeus/embedding`（Provider、模型身份/状态、Worker 客户端）；真实推理需要调用方提供本地模型与运行时，根 `npm ci` 不安装可选依赖 |
| MCP 纯核心 | `src/capabilities/mcp/` | 配置规范化、执行规则、Schema 成本度量、不可信结果治理；无 SDK 依赖、无网络/子进程；依赖 SDK 的完整连接宿主暂未公开 |
| MCP 实验 | `labs/mcp/` | 独立子项目（`@modelcontextprotocol/client` / `server` 2.5.0）与仓库内受控 fixture server；根 `npm ci` 不安装，不连接真实外部 MCP Server |
| Document Worker | `integrations/document-worker/`、`src/capabilities/files/document-worker-client.js` | 独立 Python 文档转换/分段 Worker（`amadeus-document-worker-1`）与受控 Node 客户端；需要可选格式依赖，缺失时返回 `DEPENDENCY_MISSING`，不自动安装或下载 |

详细说明见 [Python](docs/labs/python.md)、[Retrieval](docs/labs/retrieval.md)、[Embedding](docs/labs/embedding.md)、[MCP](docs/labs/mcp.md) 与 [Document Worker](docs/integrations/document-worker.md)。

## 6. 安全与隔离原则

- **调用方拥有边界**：凭据、端点、工具与数据由调用方显式提供；独立 Agent Runtime 与 `createModelPort` 不读取环境变量或配置模块；低层 Runtime Context 每个实例独立，`ConfigPort` 只读白名单 `AMADEUS_*` 且拒绝凭据键名。
- **信任分离**：L2 安全层只接受受信 `runtime` / `default` 片段；记忆召回、检索证据与工具结果作为不可信参考数据注入动态上下文；Prompt 中的工具说明不替代 Tool Runtime 的策略与审批。
- **最小暴露**：错误只返回固定错误码与有界字段；日志对已注册敏感值做字面脱敏；Trace 只落白名单字段；`Structured JSON` 适配器固定 `stream:false` 并限制端点与响应大小。
- **本地演示不越界**：Showcase Runtime 与 Web Console 只使用合成语料、合成工具和确定性 Mock Model；控制台服务器只监听 `127.0.0.1`，不读取真实账号、凭据或生产数据库。
- **身份与授权边界**：Local Channel 是本地合成连接身份，不自动获得私人平台业务资源权限；平台适配接口仅提供接入边界，访问既有平台身份资源需另行授权；跨会话私人记忆召回只接受 canonical ChatKey 主体，连接级/冲突/非法身份不能读取其他身份体系的私人印象；公开版不含完整多平台身份统一与授权治理。
- **当前不包含**：正式 CLI/安装包、Electron 桌面壳、真实外部聊天渠道、完整订阅/任务宿主、完整 External Agent Query 宿主、完整 Session SQLite 宿主、真实远程模型验收、真实宿主发送链与多进程存储协调。新增安全边界与本地检查见 [安全边界](docs/security.md) 与 [占位与隐私规则](docs/placeholder-policy.md)。

## 7. 延伸阅读

- [文档索引](docs/README.md) · [Getting Started](docs/getting-started.md) · [模块地图](docs/module-map.md)
- [独立 Agent Runtime](docs/agent-runtime.md) · [本地运行环境](docs/local-runtime.md) · [Web Console](docs/console-demo.md)
- [Runtime 公共契约](docs/runtime-contracts.md) · [Model Gateway](docs/runtime/gateway.md) · [Session / Run](docs/runtime/session.md) · [Tool Runtime](docs/runtime/tools.md) · [Prompt Runtime](docs/runtime/prompt.md)
- [Prompt 分层契约](docs/design/prompt-layers.md) · [模型配置与执行边界](docs/design/model-execution.md) · [配置存储契约](docs/design/config-state.md) · [Skill 扩展注册基础](docs/design/skill-extensions.md)
- [Identity Continuum](docs/design/identity-continuum.md) · [Evidence-based Memory](docs/design/evidence-based-memory.md) · [Persona Evolution](docs/design/persona-evolution.md)
- [工程案例与复现基准](docs/engineering/README.md) · [Labs: Python](docs/labs/python.md) / [Retrieval](docs/labs/retrieval.md) / [Embedding](docs/labs/embedding.md) / [MCP](docs/labs/mcp.md) · [Document Worker](docs/integrations/document-worker.md)
- [贡献指南](docs/contributing.md) · [路线图](docs/roadmap.md)
- [源码来源说明](docs/architecture/source-migration.md) · [项目级治理](docs/project-governance.md) · [维护者决策回顾](docs/maintainer-decisions.md) · [开发进度与公开范围](docs/private-progress.md) · [AI 辅助开发方式](docs/ai-development.md)
