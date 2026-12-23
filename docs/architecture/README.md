# Amadeus 架构图集

返回 [项目 README](../../README.md) · [文档目录](../README.md) · [范围说明](../scope.md) · [项目案例](../case-study.md)

图集按职责分组。先对照 AV-01 与 AV-02，区分完整系统和当前公开实现，再按领域查看局部设计。

| 阅读目标 | 图组 |
| --- | --- |
| 确认系统范围与发行关系 | [全景与发行](#全景与发行) |
| 追踪一次请求的处理过程 | [执行核心](#执行核心) → [交互与交付](#交互与交付) |
| 核对信息来源、授权与隔离 | [数据与安全](#数据与安全) |
| 理解任务协作和发布流程 | [协作与运行](#协作与运行) → [工程与发行](#工程与发行) |

**图例**

- **✅ 公开版 Alpha1**：图中组件与入口位于当前公开仓库，可运行或可离线验证。
- **🔒 私有开发线记录**　展示职责、模块关系与工程流程。源码和宿主未随本版发行，开放范围与时间未定。
- **🧭 规划 / 未实现区域**：图中明确标注为规划、部分落地、阻断或未实现的内容，不是当前能力承诺。

公开版全景提供中英文 PNG 和中文 SVG。私有架构图已将渠道、平台、宿主及外部标识替换为中性名称，并移除交互详情和源码路径。原始内部 SVG、HTML 不公开。

每张图下方列出公开实现与验证入口，并标明私有或规划中的能力。

## 全景与发行

### AV-01 完整系统私有全景架构

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-01 完整系统私有全景架构：身份与授权、记忆与知识、交互与渠道、Prompt 与上下文、Agent Runtime、工具与执行、交付与触达、事件订阅与外部 Agent 等职责分区](../assets/architecture/private-overview.png)

这张图按职责给出完整系统私有开发线的全景：聊天主链从交互与渠道经 Prompt 与上下文进入 Agent Runtime，再连接工具与执行、模型与推理、记忆与知识、交付与触达；外围是身份与授权、系统与运行控制、观察与成长、事件订阅与外部 Agent。

图只表达完整系统的职责关系；真实渠道、真实模型调用或生产服务不在公开切片内。

公开切片对照见下方 AV-02。

**公开实现与验证入口**　 [范围说明](../scope.md)、[开发进度与公开范围](../private-progress.md)、[README · 完整系统架构](../../README.md#05-完整系统架构)（范围与职责对照；公开仓库不含私有宿主源码）。

**私有或规划中的能力**　 全图为私有开发线记录；真实渠道接入、平台投递、桌面宿主、完整控制面与生产部署未开源。

### AV-02 Agent Hub 公开切片全景（Alpha1）

**范围**　 ✅ 公开版 Alpha1

![AV-02 公开版全景架构：本地演示、共享 Agent Runtime、工具与检索证据的本地闭环](../assets/architecture/public-architecture.zh.png)

[English](../assets/architecture/public-architecture.en.png) · [SVG 源图](../assets/architecture/public-architecture.zh.svg) · 在 [README · 完整系统架构](../../README.md#05-完整系统架构) 中查看

这张图展示公开切片的最小闭环：Web Console 或本地示例把合成输入交给 Local Channel，再进入共享 `createAgent`；运行时在预算内装配 Prompt 与上下文，向模型端口请求响应，按显式工具声明执行工具并回填结果，最终把本地回执返回为带 `externalConfirmed: false` 的运行记录。规则示例位于独立分支，不接入真实宿主。

**公开实现与验证入口**　 `src/agent-runtime/`、`src/local-channel/`、`src/showcase-runtime/`、`showcase/console/`、`examples/smoke.mjs`、`examples/local-channel-agent.mjs`、`test/agent-runtime-public-unit.mjs`；运行 `npm test`、`npm run demo:local`、`npm run demo:console:local`。

**私有或规划中的能力**　 公共全景只描述公开可运行切片；不含私有宿主编排、真实平台接入、真实模型端点或生产服务。

### AV-03 发行映射

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-03 发行映射：私有开发源、共享执行核心、私有宿主与公共演示宿主之间的提取边界](../assets/architecture/distribution-mapping.png)

这张图展示从私有开发源到公共候选的映射边界：共享执行核心复用轮次与消息协议，私有宿主与公共演示宿主分属不同装配域，提取通过白名单、逐文件映射、脱敏扫描、依赖闭包、来源比对与隔离测试完成。图中文件数为历史快照，当前公开范围与逐项对照以 [开发进度与公开范围](../private-progress.md) 和当前源码为准。

**公开实现与验证入口**　 [源码来源说明](../architecture/source-migration.md)、[模块地图](../module-map.md)、[开发进度与公开范围](../private-progress.md)、`scripts/test-manifest.mjs` 与公开测试入口、`CHANGELOG.md`。

**私有或规划中的能力**　 私有开发源、私有宿主装配与完整导出映射属于私有线记录；图中数量为历史快照，不应当作当前公开文件数。

## 执行核心

### AV-04 Agent Runtime 运行架构

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-04 Agent Runtime 运行架构：共享执行核心、宿主编排、上下文装配、模型轮次、工具执行与观测边界](../assets/architecture/runtime.png)

**左侧 · 共享核心**　`createAgent` 负责装配与运行循环，配合纯协议和可选的记忆、检索输入。

**右侧 · 私有宿主**　宿主负责准入与唤醒、模型重试、工具策略、自动收尾与观测。图中另行标注规划项和可选项。

**公开实现与验证入口**　 `src/agent-runtime/`（含 `create-agent.js`、`execution-protocol.js`、`message-protocol.js`、`prompt-context.js`）、`src/runtime/index.js`、`test/agent-runtime-public-unit.mjs`、`test/runtime-contract-unit.mjs`、`examples/agent-runtime/run.mjs`、[Runtime 公共契约](../runtime-contracts.md)。

**私有或规划中的能力**　 私有宿主编排、生产聊天接线、自动收尾与完整观测宿主属于私有线；公开切片提供共享执行核心、纯协议与本地演示接线。

### AV-07 工具与能力体系

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-07 工具与能力体系：工具管理面、注册表、模型回填、策略调度、调用守卫、权限审批、内置能力与扩展](../assets/architecture/tools.png)

这张图展示工具从管理面、注册表、暴露选择到模型请求、结果回填与失败阻断的完整链路，以及策略与调度、调用守卫、权限与审批、内置能力、扩展与技能、MCP 运行时的层次。执行权限由宿主与领域治理决定，模型只提出调用请求。

**公开实现与验证入口**　 `src/runtime/tools/`、`src/runtime/tool-environment.js`、`src/runtime/tool-environment` 示例 `examples/tool-environment.mjs`、`src/capabilities/mcp/{config,execution,schema-measurement,result-governance}.js`、`test/tools-unit.mjs`、`test/tools-runtime-unit.mjs`、`test/ma12-04-b1-tool-environment-unit.mjs`、`test/ma12-04-b3-mcp-core-unit.mjs`。

**私有或规划中的能力**　 完整工具管理控制面、动态插件/扩展宿主、MCP SDK 连接宿主、真实渠道工具与私有宿主策略未开源或仍为规划。

### AV-11 Prompt 与上下文

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-11 Prompt 与上下文：管理控制面、Prompt 契约 L1–L5、预算裁剪、装配核心、请求装配与只读回放](../assets/architecture/prompt.png)

这张图展示 Prompt 管理面与委托控制面、L1–L5/B0–B5 契约与版本来源解析、Token 预算与裁剪、装配核心、请求装配与不可变快照回放。预览不调用模型、不发送消息、不写数据；回放只读取历史快照，不重新装配。

**公开实现与验证入口**　 `src/bot/prompt/`（含 `contract/`、`assemble/`、`compose-core.js`、`minimal.js`）、`src/runtime/prompt/`、`src/agent-runtime/prompt-context.js`、`test/prompt-runtime-unit.mjs`、`test/phase04-c-prompt-unit.mjs`、[Prompt 分层契约](../design/prompt-layers.md)、[Prompt Runtime](../runtime/prompt.md)。

**私有或规划中的能力**　 完整 Prompt 发布/回退控制面、角色/人格演化控制面、真实平台 Profile 绑定与写入口属于私有线；公开切片提供分层契约、纯核心、预算裁剪与只读快照基础。

## 交互与交付

### AV-05 消息与任务生命周期

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-05 消息与任务生命周期：渠道入站、准入与命令分流、唤醒仲裁、上下文与提示词、Agent 执行、交付发送与任务桥通知](../assets/architecture/lifecycle.png)

