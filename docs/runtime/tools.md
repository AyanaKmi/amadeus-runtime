# Tool Runtime 与执行治理

入口为 `src/runtime/tools/index.js`。工具运行时使用 Node.js 内置模块独立实现，无需真实平台、生产数据或系统命令。

## 目标与边界

本模块解决四个问题：

1. **注册与暴露分离**：注册、展示与可执行分别判定。
2. **参数与权限校验**：JSON Schema 子集校验 + 可注入 Policy Port + 显式审批。
3. **受控执行**：每次调用经 `run.invoke()` 创建独立 Invocation，统一处理重试、超时、取消、结果归一化与 Trace。
4. **可验证的最小治理能力**：按 Run/Session 隔离的缓存与去重、并发上限、全局读写锁（非并行工具独占执行）。

本模块**不**实现自动 Agent Loop、正式 Task Bridge、远端工具发现、持久化/分布式缓存、跨进程去重、或真实平台工具。

## 文件

| 文件 | 职责 |
|---|---|
| `registry.js` | ToolDefinition 校验、注册/查询/移除、模型可见投影、信任边界 |
| `schema.js` | JSON Schema 子集校验、参数解析、字节/深度/节点上限 |
| `policy.js` | 默认策略、规则/允许/拒绝/审批配置、副作用矩阵、审批 Port |
| `executor.js` | 执行主流程、重试、超时、取消、Invocation、缓存/去重/并发、Trace |
| `cache.js` | 有界 LRU 内存缓存（TTL、scope 失效） |
| `examples.js` | 5 个合成示例工具（无外部副作用） |
| `errors.js` | ToolError 与错误码 |
| `util.js` | 小型无依赖工具函数 |

## Registry

```js
createToolRegistry({ definitions? } = {}) -> registry
registry.register(definition, { trusted?, replace? } = {}) -> frozen ToolDefinition
registry.get(name) / has(name) / list() / remove(name) / clear()
registry.revisionOf(name) / registry.revision
registry.projectModelDefinitions({ allow? } = {}) -> ModelToolDefinition[]
```

- 名称必须匹配 `[a-zA-Z0-9_-]{1,64}`；`handler` 必须是函数；`description` 缺省为空字符串。
- `sideEffect` 缺省 `UNKNOWN`，只接受枚举：`PURE | READ_ONLY | IDEMPOTENT_WRITE | NON_IDEMPOTENT_WRITE | EXTERNAL_SIDE_EFFECT | UNKNOWN`。
- **默认不可信**：`register(def)` 得到 `trusted:false`；只有 `register(def, { trusted:true })` 才可信。定义对象自带的 `trusted` 字段被忽略。
- 构造函数 `definitions` 中的裸定义同样不可信；可信初始项必须写成 `{ definition, trusted:true, replace? }`。
- 重复注册默认抛出 `TOOL_ALREADY_EXISTS`；`{ replace:true }` 显式替换并推进 revision。
- 调用方在注册后修改原对象不会改变已存定义：内部存储冻结并深拷贝 Schema/metadata；`handler` 只能按原函数引用保留。
- `projectModelDefinitions` 只输出**可信**定义的 `{name, description, parameters}`，不包含 handler、trusted、sideEffect、policy。`allow` 省略表示全部可信定义；`allow: []` 表示不暴露任何工具。
- 执行授权由 Executor + Policy 决定；Registry 登记/投影本身不授权。

## 参数 Schema 子集

支持关键字：`type`（字符串或数组）、`required`、`properties`、`enum`、`minimum`、`maximum`、`minLength`、`maxLength`、`items`、`minItems`、`maxItems`、`additionalProperties`（布尔）。注解字段：`description`、`title`、`default`、`examples`。未知关键字在注册/规范化时直接拒绝（`TOOL_UNSUPPORTED_SCHEMA`），不会静默忽略。

