# Model Gateway（MVP）

入口：`src/runtime/gateway/index.js`。

Model Gateway 基于 Runtime Context 管理模型调用。调用前显式注册 Provider、解析凭据，调用时限制重试次数与输出预算，并关联 Run 和 Invocation。Trace 与日志记录调用过程。

模块提供以下两个 Provider 实现。

| Provider | kind | 用途 |
|---|---|---|
| `createMockProvider(options)` | `mock` | 本地测试/无远程模型场景；真实消费 `ModelRequest`，响应带 `mock:true` |
| `createOpenAICompatibleProvider(options)` | `openai-compatible` | 最小 Chat Completions HTTP 客户端；只支持 `stream:false` |

不包含：自动 Agent Loop、Tool 执行、流式响应、真实远程模型验收、完整 Task Bridge、生产配置。

## 1. 公共入口

```js
import {
  createProviderRegistry,
  createMockProvider,
  createOpenAICompatibleProvider,
  createModelGateway,
  ModelError
} from './src/runtime/gateway/index.js';
```

- `createProviderRegistry({ providers? }) -> registry`
  - `register(id, provider, { replace? })`：重复且未 `replace` 抛 `PROVIDER_EXISTS`；
  - `get(id)`：不存在抛 `PROVIDER_NOT_FOUND`；
  - `has(id)` / `list()`（返回已注册 Provider 的数组副本）/ `remove(id)` / `clear()` / `close()`。
  - 移除、替换、清空、关闭时调用 Provider 可选 `close()` 或 `dispose()` 钩子；关闭后拒绝新注册。
- `createMockProvider(options) -> provider`
- `createOpenAICompatibleProvider(options) -> provider`
- `createModelGateway({ runtime, registry?, providers?, defaultProvider?, retry?, budget? }) -> gateway`
  - `gateway.complete(request, options?) -> Promise<ModelResponse>`
  - `gateway.registerProvider(id, provider, opts?)`
  - `gateway.close()`；关闭后拒绝新调用。
  - `providers` 可为 Provider 数组或 `{ id: provider }` 映射；`defaultProvider` 省略时取 `runtime.config.get('provider')`，再退回 `'mock'`。

Provider 契约：

```js
{
  id: 'provider-id',
  kind: 'mock' | 'openai-compatible',
  capabilities: { tools: true|false, streaming: false },
  complete(request, { signal?, credential? } = {}) -> Promise<ModelResponse>
}
```

## 2. ModelRequest / ModelResponse

请求（`request`）：

```js
{
  providerId?, model, messages, tools?, toolChoice?, maxOutputTokens?,
  temperature?, signal?, metadata?, baseUrl?
}
```

- `messages`：`role: system|user|assistant|tool`，字段 `content`，可选 `name`；assistant 用 camelCase `toolCalls:[{ id, name, arguments }]`；tool 用 `toolCallId`。
- `tools`：接受 `{ name, description?, parameters }` 或 OpenAI 风格 `{ type:'function', function:{...} }`；Gateway 只保留名称/描述/参数 Schema，不转发调用方的 `handler` 等字段。
- `toolChoice`：`'auto' | 'none' | 'required' | { name }`（也接受 OpenAI 风格对象）；强制工具时必须在 `tools` 中存在。
- `maxOutputTokens` 为 1..1000000 的正整数；`temperature` 为 0..2；`baseUrl` 仅用于 OpenAI-compatible Provider。
- `metadata` 为不透明对象：不序列化进 HTTP 请求，不写入 Trace/日志；Mock 只读取其约定指令。

响应（`ModelResponse`）：

```js
{
  id, providerId, model, content,
  toolCalls: [{ id, name, arguments }],
  usage: {
    inputTokens: number|null,
    outputTokens: number|null,
    totalTokens: number|null,
    source: 'provider' | 'missing'
  },
  stopReason,
  mock?: true
}
```

- 缺失 usage 的字段保持 `null`（`source:'missing'`），不编造；OpenAI-compatible 只读取标准 `prompt_tokens`/`completion_tokens`/`total_tokens`，忽略供应商扩展字段。
- 响应中的 `tool_calls[].function.arguments` 必须是 JSON 对象；非法 JSON 或非对象 → `MALFORMED_RESPONSE`。
- Mock 响应始终带 `mock:true`；其他 Provider 不带该字段。

## 3. 错误分类

`ModelError` 复用现有 `ModelExecutionError` 基类，并携带：

`{ code, retryable, providerId?, status?, requestId?, category, phase, field?, providerCode?, retryAfterMs? }`。

错误消息与 JSON 不包含凭据、Prompt、原始请求体、原始 Provider 响应体或工具参数。

