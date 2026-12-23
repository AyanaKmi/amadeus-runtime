# 源码来源说明

本仓库基于既有 Amadeus 工程源码整理形成：优先保留可公开的真实源码、算法、架构与测试，并做必要的接口抽取、公开边界适配与脱敏。项目早期基于原作者 Kondius（K0nd1us）的同名/同类项目 v0.4.0 演进而来，后续由 AyanaKmi 维护；具体沿革见根 [README](../README.md) 与 [LICENSE](../../LICENSE)。

| 来源标识 | 处理方式 |
| --- | --- |
| **same-source** | 共享源文件经正式导出与脱敏 |
| **transformed** | 按公开范围转换 |
| **public-only** | 独立维护的公开适配器、替代实现、文档与测试等 |

`public-only` 路径可能与私有开发版本不同，不能据此推断两套源码逐文件一致。

## 源码分级与当前实际情况

| 类别 | 含义 | 本仓库示例（以当前公开导出登记为准） |
|---|---|---|
| same-source 共享源 | 来自共享源并在导出时按公开规则脱敏，核心逻辑保持同源 | `src/bot/chat/request-assembler.js`、`wake-scan.js`、`scheduler.js`、`tool-invocation-guard.js`、`tool-execution.js`、`src/models/llm.js`、`src/identity/person-handle.js` 等 |
| transformed 转换 | 由共享源经公开边界转换/脱敏生成，需按公开语义使用 | `src/identity/owner-policy.js`、`src/storage/memory/{schema,repository}.js` 等 |
| public-only 公开侧维护 | 按公开端口/边界在公开侧维护的适配、替代实现、最小端口、文档与测试；仅表示公开侧维护，不保证与私有源逐字节一致 | `src/bot/chat/agent-runner.js`、`store.js`、`sessions.js`、`turn-runner.js`、`forward-snapshot.js`、`tools.js`、`src/models/providers.js`、`src/runtime/public-config.js`、`src/bot/chat/context-builder.js`、`src/storage/lineage/runtime.js`、`src/local-channel/**`、`src/showcase-runtime/**`、`src/runtime/model-adapters/legacy-gateway-adapter.js` |
| 公开低层独立实现 | 作为公开低层 API 与回归基线保留的独立实现，不计入上游核心源码 | `src/runtime/{gateway,session,tools,prompt}/` |

需要特别说明：`src/bot/chat/agent-runner.js` 与 `src/bot/chat/turn-runner.js` 当前属于公开侧维护路径，与私有开发树中的同名源文件可能不同（`store.js`、`sessions.js` 同理）；本文不提供逐文件哈希等价承诺。公开仓库只对可验证的公开文件与登记关系负责。

## 已公开核心

- **Agent Loop 与聊天主链**：多轮循环、轮数上限、工具调用/结果回填、取消、终态判断与 Trace；
- **会话与调度**：ChatStore、SessionRegistry（内存仓储适配）、wake-policy/wake-scan（含第 501 条消息分页）、scheduler、turn-runner/turn-outcome；
- **模型**：`llm.js` 请求/重试/fallback/工具解析/超时取消/预算/usage、provider 目录、structured-json 与价格元数据；
- **Prompt / Memory**：分层装配、动态上下文、历史过滤、后处理、revision CAS；MemoryStore/updater/受控召回与隔离 SQLite/JSON 存储；
- **工具治理**：工具注册/可用性/参数修复/守卫/批次并发/去重/超时取消/缓存失效/副作用与自动重试保护/只读管理投影；
- **可选实验与跨语言集成**：`labs/python`、`labs/retrieval`、`labs/embedding`、`labs/mcp`、`integrations/document-worker` 的源码与测试（不包含模型权重、本地虚拟环境或个人配置）。

## 未公开边界与保真限制

- 完整 `orchestrator.js`、HTTP `/api/pause` 等控制路由、完整 `message-ingress.js` 不在公开范围；自动整轮重试只验证纯逻辑/摘录函数；
- 完整 Prompt/Context 装配与真实 SQLite 会话仓储不在公开范围；公开最小 `context-builder` 只保证主链 `runAgent`/`turn-runner` 合同可离线运行，不保证与原 Prompt 产物等价；
- 真实远程模型、真实消息平台、真实外部 MCP、真实个人数据与人格正文不在公开范围；
- `src/runtime/{gateway,session,tools,prompt}` 属于独立公开实现，是公开低层 API 与回归基线，不计入上游核心源码；
- 行为一致性依据当前公开源码、聚焦测试与可复现实验输出判断；单元测试不等同于完整生产验收。本文不提供未经核验的哈希或“完全一致”承诺。

[返回文档索引](../README.md) · [安全边界](../security.md) · [项目级治理](../project-governance.md) · [维护者决策回顾](../maintainer-decisions.md) · [开发进度与公开范围](../private-progress.md)
