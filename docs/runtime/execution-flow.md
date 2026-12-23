# 聊天主链执行流程

下图按实际调用顺序展示聊天流程。所有节点均使用合成数据离线验证，可通过 `examples/local-chat.mjs` 复现。

```mermaid
flowchart TD
    A[LocalChannel ingress<br/>合成用户/消息] --> B[ChatStore<br/>appendIncoming / 未读]
    B --> C[wake-policy + wake-scan<br/>分页游标]
    C --> D[SessionRegistry<br/>创建/恢复会话]
    D --> E[turn-runner / turn-outcome<br/>终态与活跃期]
    E --> F[agent-runner.js<br/>聊天主链 Agent Loop]
    F --> G[request-assembler / Prompt<br/>消息与工具定义]
    G --> H[Model Gateway Mock Provider<br/>legacy adapter]
    H -->|Tool Call| I[工具守卫 / 批次执行器<br/>策略·缓存·并发·副作用]
    I --> J[受控工具 execute<br/>echo / send_message / finish]
    J --> K[Tool Result 回填<br/>tool_call_id]
    K --> F
    H -->|最终文本| L[最终文本回传 / send_message]
    L --> M[LocalChannel sender<br/>本地回执]
    F --> N[Trace / Session 终态]
    M --> N
```

## 关键语义

- `agent-runner.js` 保持主链循环控制：`maxRounds`、工具调用轮、工具结果回填、取消检查、显式 `finish`/隐式无工具、最终文本回传与副作用保护；
- `wake-scan` 使用稳定本地 ID 游标，第 501 条消息后仍可跨页定位触发；未读消费与归档边界由 ChatStore 读/写方法决定；
- 工具调用经过 Guard（当前轮目录、optional 加载、可用性、参数修复、取消/隐私检查）与批次执行器（并发/去重/超时/缓存失效/副作用）；
- Local Channel 仅提供合成身份、本地文本输入与显式 `local: true` 回执，不实现外部消息协议或远程通信协议；
- 模型通过 `createLegacyGatewayAdapter` 使用确定性 Mock Provider；真实远程模型未在默认验证中调用；
- Trace 通过 `configureTraceConfig` 显式配置；未启用时不产生 Trace。

## 已知缺失节点

- 完整 `orchestrator.js` 控制面与 HTTP 路由（如 `/api/pause`、会话命令）；
- 完整 `context-builder` / Prompt 装配器与真实 SQLite 会话仓储；
- 真实渠道输入状态机、真实远程模型与凭据解析；
- 这些节点在文档与示例中明确标注为未实现或受限，不用新拼装的循环或伪实现替代。