| code | retryable | 典型来源 |
|---|---|---|
| `CONFIG_ERROR` | false | Gateway/Provider 配置非法、注册表已关闭、缺少 baseUrl、凭据绑定冲突、purpose 未登记 |
| `CREDENTIAL_MISSING` | false | 无 runtime 凭据且 Provider 无注入凭据 port |
| `UNAUTHORIZED` | false | HTTP 401/403 |
| `INVALID_REQUEST` | false | 请求校验失败、Provider 不支持 tools、4xx（408/404 除外） |
| `RATE_LIMITED` | true | HTTP 429 |
| `PROVIDER_ERROR` | true | HTTP 5xx、Provider 通用失败；3xx 映射为不可重试 |
| `NETWORK_ERROR` | true | 传输失败（连接拒绝、断连等） |
| `TIMEOUT` | false | 网关/Provider 超时；408 |
| `CANCELLED` | false | 主动取消、Runtime/Run/Invocation 中止 |
| `MALFORMED_RESPONSE` | false | 非法 JSON、非法 tool call 参数、非法响应结构 |
| `BUDGET_EXHAUSTED` | false | 输出 token/响应字节超过预算、预算硬顶不足 |
| `PROVIDER_NOT_FOUND` | false | Registry 中无对应 Provider |
| `PROVIDER_EXISTS` | false | 重复注册且未 `replace` |

HTTP 状态映射：400/405/409/410/413/415/422 等 4xx → `INVALID_REQUEST`；401/403 → `UNAUTHORIZED`；404 → `CONFIG_ERROR`；408 → `TIMEOUT`；429 → `RATE_LIMITED`；5xx → `PROVIDER_ERROR`。

## 4. 重试与预算

- 仅 `NETWORK_ERROR` / `RATE_LIMITED` / `PROVIDER_ERROR` 且 `retryable:true` 会重试；等待采用指数退避，可参考 `retryAfterMs`（上限 60s）。
- 默认最多重试 2 次（总尝试 3 次）；`retry.maxRetries` 可配置，硬上限 5（超出会被截断到 5，总尝试 6 次）。
- `TIMEOUT`、`CANCELLED`、`INVALID_REQUEST`、`MALFORMED_RESPONSE`、`UNAUTHORIZED`、`BUDGET_EXHAUSTED` 不重试；取消/超时同样不重试。
- Gateway 本身**不执行工具**：重试只重新调用 Provider 生成，不会重复执行工具或改写消息中的既有 Tool Result。
- 预算复用 `src/runtime/model-execution/budget-resolver.js#resolveBudget` 与既有输出用途配置：
  - `budget: { purposeId?, maxOutputTokens?, maxResponseBytes? }`；
  - 请求 `maxOutputTokens` 超过 `budget.maxOutputTokens` 硬顶 → 调用前 `BUDGET_EXHAUSTED`；
  - 返回的 `usage.outputTokens` 超过生效 token 限额，或归一化响应超过响应字节上限 → 调用后 `BUDGET_EXHAUSTED`；
  - `budget/response-cap` 映射为 `BUDGET_EXHAUSTED`，未登记的 `purposeId` 映射为 `CONFIG_ERROR`。
- 缺省预算上限沿用既有 4 bytes/token 与 256 KiB 响应硬顶（默认 token 限额 65536）。

## 5. 凭据、端点与 HTTP 行为

- Gateway 通过 `runtime.credentials.resolve({ providerId, model, mode?, baseUrl? })` 解析凭据；Mock 使用 `mode:'mock'`。
- runtime 没有凭据（`CREDENTIAL_MISSING`）时，Gateway 会把空凭据交给 Provider；Provider 若构造时显式注入了 `credentialPort`（或 `credentials`）则自行解析，否则返回 `CREDENTIAL_MISSING`。Provider 从不读取 `process.env`。
- 凭据只存在于闭包/非枚举属性；不进入 URL、请求体、错误、Trace 或日志。若 Provider 响应把凭据回显到 `id`/`model`/`x-request-id`，会被丢弃或回退。
- OpenAI-compatible 端点只接受 `request.baseUrl` 或构造时 `baseUrl`；二者都提供且不一致时拒绝（防止把绑定凭据发往其他端点）。端点策略复用 `provider-test-binding`：仅 HTTPS 或 loopback（`localhost`/`127.0.0.1`/`[::1]`），禁止用户名密码、query、fragment。
- 请求固定 `POST <baseUrl>/chat/completions`，`stream:false`；若 baseUrl 已以 `/chat/completions` 结尾则直接使用；重定向不跟随。
- 常用字段：`model`、`messages`、`tools`、`tool_choice`、`max_tokens`、`temperature`、`tool_calls`、`tool_call_id`。供应商扩展字段不发送、不解析。
- 超时：Gateway 的 `options.timeoutMs` 覆盖整次 `complete`（含重试）；Provider 构造时 `timeoutMs` 覆盖单次 HTTP 调用（默认 60s，`0` 关闭）。二者都通过 `AbortSignal` 取消传输。
- 响应大小：Provider 在读取阶段按 `maxResponseBytes`（默认 256 KiB）截断/拒绝；Gateway 对归一化响应再做近似字节检查。

## 6. Trace / 日志 / 生命周期

