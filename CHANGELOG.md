# Changelog

本文件记录公开仓库的主要变更。

项目处于实验性 Alpha 阶段，版本号、API、目录结构与模块边界均可能调整。以下记录不构成接口稳定性或生产可用性承诺。

## Unreleased — 目标版本 v0.1.0-alpha.1

首次公开 Alpha 预览，面向本地实验、离线验证与集成评估。

### 提供的能力

- **独立 Agent Runtime**　包子路径 `amadeus-runtime/agent-runtime` 提供 `createAgent`、`createModelPort`、`createAgentToolRuntime` 以及 Prompt / 历史 / 记忆 / 检索上下文辅助；另提供 `amadeus-runtime/agent-runtime/retrieval-ranking` 混合排序入口。

  调用方显式提供身份、安全规则、模型、工具、记忆/检索与运行限制；支持多轮工具循环、取消、终态与运行统计。
- **本地执行闭环**　`Local Channel → 本地运行主机（内存会话/运行与时间线）→ 共享 Agent Runtime → 显式本地工具/合成语料检索 → 确定性 Mock Model → 本地回执`。

  内置 `calculator`、`read_document`、`search_knowledge`、`save_note` 四个纯本地工具与合成语料；参数校验、工具执行/拒绝、预算、取消与终态来自共享运行时。
- **模型边界与 Mock 口径**　`createModelPort(options)` 是由调用方显式传入端点、模型与凭据（或自定义 `fetch` / `transport`）的 OpenAI-compatible 单次调用入口，不读取环境变量或全局配置，不做隐式重试或兜底；默认示例与测试不发起网络请求。

  确定性 Mock Model 与 Mock Provider 的 Token 为估算或合成值（Console 标记 `mock-estimate` / `demo-fixture` / `not-collected`），仅用于本地估算与演示。
- **Web Console**　Vue 3 + TypeScript + Vite 五区控制台（Playground / Runs / Tools / Knowledge / Runtime）；Local Mock Mode 通过仅绑定 `127.0.0.1` 的本地回环 API 展示本地运行数据，支持取消、工具事实、检索证据、Prompt 只读预览与 Prompt 分层；静态托管时回退到明确标注的 Demo Mode（静态合成夹具）。

  Console 拥有独立依赖与构建流程。

  另含独立静态路由 `#/capability-preview`（「能力预览 · 未发行」），仅用合成样例示意未发行管理能力边界，不连接 Runtime。

  控制台主题偏好属于全局外壳，仅在用户主动切换主题时保存到 localStorage；能力预览的场景数据与临时状态仅保存在组件内存，不写入浏览器存储；Playground 会话列表仅在其显式收起/展开时保存该 UI 偏好。
- **Console 交互修正（F1）**：Runs 详情在桌面端保持 Run 列表与详情头 sticky，检查器按详情头与工作台边界限制高度并在内部滚动；≤1200px 时时间线与检查器单列限高并内部滚动，选择节点不移动页面滚动或焦点；切换页面或 Run 详情时 `#main` 回顶，仅 Playground 查询参数变化与轮询保持当前滚动与焦点，Prompt 定位仅聚焦并滚动到目标区域；能力预览在窄/矮屏压缩常驻区并将完整说明收进可展开区域；Playground ≤980px 会话横条在挂载与切换时自动横向滚动露出当前会话，不改变输入焦点与消息区。
- **Runtime 公共契约**：实例级 Config / Path / Credential / Trace / Logger Port 与 `createRuntimeContext()`；区分 Runtime / Session / Run / Invocation 生命周期；凭据值不进入配置快照、日志、Trace 或错误序列化；Prompt 分层/装配、模型配置校验、Model Gateway、Session / Run、低层 Tool Runtime 与 Trace 均保留为可独立使用的共享模块。
- **存储、检索与规则模块**：
  - Chat SQLite 仓储与公开工厂 `createPublicChatStore`；默认内存后端，仅在显式 `--chat-sqlite=<file>` 或显式传入 sqlite backend/file 时启用调用方指定文件；Session SQLite 完整仓储/宿主尚未接入。需要启用 Chat SQLite 时请直接运行 `node examples/local-chat.mjs --chat-sqlite=<file>`；`npm run example:local-chat` 经测试运行器启动且不转发额外参数。
  - 临时文档 RAG 与引用定位由 `src/capabilities/rag/public-document-rag.js` 显式消费：调用方提供文档、scope 与授权回调；不读取文件或目录、不自动访问用户本地文件、不持久化（`persisted: false`）。
  - 检索核心（查询分析、词法索引、混合排序、标识符保护）可独立使用，并被合成语料演示消费；检索实验不包含自动答案生成。
  - `DeliveryOutcome` / Attempt / Artifact / LedgerView / Facts 纯规则；订阅事件识别、去重、资格、健康、调度与 ACL/可见性纯规则；任务来源、状态、访问策略、通知投递与事件纯规则。提供独立示例。
  - **授权与隐私边界**：订阅可见性对缺少、无效、`null`、未知、缺失、连接级或未解析平台身份在可见性开关、Owner、本人与管理员分支判定前按 `PLATFORM_ACTOR_UNSUPPORTED` 失败关闭；Person 关联单独判定，结构性权限仍要求可信宿主输入；公开树不包含真实宿主接线。任务查询访问策略要求可信的受支持平台身份与 canonical 私有 ChatKey，畸形配置失败关闭，公开配置 `allowAllWhenEmpty` 默认改为 `false`（保留显式开启能力，且不绕过 Owner/deny/任务归属）；跨会话私人记忆召回只接受 canonical ChatKey 主体，连接级或冲突身份不能读取其他身份体系的私人印象。Local Channel 仅使用本地合成连接身份，不自动获得私人平台业务资源权限；公开版不承诺完整多平台身份授权治理，完整 External Agent Query 宿主不公开。
  - **Memory 成员键碰撞修复与旧数据边界**：修复通用 `MemoryStore` 同会话非数字成员键碰撞。新写入使用无碰撞可逆编码，新写入无碰撞且跨仓库一致；旧 JSON 数据在重载时可恢复为不同成员键，旧引用仅在内容摘要唯一匹配且证据一致时重构映射，无 owner 证据的旧 profile 不归属任何新键，无法证明的旧引用以 `complete: false` 失败关闭。旧版 SQLite 碰撞歧义行按保守策略隔离、不改写不删除，对歧义身份的写入/删除被阻断；不自动迁移旧库、不承诺生产数据自动升级，处理策略需 Owner 决策；旧原始数据保留。
  - Local Channel 返回统一 `DeliveryOutcome` 与本地回执（`local: true`）；`dedupeSource: 'confirmed'` 仅表示本地去重确认，`externalConfirmed: false`，不包含真实外部平台送达。