- 类型：`object | array | string | number | integer | boolean | null`。
- 对象 Schema **默认严格**：未在 `properties` 中声明的字段会被拒绝，除非显式 `additionalProperties:true`。
- 参数根必须是 JSON 对象；`undefined` 按 `{}` 处理。
- 参数可以是 JSON 字符串或普通对象；非法 JSON 返回 `TOOL_INVALID_JSON`。
- 默认上限：`maxBytes=65536`、`maxDepth=8`、`maxNodes=1000`（对象根计 1 个节点）。超出分别返回 `TOOL_ARGUMENTS_TOO_LARGE` / `TOOL_ARGUMENTS_TOO_COMPLEX`。
- 拒绝非 JSON 值（函数、`undefined`、`NaN`、`Infinity`、BigInt、非普通对象）、循环结构、`__proto__` 键。
- 通过校验的参数会被深拷贝并深冻结；handler 无法修改它，也无法借此改写定义或策略。
- 不使用 `eval` / `new Function` / 代码生成，不引入第三方依赖。

## Policy 与副作用矩阵

```js
createToolPolicy({ rules?, allow?, deny?, approval? } = {}) -> { evaluate(input) }
policy.evaluate({ tool, args, run?, invocation?, context? }) -> frozen { decision, code?, reason?, tool, sideEffect }
```

决策：`ALLOW | DENY | REQUIRE_APPROVAL`。

默认规则（无匹配配置时）：

- 未提供可信定义（例如只给工具名字符串）或 `tool.trusted !== true` → `DENY`。
- `deny` 列表命中 → `DENY`（优先级最高）。
- `rules` 按顺序取首条匹配；`when` 必须同步返回真值，抛出异常/返回 Promise/非法 decision 都按 `DENY` 失败关闭。
- `allow` 命中 → `ALLOW`。
- `approval` 命中 → 视为**显式条件授权**，结果为 `REQUIRE_APPROVAL`。
- `PURE` / `READ_ONLY` → 默认 `ALLOW`。
- 其余副作用（包括 `UNKNOWN`）→ 默认 `DENY`（`HIGH_RISK_DEFAULT_DENY`）。
- 定义 `requiresApproval:true` 只在基础决定为 `ALLOW` 时升级为 `REQUIRE_APPROVAL`；不会把默认拒绝的高风险工具自动放行。
- `deny` 列表始终覆盖 allow/approval/规则。

模型参数不能改变策略：Policy 只从 `tool` 定义读取 `name/trusted/sideEffect/requiresApproval`；参数字段中的 `policy`、`trusted`、`decision` 等只是普通数据，并受 Schema 额外字段限制。Policy 返回值必须是合法 decision，否则 Executor 以 `TOOL_POLICY_ERROR` 拒绝。

副作用矩阵（仅由可信定义字段推导，绝不按工具名猜测）：

| sideEffect | 自动重试 | 并发（parallel） | 去重（dedupe） | 缓存（cache） | 默认判断 |
|---|---|---|---|---|---|
| `PURE` | 仅 `retryable:true` 且错误标记可重试 | 显式 `parallel:true` | 显式 `dedupe:true` | 显式 `cache:true` | ALLOW |
| `READ_ONLY` | 同上 | 显式 `parallel:true` | 显式 `dedupe:true` | 显式 `cache:true` | ALLOW |
| `IDEMPOTENT_WRITE` | 禁止 | 显式 `parallel:true` | 禁止 | 禁止 | 默认 DENY |
| `NON_IDEMPOTENT_WRITE` | 禁止 | 禁止 | 禁止 | 禁止 | 默认 DENY |
| `EXTERNAL_SIDE_EFFECT` | 禁止 | 禁止 | 禁止 | 禁止 | 默认 DENY |
| `UNKNOWN` | 禁止 | 禁止 | 禁止 | 禁止 | 默认 DENY |

补充约束：

- 重试最多 `maxAttempts`（Executor 选项，默认 3，硬上限 10）；只有 `retryable` trait 生效、handler 错误带 `retryable:true`、状态为 `error` 时才重试。超时、取消、策略拒绝、参数错误从不重试。
- Executor 使用全局读写锁：`parallel` 工具共享执行，非 `parallel` 工具独占执行（与所有其他 handler 互斥）。即使定义误写 `parallel:true`，写/外部/未知副作用仍强制独占。
- 并发上限由 Executor `concurrency` 控制（默认 4，硬上限 64）；正在运行但已对外超时的 handler 仍占用槽位，直到其 Promise 真正 settle，避免实际并发超限。