- `options.run` / `options.invocation`：可用 `run.modelCall(meta)` 记录 LLM span；若只给 `run`，Gateway 会创建并释放一个临时 Invocation；提供 `invocation` 时不释放调用方的 Invocation。只给 `invocation` 时通过 `runContextOf(invocation.context)` 解析 Run 根。
- LLM span 写入：`provider`、`model`、`invocationId`、`runId`（run 记录层）、`durationMs`（span 时长）、`ok`、`errorCode`、`cancelReason`（取消/超时时）、以及归一化 usage 映射出的 `prompt_tokens`/`completion_tokens`。不写 Prompt、请求体、响应正文、工具参数或凭据。
- 无 Run 时仍可调用，但**不会隐式创建 Trace 根**。
- 同时向 `runtime.logger.info('gateway', ...)` 写一行有界元数据（provider/model/runId/invocationId/durationMs/ok/errorCode/attempts/usage/source），便于没有 Trace 的调用审计；同样不包含正文与凭据。
- 无 Run 时 Trace 为空；两个并行 Run 的调用、取消、Trace 与日志互不影响；Invocation 取消不升级为 Run 取消。

## 7. Mock Provider

`createMockProvider({ id?, delayMs?, scenario?, transientFailures?, transientCode?, usage?, onCall?, toolCallName?, toolCallArguments?, capabilities? })`。

默认 `scenario:'auto'` 的行为真实依赖请求：

1. 从最近一条带 `toolCalls` 的 assistant 消息起，按 `toolCallId` 收集其后匹配的 tool 结果（即使末尾还追加了 user 消息，例如 Prompt Runtime 可见 L5 动态上下文；若结果之后已有 assistant 回复则视为已消费，不重放）：由实际 tool 结果内容（成功/失败、文本摘要、工具名）生成最终回答，不再发起工具调用。`toolChoice:'none'` 时若存在待消费的工具结果，同样返回最终回答；
2. 否则若 `tools` 非空且 `toolChoice !== 'none'`：
   - 解析 user 内容中的 `[[tool:name {json}]]` 指令（只匹配已声明工具）；
   - 或按 `toolChoice` 强制工具；
   - 或调用 user 文本中提到的已声明工具（可多个）；
   - 否则调用第一个已声明工具；
   - 参数按工具 `parameters` JSON Schema 推导（必填字段、enum、string/number/boolean/array/object 与键名启发式）。
3. 否则返回引用最后一条 user 内容的文本。

可用 `metadata.mock` 覆盖单次调用：`{ scenario, delayMs, toolName, toolNames, toolArguments }`。场景值：

`auto`、`text`、`tool-call`、`multi-tool`、`timeout`、`cancel`、`transient`、`provider-error`、`rate-limit`、`network-error`、`malformed`、`invalid-arguments`、`invalid-request`、`empty`、`over-budget`。

- `transientFailures` 指定前 N 次调用失败（`transientCode` 可为 `PROVIDER_ERROR`/`RATE_LIMITED`/`NETWORK_ERROR`）；`scenario:'transient'` 在未配置次数时失败一次。
- `timeout` 场景在未被取消时等待 `delayMs`（缺省 5s）后返回 `TIMEOUT`；配合 Gateway `timeoutMs` 可用于测试超时。
- `malformed`/`invalid-arguments` 返回 `MALFORMED_RESPONSE`；`empty` 返回空内容；`over-budget` 返回超出默认预算的 usage（由 Gateway 判定 `BUDGET_EXHAUSTED`）。
- Mock 不执行工具，`onCall(request,{call})` 仅用于测试计数/观察；不接收真实凭据。

## 8. OpenAI-compatible Provider 构造

```js
const provider = createOpenAICompatibleProvider({
  id: 'openai-compatible',        // 默认 'openai-compatible'
  baseUrl: 'http://127.0.0.1:PORT/v1',
  credentialPort: createCredentialPort({ apiKey: syntheticValue, env: {} }),
  timeoutMs: 60000,
  maxResponseBytes: 262144
});
```

- `credentialPort`（别名 `credentials`）需提供 `resolve({ providerId, baseUrl, model })`；测试/运行时应注入合成或 Runtime 创建的 port。
- 仅接受本地 HTTP Stub 或 HTTPS 端点；禁止隐式读取开发者环境变量。
- 不支持流式、推理扩展字段、多模态 content 数组；遇到非字符串 content 会返回 `MALFORMED_RESPONSE`。

## 9. 测试

```bash
node test/gateway-unit.mjs
```

测试零外部依赖，仅使用 `os.tmpdir()` 临时目录、合成凭据与本地 `127.0.0.1` 临时端口 HTTP Stub；覆盖注册表生命周期、Mock 文本/单多工具/工具结果回填/异常场景、OpenAI-compatible 请求序列化、正常响应、401/429/5xx/400、非法 JSON/工具参数、超时、取消、重试上限、预算、Usage 归一化、Trace/日志关联、凭据不泄漏与并行 Run 隔离。

真实远程模型验收：`NOT_RUN`。