这张图按阶段串起渠道入站、规范化存档、准入与命令分流、唤醒调度与仲裁、上下文与提示词、Agent 执行循环、交付与发送、会话收尾与记录，以及任务桥与通知。实线、虚线与点线分别表示聊天主链、记录回写与异步旁路，拒绝与失败会在对应阶段终止并保留状态。

**公开实现与验证入口**　 `src/agent-runtime/execution-protocol.js`、`src/agent-runtime/message-protocol.js`、`src/runtime/session/`、`src/storage/chat/`、`examples/local-chat.mjs`、`examples/local-channel-agent.mjs`、[原始执行流程](../runtime/execution-flow.md)、[Session / Run](../runtime/session.md)。

**私有或规划中的能力**　 真实渠道入站、命令分流、等待重试、受控外部任务、发送队列与任务桥通知宿主属于私有线；公开切片以本地通道与纯规则验证对应契约。

### AV-13 交付与触达

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-13 交付与触达：出口分流、交付登记闸门、渠道路由、共享发送核心、交付账本与人工对账](../assets/architecture/delivery.png)

这张图展示从模型/工具完成到出口分流、交付登记闸门、渠道路由、平台发送器与共享发送核心、交付账本与回执、失败与人工对账的链路。模型成功、产物生成、接口确认与用户已读是不同阶段；未知结果保守保留，不自动重发。