## 审批 Port

```js
createApprovalPort({ decide? } = {}) -> { available, decide }
```

- 只有 `REQUIRE_APPROVAL` 时调用 `decide(request)`；`request` 冻结并包含：
  `{ callId, tool, args, argsHash, runId, sessionId, sideEffect, policy }`。
- `decide` 可返回 `true` / `false`、`{ approved:boolean, reason? }`，或带绑定字段与一次性 `approvalId`/`token` 的对象。
- 若返回对象包含 `callId` / `tool` / `runId` / `sessionId` / `argsHash`，必须与当前请求完全一致，否则 `TOOL_APPROVAL_BINDING_MISMATCH`。
- `approvalId`/`token` 在 Executor 生命期内只能使用一次；重复使用返回 `TOOL_APPROVAL_REUSED`。
- 未提供 Port、Port 缺少 `decide`、`decide` 抛错/拒绝、未批准，均不调用 handler，返回 `status:'approval_required'`，错误码分别为 `TOOL_APPROVAL_UNAVAILABLE` / `TOOL_APPROVAL_ERROR` / `TOOL_APPROVAL_DENIED`。
- 审批不缓存、不记忆；同一 `callId` 再次调用会重新请求 `decide`。等待审批期间取消信号生效会返回 `cancelled`。

## Executor

```js
createToolExecutor({
  registry, policy?, approval?, runtime?, concurrency?, cache?,
  now?, maxAttempts?, timeoutMs?, scopeOf?
} = {}) -> executor

executor.execute(toolCall, { run?, invocation?, signal?, approval?, context? } = {})
  -> Promise<frozen ToolExecutionResult>
```

`toolCall` 支持 `{ id, name, arguments }` 与 Gateway 的 `{ id, function:{ name, arguments } }` 两种形态。缺少 `id` 时生成随机 callId。`arguments` 可以是 JSON 字符串或对象。

执行顺序：

1. 解析 ToolCall；非法调用返回 `invalid_arguments`。
2. 按名查询 Registry；未知 → `denied` + `TOOL_UNKNOWN`；不可信 → `denied` + `TOOL_UNTRUSTED`。
3. 解析并校验参数（Schema/大小/复杂度）；失败返回 `invalid_arguments`，handler 调用 0 次。
4. 调用 Policy Port（`await`，支持同步或异步实现）；异常/非法返回失败关闭为 `DENY`。
5. 解析副作用 traits，必要时升级为审批；审批未通过不进入 Invocation。
6. 在 Run 存在时计算 cache/dedupe scope；命中显式缓存直接返回。
7. 可去重读工具在同 scope 有在途相同调用时复用在途结果（`deduped:true`, `attempts:0`）。
8. 获取并发槽位；`parallel` 工具获取共享锁，非并行工具获取独占锁。
9. `run.invoke({ signal })` 创建独立 Invocation（无 Run 时使用本地 AbortController，不创建 Trace 根）；handler 接收冻结 `args` 与 Invocation context（`ctx.runSignal`、`ctx.abort` 均为调用级）。
10. 处理结果、错误、超时、取消；超时/取消后不重跑；超时后迟到结果被忽略。
11. 归一化结果，写白名单 Trace 元数据，释放 Invocation 与资源。

结果格式：

```js
{
  ok: boolean,
  status: 'completed' | 'denied' | 'approval_required' | 'invalid_arguments' | 'timeout' | 'cancelled' | 'error',
  tool: string,
  callId: string,
  content?: string,
  error?: { code, message?, retryable?, sideEffectUncertain? },
  policy?: { decision, code, reason },
  attempts: number,          // 实际进入 handler 的次数（缓存/去重/拒绝为 0）
  cached?: true,
  deduped?: true,
  invocationId?: string,     // 仅 Run.invoke 创建的 Invocation
  sideEffect: string         // 附加的诊断字段
}
```