- **工具、Skill 与 MCP**：
  - 实例级 Tool Registry、ToolEnvironment、RegistryPort、ToolMetadata、Tool Services、Invocation Guard 与工具调用协调公开；工具由调用方显式传入或注册，Agent Runtime 不自动发现全局注册表。
  - SkillManager、静态 manifest / 配置规则、能力注册表与只读工具管理投影可独立使用；动态 PluginLoader / 扩展宿主（extension-host）暂缓，不在本版本公开接口中。
  - MCP 纯核心（配置规范化、执行规则、Schema 度量、结果治理与已脱敏 `sources`）无 SDK 依赖、可直接使用；依赖 MCP SDK 的完整连接宿主暂缓，不在本版本公开接口中；根包不新增 SDK 依赖。
- **可选实验与跨语言组件**　Python Lab、Retrieval Lab、Embedding Worker / Lab、MCP 协议实验（`labs/mcp/`）与 Document Worker 为独立可选子项目，不随根 `npm ci` 安装额外依赖，不接入本地主运行链。

  Document Worker 保留受控 stdio 协议、输入检查、结构化分段/定位与错误归一化。
- **测试与文档**　补充公开入口、存储、规则、扩展、RAG、本地闭环与 Console 的离线测试；补齐 Agent Runtime、本地运行环境、Web Console、模块地图、安全边界与实验边界文档。

  修复公开仓库 `.gitignore` 锚定问题，避免 `src/runtime/` 被误忽略；新增 trace / logger 行为契约测试。

  新增公开文档《开发进度与公开范围》《AI 辅助开发方式》《架构与项目级治理》《维护者决策回顾》，并在文档索引中纳入；用当前 Alpha1 实拍更新 `docs/assets/rel02/` 的 7 张截图说明，新增能力预览合成示意图 `docs/assets/rel02/capability-preview.png`；修正 `--chat-sqlite` 命令文档为直接调用 `node examples/local-chat.mjs --chat-sqlite=<file>`。

### 独立可用模块

- 当前包 `exports` 提供子路径：`amadeus-runtime/agent-runtime`、`amadeus-runtime/agent-runtime/retrieval-ranking`、`amadeus-runtime/tools`、`amadeus-runtime/retrieval`、`amadeus-runtime/document-rag`、`amadeus-runtime/storage/chat`、`amadeus-runtime/delivery`、`amadeus-runtime/subscriptions/rules`、`amadeus-runtime/tasks/rules` 与 `amadeus-runtime/package.json`；其余模块按仓库源码路径使用，不构成稳定包级导出承诺。
- 可独立使用的模块包括：`src/local-channel/`、`src/showcase-runtime/`、`src/runtime/`（Config / Path / Credential / Trace / Logger Port、Gateway、Session / Run、低层 Tool Runtime、Prompt Runtime）、`src/bot/prompt/`、`src/models/`、`src/showcase-runtime/`、`src/bot/memory/`、`src/storage/chat/`、`src/capabilities/delivery/`、`src/subscriptions/`、`src/tasks/`、`src/capabilities/extensions/`、`src/capabilities/mcp/`、`src/capabilities/rag/` 与 `src/retrieval/`。
- 独立示例见 `examples/`（含 `tool-environment.mjs`、`retrieval.mjs`、`document-rag.mjs`、`chat-storage.mjs`、`task-rules.mjs`）；可选实验的依赖与边界见各子项目 README 与 `docs/labs/`、`docs/integrations/`。