**公开实现与验证入口**　 `src/capabilities/delivery/`、`examples/delivery-facts/run.mjs`、`test/ma12-04-d-delivery-facts-consumption-unit.mjs`、[模块地图](../module-map.md) 的交付入口 `amadeus-runtime/delivery`。

**私有或规划中的能力**　 真实渠道发送队列、平台回执、完整交付治理引擎与人工对账宿主属于私有线；公开切片提供交付结果契约、事实投影与纯规则示例。

## 数据与安全

### AV-08 事件订阅与主动调度

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-08 事件订阅与主动调度：来源适配、订阅定义、调度器、检查入库、事件分类与资格、模型参与、投递结算与权限 ACL](../assets/architecture/events.png)

这张图展示来源适配层、订阅定义与调度器、检查入库、事件分类与资格判定、模型参与、投递与结算、发送回执、权限 ACL 与管理入口。订阅创建成功只保存定义，通知资格需另行判定；来源健康隔离不补发历史事件，未知结果交人工对账。

**公开实现与验证入口**　 `src/subscriptions/rules.js`、`examples/subscriptions/rules.mjs`、`test/ma12-04-d-subscription-rules-unit.mjs`、[模块地图](../module-map.md) 的订阅规则入口 `amadeus-runtime/subscriptions/rules`。

**私有或规划中的能力**　 完整订阅采集/调度/投递引擎、来源适配进程、管理控制面与主动提醒宿主属于私有线；公开切片提供订阅纯规则与合成示例。

### AV-09 数据、记忆与知识

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-09 数据、记忆与知识：产生、授权过滤、处理派生、检索证据、上下文消费与生命周期传播六阶段](../assets/architecture/memory.png)

这张图按“产生 → 授权与过滤 → 处理派生 → 检索证据 → 上下文消费 → 生命周期传播”六阶段展示消息与会话、成员印象、成长与人格、主题语料、文件与检索索引的边界。删除与撤回按来源向下游传播，缓存与索引可失效重建，归档与备份恢复有独立校验。

**公开实现与验证入口**　 `src/storage/memory/`、`src/storage/cognition/`、`src/bot/memory/`、`src/capabilities/rag/`、`src/retrieval/`、`examples/retrieval.mjs`、`examples/document-rag.mjs`、`test/document-rag-public-unit.mjs`、`test/storage-memory-parity-unit.mjs`、[Evidence-based Memory](../design/evidence-based-memory.md)。

**私有或规划中的能力**　 真实个人记忆/语料、跨平台身份、完整成长与角色演化、生产数据迁移与归档恢复控制面属于私有线；公开切片提供 schema、存储基础、检索核心与临时文档 RAG。

### AV-12 安全、权限与隐私

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-12 安全、权限与隐私：授权决策主链、身份与关联、隐私与数据边界、控制面与失败语义](../assets/architecture/security.png)

这张图展示授权决策主链（主体 → 身份 → 资源与操作 → 决策 → 审批 → 执行 → 可见性）、身份与关联、隐私授权与不可信内容边界、配置管理权限、数据访问授权及审计观测。所有授权判定失败关闭；审计与观测记录不改变业务终态。

**公开实现与验证入口**　 `src/identity/`、`shared/redaction.js`、`src/subscriptions/rules.js`、`src/tasks/rules.js`、`test/rel04-final-auth-boundaries-unit.mjs`、`test/runtime-contract-unit.mjs`、[安全边界](../security.md)、[占位与隐私规则](../placeholder-policy.md)。

**私有或规划中的能力**　 真实平台身份关联、完整 Person/隐私控制面、管理令牌绑定、生产审计与完整授权宿主属于私有线；公开切片提供身份基础、失败关闭纯规则、脱敏与合成验证。

