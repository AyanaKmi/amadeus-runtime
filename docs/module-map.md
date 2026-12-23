# 模块地图

`amadeus-runtime` · `0.1.0-alpha.1`

先通过[包入口与导入规则](#包入口与导入规则)确认导入方式，再查[模块与公开入口](#模块与公开入口)中的最小用法。需要验证时可直接查看[常用离线命令](#常用离线命令)。

未列出的能力不属于当前公开接口。示例仅使用合成数据与占位符。

## 包入口与导入规则

`package.json` 的 `exports` 提供以下入口：

| 包子路径 | 目标文件 |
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

其余模块通过仓库相对路径 `./src/...` 导入；它们不是包根导出。依赖声明为 Node.js ≥ 22.5（当前仅 Windows / Node.js 24.15.0 实测，其余版本未认证）；根仓库没有第三方运行时依赖。

## 目录总览

```text
src/
  agent-runtime/          # 独立 Agent Runtime：createAgent、模型端口、工具运行时、Prompt/历史/上下文贡献、可选混合排序
  local-channel/          # 最小本地渠道：合成身份、本地输入、显式本地回执
  showcase-runtime/       # 公开本地宿主适配器：内存会话/Run、合成语料、4 个本地工具、确定性 Mock Model
  runtime/                # 公共契约与低层组件：Ports、createRuntimeContext、gateway、session、tools、prompt、model-execution
  bot/
    prompt/               # L1–L5 分层契约、装配、Profile 解析、占位生成器与后处理
    chat/                 # 聊天主链：ChatStore、唤醒扫描、会话/回合、Agent Loop、工具守卫/策略/执行
    memory/               # 记忆 Store、召回、更新计划、profile 与操作
    growth/ review/       # 证据成长 schema、GrowthService/FileStore、审核证据与策略
    roles/ privacy/ profile/ # 角色/人格策略、隐私设置、资料与工作流 profile schema
    corpus/               # 正式检索核心：查询分析、词法 BM25、融合排序、标识符保护、来源访问
    media/ content/       # 媒体投递与内容辅助模块
  capabilities/
    delivery/             # 交付结果、尝试契约、事实聚合、账本视图与产物分类纯规则
    mcp/                  # MCP 纯核心：配置、执行规则、Schema 度量、结果治理（无 SDK）
    rag/                  # 正式临时文档 RAG、引用定位与公开薄消费入口
    extensions/           # 实例工具注册表、注册表端口、Skill manifest/Manager/Registry 与工具管理投影
    embedding/            # workspace 包 @amadeus/embedding：Provider、模型身份/状态、Worker 客户端
    files/                # Document Worker 受控 Node 客户端
  models/                 # 模型配置目录/校验/预览、请求构造、预算、能力、价格与思考参数
  storage/
    chat/                 # Chat SQLite schema/仓储/ForwardRepository 与 createPublicChatStore
    memory/ cognition/    # 记忆与认知文档 SQLite 存储入口与仓储
    config/               # 配置 SQLite 权威状态、修订、脱敏与导出
    lifecycle/            # 保留策略、只读计划、归档、恢复与容量视图
    sessions/             # 内存 Session Repository（完整 Session SQLite 仓储/宿主未公开）
  subscriptions/          # 订阅纯规则（事件检测/分类/资格/健康/调度/ACL/可见性）与显式事件存储
  tasks/                  # 任务事件、状态、通知策略、来源与访问策略纯规则
  identity/               # 账号/会话引用、PersonService、治理、称呼/Tag/声明与解析
  observability/          # Trace/日志、模型请求观测、用量计价、运行记录与任务/用途目录
  diagnostics/            # 失败原因注册表
  credentials/            # 凭据登记表只读投影、密封写入守卫与无值审计
labs/                     # 可选实验：python / retrieval / embedding / mcp（各自依赖与运行方式独立）
integrations/document-worker/ # Python 文档转换/分段 Worker 与测试
examples/                 # smoke、runtime、local-chat、agent-runtime、delivery-facts、subscriptions、跨语言示例
showcase/console/         # Web Console（Vue 3 + TS + Vite；本地回环服务器与静态 Demo Mode）
scripts/                  # 公开树检查、快照验证、retrieval-eval、document-worker 辅助
test/                     # 离线契约、组件、边界与集成测试
```

## 模块与公开入口

| 模块 | 解决的问题 | 公开入口 | 主要依赖 | 最小示例 | 能力边界 |
|---|---|---|---|---|---|
| 独立 Agent Runtime<br>`src/agent-runtime/` | 显式组合身份、安全、模型、工具、记忆/检索与执行限制，完成多轮调用 | `index.js`：`createAgent`、`createModelPort`、`createAgentToolRuntime`、`composeAgentPromptBundle`、`buildRuntimeDynamicSegments`、`normalizeHistoryMessages`、`selectHistoryWithinBudget`、`buildAgentMessageList`、`collectMemoryContext`、`collectRetrievalContext`、`normalizeModelResponse`、`AGENT_RUNTIME_DEFAULTS`；`retrieval-ranking.js`：`createRankedRetrievalProvider`、`rankRetrievalCandidates` | `src/bot/prompt/`、`src/bot/chat/tool-executor.js`、`src/bot/corpus/hybrid-ranking.js`、`src/models/`；仅 Node 内置 | `import { createAgent } from 'amadeus-runtime/agent-runtime'`<br>`node examples/agent-runtime-quickstart.mjs` | 不读取环境/配置/凭据/全局 Registry；不自动发现工具；不持久化状态；不包含自动编排、CLI 或真实远程模型验收 |
| 模型端口、配置与 Gateway<br>`src/agent-runtime/model-port.js`、`src/models/`、`src/runtime/model-execution/`、`src/runtime/gateway/` | 显式连接模型、校验配置组合、解析输出预算、归一化失败与 Provider 调用 | `createModelPort`、`normalizeModelResponse`；`getModelConfigCatalog`、`validateModelConfigCombination`、`previewEffectiveConfig`；`resolveBudget`、`ModelExecutionError`；`createModelGateway`、`createProviderRegistry`、`createMockProvider`、`createOpenAICompatibleProvider`（`src/runtime/gateway/index.js`） | `src/models/model-request.js`、`model-executor.js`、`output-budget.js`、`thinking.js`；`runtime/credential-port.js` | `createModelPort({ endpoint: '<BASE_URL>', apiKey: '<API_KEY>', model: '<MODEL_NAME>' })`<br>`node examples/smoke.mjs` | `createModelPort` 单次尝试，无重试/兜底/多 Provider 回退；Gateway 仅非流式 Chat Completions 且不执行工具；默认测试使用 Mock 或本地 HTTP Stub，未覆盖真实远程模型验收 |
| Prompt 契约与装配<br>`src/bot/prompt/`、`src/runtime/prompt/` | L1–L5 分层、B0–B5 桶、来源/信任边界、Profile 合并、历史配对、工具投影、字符预算与来源区间 | `composeAgentPromptBundle`、`buildRuntimeDynamicSegments`；`createPromptAssembler`、`assemblePrompt`、`buildModelRequest`（`src/runtime/prompt/index.js`）；`PROMPT_LAYER_DEFS`、`composePromptLayer`、`promptLayersText`、`promptLayerSegmentRanges`、`resolvePromptProfile`、`renderPlaceholderPrompt` | `src/bot/prompt/{contract,assemble,resolve,postprocess}/`、`minimal.js`、`placeholders.js`；仅 Node crypto | `composeAgentPromptBundle({ identity: '<PERSONA_PROMPT>', safety: '...' })`<br>`node examples/smoke.mjs` | 不包含真实人设或 Prompt 正文；不调用模型、不持久化完整 Prompt；L2 安全层仅接受受信 `runtime`/`default` 来源；低层预算为字符估算 `estimated:'chars'` |
| 工具注册、环境与 Tool Runtime<br>`src/runtime/tools/`、`src/runtime/tool-environment.js`、`src/capabilities/extensions/tool-registry.js`、`src/agent-runtime/tool-runtime.js` | 显式注册工具、Schema 校验、策略/审批、受控执行、缓存/去重/并发与调用事实 | 包导出 `amadeus-runtime/tools`（`src/runtime/tool-environment.js`：`createToolEnvironment`、`createToolRuntime`、`createToolRegistryPort`、`executePreparedTool`、`executeTool`、`toOpenAiTools` 等）；`createToolRegistry`、`createToolPolicy`、`createApprovalPort`、`createToolExecutor`、`createToolCache`、`createExampleToolset`（`src/runtime/tools/index.js`）；`createAgentToolRuntime` | `src/bot/chat/{tool-policy-core,tool-executor,tool-invocation-guard}.js`、`src/runtime/context.js` | `import { createToolEnvironment } from 'amadeus-runtime/tools'`<br>`npm run example:tools` | 低层 Registry 默认不可信；策略拒绝或未批准时 handler 调用 0 次；不提供自动 Agent Loop；不包含持久化/分布式缓存或真实平台工具 |
| Skill 与扩展注册基础<br>`src/capabilities/extensions/` | manifest 规范化、Skill 生命周期、能力注册、显式实例工具管理与只读管理投影 | `normalizeManifest`、`SkillManager`、`createSkillManager`、`SkillRegistry`、`CapabilityRegistry`（`skills/`）；`createToolRegistry`、`createToolRegistryPort`、`projectToolManagement`；`createPublicConfigProvider`（`src/runtime/public-config.js`） | `src/capabilities/extensions/skills/*`、`src/runtime/public-config.js`（可选配置适配）、`shared/tool-metadata.js` | `normalizeManifest({ id: 'demo-skill', name: 'Demo' })`<br>`node test/tools-runtime-unit.mjs` | 动态 `PluginLoader` 与 `extension-host` 未公开；不自动扫描/加载扩展目录；不包含真实业务 Skill；`src/capabilities/extensions/skills/config.js` 读写公共运行时配置，需由调用方显式决定调用时机 |
| Local Channel<br>`src/local-channel/` | 平台中立的本地合成输入与本地文本回执 | `createLocalChannel`（`index.js`）；`createLocalSender`（`sender.js`）；`localChatKey` 等身份辅助（`identity.js`） | `src/capabilities/delivery/outcome.js`；仅 Node 内置 | `const ch = createLocalChannel(); await ch.ingress.submit({ text: '<TEXT>' })`<br>`node examples/local-chat.mjs` | 合成用户 `local-user`（连接级合成身份）；仅本地文本输入与 `local: true` 回执；不实现外部协议、不开网络、不自动获得私人平台业务资源权限 |
| Showcase Runtime<br>`src/showcase-runtime/` | 内存会话/Run 主机、合成语料、4 个本地工具、确定性 Mock Model、时间线采集 | `createShowcaseRuntime`、`SHOWCASE_LIMITS`、`createMockModel`、`MOCK_MODEL_ID`、`SYNTHETIC_CORPUS`、`createCorpusRetrievalProvider`、`createSyntheticTools`（`index.js`） | `src/agent-runtime/`、`src/local-channel/`、`src/bot/corpus/lexical-core.js` | `const rt = createShowcaseRuntime(); await rt.startRun({ conversationId, message })`<br>`npm run demo:local` | 状态仅在内存；6 篇虚构语料；确定性 Mock 模型与估算用量；不是生产 HTTP 控制面或持久化宿主 |
| Web Console<br>`showcase/console/` | 五区控制台（Playground / Runs / Tools / Knowledge / Runtime）与本地回环 API | `showcase/console/src/`（Vue 3 + TypeScript + Vite）；`showcase/console/server/console-server.mjs`（静态托管与 `/api/console/*`）；`showcase/console/src/data/runtimeSource.ts`、`showcase/console/src/data/demoSource.ts` | 独立 `package.json`/lockfile；`src/showcase-runtime/`（经本地服务器） | `npm run demo:console:local`<br>`npm run build:console` / `npm run test:console` | 服务器仅监听 `127.0.0.1`；Local Mock Mode 使用本地真实执行 + Mock Model；静态托管回退到明确标注的 Demo Mode；不读取真实账号/凭据/生产库，不访问外部网络 |
| Chat SQLite 与存储选择<br>`src/storage/chat/` | Chat 消息 SQLite 持久化；在内存与显式 SQLite 之间选择 | 包导出 `amadeus-runtime/storage/chat`（`public-store.js`：`createPublicChatStore`）；`openChatStorageSync`、`openChatStorage`、`openChatStorageReadOnly`、`ChatRepository`、`ForwardRepository`（`index.js`） | `src/storage/{db,open-storage,migrations,errors}.js`、`node:sqlite`、`src/bot/chat/store.js` | `createPublicChatStore({ backend: 'sqlite', file: '<TMP>/chat.db' })`<br>`npm run example:chat-storage` / `node examples/local-chat.mjs --chat-sqlite=<TMP>/chat.db` | 默认内存；SQLite 必须显式提供 `file` 或 `dataDir`，无隐式路径；调用方负责关闭与清理；完整 Session SQLite 仓储/宿主未公开；`npm run example:local-chat` 不透传参数 |
| Memory、Cognition 与证据存储<br>`src/bot/memory/`、`src/bot/growth/`、`src/bot/review/`、`src/storage/memory/`、`src/storage/cognition/` | 记忆存取/召回、证据→经历→认识、审核准入、认知文档 SQLite 与 Growth 服务 | `MemoryStore`、`recallCrossChat`、`MemoryImpressionUpdater`；`openMemoryStorageSync`、`MemoryRepository`；`openCognitionStorageSync`、`CognitionRepository`、`SqliteDocumentStore`；`GrowthService`、`GrowthFileStore`、`GrowthReviewService`、`validateSynthesis`、`generationDecision` | `node:sqlite`、`src/storage/migrations.js`、`src/bot/context-scope/`、Node crypto | `new MemoryStore({ repository: openMemoryStorageSync({ file: '<TMP>/memory.db' }).repo })`<br>`node test/persistence-services-unit.mjs` | 只处理调用方提供的合成/授权数据；不包含真实用户语料、完整人格服务或审核 UI；SQLite 需显式路径；记忆召回是受控参考数据；跨会话私人召回只接受 canonical ChatKey 主体，连接级/非法/冲突身份失败关闭，不做任意连接级身份与其他平台私人记忆的无条件互通；通用 MemoryStore 非数字成员键碰撞已修复（新写入无碰撞）；旧 JSON 仅在内容摘要唯一匹配时重构旧引用，无法证明时 `complete:false` 失败关闭，无 owner 证据旧 profile 不自动归属；旧 SQLite 碰撞歧义行隔离不改写不删除并阻断歧义身份写入/删除，不自动迁移、不承诺生产数据自动升级 |
| 身份、隐私与角色/人格策略<br>`src/identity/`、`src/bot/{growth,roles,privacy,profile}/` | 账号/会话引用、Person 服务、治理快照、称呼/Tag/声明、证据撤回、角色/人格策略与资料 schema | `makeAccountRef`、`makeChatRef`、`makeProvisionalIdentity`（`identity/references.js`）；`PersonService`、`buildIdentityGovernance`、`createIdentityService`；`emptyState`、`purgeMaterials`、`generationDecision`；角色/隐私/资料 schema 模块 | 纯函数与 Node crypto；`PersonService` 通过构造参数接收 repository | `makeAccountRef({ platform: 'example', id: '<UID>' })`<br>`node examples/identity-memory-placeholder.mjs` | 不包含 Person 持久化 Repository、真实用户数据、治理/审核 UI 或完整人格运行时装配；公开部分是契约、服务与 schema |
| Retrieval 核心与文档 RAG<br>`src/bot/corpus/`、`src/retrieval/`、`src/agent-runtime/context-contributions.js`、`src/capabilities/rag/` | 词法/混合排序、查询分析、检索证据归一化与注入；临时文档分块、检索与引用定位 | 包导出 `amadeus-runtime/retrieval`（`src/retrieval/index.js`：`LexicalCoreIndex`、`analyzeQuery`、`runHybridRanking`、`fuseRankings`、`createRankedRetrievalProvider` 等）；`amadeus-runtime/agent-runtime/retrieval-ranking`；`collectRetrievalContext`、`collectMemoryContext`；包导出 `amadeus-runtime/document-rag`（`src/capabilities/rag/index.js`：`createPublicDocumentRag`、`mapExtractedDocument`、`extractAndAdd`、`buildCitationLocator`、`renderCitation` 等） | `src/bot/corpus/*`、`src/bot/prompt` 预算辅助、Node crypto；RAG 为纯内存 | `import { createPublicDocumentRag } from 'amadeus-runtime/document-rag'`<br>`npm run example:retrieval` / `npm run example:document-rag` | 文档 RAG 只消费调用方显式提供的已提取文档、scope 与授权回调，不读文件、不持久化；不包含答案生成、Rerank 或 LLM 改写；完整文件收件/宿主装配未公开 |
| Delivery 事实与规则<br>`src/capabilities/delivery/` | 平台中立的投递结果、尝试恢复判定、事实聚合、账本投影与产物投递分类 | 包导出 `amadeus-runtime/delivery`（`src/capabilities/delivery/index.js`）：`normalizeSendBatchResult`、`outcomeFromError`、`trustedDeliveryOutcome`（`outcome.js`）；`normalizeDeliveryState`、`classifyPendingDeliveryItem`（`states.js`）；`summarizeDeliveryFacts`、`deliveryOutcomeProjection`（`facts.js`）；`deliveryAttemptDisposition`；`summarizeLedgerOperations`；`classifyArtifactDeliveryResult` | 纯函数；不依赖存储、网络或聊天/渠道模块 | `import { summarizeDeliveryFacts } from 'amadeus-runtime/delivery'`<br>`npm run example:delivery-facts` | 只做纯规则与投影；不含真实发送器、重试队列、事务账本或外部平台确认；Local Channel 回执只表示本地回环 |
| Subscription 规则<br>`src/subscriptions/` | 变化检测/去重、事件分类、规则打分、资格/通知类型、来源健康、调度计划、时窗与 ACL/可见性 | 包导出 `amadeus-runtime/subscriptions/rules`（`src/subscriptions/rules.js`）：`evaluateChange`、`dedupeKey`、`isTimeOnlyChange`（`detect.js`）；`classifyEvent`、`isStructural`（`classify.js`）；`evaluateRules`、`processingOf`（`processing.js`）；`decideEligibility`、`resolveModelMode`（`eligibility.js`）；`deriveHealth`（`health.js`）；`baselineInterval`、`nextAt`（`schedule-policy.js`）；`scanDue`（`scheduler-plan.js`）；`inWindow`（`time-plan.js`）；`decideAccess`（`access.js`）；`decideVisibility`、`VISIBILITY_CODE`（`visibility.js`） | 纯函数与 `schema.js` 枚举；`store.js` 为显式 SQLite 事件存储组件 | `import { evaluateChange } from 'amadeus-runtime/subscriptions/rules'`<br>`npm run example:subscription-rules` | 正式规则、状态投影与独立示例；`decideVisibility` 要求 actor 来自可信宿主，缺少、无效、`null`、未知、连接级或未解析平台身份返回 `UNSUPPORTED_ACTOR`（`PLATFORM_ACTOR_UNSUPPORTED`），并在可见性开关、Owner、本人、管理员分支判定前拒绝；Person 关联单独判定；公开仓库无真实宿主接线，结构性权限仍要求可信宿主输入；完整订阅引擎（网络抓取、模型摘要、图片渲染、事务调度宿主）不随公开仓库提供，不宣称真实发送链或所有 profile 均有撤销保障 |
| Task 纯规则<br>`src/tasks/` | 任务事件校验/脱敏、状态转换、通知策略与结果分类、来源登记与查询访问策略 | 包导出 `amadeus-runtime/tasks/rules`（`src/tasks/rules.js`）：`validateTaskEvent`、`formatTaskNotification`、`buildTaskNotification`、`queryTask`、`controllerHintsAllowed`（`task-event-rules.js`）；`decideTaskTransition`（`task-state.js`）；`decideTaskNotification`、`classifyNotificationOutcome`（`notification-delivery.js`）；`validateNotificationSettings`、`notificationPermitted`（`notification-settings.js`）；`TASK_SOURCES`、`resolveQuerySource`（`task-sources.js`）；`createQueryPolicy`（`access-policy.js`） | 纯函数；通知投递辅助可接受调用方提供的 sender | `import { validateTaskEvent } from 'amadeus-runtime/tasks/rules'`<br>`npm run example:task-rules` | 仅提供纯规则与 schema；`createQueryPolicy(cfg, actor)` 要求可信的受支持平台身份与 canonical 私有 ChatKey 自聊主体（`chatId`/`senderId` 一致），畸形配置与非字符串 allow/deny 失败关闭；`allowAllWhenEmpty` 默认 `false`，显式 `true` 只放行空 allow 列表入口且不绕过 Owner/deny/任务归属；完整 TaskBridge 宿主、外部任务来源接入、完整 External Agent Query 宿主与生产任务配置不公开 |
| MCP 纯核心<br>`src/capabilities/mcp/` | MCP 配置规范化、工具执行规则、Schema 成本度量与不可信结果治理 | `normalizeMcpConfig`、`evaluateRemoteTransport`、`findServerConfig`、`isServerEffectivelyEnabled`（`config.js`）；`executeMcpTool`、`validateToolArguments`（`execution.js`）；`measureSchemaCost`、`estimateToolSchemaTokens`、`filterToolsBySummaryRelevance`（`schema-measurement.js`）；`governMcpResult`、`normalizeResult`、`sanitizeResultText`（`result-governance.js`） | 纯函数；不导入 MCP SDK；不访问网络或子进程 | `normalizeMcpConfig({})`<br>`npm run test:extensions` | 无 SDK 依赖；依赖 `@modelcontextprotocol/client` / `server` 的完整连接宿主（transport/client/fixture-server）未公开；结果按不可信外部数据处理 |
| 可观测性、Trace 与日志<br>`src/observability/`、`src/runtime/{trace-port,logger-port}.js`、`src/diagnostics/` | 有界 Trace 生命周期与落盘、日志脱敏、模型请求观测、用量计价、失败原因登记 | `createTracePort`、`createLoggerPort`（`src/runtime/index.js`）；`TraceStore`（`trace-store.js`）、`createTraceSpanProvider` / `emitTraceSpan`（`trace-bridge.js`）；`configureTraceConfig`、`buildRunRecord`、`initTrace`、`finishTrace`（`trace.js`，低层显式配置）；`observeModelCall`（`model-request.js`）；`tokenCost`（`usage/pricing.js`）；`describeReason`（`diagnostics/reason-registry.js`） | `node:fs`、`node:async_hooks`、`node:crypto`；由 `createRuntimeContext` 组合 | `createRuntimeContext({ config: { trace: { enabled: true } }, dataDir: '<TMP>' })`<br>`node test/runtime-trace-meta-unit.mjs` | 只落白名单元数据，不记录 Prompt/工具参数/响应正文/凭据；低层 `src/observability/trace.js` 依赖显式配置；无日志轮转或多进程聚合 |
| 配置存储与存储维护<br>`src/storage/config/`、`src/storage/backup.js`、`integrity.js`、`observability.js`、`lifecycle/` | SQLite 配置权威状态、修订/脱敏、备份恢复、完整性检查、容量投影与保守保留生命周期 | `openConfigStorageSync`、`openConfigStorage`、`SqliteConfigState`、`ConfigRepository`、`readConfigScalar`、`configWriteFailure`；`backup.js`、`integrity.js`、`observability.js`；`createLifecycle`、`capacityView`、`lifecyclePolicyFromConfig`（`lifecycle/index.js`） | `node:sqlite`、`node:fs`、`src/storage/db.js`、`open-storage.js` | `openConfigStorageSync({ file: '<TMP>/config.db' })`<br>`node test/framework-modules-unit.mjs` | 配置 SQLite 是唯一持久化配置权威，不提供运行时 JSON 回退；导出/恢复辅助模块仅执行显式全量或脱敏导出；不提供配置管理 CLI/HTTP；备份/生命周期需显式路径，不自动删除数据目录 |
| 凭据边界<br>`src/credentials/` | 凭据登记表只读投影、密封写入守卫与无值审计记录 | `listCredentialReadModel`、`credentialEntry`（`registry.js`）；`sealedCredentialPatch`（`guard.js`）；`credentialAuditRecord`、`appendCredentialAudit`（`audit.js`） | 纯函数与 `node:fs`（审计追加） | `import { sealedCredentialPatch } from './src/credentials/guard.js'`<br>`node test/framework-modules-unit.mjs` | 只提供边界、投影与无值审计；不保存/不回显真实凭据；不读取生产密钥或真实用户配置 |
| Python Lab<br>`labs/python/` | 独立 Python Embedding Core、CLI、stdio JSONL Worker、指标与可选 FastAPI/ONNX | `python -m amadeus_lab`（`cli.py`、`worker.py`、`inference.py`、`metrics.py`、`api.py`）；Worker 协议 `ta01-lab-protocol-1` | Python ≥ 3.11；核心 `pydantic`、`numpy`；可选 `[api]` / `[inference]` / `[dev]` | `python -m amadeus_lab similarity --a-vector "[3,4]" --b-vector "[6,8]"`<br>`npm run example:python-lab` | 独立可选实验，不在根 `npm ci` 中安装、不接入 Node 运行时；不附带模型权重、不自动下载；缺少运行时/模型时返回结构化错误 |
| Retrieval Lab<br>`labs/retrieval/` | 离线合成检索评估流水线：候选/排序/融合/标识符保护/向量缓存与指标 | `labs/retrieval/run-synthetic-pipeline.mjs`、`run-experiment.mjs`、`run-dev-ablation.mjs`、`bench-vector.mjs`、`labs/retrieval/src/experiment-core.mjs`、`scripts/retrieval-eval/` | `src/bot/corpus/` 正式词法/融合/标识符模块；`labs/retrieval/data/` 合成数据 | `node labs/retrieval/run-synthetic-pipeline.mjs --provider deterministic`<br>`npm run lab:retrieval` / `npm run test:labs` | 只覆盖 Retrieval Pipeline，不含完整 RAG；不调用答案生成模型、无 reranker；确定性 fixture 向量仅用于链路测试；真实本地模型验证需调用方提供模型与运行时 |
| Embedding Lab 与能力包<br>`labs/embedding/`、`src/capabilities/embedding/` | Embedding Worker 生命周期实验、模型身份/状态、向量 Provider 与本地模型管理 | `labs/embedding/src/client.mjs`（`createEmbeddingWorker`）；`src/capabilities/embedding/index.js`（workspace 包 `@amadeus/embedding`：`createEmbeddingProvider`、模型状态/管理、`createWorkerClient`） | `node:child_process`、`node:worker_threads`；真实推理需外部本地 `@huggingface/transformers` 与 `onnxruntime-node`（根依赖未安装） | `node --test test/embedding-lab-worker-lifecycle.mjs`<br>`node test/t02-embedding-public-unit.mjs` | 不附带模型权重、不自动下载；fake-worker/确定性向量只验证生命周期与算法，仅用于生命周期与算法验证；根 `npm ci` 不安装可选运行时 |
| MCP 实验<br>`labs/mcp/` | 受控 MCP SDK v2 stdio Client Adapter、MarkItDown 策略与本地 fixture 协议测试 | `labs/mcp/src/client-adapter.mjs`、`labs/mcp/src/markitdown-policy.mjs`、`labs/mcp/server/fixture-server.mjs`、`labs/mcp/test/run-mcp-lab.mjs`、`labs/mcp/test/run-mcp-acceptance.mjs` | 独立 `labs/mcp/package.json` 中的 `@modelcontextprotocol/client`、`@modelcontextprotocol/server` 2.5.0；可选 Python/MarkItDown | `npm run lab:mcp:test`（先在 `labs/mcp` 安装子项目依赖） | 仅使用仓库内受控 fixture server；不连接真实外部 MCP Server、不使用生产凭据；默认验证不包含真实模型工具选择；根 `npm ci` 不安装其依赖 |
| Document Worker 与客户端<br>`integrations/document-worker/`、`src/capabilities/files/document-worker-client.js`、`scripts/document-worker.mjs` | 本地文档转换/结构化分段（stdio JSONL）、受控 Node 客户端与 RAG 显式桥接 | `amadeus_document_worker`（Python 模块，协议 `amadeus-document-worker-1`）；`DocumentWorkerClient`、`createDocumentWorkerClient`、`validateExtractResult`；`node scripts/document-worker.mjs setup\|doctor\|verify` | Python ≥ 3.11；基础层仅标准库；`xlsx` 需 `openpyxl`，PDF/DOCX/PPTX 需 MarkItDown 可选依赖；Node `node:child_process` | `node examples/document-worker-cross-language.mjs`<br>`npm run example:document-worker` | 独立可选组件，根 `npm ci` 不安装、不自动下载依赖；基础环境缺可选依赖时返回 `DEPENDENCY_MISSING`；不做 OCR、公式求值或网络访问 |

## 跨模块约定

- **显式依赖**：模块通过参数接收依赖（repository、configProvider、sender、model、Provider），不共享隐藏的单例状态；`createRuntimeContext` 的配置、路径、凭据、Trace 与日志均按实例隔离。
- **纯规则优先**：Delivery、Subscription、Task、MCP 核心与 Prompt 分层尽量保持纯函数/纯数据结构，不导入存储、传输或渠道模块，便于独立测试和组合。
- **身份与授权边界**：Local Channel 为本地合成连接身份，不自动获得私人平台业务资源权限；平台适配接口仅提供接入边界，访问既有平台身份资源需另行授权；Subscription/Task/Memory 的公开规则要求可信身份与 canonical ChatKey 输入，公开版不含完整多平台身份统一或授权治理。
- **有界输出**：错误只携带固定错误码与有界字段；日志与 Trace 不写入 Prompt 正文、工具参数、原始响应体或凭据。
- **占位与合成数据**：所有示例、测试与文档使用 `<TEXT>`、`<TMP>`、`<BASE_URL>`、`<API_KEY>` 等占位符或合成数据；不要写入真实凭据、真实用户数据或真实人设。
- **Mock 与真实边界**：Mock Model / Mock Provider 的 Token 与 Usage 为估算或合成值；本地控制台的 `delivery` 只表示本地回环回执（`externalConfirmed: false`），不包含外部平台送达。

## 常用离线命令

以下命令均在仓库根目录执行；声明环境为 Node.js ≥ 22.5（当前仅 Windows / Node.js 24.15.0 实测，其余版本未认证）。可选子项目需按各自 README 单独安装依赖。

| 命令 | 用途 |
|---|---|
| `node examples/agent-runtime-quickstart.mjs` / `npm run example:agent-runtime` | 独立 Agent Runtime 最小快速上手 / 完整离线场景 |
| `npm run demo:local` | Local Channel → Showcase Runtime → `createAgent` → 本地工具/合成检索 → 本地回执 |
| `npm run example:local-chat` | Local Channel → ChatStore/唤醒/会话/聊天主链 → 显式 Tool Registry → Mock Provider → 本地回执（默认内存 ChatStore；不透传额外参数） |
| `node examples/local-chat.mjs --chat-sqlite=<TMP>/chat.db` | 直接调用示例并显式传入文件，启用 Chat SQLite 仓储 |
| `npm run example:tools` | `amadeus-runtime/tools` 实例工具环境（注册、投影、调用准备/执行、实例隔离） |
| `npm run example:retrieval` | `amadeus-runtime/retrieval` 检索核心（词法索引、查询分析、融合与检索提供方） |
| `npm run example:document-rag` | `amadeus-runtime/document-rag` 临时文档 RAG 与引用（显式 scope、授权、撤销） |
| `npm run example:chat-storage` | `amadeus-runtime/storage/chat` 内存与显式临时文件 SQLite 写入/关闭/重新打开 |
| `npm run example:task-rules` | `amadeus-runtime/tasks/rules` 任务事件、状态转换与通知纯规则 |
| `npm run example:runtime` | 低层 Runtime：Runtime Context → Session/Run → Prompt → Mock Gateway → Tool Executor → Trace |
| `npm run example:delivery-facts` | Delivery 纯规则独立消费（合成事实） |
| `npm run example:subscription-rules` | Subscription 纯规则独立消费（合成事件与策略） |
| `npm run test:rules` | Delivery / Subscription / Task 规则聚焦测试 |
| `npm run test:extensions` | 工具环境、MCP 纯核心与 Python 工具聚焦测试 |
| `npm run test:api` | 公开入口测试 `test/public-api-entries-unit.mjs` 与工具/检索/RAG/Chat 存储/任务示例 |
| `npm run test:labs` | Retrieval / Embedding / Document Worker 客户端离线测试 |
| `npm run lab:retrieval` | Retrieval Lab 确定性合成流水线 |
| `npm run example:document-worker` | Node ↔ Python Document Worker 受控跨语言示例 |
| `npm run demo:console:local` / `npm run build:console` / `npm run test:console` | 构建并启动本地 Web Console、单独构建、运行 Console 测试 |
| `npm run test:engineering` / `npm run benchmark` | 工程案例正确性测试与合成基准 |
| `npm run check:public` | 公开仓库检查（占位/路径扫描、Markdown 相对链接、必要入口） |

## 相关文档

- [架构总览](../ARCHITECTURE.md) · [文档索引](README.md) · [Getting Started](getting-started.md)
- [独立 Agent Runtime](agent-runtime.md) · [本地运行环境](local-runtime.md) · [Web Console](console-demo.md)
- [Runtime 公共契约](runtime-contracts.md) · [Model Gateway](runtime/gateway.md) · [Session / Run](runtime/session.md) · [Tool Runtime](runtime/tools.md) · [Prompt Runtime](runtime/prompt.md)
- [Prompt 分层契约](design/prompt-layers.md) · [模型配置与执行边界](design/model-execution.md) · [配置存储契约](design/config-state.md) · [Skill 扩展注册基础](design/skill-extensions.md)
- [Identity Continuum](design/identity-continuum.md) · [Evidence-based Memory](design/evidence-based-memory.md) · [Persona Evolution](design/persona-evolution.md)
- [工程案例与复现基准](engineering/README.md) · [Labs: Python](labs/python.md) / [Retrieval](labs/retrieval.md) / [Embedding](labs/embedding.md) / [MCP](labs/mcp.md) · [Document Worker](integrations/document-worker.md)
- [占位与隐私规则](placeholder-policy.md) · [安全边界](security.md) · [贡献指南](contributing.md) · [路线图](roadmap.md)
- [开发进度与公开范围](private-progress.md) · [AI 辅助开发方式](ai-development.md) · [项目级治理](project-governance.md) · [维护者决策回顾](maintainer-decisions.md) · [源码来源说明](architecture/source-migration.md)