- `ok` 仅在 `status:'completed'` 时为 `true`。
- 超时：`status:'timeout'`，`error.code:'TOOL_TIMEOUT'`，不重试；对写/外部/未知副作用且 handler 已启动的调用设置 `sideEffectUncertain:true`。读类不设置该字段。
- 取消：`status:'cancelled'`，`error.code:'TOOL_CANCELLED'`，不重试；已启动的写类同样标记 `sideEffectUncertain:true`。
- 异常：handler 抛错、返回 `isError:true` 或 Executor 内部异常且 handler 已启动时，非 `PURE`/`READ_ONLY` 工具同样保守标记 `sideEffectUncertain:true`；读类不设置。写/外部/未知工具不会自动重试。
- Handler 抛错的对外结果不复制原始 `error.message`：保留合法 `code`（ToolError/自定义 `[A-Z0-9_]{1,64}`，否则 `TOOL_HANDLER_ERROR`）、`retryable` 与副作用标记，`message` 固定为安全文案 `'tool handler failed'`；`isError` 结果固定 `'tool handler returned an error'`，其 `content` 仍按 handler 提供保留。
- `run.abort()` / `run.cancel()` / `run.finish()` / `runtime.abort()` 传播到在途 Invocation；`ctx.abort()` 只影响当前 Invocation。
- 取消某个调用不会取消其 Run、兄弟调用或去重的 leader。
- `attempts` 在每次真正调用 handler 时递增；超时/取消只计已启动的那一次。
- handler 返回字符串、`{content}`（含 `isError`/`retryable`/`code` 约定）或其他值（JSON 序列化）都会归一化。

错误码至少包括：`TOOL_UNKNOWN`、`TOOL_UNTRUSTED`、`TOOL_INVALID_CALL`、`TOOL_INVALID_JSON`、`TOOL_INVALID_ARGUMENTS`、`TOOL_ARGUMENTS_TOO_LARGE`、`TOOL_ARGUMENTS_TOO_COMPLEX`、`TOOL_POLICY_DENIED`、`TOOL_POLICY_ERROR`、`TOOL_APPROVAL_UNAVAILABLE`、`TOOL_APPROVAL_DENIED`、`TOOL_APPROVAL_ERROR`、`TOOL_APPROVAL_BINDING_MISMATCH`、`TOOL_APPROVAL_REUSED`、`TOOL_TIMEOUT`、`TOOL_CANCELLED`、`TOOL_RUN_FINISHED`、`TOOL_HANDLER_ERROR`、`TOOL_RESULT_ERROR`、`TOOL_INTERNAL_ERROR`。

## 缓存、去重与并发

- 仅当定义 `cache:true` 且副作用为 `PURE`/`READ_ONLY` 才缓存；只缓存成功 completed 的字符串结果。
- 缓存 Key = `scopeKey + tool + registry revision + hash(args)`；未提供 `run.runId` 时不缓存。
- 默认 `scopeKey = runId + sessionId + identityDomain`；`identityDomain` 可由构造选项 `scopeOf({run, invocation})` 注入（返回 `null`/非法值表示不缓存/不去重）。不跨 Run、Session 或身份域复用。
- 写/外部/未知副作用调用在进入 handler 前与结束后清理该 scope 缓存；定义重新注册（revision 变化）自动失效旧缓存；`maxEntries`（默认 64）淘汰最旧条目；可选 `ttlMs`。
- `createToolCache({maxEntries, maxContentChars, ttlMs, now})` 可单独创建；Executor 的 `cache` 接受 `false`、缓存配置对象或兼容 `{get,set,clearScope}` 的 Port。
- 去重仅对 `PURE`/`READ_ONLY` 且显式 `dedupe:true` 的工具生效，且仅限同 scope 的在途相同调用；后到者 `deduped:true, attempts:0`。不同 callId 仍各自完成策略/审批。
- 去重 follower 取消不会取消 leader；leader 取消/失败时 follower 收到同一终态。
- 并发槽位由 Executor 级信号量控制；排队等待时取消会立即返回 `cancelled` 且 handler 0 次。
- 非并行工具（包括所有写/外部/未知工具）在 handler 运行期间持有全局独占锁；并行工具持有共享锁，两者互斥。锁与并发槽位都在 handler Promise settle 时释放。