## 协作与运行

### AV-06 多 Agent 与外部任务协作

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-06 多 Agent 与外部任务协作：宿主主 Agent、外部 Agent 控制面、授权准入、审批门禁、任务事件规则、投递回执与恢复](../assets/architecture/collaboration.png)

这张图展示宿主主 Agent、外部 Agent 控制面、任务生命周期与通知、授权准入、外部宿主控制与审批门禁、任务事件规则、投递回执、取消与恢复，以及明确标注为规划中的多 Agent 编排区域。规划区域仅表示未来方向，不是已经接线的能力。

**公开实现与验证入口**　 `src/tasks/rules.js`、`examples/task-rules.mjs`、`test/ma12-04-d-task-rules-unit.mjs`、`test/rel04-final-auth-boundaries-unit.mjs`、[Runtime 公共契约](../runtime-contracts.md)、[任务规则示例](../module-map.md)。

**私有或规划中的能力**　 外部 Agent 查询/受控执行/审批宿主、任务桥、投递回执与恢复属于私有线；通用自主多 Agent 编排仅为规划，公开仓库没有对应宿主实现。

### AV-10 部署与运行拓扑

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-10 部署与运行拓扑：本机宿主与回环边界、桌面主进程、前端控制台、核心装配、存储文件、可选扩展进程与外部网络](../assets/architecture/deployment.png)

这张图展示本机宿主与回环边界、桌面主进程、前端控制台、核心装配、存储与文件、可选本地扩展进程、外部模型与外部 Agent，以及默认关闭的辅助通道。回环控制台只监听 `127.0.0.1`，可选进程失败隔离且不影响公共演示主链。

**公开实现与验证入口**　 `src/local-channel/`、`src/showcase-runtime/`、`showcase/console/`、[本地运行环境](../local-runtime.md)、[Web Console](../console-demo.md)、`npm run demo:local`、`npm run demo:console:local`。

**私有或规划中的能力**　 Electron 桌面宿主、真实外部模型/外部 Agent/辅助通道、生产部署与进程治理属于私有线；公开切片提供本地回环演示宿主与静态回退模式。

### AV-14 模块依赖与能力提取

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-14 模块依赖与能力提取：私有装配、共享执行核心、领域模块、适配器层、基础设施、公共宿主与模块契约治理](../assets/architecture/modules.png)

这张图展示私有装配与共享执行核心的依赖关系、领域模块、适配器层、基础设施、公共宿主、导出来源与模块契约治理，并标出阻断、延后模块与整包迁移边界。模块发现依靠显式登记与契约校验，不靠目录自动扫描。

**公开实现与验证入口**　 `package.json` 的 `exports`、[模块地图](../module-map.md)、[源码来源说明](../architecture/source-migration.md)、`test/test-architecture-unit.mjs`、`scripts/test-manifest.mjs`。

**私有或规划中的能力**　 私有模块依赖、私有组合根与完整导出映射属于私有线记录；图中阻断/延后模块与整包迁移边界为私有线现状，公开切片以已登记导出与测试覆盖为准。

## 工程与发行

### AV-15 开发、测试与发行

**范围**　 🔒 私有开发线记录（未随本仓库发行）

![AV-15 开发、测试与发行：私有开发源、开发规范与证据、公共提取与隔离、候选验证、发行包与授权门禁](../assets/architecture/devrelease.png)

这张图展示私有开发源、开发规范与测试资产、验证与证据复用、公共提取与隔离、依赖与镜像漂移检查、公共导出闸门、确定性构建、候选验证、发行包与说明，以及发行授权门禁。

自动脚本只写隔离暂存与本地候选；推送、打标、创建 Release 与发布 npm 包都需要单独授权，当前未执行。

**公开实现与验证入口**　 `scripts/run-tests.mjs`、`scripts/test-manifest.mjs`、`scripts/check-public.mjs`、`scripts/verify-snapshot.mjs`、`.github/workflows/check.yml`、`CHANGELOG.md`、`npm test`、`npm run test:architecture`、`npm run check:public`。

**私有或规划中的能力**　 私有开发源、完整导出/脱敏/构建工具链与发行授权流程属于私有线；公开仓库只包含公开切片可用的校验脚本，推送、打标、Release 与 npm 发布均未执行。

---

返回 [项目 README](../../README.md) · [文档目录](../README.md) · [范围说明](../scope.md) · [项目案例](../case-study.md) · [完整系统架构](../../README.md#05-完整系统架构)
