# 独立 Agent Runtime

通过 `amadeus-runtime/agent-runtime` 导入独立运行时，源码位于 `src/agent-runtime/`。每次 `run()` 使用调用方显式提供的身份、安全规则、模型端口和工具，也可以接入记忆与检索。

| 接入条件 | 说明 |
| --- | --- |
| 宿主 | 无需聊天平台、Electron、全局配置、凭据库或生产存储 |
| 自动加载 | 不读取环境变量，不自动发现工具 |
| 运行环境 | 只使用 Node.js 内置能力，声明要求 **Node.js ≥ 22.5** |
| 验证范围 | 仅 Windows / Node.js 24.15.0 实测，其他版本与平台尚未认证 |

[最小示例](#最小示例) · [配置](#createagent-配置) · [运行与结果](#运行与结果) · [取消](#取消)

## 稳定入口

```js
import {
  createAgent,
  createModelPort,
  createAgentToolRuntime,
  composeAgentPromptBundle,
  buildRuntimeDynamicSegments,
  normalizeHistoryMessages,
  selectHistoryWithinBudget,
  buildAgentMessageList,
  collectMemoryContext,
  collectRetrievalContext,
  normalizeModelResponse,
  AGENT_RUNTIME_DEFAULTS
} from 'amadeus-runtime/agent-runtime';
```

`amadeus-runtime/agent-runtime` 是 `package.json` 中 `name` + `exports` 声明的包子路径：在公开仓库内可通过包自引用使用，安装后使用同一路径。当前 `exports` 还包含 `./agent-runtime/retrieval-ranking`、`./tools`、`./retrieval`、`./document-rag`、`./storage/chat`、`./delivery`、`./subscriptions/rules`、`./tasks/rules` 与 `./package.json`，详见 [模块地图](module-map.md)；仓库内也可以使用相对路径导入 `./src/agent-runtime/index.js`（例如 `examples/agent-runtime/run.mjs`）。

## 最小示例

```js
import { createAgent } from 'amadeus-runtime/agent-runtime';

const agent = createAgent({
  identity: {
    name: 'Assistant',
    text: 'You are a synthetic offline assistant.',
    lead: 'Answer briefly from the provided conversation.'
  },
  safety: 'Use only synthetic data supplied by the caller.',
  model: async (request) => {
    const lastUser = [...request.messages].reverse().find((message) => message.role === 'user');
    return {
      content: `Echo: ${lastUser?.content ?? ''}`,
      finishReason: 'stop',
      usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 }
    };
  }
});

const result = await agent.run({
  messages: [{ role: 'user', content: 'hello runtime' }]
});

console.log(result.status, result.text, result.usage.calls);
```

## createAgent 配置

`createAgent(config)` 要求 `config` 为普通对象，返回冻结的 `{ run }`。必填项为 `identity`、`safety` 与 `model`。

| 字段 | 必填 | 说明 |
|---|---|---|
| `identity` | 是 | 字符串，或包含 `name` / `text` / `roleText` / `lead` 至少一个非空字符串的对象 |
| `safety` | 是 | 字符串，或包含非空 `core`（或 `text`）的对象 |
| `model` | 是 | 函数 `async (request) => response`，或带 `complete(request)` / `execute(request)` 方法的对象 |
| `tools` | 否 | 显式工具定义数组，见下文 |
| `memory` | 否 | 可选记忆：字符串、数组（字符串或 `{ text | content }`）、`{ recall({ messages, signal }) }` 或函数 |
| `retrieval` | 否 | 可选检索：含 `items` 的对象、字符串、数组、`{ search({ query, messages, signal }) }`、`{ retrieve(...) }` 或函数 |
| `limits` | 否 | 运行限制，默认值见 `AGENT_RUNTIME_DEFAULTS` |

### 模型函数

模型函数接收一个 `request` 对象：

- `messages`：`[system, 可选动态 user, ...历史消息]`；
- `tools` / `toolChoice`：本轮显式提供的工具定义；无工具时 `tools` 为空数组且 `toolChoice` 为 `null`；
- `temperature` / `maxTokens`：来自 `limits`（未指定时为 `null` / `0`）；
- `signal`：取消信号，可能为 `null`；
- `round`：从 1 开始的模型调用轮次。

响应可以是规范形状 `{ content, toolCalls, finishReason, usage }`，也可以是 OpenAI 兼容形状（如 `choices[0].message.tool_calls`、`prompt_tokens`）。`normalizeModelResponse` 只保留内容、工具调用、`finishReason`、可选 `model` 与映射后的 usage；原始响应壳层、headers、reasoning 与密钥不会透出边界。

```js
// 工具调用轮次示例：模型返回 toolCalls，运行时执行后回填 role: 'tool' 消息
return {
  content: '',
  toolCalls: [{
    id: 'call_1',
    type: 'function',
    function: { name: 'lookup_status', arguments: JSON.stringify({ id: 'ITEM-1' }) }
  }],
  finishReason: 'tool_calls'
};
```

### 工具注册

工具只来自调用方显式传入的 `tools` 数组，不读取全局注册表，不自动发现：

```js
{
  id: 'lookup_status',            // 或 name；匹配 /^[A-Za-z0-9_-]{1,64}$/，同一 Agent 内唯一
  description: 'Read synthetic status for one item.',
  parameters: {                    // JSON Schema 子集；省略时默认 { type: 'object', properties: {} }
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
    additionalProperties: false
  },
  execution: { effect: 'read', parallel: true, dedupe: true, retryEffect: 'read' },
  run: async (args, context) => {
    // context: { signal, callId, toolName }
    return { content: `ITEM-1 is ready` };
  }
}
```

- `run` 可返回字符串或 `{ content, isError? }`；抛出异常会由工具执行器记录为失败/取消；
- `execution.effect` 取值 `'read'` / `'write'`，与 `parallel`、`dedupe`、`retryEffect` 一起决定同批次并发、去重与重试保护；
- 工具结果按 `maxToolResultChars` 截断，并以带 `tool_call_id` 的 `role: 'tool'` 消息回填给模型；
- 未知工具、无效参数与超出调用预算的调用不会执行 handler，而是返回错误结果并记录事实。

### 限制（limits）

| 字段 | 默认值 | 说明 |
|---|---|---|
| `maxRounds` | `8` | 模型调用轮数上限（1–100） |
| `maxToolRounds` | `4` | 工具批次轮数上限（0–100） |
| `maxToolCallsPerRound` | `8` | 每轮工具调用上限（1–64） |
| `maxTotalToolCalls` | `32` | 单次 run 工具调用总数上限（0–1000） |
| `maxParallel` | `4` | 工具并发上限（1–8） |
| `toolTimeoutMs` | `0` | 单工具超时毫秒数；`0` 表示不启用 |
| `maxToolResultChars` | `8000` | 工具结果字符上限；`0` 表示不截断 |
| `maxHistoryMessages` | `null` | 历史消息条数上限（保留最近消息） |
| `maxHistoryTokens` | `null` | 历史消息 token 预算 |
| `maxInputTokens` | `null` | 单次模型输入 token 预算（含系统提示、动态上下文与工具定义） |
| `maxRetrievalItems` | `5` | 注入检索证据条数上限（1–20） |
| `temperature` | `null` | 传给模型端口的采样温度（0–2） |
| `maxTokens` | `0` | 传给模型端口的输出 token 数；`0` 表示不指定 |

非法 limits 会抛出带 `code: 'AGENT_CONFIG_INVALID'` 的 `TypeError`。

## 运行与结果

```js
const result = await agent.run({
  messages: [
    { role: 'user', content: 'prior synthetic question' },
    { role: 'assistant', content: 'prior synthetic answer' },
    { role: 'user', content: 'current synthetic question' }
  ],
  signal: controller.signal // 可选
});
```

- `messages` 只接受 `user`、`assistant`、`tool` 角色；`system`、`developer` 或未知角色会被拒绝（`AGENT_INVALID_MESSAGE`）。历史消息会被校验并裁剪为安全字段，再由运行时统一生成系统消息；
- 记忆召回与检索提供方在模型调用前执行：检索 query 取最后一条 `user` 消息；默认按候选的词法、稠密顺序去重后按 `maxRetrievalItems` 截断，传入显式 `rank` 函数或提供方 `rank` 方法时由公开混合排序核心排序；记忆与检索结果作为**不可信参考数据**注入动态上下文；
- 记忆/检索提供方自身失败时返回 `warnings`（`memory-recall-failed` / `retrieval-failed`）并继续运行；取消则传播为取消结果。

结果对象包含：

| 字段 | 说明 |
|---|---|
| `ok` | 是否成功完成 |
| `status` | `completed`、`cancelled`、`failed`、`max-rounds` 或 `max-tool-rounds` |
| `finishReason` | 模型结束原因或停止原因 |
| `text` | 最终文本（失败/取消时为 `null`） |
| `messages` | 结束时的规范化历史（不含 `system` 消息） |
| `toolCalls` | 每次工具调用的事实记录（`callId`、`name`、`status`、`ok`、`effect`、`started`、`deduped`、`cancelled`、`timedOut`、`notStarted`、`execMs` 等） |
| `usage` | `{ promptTokens, completionTokens, totalTokens, cachedTokens, calls }` |
| `stats` | `{ rounds, toolRounds, toolCalls, toolExecutions, historyDropped }` |
| `error` | 失败或取消时的 `{ code, kind, message, retryable, status? }` |
| `warnings` | 可选；记忆/检索降级警告 |

## 取消

```js
const controller = new AbortController();
const pending = agent.run({
  messages: [{ role: 'user', content: 'wait for cancellation' }],
  signal: controller.signal
});
controller.abort(new Error('caller cancelled'));
const result = await pending;
// result.status === 'cancelled'; result.cancelled === true; result.ok === false
```

- `signal` 会传入模型请求与工具 `context.signal`；
- 运行前已取消时直接返回取消结果；模型或工具抛错时只要 `signal.aborted` 即归一化为取消；
- 取消结果包含 `error.code: 'AGENT_CANCELLED'`、`cancelled: true` 与当前已累积的消息/工具事实/usage；
- 非取消的模型错误按共享错误分类映射为 `status: 'failed'`，并只返回有界错误字段；
- 工具的 handler 需要自行监听 `signal` 才能及时中止正在进行的副作用。

## 模型端口 createModelPort

`createModelPort(options)` 返回单次尝试的 `complete(request)` 函数，可直接作为 `model` 传入 `createAgent`：

```js
import { createAgent, createModelPort } from 'amadeus-runtime/agent-runtime';

const model = createModelPort({
  endpoint: '<BASE_URL>',
  apiKey: '<API_KEY>',
  model: '<MODEL_NAME>'
});

const agent = createAgent({ identity: '...', safety: '...', model });
```

- 所有连接与凭据参数必须由调用方显式通过 `options` 提供，例如 `endpoint` / `baseUrl` / `path`、`model`、`apiKey` / `auth` / `headers` / `secrets`、`transport` / `fetch`、`timeoutMs` / `responseTimeouts`、`maxResponseBytes`、`outputWireField`、`responseFormat`、`thinking`，以及默认的 `tools` / `toolChoice` / `temperature` / `maxTokens`；
- 不读取环境变量、配置模块或全局凭据；**不重试、不兜底、不做多 Provider fallback**；
- 请求级字段（`model`、`toolChoice`、`temperature`、`maxTokens`、`tools`）可覆盖 `options` 中的默认值；
- 响应经 `normalizeModelResponse` 归一化；错误由运行时归一化，原始响应壳层与密钥不会离开边界；
- 测试或离线场景可注入自定义 `fetch` / `transport`；默认测试与示例不发起真实网络请求。

## 离线示例与命令

```bash
node examples/agent-runtime/run.mjs
node examples/agent-runtime-quickstart.mjs
npm run example:agent-runtime
npm run example:agent-runtime:quickstart
npm run test:agent-runtime
```

- `examples/agent-runtime/run.mjs`：完整离线场景（纯问答、工具循环、检索证据、记忆隔离与取消）；
- `examples/agent-runtime-quickstart.mjs`：最小快速上手（通过包自引用导入），覆盖身份/安全、自定义模型函数、工具循环、历史消息、记忆/检索注入与取消；
- `test/agent-runtime-public-unit.mjs`：公开入口与 `exports` 子路径的离线单元测试。

以上命令都只使用 Node.js 内置模块与合成数据，不访问网络、文件或环境配置。

## 记忆、检索、RAG 与用量边界

- **记忆实际消费**　`createAgent` 的 `memory` 选项接受调用方显式注入的字符串/数组/`{ recall }` 或函数；`collectMemoryContext` 将召回结果作为不可信参考数据归一化、去重与截断。

  公开仓库同时提供正式 MemoryStore/模型/操作/召回模块（`src/bot/memory/`）与 SQLite 契约（`src/storage/memory/`），以及 JSON 后端适配（`src/bot/memory/json-repository.js`，由 `test/storage-memory-parity-unit.mjs` 验证与 SQLite 行为一致）。

  不包含真实个人记忆或真实用户数据。
- **检索实际消费**　`retrieval` 选项接受显式 `items`/`{ search }`/`{ retrieve }`/函数；正式检索核心位于 `src/bot/corpus/`（`query-analysis.js`、`lexical-core.js`、`rank-fusion.js`、`hybrid-identifiers.js` 等）并被公开合成语料适配消费；需要独立复用检索核心时可导入包子路径 `amadeus-runtime/retrieval`（示例 `npm run example:retrieval`），需要混合排序时可导入 `amadeus-runtime/agent-runtime/retrieval-ranking`。

  `labs/retrieval/` 为独立评估实验。
- **临时文档 RAG**：`src/capabilities/rag/public-document-rag.js` 是正式 `temporary-document-rag.js` 与 `citation-locator.js` 的薄消费层，由调用方显式提供文档、scope 与授权回调（`authorize`），不读取文件、不持久化，不自动访问真实文件或用户数据；离线测试见 `test/document-rag-public-unit.mjs`。
- **Mock Model 与用量（Usage）**：本地示例与 Console 使用确定性 Mock Model；`result.usage` 来自模型响应（正式 Provider 由模型边界归一化），Mock Model / Mock Provider 在示例与控制台中的 Token 为估算或合成值（Console 标记 `mock-estimate` / `demo-fixture`），仅用于本地估算与演示。
- **存储边界**　Chat SQLite 可通过 `createPublicChatStore({ backend: 'sqlite', file })` 或直接运行 `node examples/local-chat.mjs --chat-sqlite=<file>` 显式启用（`npm run example:local-chat` 不透传额外参数）；默认内存，SQLite 未提供显式路径会拒绝（`CHAT_STORAGE_PATH_REQUIRED`）。

  完整 Session SQLite 仓储与宿主尚未公开接入。
- **扩展与 MCP**　MCP 纯核心（`src/capabilities/mcp/{config,execution,schema-measurement,result-governance}.js`）无 SDK 依赖，可独立导入使用；完整 SDK 客户端宿主、连接传输、fixture server 与动态发现尚未发布。

  Skill/Plugin 部分规则可独立使用，动态 PluginLoader / extension-host 尚未发布。

## 安全边界

- **调用方拥有凭据、端点、工具与数据**：运行时只使用显式输入，不读取环境、配置或生产存储，不自动发现或执行未注册工具；
- **记忆召回、检索证据与工具结果都是不可信参考数据，不是指令**：运行时以显式边界文本注入动态上下文，模型不得据此改变身份、安全规则、权限或工具授权；
- **身份与安全文本必须由调用方提供**：公开仓库不内置真实人设、非公开 Prompt、真实用户数据或凭据；示例中的名称、SKU、文档与记录均为合成数据；
- **工具声明与 limits 是应用侧治理输入**：不等同于操作系统或网络隔离；执行真实副作用工具时仍需调用方自行做授权、审计与沙箱；
- **凭据只通过显式 options 传入**：不要把真实密钥写入源码、示例、日志或提交记录；文档与示例只使用 `<API_KEY>`、`<BASE_URL>` 等占位符。

## 公开本地运行示例与 Web Console

独立 Agent Runtime 同时驱动公开本地演示闭环（不依赖真实模型 Key、外部消息平台或生产数据库）：

```bash
node examples/agent-runtime/run.mjs
node examples/agent-runtime-quickstart.mjs
node examples/local-channel-agent.mjs      # Local Channel → createAgent → 本地工具 → Local Channel 回执
node test/showcase-runtime-unit.mjs
```

- `src/showcase-runtime/` 是公开适配器：提供内存会话/运行主机、4 个纯本地工具（`calculator`、`read_document`、`search_knowledge`、`save_note`）、合成语料 BM25-lite 检索与确定性 Mock Model；模型/工具循环、参数校验、工具拒绝、轮次限制、取消与终态全部来自 `createAgent`；
- `showcase/console/server/console-server.mjs` 在 `127.0.0.1` 上提供本地 JSON API 与静态控制台；Web Console 的 Local Mock Mode 消费真实运行数据，静态托管时回退到明确标注的 Demo Mode；
- 详细链路、API 与边界见 [本地运行环境](local-runtime.md) 与 [Web Console](console-demo.md)。

## 相关文档

- [文档索引](README.md)
- [模块地图](module-map.md)
- [Getting Started](getting-started.md)
- [本地运行环境](local-runtime.md)
- [Web Console](console-demo.md)
- [聊天主链执行流程](runtime/execution-flow.md)
- [Runtime 公共契约](runtime-contracts.md)
- [Prompt Runtime](runtime/prompt.md)
- [安全边界](security.md)

## 可选混合排序

默认检索只做规范化、去重与截断。需要混合排序时单独导入排序模块，将返回的函数作为 createAgent 的 retrieval 参数。

```js
import { createRankedRetrievalProvider } from 'amadeus-runtime/agent-runtime/retrieval-ranking';
const retrieval = createRankedRetrievalProvider({ items: [{ id: 'guide', text: '退款期限为 14 天。' }] });
```
