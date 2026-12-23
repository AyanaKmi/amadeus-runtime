# 项目速览

## 一句话定位

**Amadeus Runtime — Agent Hub** 是一个本地优先的 Node.js Agent 运行时，将模型调用、Prompt 装配、工具执行、预算与状态管理拆成可独立测试的模块。

`0.1.0-alpha.1` · 实验性 Alpha。可通过[本地示例](getting-started.md)运行共享核心，在 [Web Console](console-demo.md) 查看检索证据、执行记录与规则判定。

## 要解决的问题

长期运行的本地 Agent 通常同时面临：

- 模型配置组合复杂，缺少可验证的目录与约束；
- Prompt 分层、版本、作用域和来源难以审计；
- 工具必须显式注册、校验参数，并区分读/写副作用与重试边界；
- 模型调用需要统一的预算、超时、取消与失败归一化；
- 记忆与检索证据需要以“不可信参考数据”进入上下文，而不是成为指令；
- 运行事实、交付结果与外部规则需要可观察、可测试，而不是隐藏在流程内部；
- 诊断与日志不能意外携带 Prompt 正文、凭据或 Provider 原始响应。

调用方通过显式契约组合模块。每项规则可以单独测试，也可以放回共享执行流程验证。

## 核心设计

| 设计 | 说明 |
|---|---|
| 显式组合 | `createAgent` 的模型、工具、记忆、检索、身份与安全规则都由调用方显式传入，不读取环境变量、不自动发现工具 |
| 执行控制 | 模型提出回答或工具请求。运行时校验参数、执行策略，管理并发、去重、预算、取消与终态 |
| 有界输出 | 失败、诊断、日志与 Trace 只保留白名单字段，避免回显 Prompt、凭据或原始响应 |
| 本地优先 | 默认使用内存状态、合成数据与确定性 Mock Model；持久化与真实 Provider 都由调用方显式启用 |
| 可独立复用 | 工具治理、Chat SQLite、记忆、检索、Document RAG、交付事实、订阅与任务规则都可单独导入，不必启动 Console 或完整应用 |
| 明确区分能力 | 正式核心、公开适配器、确定性 Mock、实验子项目与未开放能力在源码、文档和界面中分别标注 |

## 代表性工程内容

1. **独立 Agent Runtime**（`src/agent-runtime/`）：多轮模型/工具循环、Prompt 最小装配、工具运行时、预算与取消、运行统计与调用事实。
2. **工具与扩展边界**：实例级 Tool Registry、ToolEnvironment、RegistryPort、工具调用服务与策略、SkillManager 与静态 manifest；动态 Plugin 宿主暂缓。
3. **Runtime 公共契约与低层组件**：Config / Path / Credential / Trace / Logger 端口；Model Gateway、Session / Run、Tool Runtime、Prompt Runtime 可独立组合与测试。
4. **持久化与证据**：Chat SQLite 仓储与显式启用工厂、Memory/Cognition 存储、正式检索核心、临时文档 RAG 与引用定位。
5. **规则纯模块**：交付结果/尝试/账本投影，订阅事件识别/去重/调度/可见性规则，任务事件/状态/来源/通知规则；独立示例可离线运行。
6. **本地运行与观察**：Local Channel、公开本地主机、四个纯本地工具、确定性 Mock Model、合成语料检索与本地回环 Console。
7. **工程验证案例**：有界未读扫描分页（`src/bot/chat/wake-scan.js`）与 Run/Invocation 身份隔离（`src/runtime/context-identity.js`），附可复现正确性测试、合成数据基准与技术文档。
8. **可选实验**：Python Lab、Retrieval/评估、Embedding Worker、MCP 协议实验与 Document Worker，独立依赖、默认不进入根安装与主运行链。

## 当前边界

当前公开版包含可运行的本地闭环、可独立复用的核心模块与展示界面，但**不包含**：

- 真实远程模型、真实消息平台、真实外部 MCP 的默认验收或生产部署脚本；
- 完整 Session SQLite 仓储/宿主、完整订阅引擎、TaskBridge 宿主与完整交付治理引擎；
- 动态 PluginLoader / extension-host、MCP SDK 连接宿主与动态发现；
- 真实个人数据、真实人设、私有 Prompt、密钥或生产数据库；
- 桌面安装包与第三方协议端。

详细入口见 [模块地图](module-map.md)、[Getting Started](getting-started.md) 与 [安全边界](security.md)。
