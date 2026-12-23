# 文档索引

按任务选择入口，或直接查阅[文档列表](#文档列表)。示例中的身份、消息、凭据、路径与 Prompt 均为占位符或合成数据。

> **范围标识**：✅ 公开版 Alpha1 / 🔒 私有开发线记录（未随本仓库发行）/ 🧭 未来候选。三层范围、完整系统与公开切片的关系及统一口径见 [范围说明](scope.md)。

## 按目标选择阅读路径

| 目标 | 建议顺序 |
|---|---|
| 理解系统架构 | [公开版全景图](assets/architecture/public-architecture.zh.png) → [架构总览](../ARCHITECTURE.md) → [完整系统图集](architecture/README.md) |
| 查看交互演示 | [快速运行](../README.md#快速运行) → [Web Console](console-demo.md) → 规则示例 `#/rules-demo` 与未发行能力预览 `#/capability-preview` |
| 快速了解项目 | [项目全貌](../README.md#项目全貌) → [项目速览](project-brief.md) → [核心概念](concepts.md) → [项目案例](case-study.md) |
| 运行第一个本地 Agent | [Getting Started](getting-started.md) → [本地运行环境](local-runtime.md) → [独立 Agent Runtime](agent-runtime.md) |
| 用 Web Console 观察执行 | [Getting Started](getting-started.md) → [Web Console](console-demo.md) → [本地运行环境](local-runtime.md) |
| 独立复用某个模块 | [模块地图](module-map.md) → 对应模块文档或 [独立 Agent Runtime](agent-runtime.md) |
| 深入理解边界与取舍 | [架构总览](../ARCHITECTURE.md) → [安全边界](security.md) → 各设计文档 |
| 查看工程验证案例 | [工程案例与复现基准](engineering/README.md) → `benchmarks/`、`test/` |
| 了解版本与计划 | [README · 开发进度与未来计划](../README.md#04-开发进度与未来计划) → [变更记录](../CHANGELOG.md) → [路线图](roadmap.md) |
| 对照完整系统与公开版 | [开发进度与公开范围](private-progress.md)：完整系统、私有开发线与公开版 Alpha1 的逐项对照；口径见 [范围说明](scope.md) |
| 了解私有开发过程与治理 | [项目案例](case-study.md) → [AI 辅助开发方式](ai-development.md) → [架构与项目级治理](project-governance.md) → [维护者决策回顾](maintainer-decisions.md)（🔒 私有开发线记录，详见[范围说明](scope.md)） |

## 架构图（公开版）

[完整系统架构](../README.md#05-完整系统架构)先介绍私有系统全景和概念流程，再展示下方的公开版全景。其他领域图与公开范围见[架构图集](architecture/README.md)和[范围说明](scope.md)。

![Amadeus 公开版全景架构：本地演示、共享 Agent Runtime、工具与检索证据的本地闭环](assets/architecture/public-architecture.zh.png)

*图 3 · 公开版全景架构（AV-02；中文版；[English](assets/architecture/public-architecture.en.png) · [SVG 源图](assets/architecture/public-architecture.zh.svg)）。展示本仓库可运行部分的最小闭环与扩展点，不包含私有开发线宿主、真实模型调用或真实消息平台。*

实线从 Web Console 或本地示例进入 Local Channel，再由 `createAgent` 调用本地工具、检索合成语料并返回本地回执。交付、订阅和任务规则独立运行，不连接真实宿主。

图中路径相对于公开仓库根目录，具体实现以源码为准。模块职责见[架构总览](../ARCHITECTURE.md)。

## 界面实拍（Alpha1）

以下图片来自 **Local Mock Mode / Demo Mode 合成数据**：不含真实账号、凭据或私人数据；目录名 `rel02` 沿用早期版本的路径。能力预览图为「未发行管理界面 · 合成示意」，相关能力未实现、未发行。Electron 截图为私有开发线隔离实例实拍（临时数据目录、合成配置与本地 mock 端点，不含真实账号/聊天/生产数据），Electron 桌面壳未包含在公开仓库。完整逐图说明见 [Web Console](console-demo.md#页面范围与截图说明)。

<details>
<summary>展开截图与逐图说明</summary>

| 图片 | 说明 |
|---|---|
| ![Electron 运行工作台：运维概览、指标卡片、服务与数据来源边界](assets/rel02/electron-run.png) | **electron-run.png** — 私有开发线 Electron 隔离实例（未随本仓库发行）：运行工作台，展示运行概览与数据来源边界；合成配置与 mock 端点 |
| ![Electron 运行能力流程：即时主干、并行沉淀与周期反馈](assets/rel02/electron-flow.png) | **electron-flow.png** — Electron 隔离实例：运行能力流程，展示即时主干、并行沉淀与周期反馈节点 |
| ![Electron 架构与生命周期：外部入口、接入、产品视图、七域与关系列表](assets/rel02/electron-architecture.png) | **electron-architecture.png** — Electron 隔离实例：架构与生命周期只读图谱与关系列表 |
| ![Electron 能力地图：产品方向、场景、入口与状态投影](assets/rel02/electron-agency.png) | **electron-agency.png** — Electron 隔离实例：能力地图，展示场景、页面入口与状态投影（仅界面展示，非运行验证） |
| ![Playground：本地执行任务、查看最终回答与可展开执行摘要](assets/rel02/playground.png) | **playground.png** — 公开版 Web Console：顶部演示场景卡片、本地任务对话、最终回答与折叠的执行过程摘要；显示 Mock 估算 Token 与本地回执边界 |
| ![Runs 详情：选择工具节点查看执行时间线、工具事实与右侧检查器](assets/rel02/run-tool.png) | **run-tool.png** — Run 详情：选择工具节点后的执行时间线、工具事实与右侧检查器 |
| ![Runs 详情：检索证据实例与执行证据摘要](assets/rel02/run-evidence.png) | **run-evidence.png** — Run 详情：知识/证据场景的检索证据与执行证据摘要 |
| ![Runs 详情：本次 Run 的 Prompt 只读分层预览](assets/rel02/run-prompt.png) | **run-prompt.png** — Run 详情：本次 Run 实际请求的 Prompt 只读分层预览 |
| ![Runs 详情：未知工具调用被拒绝及治理边界](assets/rel02/run-governance.png) | **run-governance.png** — Run 详情：未知工具调用被共享工具运行时拒绝，保留拒绝事实与检查器 |
| ![规则示例：公开纯规则的合成输入与判定结果](assets/rel02/rules-demo.png) | **rules-demo.png** — 规则示例页：订阅规则、任务规则、交付事实三组公开纯规则样例；合成输入、只读结果 |
| ![Knowledge：合成语料文档、引用定位与检索证据实例](assets/rel02/knowledge.png) | **knowledge.png** — Knowledge 页面：合成语料文档、引用定位与命中证据实例 |
| ![Tools：注册工具、参数 Schema 摘要与执行策略](assets/rel02/tools.png) | **tools.png** — Tools 页面：实际注册工具、参数 Schema 摘要与执行策略 |
| ![Runtime：实例模式、核心清单与固定 Prompt 分层预览](assets/rel02/runtime.png) | **runtime.png** — Runtime 页面：实例与模式、共享核心/适配器清单及固定 Prompt 分层预览 |
| ![能力预览·未发行：静态合成示意页，常驻“未发行管理界面 · 合成示意”标识](assets/rel02/capability-preview.png) | **capability-preview.png** — 能力预览 · 未发行：静态合成示意页，展示 P0 场景与 P1 工程节点，常驻「未发行管理界面 · 合成示意」标识 |
| ![能力预览窄屏：常驻声明压缩为标识与“完整说明”展开入口](assets/rel02/capability-preview-narrow.png) | **capability-preview-narrow.png** — 能力预览 · 未发行（800×640 窄屏）：常驻区压缩为「未发行管理界面 · 合成示意」标识与「完整说明：公开可用范围与未发行边界」展开入口，保留当前未发行声明 |

</details>

## 文档列表

### 核心

- [README](../README.md)：项目全貌、完整系统与开源切片、快速开始、架构图集入口与能力边界
- [项目案例](case-study.md)：约 2–3 个月完整系统开发过程、关键设计决策、难点取舍与验证证据
- [范围说明](scope.md)：三层范围（公开版 Alpha1 / 私有开发线记录 / 规划未实现）与完整系统、公开切片关系的唯一权威说明
- [核心概念](concepts.md)：Runtime 架构与目标、Prompt 装配、版本管理，通用库 / 用户库 / Owner 库的作用域与合并边界
- [公开版全景架构图](assets/architecture/public-architecture.zh.png)：公开版最小闭环与扩展点的静态总览（[English](assets/architecture/public-architecture.en.png) · [SVG 源图](assets/architecture/public-architecture.zh.svg)）
- [架构图集](architecture/README.md)：AV-01 私有全景与 AV-03～AV-15 领域架构图导航，逐图标注公开版 Alpha1 / 私有开发线记录（未随本仓库发行）与阅读要点
- [ARCHITECTURE](../ARCHITECTURE.md)：整体架构、单次执行链、事件与交付关系、设计取舍
- [项目速览](project-brief.md)：问题背景、核心设计与工程取舍
- [Getting Started](getting-started.md)：环境要求、三条首次使用路径、命令与目录结构
- [模块地图](module-map.md)：公开模块、公开入口、主要依赖、最小示例与能力边界
- [独立 Agent Runtime](agent-runtime.md)：`createAgent`、`createModelPort`、工具、限制、取消与安全边界
- [本地运行环境](local-runtime.md)：Local Channel → 共享 Agent Runtime → 本地工具/合成语料 → 本地回执；本地控制台 API 与演示场景
- [Web Console](console-demo.md)：Playground / Runs / Tools / Knowledge / Runtime 五个本地运行区域，公开规则示例页，未发行能力预览静态示意；Local Mock Mode 与静态 Demo Mode
- [Runtime 公共契约](runtime-contracts.md)：Config / Path / Credential / Trace / Logger Port、`createRuntimeContext()` 与生命周期分层
- [Model Gateway](runtime/gateway.md)：Provider Registry、Mock / OpenAI-compatible Provider、错误归一化、重试/预算与 Trace
- [Session / Run](runtime/session.md)：Session 历史、RunControl 状态机、并发策略与取消作用域
- [Tool Runtime](runtime/tools.md)：注册、参数校验、策略/审批、副作用矩阵、执行器与示例工具
- [Prompt Runtime](runtime/prompt.md)：L1–L5 装配、来源/信任边界、历史配对、工具投影与字符预算
- [原始执行流程](runtime/execution-flow.md)：Local Channel → ChatStore/wake-scan/SessionRegistry → agent-runner → Mock Provider → 工具执行 → 终态/Trace
- [源码来源说明](architecture/source-migration.md)：公开仓库中的共享核心、公开侧维护路径、适配层与独立实现说明
- [开发进度与公开范围](private-progress.md)：私有开发线、未来候选与公开版 Alpha1 的三列对照（本页同时含 🔒 与 ✅ 内容）
- Labs：[Python](labs/python.md)、[Retrieval](labs/retrieval.md)、[Embedding](labs/embedding.md)、[MCP](labs/mcp.md)、[Document Worker](integrations/document-worker.md)
- [变更记录](../CHANGELOG.md)：公开版本的主要变更

### 展示与工程验证

- [Web Console](console-demo.md)：五区控制台、演示场景目录与公开规则示例、未发行能力预览静态示意、Local Mock Mode 与 Demo Mode 降级、Alpha1 合成截图说明
- [工程案例与复现基准](engineering/README.md)：有界未读扫描分页与 Run/Invocation 身份隔离

### 🔒 私有开发线记录（详见[范围说明](scope.md)）

以下页面以私有仓库口吻整理，属于可公开的开发背景与治理记录，不是公开版 Alpha1 功能文档；范围口径统一见 [范围说明](scope.md)。

- [AI 辅助开发方式](ai-development.md)：人机分工、一次实际改动的推进方式与可复用任务模板
- [架构与项目级治理](project-governance.md)：跨模块责任划分、正确性判断、验证层次与数据/发行原则
- [维护者决策回顾](maintainer-decisions.md)：私有开发线的决策取舍、放弃方案与后续调整条件

### 设计文档（契约与方向，以当前源码为准）

- [Prompt 分层契约](design/prompt-layers.md)：L1–L5 分层、B0–B5 桶、装配顺序与占位规则
- [模型配置与执行边界](design/model-execution.md)：配置目录/校验、预算、失败归一化与 structured-json 边界
- [配置存储契约](design/config-state.md)：写入错误、受信生产状态与标量读取契约
- [Skill 扩展基础](design/skill-extensions.md)：manifest 规范化、SkillManager 与能力注册表
- [Identity Continuum](design/identity-continuum.md)：账号/会话引用、Person 服务、治理快照与冲突检测
- [Evidence-based Memory](design/evidence-based-memory.md)：证据/经历/认识状态、撤回级联清理、审核策略与认知 schema
- [Persona Evolution](design/persona-evolution.md)：人格/角色演化的证据、提案、版本与撤回原则

### 规范与计划

- [占位与隐私规则](placeholder-policy.md)：公开仓库中禁止内容与占位符约定
- [路线图](roadmap.md)：当前能力、非目标与后续方向
- [贡献指南](contributing.md)：贡献范围、硬性规则与检查清单
- [安全边界](security.md)：安全边界、漏洞报告与禁止事项

## 文档约定

- 按范围标识阅读：✅ 表示公开版 Alpha1 可运行或可验证；🔒 表示私有开发线记录，详见 [范围说明](scope.md)；🧭 内容未排期。
- 只描述当前公开仓库中已存在或明确标记为计划的能力；
- 不承诺未验证的运行时能力，不把设计提案写成现状；
- 不包含真实隐私内容、真实 Prompt、凭据、个人路径或内部链接；
- `docs/assets/rel02/` 图片为 Local Mock Mode / Demo Mode 合成数据实拍或未发行能力合成示意，不含真实账号、凭据或私人数据；目录名 `rel02` 为历史沿路径；
- `docs/assets/architecture/` 为架构图资产：公共版 `public-architecture.{zh,en}.png` / `.svg` 描述公开版可运行组件；其余 14 张为完整系统私有开发线的公开安全脱敏 PNG 派生资产（详见 [范围说明](scope.md) 与 [架构图集](architecture/README.md)），不分发原始内部 SVG/HTML；
- 文档与源码不一致时，以当前公开源码和离线测试为准。