## Trace

当 `run.toolCall` 存在时，Executor 只写入以下白名单元数据：

```
{ tool, callId, ok, blocked, dedup, exec, outcome, reason, durationMs, error }
```

- 不传参数正文、不传完整结果/错误 message。
- `callId` 传 ToolCall 字符串 ID（TracePort 侧按白名单校验 `SLUG`）；`call` 是 TracePort 的旧数字计数字段，仅当结果对象带有合法非负安全整数 `call` 时才附带，否则省略。`error` 只传安全错误码对象。
- Trace 写入失败不影响工具执行结果。
- 无 Run 时不写 Trace，不创建第二个 Trace 根。

## 示例工具

```js
const toolset = createExampleToolset({ now: () => 1700000000000 });
const registry = createToolRegistry();
registerExampleTools(registry); // trusted:true；需要时传 { trusted:false }

const executor = createToolExecutor({
  registry,
  policy: createToolPolicy({ allow: ['create_task'] }),
  approval: createApprovalPort({ decide: req => req.tool === 'create_task' })
});

await executor.execute({ id: 'c1', name: 'calculate', arguments: { expression: '(2+3)*4' } }, { run });
await executor.execute({ id: 'c2', name: 'search_documents', arguments: { query: 'approval' } }, { run });
await executor.execute({ id: 'c3', name: 'create_task', arguments: { title: 'Demo' } }, { run });
```

| 工具 | sideEffect | 说明 |
|---|---|---|
| `calculate` | `PURE` | 受限递归下降算术（`+ - * / %`、括号、一元正负）；拒绝标识符/函数/代码；无 `eval` |
| `search_documents` | `READ_ONLY` | 搜索固定合成文档集合（5 篇）；支持 `dedupe`/`cache`/`retryable` |
| `create_task` | `NON_IDEMPOTENT_WRITE` | 隔离内存任务存储；`requiresApproval:true`；每次调用都新建任务；**不是正式 Task Bridge** |
| `query_task` | `READ_ONLY` | 按 id 查询内存任务；用于观察写操作与缓存失效 |
| `get_current_time` | `PURE` | 使用注入时钟，不访问真实平台 |

`toolset` 提供集成测试接口：

```js
toolset.definitions       // 原始定义数组（未带 trusted，调用方决定信任）
toolset.register(registry, { trusted?, replace? })
toolset.handlerCalls      // { calculate, search_documents, create_task, query_task, get_current_time }
toolset.taskCount()       // 当前内存任务数量
toolset.listTasks()
toolset.taskStore         // isolated in-memory store
toolset.documents         // 深冻结合成文档
```

`registerExampleTools(registry, { trusted?, replace? })` 是内置夹具助手，默认 `trusted:true`；Registry 本身的默认仍为不可信。

## 已实现 / 未实现

已实现：注册与投影、Schema 子集校验、大小/复杂度限制、可注入 Policy、审批 Port 与绑定/一次性 token、副作用矩阵、自动重试限定、超时与取消语义、独立 Invocation、Run/Runtime 取消传播、并发上限与全局读写锁、内存缓存与失效、在途去重、白名单 Trace、5 个合成示例工具。

未实现（后续可选）：持久化/分布式缓存、跨进程去重、批量规划器（batch planner）、真正的权限主体身份源（当前默认 scope 使用 Run/Session，可通过 `scopeOf` 注入主体域）、可配置参数上限的 Executor 级覆写、完整 Task Bridge、工具插件动态发现/签名验证、真实平台适配器。

## 验证

```bash
node test/tools-unit.mjs
```

测试覆盖 17 组用例（注册/查询/重复/投影、Schema 边界、未知/不可信/非法参数、策略与注入、审批、重试矩阵、超时、取消、Invocation/Run/Runtime 传播、并发/串行、缓存/失效、去重、Trace、示例工具与失败关闭）。