### 如何运行

环境声明为 Node.js ≥ 22.5；**当前仅在 Windows / Node.js 24.15.0 实测**，Node.js 22.5–24.14 与其它平台尚未认证。根包无第三方运行时依赖；Web Console、可选实验与 Python 组件按需准备各自环境，首次安装 Console 或子项目依赖需要网络。以下命令均在仓库根目录执行：

```bash
# 基础验证
npm ci
npm test
npm run smoke

# 独立 Agent Runtime 与本地闭环
npm run example:agent-runtime:quickstart
npm run example:agent-runtime
npm run demo:local

# 独立模块示例（工具环境 / 检索 / 文档 RAG / Chat 存储）
npm run example:tools
npm run example:retrieval
npm run example:document-rag
npm run example:chat-storage

# 原始本地聊天链（默认内存 ChatStore；显式传入文件才启用 Chat SQLite）
npm run example:local-chat
node examples/local-chat.mjs --chat-sqlite=<file>

# 交付事实、订阅与任务纯规则示例
npm run example:delivery-facts
npm run example:subscription-rules
npm run example:task-rules

# 低层 Runtime 显式集成示例
npm run example:runtime

# Web Console（首次需单独安装 Console 前端依赖）
npm ci --prefix showcase/console
npm run demo:console:local        # http://127.0.0.1:5187/

# 可选实验
npm run lab:retrieval
npm run example:document-worker   # 需 Python 环境
npm run example:python-lab        # 需 Python 环境
npm run lab:mcp:test              # 需先单独安装 labs/mcp 子项目依赖
```

### 实验性接口

以下接口均按实验性/候选接口对待，可能随 Alpha 迭代调整：`createAgent` 配置与运行结果字段、包子路径导出、本地控制台 `/api/console/*` 回环接口、Chat SQLite 与纯规则模块、临时文档 RAG 消费入口、Skill 静态扩展与 MCP 纯核心。当前包导出范围见“独立可用模块”。

### 当前限制与尚未包含

- 这是 Alpha 实验版本，不构成稳定 API、生产部署或服务可用性承诺。
- 不包含生产级订阅引擎（网络抓取、模型摘要、图片渲染、事务调度等）；订阅与任务仅公开纯规则与独立示例，完整 TaskBridge 宿主与完整交付治理引擎不包含在本版本中。
- 默认不进行真实外部发送。Local Channel 与 Console 仅使用本地合成回执与内存状态；默认不连接真实远程模型、真实外部 MCP、真实消息平台或生产数据库。真实外部集成默认不启用，需调用方自行显式接入并承担授权、审计与隔离责任。
- 默认状态仅保存在内存且为单进程；Chat SQLite 仅在显式指定时启用，Session SQLite 完整仓储/宿主尚未接入，不支持多进程并发控制。
- Mock Model 为确定性离线实现；Mock Token / Usage 为估算或合成值，仅用于本地演示。
- 本地检索演示仅覆盖合成语料与检索核心的词法/排序部分，不含完整向量检索/评估链路、自动答案生成或 Rerank；临时文档 RAG 不读取文件、不持久化，不访问用户本地文件。
- 动态 PluginLoader / 扩展宿主暂缓；MCP 仅公开无 SDK 纯核心，完整 SDK 连接宿主暂缓；`labs/mcp/` 仅使用受控本地 fixture，不连接真实外部 MCP。
- 工具策略与执行声明是应用侧治理输入，不等同于操作系统或网络沙箱；扩展真实副作用工具时需调用方自行实现授权、隔离与记录。不合作工具 handler 的取消及时性与容量回收为已知限制。
- 不包含 Electron 桌面壳、安装包、稳定 CLI 产品、生产运行时装配或真实数据迁移脚本。
- 可选实验默认不在根依赖与主运行链中；真实 ONNX 模型权重不随仓库分发、默认不下载；Python 环境、可选格式依赖与子项目依赖需单独准备，缺失依赖时返回明确错误。Python 可选依赖与 `labs/mcp/requirements-*.txt` 不随源码包分发、未安装认证；`labs/mcp/package-lock.json` 的依赖解析指向 `registry.npmmirror.com`，未对镜像及依赖作安全认证，安装前请自行评估。`integrations/document-worker` 的临时 PPTX 在 pytest 运行时由 `python-pptx` 生成，不提交、不分发；`labs/mcp/fixtures/files/sample.xlsx` 是随包合成夹具，由 `openpyxl` 生成，含其生成元数据/Office 主题。
- 当前不新增形式化 NOTICE；源码包不包含第三方依赖源码、模型权重或完整第三方许可文本，相关表述不构成法律结论。
- Web Console 的 Demo Mode 为静态合成夹具，仅用于静态预览；本地服务器运行数据仅保存在内存，重启后重置。控制台主题偏好属于全局外壳，仅用户主动切换时保存；能力预览场景数据与临时状态仅组件内存；Playground 会话列表显式收起/展开偏好属 UI 偏好。
