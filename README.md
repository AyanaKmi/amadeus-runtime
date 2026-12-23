# Amadeus Runtime — Agent Hub

**本地优先、契约优先的 Node.js Agent 运行时。**

Amadeus 将模型调用、Prompt 装配、工具执行与会话管理拆成可独立测试的模块。模型生成回答或提出工具请求，运行时负责权限检查、执行预算、取消与结果记录。

`v0.1.0-alpha.1` · `Node.js ≥ 22.5` · `SQLite` · `Vue 3` · [MIT License](LICENSE)

[快速运行](#快速运行) · [系统架构](#05-完整系统架构) · [功能展示](#07-功能展示) · [开发者入口](#09-面向开发者) · [文档索引](#13-完整文档索引)

## 项目全貌

完整系统面向真实消息环境中的长期助手，私有开发历时约 **2–3 个月**。本仓库公开其中可独立运行、离线验证的核心模块，并收录脱敏架构图与[设计取舍](docs/case-study.md)。

| 领域 | 完整系统 · 私有开发线 | 公开版 Alpha1 |
| --- | --- | --- |
| 消息与会话 | 真实渠道、身份识别、会话与权限管理 | Local Channel、合成身份、Chat 存储 |
| Agent 执行 | 模型接入、Prompt 版本管理、工具治理 | 共享运行时、分层装配、预算与工具策略 |
| 记忆与知识 | 长期记忆、知识检索与隐私管理 | Memory、检索核心、临时文档 RAG |
| 任务与交付 | 订阅通知、外部 Agent 协作、回执对账 | 订阅、任务与交付规则，本地回执 |
| 运行管理 | 生产宿主、运行观测、管理控制台 | 本地演示环境、Vue 3 Web Console、离线测试 |

默认演示使用合成数据与确定性模拟模型，不连接真实平台或远程模型。私有源码、真实账号、聊天、凭据和生产宿主均未公开。[范围说明](docs/scope.md) · [逐项对照](docs/private-progress.md)

<details>
<summary>技术栈与依赖 · Node.js ESM、JavaScript / TypeScript、SQLite、Vue 3、Vite</summary>

| 层 | 技术 |
|---|---|
| Runtime | Node.js ESM（`engines >= 22.5`）、JavaScript、根包零第三方运行时依赖 |
| 存储与数据 | 内置 `node:sqlite`、JSON / 内存仓储、词法检索与临时文档 RAG |
| Web Console | Vue 3、TypeScript、Vite、vue-tsc |
| 验证与质量 | `node:assert` + 自定义测试运行器、Vitest、`@vue/test-utils`、jsdom、Playwright-core、公开边界扫描 |
| CI | GitHub Actions（Node 24，离线任务 + Console 任务） |
| 可选实验（独立安装） | Python ≥ 3.11、pytest、可选 ONNX Runtime / tokenizers / FastAPI、MCP SDK（`@modelcontextprotocol/*`） |

> 根包零第三方运行时依赖；Console 依赖独立安装；私有开发线另含 Electron 桌面壳（未随本仓库发行），不计入公开技术栈。

</details>

### 快速运行

目前仅在 **Windows / Node.js 24.15.0** 完成离线验证。在源码根目录运行：

```bash
npm ci
npm run demo:local        # 完整本地 Agent 闭环：Local Channel → createAgent → 本地工具/合成检索 → 模拟模型 → 本地回执
```

Web Console（首次安装 Console 依赖需要网络）：

```bash
npm ci --prefix showcase/console
npm run demo:console:local   # 构建并启动 http://127.0.0.1:5187/
```

![Playground：本地执行任务、查看最终回答与可展开执行摘要](docs/assets/rel02/playground.png)

*在 Playground 里运行一次本地任务，展开摘要就能看到助手做过什么。图中使用合成数据和确定性模型。*

### 架构图集

- [完整系统私有全景（AV-01，公开安全脱敏）](docs/assets/architecture/private-overview.png)
- [公开切片全景（AV-02，中/英）](docs/assets/architecture/public-architecture.zh.png)
- [全部 AV-01～AV-15 架构图与阅读说明](docs/architecture/README.md)：每张图标注范围、公开可验证对应物与私有/规划边界。

**按主题阅读**

- 项目背景　[关于](#01-关于-amadeus) · [开发动机](#02-为什么开发-amadeus) · [开发方式](#03-这个项目是如何开发的) · [进度与计划](#04-开发进度与未来计划)
- 系统设计　[完整架构](#05-完整系统架构) · [范围对比](#06-私有开发线未发行与公开版-alpha1-对比) · [项目案例](docs/case-study.md)
- 使用与开发　[功能展示](#07-功能展示) · [快速开始](#08-快速开始) · [开发者入口](#09-面向开发者) · [安全与隐私](#10-安全隐私与使用边界)

## 01 关于 Amadeus

### Runtime · 执行与控制

- **独立 Agent Runtime** 通过 `createAgent` 组合模型、工具与预算，管理多轮循环、取消和终态。
- **共享组件** 提供 Model Gateway、Session / Run、Tool Runtime、Prompt Runtime，以及 Config、Path、Credential、Trace、Logger 端口。
- **适配器** 负责输入、输出和展示。Local Channel、Showcase Runtime 与 Web Console 共用核心规则。

### Prompt · 来源与预算

L1–L5 分层组织身份、安全规则、工具说明、个人设定和动态上下文。每段内容都带有来源与信任级别。

| 约束 | 处理方式 |
| --- | --- |
| 指令优先级 | 用户与工具内容不能覆盖系统指令或安全层。记忆和检索证据只作不可信参考 |
| 工具调用 | 调用与结果成对保留。执行时仍须独立校验权限 |
| 上下文超限 | 按完整历史单元裁剪。无法满足约束时停止装配 |
| 请求诊断 | 记录分层、字符预算与内容哈希 |

### 版本管理 · 生效与回退

**公开版**提供 Prompt Profile / PromptSet 版本契约、配置修订存储、内容指纹与快照诊断。版本可以证明哪份内容生效，行为是否改变需要对照运行记录。

**完整设计**采用不可变版本、显式生效与停用、回退和 CAS 并发控制。会话可跟随最新版或指定版本，每次逻辑请求在开始时固定版本并保留可回放快照。完整的 Prompt 发布、回退控制台与人格演化未随公开版发行。

[核心概念与三类库的作用域](docs/concepts.md) · [开发进度与公开范围](docs/private-progress.md)

## 02 为什么开发 Amadeus

起初并没有想把 Amadeus 做成一个大而全的平台，它源于几个很具体的需求：

1. **我需要一个真正属于自己的 Bot。** 它能记住与我相关的信息，保存我感兴趣的内容；我躺在床上时，也能让它替我完成一些自动化操作，而不必每次都自己动手。
2. **早期 Bot 项目的架构相对简陋。** 早期版本（v0.4.0）更接近功能自然生长的产物，继续在旧结构上叠加能力，维护成本和限制都会越来越高；重新设计架构的长期收益很高，也能让后续能力有清晰的归属与边界。
3. **出于对 AI 的探索，我希望 Prompt 能自我进化。** 只靠我一个人的判断，很难覆盖长期交互里的各种情境；我希望 AI 也能参与评价、提出改进，于是有了“反思与演化”这个方向。它目前仍是探索方向，系统不会自动改写 Prompt，也未实现完整闭环。
4. **我希望朋友们也能参与项目的成长。** 通过 AI 工具化、角色陪伴、角色成长与项目成长，朋友不只是使用者，也能一起使用工具、塑造角色和反馈问题，让项目随着参与者一起成长。

## 03 这个项目是如何开发的

> 🔒 私有开发线记录，详见[范围说明](docs/scope.md)。当前可运行能力见 [开发进度与公开范围](docs/private-progress.md)。

我负责决定要解决什么问题、数据允许用到哪里，以及什么结果可以交付。AI 帮我查找实现、比较方案、编写代码，也参与检查测试到底覆盖了什么。

例如，订阅模块可以正确判定一条消息应该发送，用户却可能没有收到它。验收时需要分别检查规则判定、执行记录和平台回执。多个开发会话并行时，先分清各自改哪些文件，再用合并后的输入检查模块交界。出现问题时，保留原始输入和失败记录，才能判断该退回哪一步。

[AI 辅助开发方式](docs/ai-development.md) · [项目级治理](docs/project-governance.md) · [维护者决策回顾](docs/maintainer-decisions.md)

## 04 开发进度与未来计划

> 🔒 私有开发线记录，详见[范围说明](docs/scope.md)。本节回顾完整系统的演进过程与下一步方向；当前公开可运行能力见 [开发进度与公开范围](docs/private-progress.md)。

### 当前进度

私有系统已能在真实消息环境中持续处理部分工作。当前重点是保证消息、记忆和任务在跨会话运行时仍有清晰的归属、执行记录与恢复路径。

#### 真实宿主与消息主链

私有宿主已经接上真实即时通信渠道，形成从渠道事件进入、身份与会话识别、命令分流、唤醒与参与仲裁，到上下文 / Prompt 装配、模型多轮、工具执行、任务委派，再到消息发送、文件与媒体交付、回执对账的完整路径。

私聊、群聊、引用、转发、合并转发和可选辅助渠道各有边界；发送队列负责切分、限频、去重与未知结果驻留，交付结果与运行终态分开记录。

对外部动作，我关心它究竟提交了什么、平台确认了什么，以及还有哪些未知结果需要人工核对。

#### 上下文、记忆与知识

私有线把「记住」拆成不同层次：会话历史负责最近发生了什么，成员印象与长期记忆负责关系和认识，观察、成长、角色与人格负责长期演化，主题语料、文档与检索证据负责外部知识。

每类数据有自己的来源、生命周期、授权与撤回规则；检索证据进入上下文时仍只是参考资料，不会变成身份、授权或执行规则。

删除与隐私撤回按来源向下游传播，缓存与派生结果可以失效重建；原始数据是否可恢复、是否需要人工复核，保留清楚的边界。

#### 事件、任务与主动行为

主动能力是私有线的另一条主线：事件来源发现与健康隔离、订阅定义与事件资格判定、模型参与摘要或审查、定时提醒、外部任务与受控外部 Agent、审批门禁、任务结果通知与人工对账。

整套链路遵循一个朴素原则——事件到达、任务创建、外部执行器完成都只是阶段事实；通知资格与消息送达需分别判定。

每个阶段都有自己的状态所有者，失败、未知、重试与恢复分开处理。

#### 工具、安全与治理

工具是一组带治理约束的能力：注册、Schema、执行策略、并发 / 去重、预算、审批、隐私与出站可见性、结果规范化、产物交付各有约束；外部 Agent 默认只记录，经授权与校验后才推进。

身份只回答「是谁」，权限由资源所属领域裁决；管理控制、审计与运行观测不替代审批或业务终态。

私有控制台与本地服务承担配置、观测、Prompt / 角色管理与恢复入口，把「能改什么、谁能改、改完在哪里生效」做成可见的控制面。

#### 仍需验证

- 多图投递的整批完整性与异常对账。
- 订阅触发与摘要的准确性，角色成长与反思的实际效果。
- 外部 Agent 的端到端验收、异常恢复与人工裁决。

### 未来计划

以下方向仍在探索，尚无公开排期。

| 方向 | 计划探索的能力 | 如何评估 |
| --- | --- | --- |
| 日常使用 | 长期兴趣跟踪、群聊上下文、主动提醒、角色成长与共同创作 | 连续使用一周或一个月后，重复操作、遗漏和沟通成本是否减少 |
| 工具扩展 | Skill、插件与 MCP 宿主，能力发现、组合和复用 | 能否说明各工具的输入输出、副作用、授权、超时、取消、重试与审计方式 |
| 多 Agent 调度 | 主 Agent 拆分目标，向专职或外部 Agent 委派任务 | 预算、审批、中间产物和状态是否可追踪，冲突或超时后能否收回任务 |

工程候选还包括存储锁与崩溃恢复、直接工具调用治理、会话与运行状态归属、长期运行验证、行为评测、周期任务、来源撤回、Prompt 注入防护和通知机制。详见[路线图](docs/roadmap.md#私有开发线待办筛选)。

这些方向需要在真实场景中验证。权限、隐私和可恢复性仍是前提。

## 05 完整系统架构

图 1 和图 2 展示私有系统的结构与流程，图 3 标出公开版可运行的部分。各领域的职责、公开实现和规划范围见[架构图集 AV-01～AV-15](docs/architecture/README.md)。图中公开源码路径均相对于仓库根目录。

### 完整系统全景（私有开发线记录，未随本仓库发行）

> 🔒 私有开发线记录，详见[范围说明](docs/scope.md)。

![AV-01 完整系统私有全景架构：身份与授权、记忆与知识、交互与渠道、Prompt 与上下文、Agent Runtime、工具与执行、交付与触达、事件订阅与外部 Agent 等职责分区](docs/assets/architecture/private-overview.png)

*图 1 · 私有系统全景（AV-01，已脱敏）*

主链从消息渠道进入 Prompt 与上下文装配，再由 Agent Runtime 协调模型、工具、记忆检索与交付。外围模块负责身份授权、运行控制、观察与成长、事件订阅及外部 Agent 协作。

**概念流程补充。** 下图按职责简化了完整系统的消息与任务处理，用于说明职责关系；不同渠道支持的操作有所区别，外部服务能否连通取决于部署环境。

```mermaid
flowchart TD
  A[消息渠道] --> B[识别会话与调用者]
  B -->|普通对话| C[Agent Runtime]
  C --> D[装配 Prompt 与上下文]
  E[允许召回的记忆与检索证据] --> D
  D --> F[模型调用]
  F -->|请求工具| G[工具校验与执行]
  G -->|执行结果| C
  F -->|回答| H[回复路由]
  B -->|授权的任务请求| I[任务控制]
  I --> J[外部执行器]
  J -->|进度与结果| K[任务状态记录]
  B -->|查询进度| L[只读查询]
  K --> L
  L --> H
  K -->|通知| H
  H --> M[对应渠道]
```

*图 2 · 私有系统的消息与任务流程，仅展示职责关系。真实渠道、外部执行器、任务控制与回复路由未公开。*

- **对话处理**按会话授权装配历史、记忆和检索结果。工具结果进入下一轮，最终回复由渠道送回。
- **任务处理**先校验权限并记录请求，再交给执行器。进度事件更新任务记录，查询只读取已有状态，避免重复启动。外部进度事件也可单独记录并触发通知。

### 公共全景（Alpha1）

![Amadeus 公共版全景架构：本地演示、共享 Agent Runtime、工具与检索证据的本地闭环](docs/assets/architecture/public-architecture.zh.png)

*图 3 · 公共版全景架构（AV-02；中文版；[English](docs/assets/architecture/public-architecture.en.png) · [SVG 源图](docs/assets/architecture/public-architecture.zh.svg)）。实线为本地主链，虚线分别表示上下文/检索证据、模型绑定与扩展路径；规则示例独立运行，不接入真实宿主。*

1. Web Console 或本地示例将合成输入交给 Local Channel。
2. `createAgent` 在预算内装配上下文并调用模型端口，按工具声明执行请求、回填结果。
3. 运行记录保留本地回执，标记 `externalConfirmed: false`。

语料、检索证据、模型和工具均由调用方显式提供，可独立替换和测试。

### 核心模块如何协作

| 模块 | 负责什么 | 边界 |
| --- | --- | --- |
| 渠道、身份与权限 | 识别消息来源、调用者和目标会话 | 连接标识不能直接充当个人身份 |
| Agent Runtime 与模型 | 组织多轮推理、工具调用和停止条件 | 模型提出操作请求，执行权限由宿主控制 |
| Prompt 装配、角色与会话 | 按 L1–L5 组合角色设定、安全规则、工具说明与当前上下文 | 检索到的文本只作参考数据；Prompt 不替代权限校验 |
| 版本与配置 | 以不可变版本、修订与内容指纹记录 Prompt/配置变更；宿主可据此实现生效与回退 | 公开版只含契约与存储基础；完整发布/回退控制面未公开 |
| 长期记忆与知识检索 | 记录来源，按访问范围召回信息 | 聊天历史、长期记忆与临时文档分别管理 |
| 工具与 MCP | 通过工具定义描述参数和执行方式 | 公共版的 MCP 实验需要单独准备环境 |
| 任务与自动化 | 接受请求、记录进度、处理通知 | 查询任务进度与启动新任务分开 |
| 订阅与信息聚合 | 采集更新、去重、判断通知条件、生成摘要 | 触发准确性和摘要质量仍在复核 |
| 存储、管理与观测 | 保存状态，提供查询和执行记录 | 管理界面展示的结果需要有执行记录支持 |
| 反思与演化 | 探索用历史表现评价 Prompt 的方法 | 设计目标，图中未将它画入默认执行路径 |

**数据隔离与恢复。** 能读到一条记录，仍需单独校验当前会话的使用授权。身份不清时限制召回，历史数据归属不明时保留原记录。外部执行器完成任务、通知进入队列、平台确认送达是三件不同的事。

## 06 私有开发线（未发行）与公开版 Alpha1 对比

私有系统需要平台账号、持续运行的服务和个人数据。为了让另一台电脑也能复现实验，公共版保留可独立运行的核心，用本地渠道、合成资料和确定性模型演示一次完整调用。

### 公开版边界

| 方面 | ✅ 公开版 Alpha1 已提供 | 🔒 私有开发线或 🧭 未排期 |
|---|---|---|
| 运行闭环 | Local Channel → 共享 `createAgent` → 显式工具 / 合成语料 → 本地回执（`externalConfirmed: false`） | 真实渠道接入、真实消息平台发送与平台回执 |
| 模型 | 确定性 Mock Model、自定义模型函数、`createModelPort`；不隐式读取环境变量或凭据 | 真实模型网关配置、模型效果验收与生产部署 |
| Prompt 与上下文 | L1–L5 分层 Prompt 装配、来源/信任边界与请求诊断；Prompt Profile / PromptSet 版本契约与配置修订存储；JSON / SQLite MemoryStore、检索核心、临时文档 RAG | 完整 Prompt 发布/回退控制面、人格 / 成长控制面、真实个人记忆 |
| 工具与规则 | 显式工具注册、参数校验、预算 / 取消；交付、订阅、任务纯规则与只读规则示例 | 完整订阅采集 / 投递引擎、TaskBridge 宿主、真实发送链 |
| 控制台与观测 | 本地 Web Console、运行记录与只读能力预览 | 真实管理 / 审批流程与真实宿主观测 |
| 可选实验 | Python Lab、Retrieval、Embedding、MCP、Document Worker（独立环境，默认不安装） | 远程 MCP、真实模型权重与跨语言生产服务 |

对照图 2 的完整系统职责流程与图 1 的私有全景，公开版切片的回复路由止于本地回执。你可以验证一条更新是否符合订阅规则，但要定时采集并把它发到真实聊天窗口，还需要自行接入宿主。完整的逐项三列对照、状态图例与验证边界统一维护在 [开发进度与公开范围](docs/private-progress.md#功能对比总表)，其余私有开发线领域架构图见 [架构图集](docs/architecture/README.md)，设计取舍见 [项目案例](docs/case-study.md)。

### 哪些能力会进入公共版

**完整系统能力不会自动出现在本仓库。** 真实账号、私人记忆、凭据和部署配置留在各自的使用环境。一个功能准备公开时，先划清依赖与权限，再用合成数据提供可复现的例子，检查来源和隐私边界，最后验证它能否独立运行。完整系统的私有架构、决策过程与取舍见 [项目案例](docs/case-study.md) 与 [范围说明](docs/scope.md)；逐项限制见[开发进度与验证限制](docs/private-progress.md)。

## 07 功能展示

### 60 秒参观路线

在仓库根目录执行 `npm run demo:console:local`（首次安装 Console 依赖需要网络），打开 `http://127.0.0.1:5187/`：

1. **Playground**：顶部「演示场景·先看什么」卡片列出可看的场景与看点；点击卡片进入对应 Run 详情，或输入合成任务查看最终回答与可展开的执行过程摘要。
2. **Runs**：点选工具/检索节点，在右侧检查器查看参数、结果、执行策略、错误分类与终态；同页可看本次请求的 Prompt 只读预览与原始 Run JSON。
3. **Tools / Knowledge / Runtime**：查看显式注册工具与执行声明、合成语料及命中证据、共享核心/适配器清单与固定 Prompt 分层预览。
4. **规则示例（`#/rules-demo`）**：只读查看订阅规则、任务规则、交付事实三组合成输入与公开纯规则判定结果。
5. **能力预览 · 未发行（`#/capability-preview`）**：按任务审批、订阅投递、记忆成长、身份授权四个合成场景查看未发行管理能力的交互边界；不连接 Runtime、不保存配置，相关能力未发行。

Web Console 截图来自 Local Mock Mode / Demo Mode 的合成数据；Electron 产品截图见下方隔离实例实拍。

### 私有开发线产品实拍：Electron 桌面壳

Electron 桌面壳属于私有开发线，详见[范围说明](docs/scope.md)；公开版对应可运行界面是 Web Console。以下截图来自真实 Electron `BrowserWindow` 的隔离实例：临时数据目录、合成配置与本地 mock 端点，不读写真实账号、聊天、凭据或生产数据。画面中的 `覆盖Bot`、`test-model-a`、`123456` 等均为合成占位配置。

![Electron 运行工作台：运维概览、指标卡片、服务与数据来源边界](docs/assets/rel02/electron-run.png)

**更多 Electron 截图**：[运行能力流程](docs/assets/rel02/electron-flow.png) · [架构与生命周期](docs/assets/rel02/electron-architecture.png) · [能力地图](docs/assets/rel02/electron-agency.png)

### 界面实拍（Alpha1）

在 **Playground** 发起任务后，打开 **Runs** 查看工具拿到了什么参数、返回了什么结果。可以继续到 **Tools** 查看工具定义，到 **Knowledge** 对照检索资料，再到 **Runtime** 查看运行环境。

![Playground：本地执行任务，查看最终回答与可展开执行摘要](docs/assets/rel02/playground.png)

![Runs 详情：选择工具节点查看执行时间线、工具事实与右侧检查器](docs/assets/rel02/run-tool.png)

**更多截图**：[查看 Prompt](docs/assets/rel02/run-prompt.png) · [检索证据](docs/assets/rel02/run-evidence.png) · [未知工具拒绝](docs/assets/rel02/run-governance.png) · [规则示例](docs/assets/rel02/rules-demo.png) · [工具](docs/assets/rel02/tools.png) · [知识库](docs/assets/rel02/knowledge.png) · [运行环境](docs/assets/rel02/runtime.png)

### 演示覆盖与其它能力入口

Web Console 展示本地 Agent 执行链、运行详情、显式工具、检索证据和 Prompt 边界；规则与可选实验不强行塞进控制台，分别有可复现入口：

| 能力 | 在哪里看 |
|---|---|
| 本地 Agent 对话、工具调用、拒绝、取消、运行详情 | Web Console · Playground / Runs |
| 合成语料检索与引用证据 | Web Console · Knowledge |
| 订阅规则（去重、资格、调度、健康、可见性） | Web Console · `#/rules-demo`；`npm run example:subscription-rules` |
| 任务规则（状态、事件、访问与通知） | Web Console · `#/rules-demo`；`npm run example:task-rules` |
| 交付事实（部分完成、未知与重试边界） | Web Console · `#/rules-demo`；`npm run example:delivery-facts` |
| 文档 RAG | `npm run example:document-rag` |
| 记忆隔离与旧数据边界 | [安全边界](docs/security.md) 与对应公开测试 |
| Python / Retrieval / Embedding / MCP / Document Worker | [实验与集成文档](#13-完整文档索引) |

### 管理能力预览 · 未发行

![能力预览·未发行：静态合成示意页，常驻“未发行管理界面 · 合成示意”标识](docs/assets/rel02/capability-preview.png)

![能力预览窄屏：常驻声明压缩为标识与“完整说明”展开入口](docs/assets/rel02/capability-preview-narrow.png)

这里用合成场景展示任务与审批、订阅与投递、记忆与成长、身份与授权四个 P0 场景，以及 P1 工程结构视图。它不会连接运行时、保存配置、执行审批或发送消息，相关能力未实现、未发行。更多实拍与场景说明见 [Web Console 图解](docs/console-demo.md)。

## 08 快速开始

取得源码后，在包含根目录 `package.json` 的目录打开终端。第一次建议运行 `demo:local`，观察一个任务如何从输入走到本地回执。

### 最短本地体验

> **环境说明**：仓库声明 `engines.node >= 22.5`（SQLite 使用内置 `node:sqlite`）；**当前仅 Windows / Node.js 24.15.0 实测**，Node.js 22.5–24.14 及其它平台尚未认证。根包无第三方运行时依赖，`npm ci` 只校验并链接根包。

```bash
npm ci
npm run demo:local        # 完整本地 Agent 闭环：Local Channel → createAgent → 本地工具/合成检索 → Mock Model → 本地回执
```

其他入口：

```bash
npm run example:local-chat                         # 原始本地聊天链；默认内存 ChatStore
node examples/local-chat.mjs --chat-sqlite=<file>  # 显式启用 Chat SQLite（直接调用并传入文件）
npm run example:agent-runtime:quickstart           # 独立 Agent Runtime 最小示例
npm run example:tools                              # 工具环境
npm run example:retrieval                          # 检索核心
npm run example:document-rag                       # 临时文档 RAG
npm run example:chat-storage                       # Chat 存储
npm run example:delivery-facts                     # 交付事实纯规则
npm run example:subscription-rules                 # 订阅纯规则
npm run example:task-rules                         # 任务纯规则
```

> 说明：`npm run example:local-chat` 经测试运行器启动，不转发额外参数；需要启用 Chat SQLite 时请直接运行 `node examples/local-chat.mjs --chat-sqlite=<file>`。

### Web Console（独立前端工程）

`showcase/console/` 拥有独立的 Vue 3 + TypeScript + Vite 依赖；**首次安装 Console 依赖需要网络**，根目录 `npm ci` 不包含这些依赖：

```bash
npm ci --prefix showcase/console
npm run demo:console:local        # 构建并启动 http://127.0.0.1:5187/
```

- **Local Mock Mode**：本地控制台服务器仅监听 `127.0.0.1`，由共享 `createAgent` + Local Channel + 显式本地工具 + 合成语料检索 + 确定性 Mock Model 产生真实本地运行数据；
- **Demo Mode**：静态托管构建产物或无本地后端的 Vite 开发服务器自动回退，数据为浏览器内固定合成夹具，仅用于静态预览；
- **能力预览 · 未发行**（`#/capability-preview`）：独立静态示意页，常驻「未发行管理界面 · 合成示意」标识；
- 本地控制台的主题偏好由全局外壳管理，仅在用户主动切换主题时保存到浏览器存储；能力预览的场景数据与临时状态仅保存在组件内存，不写入浏览器存储；
- 运行数据仅保存在进程内存，不写生产 SQLite，不连接真实远程模型、真实外部 MCP 或真实消息平台。

### 常见问题

- **需要模型密钥吗？** 默认示例使用确定性模型，无需密钥。自定义模型由调用方显式接入。
- **为什么页面每次显示同样的内容？** 先看模式标识。Demo 是固定回放，Local Mock 才会执行本地任务。
- **为什么聊天软件里没有收到回复？** 本地示例只产生本地回执，没有调用外部平台。

## 09 面向开发者

先看 `examples/` 中可运行的例子，再到 `src/` 阅读实现，用 `test/` 对照输入与预期结果。前端位于 `showcase/console/`，实验项目位于 `labs/`。接口说明见 [Runtime 公共契约](docs/runtime-contracts.md)。

### 最小代码示例

独立 Agent Runtime 通过包子路径 `amadeus-runtime/agent-runtime` 提供显式组合入口（仓库内示例使用同一路径自引用）：

```js
import { createAgent } from 'amadeus-runtime/agent-runtime';

const agent = createAgent({
  identity: {
    name: 'Assistant',
    text: 'You are a synthetic offline assistant.',
    lead: 'Answer from the supplied conversation and tools.'
  },
  safety: 'Use only synthetic data supplied by the caller.',
  model: async (request) => {
    const toolMessage = request.messages.find((message) => message.role === 'tool');
    if (!toolMessage) {
      return {
        content: '',
        toolCalls: [{
          id: 'call_1',
          type: 'function',
          function: { name: 'lookup_status', arguments: JSON.stringify({ id: 'ITEM-1' }) }
        }],
        finishReason: 'tool_calls'
      };
    }
    return { content: `Tool result: ${toolMessage.content}`, finishReason: 'stop' };
  },
  tools: [{
    id: 'lookup_status',
    description: 'Read synthetic status for one item.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false
    },
    execution: { effect: 'read', parallel: true, dedupe: true, retryEffect: 'read' },
    run: async (args) => ({
      content: args.id === 'ITEM-1' ? 'ITEM-1 is ready' : 'unknown item'
    })
  }],
  limits: { maxRounds: 4, maxToolRounds: 2, maxTotalToolCalls: 4 }
});

const result = await agent.run({
  messages: [{ role: 'user', content: 'Check ITEM-1 status' }]
});

console.log(result.status, result.text, result.toolCalls);
```

完整字段与边界见 [独立 Agent Runtime](docs/agent-runtime.md)。

### 接入自己的模型、工具或平台

- **模型**：向 Agent 传入自定义模型函数，或用 `createModelPort` 指定端点、模型和凭据。
- **工具**：先声明参数和副作用，再将允许调用的工具放进 `tools[]`。从只读工具开始，检查拒绝和超时记录。
- **平台**：参考本地渠道，把输入转换为可信身份和会话上下文。由自己的宿主处理授权、投递和送达确认。

### 独立模块复用

`package.json` 的 `exports` 提供：`agent-runtime`、`agent-runtime/retrieval-ranking`、`tools`、`retrieval`、`document-rag`、`storage/chat`、`delivery`、`subscriptions/rules`、`tasks/rules` 与 `package.json`。其余模块通过仓库内相对路径导入。
<details>
<summary>展开模块复用表 · 包入口、最小示例与能力边界</summary>

| 模块 | 解决的问题 | 公开入口 / 最小示例 | 能力边界 |
| --- | --- | --- | --- |
| Agent Runtime | 显式组合模型、工具、预算与取消 | `amadeus-runtime/agent-runtime` → `createAgent`；`npm run example:agent-runtime:quickstart` | 只执行显式传入的 `tools[]`，不自动发现工具 |
| 模型端口 | 单次模型调用与响应归一化 | `createModelPort`、`normalizeModelResponse`；`src/agent-runtime/model-port.js` | 端点与凭据由调用方显式传入；无隐式重试或兜底 |
| 工具与扩展 | 显式注册、参数校验、执行策略与实例隔离 | `amadeus-runtime/tools` → `createToolEnvironment`；`npm run example:tools` | 动态 PluginLoader / extension-host 暂缓；策略不等同操作系统沙箱 |
| Chat SQLite | 本地聊天存储与转发仓储 | `amadeus-runtime/storage/chat` → `createPublicChatStore`；`npm run example:chat-storage` | 仅显式启用；完整 Session SQLite 尚未公开接入 |
| Memory / Cognition | 证据记忆、召回与认知文档存储 | `src/bot/memory/`、`src/storage/memory/`、`src/storage/cognition/` | 公开 schema、存储与服务基础；不含真实个人记忆 |
| 检索核心 | 词法检索、查询分析、排序融合 | `amadeus-runtime/retrieval`；`amadeus-runtime/agent-runtime/retrieval-ranking`；`npm run example:retrieval` | 合成语料与离线评估；仅作本地演示 |
| Document RAG | 临时文档检索与引用定位 | `amadeus-runtime/document-rag` → `createPublicDocumentRag`；`npm run example:document-rag` | 调用方显式提供文档、scope 与授权回调；无文件 I/O、不持久化 |
| 交付事实 | 发送结果、失败/未知分类与账本投影 | `amadeus-runtime/delivery`；`npm run example:delivery-facts` | 正式事实与纯规则；不包含真实外部发送 |
| 订阅规则 | 事件识别、去重、资格、健康、调度与 ACL/可见性 | `amadeus-runtime/subscriptions/rules`；`npm run example:subscription-rules` | 未知/缺失/无效/null/连接级平台身份按 `PLATFORM_ACTOR_UNSUPPORTED` 拒绝；不包含完整订阅引擎 |
| 任务规则 | 任务状态、来源、访问策略与通知规则 | `amadeus-runtime/tasks/rules`；`npm run example:task-rules` | 需可信平台身份与 canonical 私有 ChatKey；`allowAllWhenEmpty` 默认 `false`；不含 TaskBridge 宿主 |
| MCP 纯核心 | 配置规范化、执行规则、Schema 度量与结果治理 | `src/capabilities/mcp/{config,execution,schema-measurement,result-governance}.js` | 无 SDK 依赖；完整 SDK 连接宿主与动态发现暂缓 |
| Runtime 公共契约 | Config / Path / Credential / Trace / Logger 端口 | `src/runtime/index.js` → `createRuntimeContext` | 低层可组合组件；不替代显式 Agent Runtime |
| Local Channel | 合成身份、本地输入与本地回执 | `src/local-channel/` → `createLocalChannel` | 本地合成连接身份；无网络、无真实平台协议 |
| 本地运行主机 | 内存会话、时间线、合成语料与本地工具 | `src/showcase-runtime/` → `createShowcaseRuntime` | 面向演示与观察；默认不持久化 |

</details>

模块职责、依赖与更多示例见 [模块地图](docs/module-map.md)；`npm run test:api` 可运行公开入口测试与相关示例。

### 可选实验子项目

以下目录独立维护，**默认不在根依赖安装中**，不接入本地 Console 主运行链：

| 实验 | 目录 | 运行方式与边界 |
| --- | --- | --- |
| Python Lab | `labs/python/` | Python ≥ 3.11 工程（CLI、metrics、stdio worker、确定性后端）；真实 ONNX 推理需本地模型权重，默认不下载 |
| Retrieval / 评估 | `labs/retrieval/`、`scripts/retrieval-eval/` | 合成语料检索与评估；默认答案生成 / Rerank 不运行（标记 `NOT_RUN`） |
| Embedding Worker | `labs/embedding/` | Worker 生命周期、超时与取消；确定性测试向量与真实本地模型分开 |
| MCP 协议实验 | `labs/mcp/` | 独立子项目与受控本地 fixture server；需单独安装子项目依赖，不连接真实外部 MCP |
| Document Worker | `integrations/document-worker/` | Node ↔ Python 文档转换与分段 worker；基础层仅标准库，xlsx/pdf/docx/pptx 视可选依赖而定 |

```bash
npm run lab:retrieval                  # 合成检索链（仅 Node）
npm run example:document-worker        # Node ↔ Python 文档转换（需 Python 环境）
npm run example:python-lab             # Python Lab 跨语言示例（需 Python 环境）
npm run lab:mcp:test                   # 需先安装 labs/mcp 子项目依赖
```

### 测试与验证

验证命令（完成首次体验后按需执行）：

```bash
npm test
npm run test:api
npm run smoke
npm run check:public
```

> 源码 ZIP 不含 `.git`：可在解压目录运行上述离线自检；`npm run check:release` / `npm run check:release:full` 面向维护者 Git 仓库，不适用于无 `.git` 的源码 ZIP。

## 10 安全、隐私与使用边界

完整安全边界见 [安全边界](docs/security.md)，占位与数据规则见 [占位与隐私规则](docs/placeholder-policy.md)，代码来源与公开边界见 [源码来源说明](docs/architecture/source-migration.md)。

- **确定性 Mock 与合成数据**：默认示例、测试与 Console 只使用合成数据与确定性 Mock Model；Mock Token 为估算或合成值（`mock-estimate` / `demo-fixture` / `not-collected`），仅用于本地估算与演示。
- **真实外部集成默认不启用**：不自动连接真实远程模型、真实外部 MCP、真实消息平台或生产数据库；真实模型须由调用方显式传入 `createModelPort({ endpoint, apiKey, model, ... })` 或自定义 `model` 端口。
- **本地回执边界**：Local Channel 返回 `local: true` 且 `externalConfirmed: false`；`dedupeSource: 'confirmed'` 仅表示本地去重确认，不包含外部平台送达。
- **订阅授权边界**：
  - 缺少、无效、`null` 或连接级/未解析平台 actor 在可见性开关、Owner、本人与管理员分支判定前按 `PLATFORM_ACTOR_UNSUPPORTED` 拒绝。
  - Person 关联单独判定；结构性权限仍要求可信宿主输入；公开树不包含真实宿主接线与真实发送链。
- **记忆隔离与旧数据限制**：
  - 跨会话私人记忆召回只接受 canonical ChatKey 主体，连接级/非法/冲突身份失败关闭。
  - 通用 MemoryStore 的非数字成员键碰撞已修复（新写入无碰撞）；旧 JSON 数据可在内容摘要唯一匹配时恢复引用映射，无法证明的旧引用以 `complete: false` 失败关闭，无 owner 证据的旧 profile 不自动归属。
  - 旧版 SQLite 碰撞歧义行按保守策略隔离、不改写不删除，对歧义身份的写入/删除被阻断，不自动迁移；生产数据升级需单独决策；旧原始数据保留。
- **工具策略不是沙箱**：执行声明与策略用于应用侧治理，不等同于操作系统或网络沙箱；接入真实副作用工具时需调用方自行授权、审计与隔离。
- **Console 与可选实验**：
  - Console 本地服务器仅绑定 `127.0.0.1`，无外部鉴权设计，不应暴露到不可信网络；
  - 动态 PluginLoader / extension-host、完整订阅引擎、TaskBridge 宿主、完整 Session SQLite 宿主与完整交付治理引擎未包含在本版本中。
- **身份与目标**：Local Channel 只使用本地合成身份，不自动获得任何私人平台业务资源权限；公开版不含完整多平台身份统一或授权治理。

## 11 项目沿革、作者与致谢

项目从 **Kondius（K0nd1us）** 的早期 Bot 项目 **v0.4.0** 起步。后续由 [AyanaKmi](https://github.com/AyanaKmi) 重新设计架构，逐步将运行时、工具、记忆和检索整理成可以独立使用的模块。

感谢 Kondius 的早期工作，也感谢愿意一起讨论使用场景、尝试角色设计和反馈问题的朋友们。当前版本由维护者负责，原作者未被列为本版本的审核人。

## 12 许可证与第三方依赖

```text
Copyright (c) 2026 Kondius
Copyright (c) 2026 AyanaKmi
```

- 本项目以 **MIT License** 发布，完整许可与版权行见根目录 [LICENSE](LICENSE)；当前版本为 `0.1.0-alpha.1` 实验性 Alpha。
- **源码包与安装依赖**：源码分发包只包含项目自有源码、文档、锁文件与合成资产，不包含 `node_modules`、Python 环境、模型权重或第三方依赖源码；Web Console 依赖需在 `showcase/console/` 单独安装（首次需网络），可选实验子项目依赖需各自准备。
- `labs/mcp/package-lock.json` 的依赖解析指向 `registry.npmmirror.com`，未对该镜像及依赖作安全认证，安装前请自行评估来源并自行承担风险。
- Python 可选依赖与 `labs/mcp/requirements-*.txt` 不随源码包分发、未安装、未认证；`integrations/document-worker` 的临时 PPTX 在 pytest 运行时由 `python-pptx` 生成，不提交、不分发；`labs/mcp/fixtures/files/sample.xlsx` 是随包合成夹具，由 `openpyxl` 生成并含其生成元数据/Office 主题。
- 当前**不新增形式化 NOTICE**，以上说明不构成法律结论；第三方依赖的许可文本以各上游包声明为准。若后续分发 Console 构建产物或捆绑第三方代码，须另行核对第三方许可与清单。
- 安全报告渠道与公开仓库地址：公开仓库为 <https://github.com/AyanaKmi/amadeus-runtime>；安全漏洞请勿通过公开 Issue 提交，请按 [安全边界](docs/security.md) 通过 GitHub 私密漏洞报告提交。

## 13 完整文档索引

- **使用指南**：[文档首页](docs/README.md) · [快速上手](docs/getting-started.md) · [本地运行环境](docs/local-runtime.md) · [Web Console](docs/console-demo.md)
- **开发者**：[独立 Agent Runtime](docs/agent-runtime.md) · [公共契约](docs/runtime-contracts.md) · [贡献指南](docs/contributing.md) · [工程案例](docs/engineering/README.md)
- **系统架构**：[架构图集](docs/architecture/README.md) · [公共版架构图](docs/assets/architecture/public-architecture.zh.png) · [项目案例](docs/case-study.md) · [核心概念](docs/concepts.md) · [架构总览](ARCHITECTURE.md) · [模块地图](docs/module-map.md) · [源码来源](docs/architecture/source-migration.md) · [安全边界](docs/security.md) · [隐私规则](docs/placeholder-policy.md)
- **开发过程与范围**：[范围说明](docs/scope.md) · [项目案例](docs/case-study.md) · [开发进度与公开范围](docs/private-progress.md) · [AI 辅助开发](docs/ai-development.md) · [项目治理](docs/project-governance.md) · [维护者决策](docs/maintainer-decisions.md)
- **版本与计划**：[变更记录](CHANGELOG.md) · [路线图](docs/roadmap.md)
- **可选实验**：[Python](docs/labs/python.md) · [Retrieval](docs/labs/retrieval.md) · [Embedding](docs/labs/embedding.md) · [MCP](docs/labs/mcp.md) · [Document Worker](docs/integrations/document-worker.md)
