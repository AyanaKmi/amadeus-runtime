# Session / Run 生命周期（内存实现）

`src/runtime/session/**` 管理会话、Run 生命周期与会话历史。本页依次说明 Session Manager、状态转换和历史记录的使用限制。

**内存实现的限制**　不持久化 Session/历史、不提供 ChatStore、不实现自动 Agent Loop、不创建 Model Provider、不执行工具。

统一出口 `src/runtime/index.js` 重新导出 `createSessionManager`、
`SessionError` 等公共接口，也可通过 `src/runtime/session/index.js` 直接导入。

本模块为公开独立实现。Run 根、Trace 根与 Invocation 全部复用
`src/runtime/context.js` 的 `createRuntimeContext` / `createRun`；Session 只管理生命周期与历史，
不建立第二套 Run 身份、Trace 根或并行 WeakMap 状态。

## 1. 文件

| 文件 | 职责 |
|---|---|
| `src/runtime/session/index.js` | 公共出口：`createSessionManager`、`SessionError`、状态与历史上限常量 |
| `src/runtime/session/manager.js` | Session 注册表（内存）、id 校验、全部关闭、Runtime 关闭联动 |
| `src/runtime/session/session.js` | 单个 Session 的活动 Run 槽、历史读写、关闭 |
| `src/runtime/session/run-control.js` | RunControl、状态机、终态写入与 Trace 状态映射 |
| `src/runtime/session/history.js` | 历史消息校验/深拷贝、toolCall 关联、有界读取与分组裁剪 |
| `src/runtime/session/errors.js` | `SessionError`（`code` / `field` / `sessionId` / `runId`） |

## 2. 最小用法

```js
import { createRuntimeContext } from './src/runtime/index.js';
import { createSessionManager } from './src/runtime/session/index.js';

const runtime = createRuntimeContext({
  env: {},
  config: { dataDir: '/tmp/amadeus-demo', trace: { enabled: true, sampleRate: 1 } }
});

const manager = createSessionManager({ runtime });
try {
  const session = manager.createSession({ id: 'session-demo' });
  session.appendMessage({ role: 'user', content: 'hello' });

  const run = session.createRun({ runId: 'run-demo' }); // Run 根由 runtime.createRun 创建
  run.start();                                          // CREATED -> RUNNING
  const invocation = run.invoke({ timeoutMs: 30000 });  // 返回 runtime 的 Invocation
  try {
    // 把 run.run 传给 Gateway/Tool Runtime；把 invocation.context 传给工具。
  } finally {
    invocation.dispose();
  }
  run.finish('succeeded');                              // 唯一受控完成入口，写 Trace 终态
} finally {
  manager.close();                                      // 关闭 Session，取消活动 Run
  await runtime.close();                                // 排空 Trace/日志；不删除数据目录
}
```

## 3. Session Manager

```js
createSessionManager({ runtime, maxHistoryMessages?, now? }) -> manager
```

- `runtime` 必须是 `createRuntimeContext` 返回对象（至少有 `createRun` 与 `signal`）。
- `maxHistoryMessages`：单 Session 最多保存的历史消息数（默认 10000；超出时 `appendMessage`
  抛 `SESSION_HISTORY_FULL`，不静默淘汰）。读取上限另见第 7 节。
- `now`：可选时钟；缺省用 `runtime.clock`。
- Manager 为内存注册表，保持 Session 插入顺序；不持久化。

| 方法 | 行为 |
|---|---|
| `createSession({ id?, sessionId? })` | 缺省 id 为 `session-<uuid>`；重复 id 抛 `SESSION_ID_EXISTS`；非法 id 抛 `SESSION_ID_INVALID`（规则 `^[\w./:-]{1,64}$`，与 runtime 的 sessionId 校验一致） |
| `getSession(id)` | 未知名抛 `SESSION_NOT_FOUND`；已关闭 Session 仍可取得以读取历史 |
| `listSessions({ includeClosed? })` | 默认只列未关闭 Session，返回 handle 数组（新数组） |
| `closeSession(id)` | 关闭该 Session（取消活动 Run），幂等返回首次摘要；未知名抛 `SESSION_NOT_FOUND` |
| `close()` | 关闭全部 Session、取消活动 Run、移除 Runtime 监听；幂等返回同一摘要；之后 Manager 其它方法抛 `SESSION_MANAGER_CLOSED` |
| `closed` | 只读 getter；Runtime 关闭后同步为 `true` |

Manager 摘要形状：`{ ok, closedSessions, cancelledRuns, adoptedRuns, source }`，
`source` 为 `'manager-close'` 或 `'runtime-close'`。

## 4. Session

```js
session.id / createdAt / closed / activeRun / messageCount
session.createRun(options?) -> RunControl
session.appendMessage(message) -> 存储副本
session.getHistory({ limit?, includeInternal? }?) -> 消息数组（深拷贝）
session.getPromptHistory({ limit? }?) -> Prompt/Gateway 最小消息数组
session.close() -> 摘要（幂等）
```

- 同一 Session 同时只允许一个活动 Run。存在活动 Run 时 `createRun` 抛
  `SESSION_RUN_ACTIVE`（附带当前 `runId`），不排队、不覆盖。
- Session 关闭后：`createRun` / `appendMessage` 抛 `SESSION_CLOSED`；`getHistory` /
  `getPromptHistory` 仍可读取历史；`close()` 幂等。
- `createRun(options)` 支持 runtime 的 `runId?`、`model?`、`signal?`。`options.session` 与
  `options.sessionId` 可省略；若提供必须等于当前 Session 的 handle/id，否则抛
  `SESSION_INVALID_ARGUMENT`。Session 会强制传入 `session: <本 Session handle>` 与
  `sessionId: <id>`，确保 `run.session` / `run.sessionId` 身份一致。
- `runtime.createRun` 的校验错误（如 `RUN_ID_INVALID`、`RUNTIME_INVALID_ARGUMENT`、
  `RUNTIME_CLOSED`、`RUNTIME_ABORTED`）原样上抛，且不占用活动 Run 槽。
- `activeRun` 在 Run 进入终态后为 `null`；`messageCount` 包含 `internal` system 消息。

## 5. RunControl 与状态机

`session.createRun` 返回的 handle 包含实际 Run 根与受控操作：

```
{
  kind: 'run-control', id, runId, sessionId, run, session, model, startedAt,
  status, terminal, result, diagnostics,        // getters
  start(), markRunning(), markWaiting(),
  invoke(invokeOptions?), finish(status, options?), abort(reason?), cancel(reason?)
}
```

- `run`：`runtime.createRun` 创建的稳定 Run 根（`run.kind === 'run'`）。
  `runStateOf(control.run)` 是运行时状态的唯一来源（本模块读 `startedAt` / `errorCode` /
  `finished` 等，不自行伪造）。
- `invoke(options)`：委托 `run.invoke(options)`，返回 runtime 的 Invocation（不包装身份）。
  `CREATED` 时会先成功创建 Invocation 再把控制状态推进到 `RUNNING`；`WAITING` 时调用
  `invoke` 抛 `SESSION_RUN_INVALID_TRANSITION`（先 `markRunning()` 或 `resume` 语义由
  `markRunning()` 提供）。
- `abort(reason)`：仅委托 `run.abort(reason)` 传播信号，不写终态（遵循 [Runtime 公共契约](../runtime-contracts.md) 的取消作用域）。
- `cancel(reason)`：Run 级取消并写 `CANCELLED` 终态；`reason` 缺省为
  `{ code: 'SESSION_RUN_CANCELLED' }` 的错误对象。
- `finish(status, options)`：唯一受控完成入口；返回冻结的终态结果对象。

### 5.1 状态与转换

状态集合：`CREATED`、`RUNNING`、`WAITING`、`SUCCEEDED`、`FAILED`、`CANCELLED`、`PARTIAL`。

| 操作 | 允许的起点 | 结果 |
|---|---|---|
| `start()` | `CREATED` | `RUNNING`（`RUNNING` 时幂等） |
| `markRunning()` | `CREATED` / `WAITING` / `RUNNING` | `RUNNING`（`RUNNING` 时幂等） |
| `markWaiting()` | `RUNNING` / `WAITING` | `WAITING`（`WAITING` 时幂等） |
| `finish(status)` | 任意非终态 | 对应终态 |
| `cancel()` | 任意非终态 | `CANCELLED` |
| 终态后的 `start/markRunning/markWaiting/invoke` | 终态 | 抛 `SESSION_RUN_TERMINAL` |
| 终态后的 `finish/cancel` | 终态 | 幂等返回首次终态结果，只记诊断，不重写 Trace |
| 非法转换（如 `CREATED -> WAITING`） | 非终态 | 抛 `SESSION_RUN_INVALID_TRANSITION` |

`finish` 接受的控制状态名（大小写不敏感）及 Trace 别名：

| 输入示例 | 控制终态 | Trace 状态 |
|---|---|---|
| `'succeeded'` / `'success'` / `'ok'` | `SUCCEEDED` | `ok` |
| `'failed'` / `'failure'` / `'error'` | `FAILED` | `error` |
| `'cancelled'` / `'canceled'` / `'aborted'` | `CANCELLED` | `cancelled` |
| `'partial'` | `PARTIAL` | `partial`（不伪装为 `ok`） |

其它输入抛 `SESSION_RUN_INVALID_STATUS`。

- `FAILED`：`options.error.code`（或 `options.errorCode`）符合 `^[A-Z0-9_]{1,40}$` 时传给
  runtime `run.finish('error', { error: { code } })`，结果中的 `errorCode` 读取
  `runStateOf(run).errorCode`；未提供/不合法时 runtime 记为 `operation-failed`。
- `PARTIAL`：必须有明确的业务部分成功证据 `options.evidence`（非空普通对象、JSON 值、
  深度 ≤16）；缺失/非法抛 `SESSION_RUN_PARTIAL_EVIDENCE_REQUIRED`，状态不变。证据深拷贝并
  随终态结果暴露，不写入 Trace 正文。不得把未知异常兜底成 `PARTIAL`。
- 终态结果形状：`{ status, runId, sessionId, traceStatus, traceRecord, errorCode, finishedAt,
  evidence?, traceError?, runtimeClosed? }`，冻结；`traceRecord` 是 runtime `run.finish` 的返回值
  （Trace 关闭/未采样时为 `null`）。
- 若 `run.finish` 因 Trace `failOpen:false` 抛出（如 `TRACE_WRITE_FAILED`），控制仍进入目标
  终态、释放活动槽并保存结果（`traceError` 摘要），随后把该错误上抛；重复 `finish` 返回同一
  结果，不再次写 Trace。
- 迟到结果：终态后再次 `finish`/`cancel` 返回首次结果，`diagnostics.lateFinishCount` /
  `lateCancelCount` 增加，`lateFinishStatuses` 保留最近 16 个尝试目标；不改变终态、不重开 Trace。
- `diagnostics` 形状：`{ lateFinishCount, lateCancelCount, lateFinishStatuses, adoptedFromRuntimeClose }`。

### 5.2 与 Trace 的关系

- 唯一 Trace 根来自 `runtime.createRun` 内的 `tracePort.begin()`；Session 不调用 `begin()`。
- Session 只在 Run 进入终态时调用一次 `run.finish(traceStatus, options)`；重复/迟到调用不会
  再次调用。真实 Trace 记录数每个 Run 至多 1 条（采样/禁用/容量上限由 Trace Port 决定）。
- 取消与成功/失败竞态由单线程同步调用顺序决定：先到者完成 `run.finish` 写入终态，后来的调用
  只做幂等返回与诊断。

## 6. 取消作用域

- `invocation.abort(reason)`：仅取消该 Invocation；不取消 Run 或兄弟 Invocation。
- `invocation.context.abort(reason)`：仅取消该 Invocation（公共 `context-identity.js`/`context.js`
  的调用级 `abort` 覆盖）；不能触达 Run 根 `abort`。`invocation.context.runSignal` 仍是调用级
  信号，`runContextOf(view)` 仍解析回 Run 根，`runStateOf(view)` 与 Run 根共享状态。
- `control.abort(reason)` / `run.abort(reason)`：传播到该 Run 的所有在途 Invocation，不写终态。
- `control.cancel(reason)`：传播信号并写 `CANCELLED` 终态，`run.finish` 释放全部 Invocation。
- 不同 Session 的 Run 信号/Invocation 互不影响。
- 本模块不修改 `src/runtime/context.js` / `context-identity.js`；若公共上下文的
  `invocation.context.abort` 行为不符合 [Runtime 公共契约](../runtime-contracts.md) 的取消作用域，
  `test/session-unit.mjs` 第 6 项会失败。

## 7. 历史消息

### 7.1 规范字段与校验

角色：`user | assistant | tool | system`（严格小写）。允许字段（其它键抛
`SESSION_HISTORY_INVALID_FIELD`）：

```
user:      { role:'user', content:string, name?, metadata? }
assistant: { role:'assistant', content:string, toolCalls?: [{ id, name, arguments }] }
tool:      { role:'tool', toolCallId:string, name?, content:string }
system:    { role:'system', content:string, internal?: true }
```

- `content`：必填字符串，长度 ≤ 1,000,000 字符。
- `name`（user/tool）、toolCall 的 `id`/`name`：非空字符串，toolCall 限 128 字符、name 限 128 字符，
  不含控制字符。
- `metadata`（user）：普通对象，JSON 值（字符串/有限数字/布尔/null/数组/普通对象），深度 ≤16；
  非 JSON 值（函数、NaN/Infinity、循环引用等）被拒绝。
- `toolCalls`（assistant）：数组（≤64 项）；每项严格为 `{ id, name, arguments }`，
  `arguments` 必须是普通对象（JSON 值深拷贝）；同一消息内 id 不重复。
- `internal`（system）：可选布尔；`true` 表示内部系统消息，默认不进入模型可见历史。
- `appendMessage` 返回存储副本的深拷贝；内部存储与输入/输出引用隔离（调用方修改不会影响历史）。

### 7.2 Tool Call / Result 关联

- assistant `toolCalls` 的 id 在整个 Session 历史内唯一（重复抛
  `SESSION_HISTORY_DUPLICATE_TOOL_CALL`）。
- tool 消息必须引用当前未完成的 toolCall（否则 `SESSION_HISTORY_UNKNOWN_TOOL_CALL`）；
  同 id 第二次结果抛 `SESSION_HISTORY_DUPLICATE_TOOL_RESULT`；若提供 `name` 必须与该
  toolCall 的 name 一致（否则 `SESSION_HISTORY_TOOL_NAME_MISMATCH`）。
- 存在未回填 toolCall 时，追加任何非 tool 消息均抛
  `SESSION_HISTORY_UNRESOLVED_TOOL_CALLS`（保证配对连续且不被后续消息打断）。
- 历史隔离：每个 Session 独立存储与关联表，不同 Session 的同 id toolCall 互不影响。

### 7.3 有界读取与裁剪

`getHistory({ limit?, includeInternal? } = {})`：

- `limit` 缺省 `50`，范围 `1..500`（整数）；非法抛 `SESSION_HISTORY_INVALID_LIMIT`。
- 默认排除 `internal:true` 的 system 消息；`includeInternal:true` 时包含（保留 `internal:true` 字段）。
- 返回按插入顺序、按存储深拷贝的消息。
- 裁剪只从最旧一侧按完整分组丢弃：`assistant(toolCalls)` 与其后连续的 tool 结果为不可拆分
  的一组；若最新的组本身大于 `limit`，返回空数组，不拆散配对。

`getPromptHistory({ limit? } = {})`：等价于对默认历史（排除 internal、不暴露 `metadata`）
投影为 `{ role, content, name?, toolCalls?, toolCallId? }`，可直接被 Gateway/Prompt 消费。

注意：`getHistory()` 默认仅返回最近 50 条（按分组可能更少）；需要更多时显式传 `limit`。
当前存储满 `maxHistoryMessages` 后追加会抛 `SESSION_HISTORY_FULL`（不静默淘汰）。

## 8. Runtime 关闭与 Runtime abort

- `runtime.close()`：Runtime 先把 `closed` 置 `true` 再中止其信号并遍历活动 Run 写 `cancelled`。
  Session Manager 监听该信号（`runtime.closed === true` 时）同步执行：关闭全部 Session、
  将活动 RunControl 收敛为 `CANCELLED`（`result.runtimeClosed === true`，`traceRecord: null`，
  Trace 由 runtime.close 的 Run 根完成路径写入一次）、清空活动槽，并移除监听。
  之后 `session.createRun` 抛 `SESSION_CLOSED`；`runtime.createRun` 抛 `RUNTIME_CLOSED`；
  Manager 各操作抛 `SESSION_MANAGER_CLOSED`；Session 历史仍可读。
- `runtime.abort(reason)`（未 close）：传播到 Run/Invocation 信号并停止新 Run
  （`runtime.createRun` 抛 `RUNTIME_ABORTED`），但不写终态；已有活动 Run 仍占 Session 槽。
  若之后才调用 `runtime.close()`，Session 侧在下次访问（状态/方法）时惰性同步为
  `CANCELLED`；Trace 仍由 runtime.close 写入一次。
- `manager.close()` / `session.close()`：由本模块写 `CANCELLED` 终态并让 Trace 只落一次；
  关闭幂等。
- 直接调用 `run.finish(...)` / `run.cancel(...)` 绕过 RunControl 不受支持：控制状态不会自动
  映射；请始终通过 `RunControl.finish/cancel` 完成终态。

## 9. 错误码

| code | 含义 |
|---|---|
| `SESSION_INVALID_ARGUMENT` | 参数类型/字段非法 |
| `SESSION_ID_INVALID` | Session id 不符合规则 |
| `SESSION_ID_EXISTS` | 显式 Session id 已存在 |
| `SESSION_NOT_FOUND` | `getSession`/`closeSession` 找不到 id |
| `SESSION_CLOSED` | Session 已关闭（新 Run/追加消息被拒） |
| `SESSION_MANAGER_CLOSED` | Manager 已关闭 |
| `SESSION_RUN_ACTIVE` | 同一 Session 已有活动 Run |
| `SESSION_RUN_INVALID_TRANSITION` | 非法状态转换 |
| `SESSION_RUN_TERMINAL` | 终态后的非法操作（start/mark*/invoke） |
| `SESSION_RUN_INVALID_STATUS` | `finish` 收到未知状态 |
| `SESSION_RUN_PARTIAL_EVIDENCE_REQUIRED` | `PARTIAL` 缺少/非法业务证据 |
| `SESSION_HISTORY_INVALID_MESSAGE` / `_ROLE` / `_CONTENT` / `_FIELD` / `_NAME` / `_METADATA` / `_VALUE` / `_TOOL_CALLS` / `_TOOL_RESULT` | 历史消息结构非法 |
| `SESSION_HISTORY_UNKNOWN_TOOL_CALL` / `_DUPLICATE_TOOL_CALL` / `_DUPLICATE_TOOL_RESULT` / `_TOOL_NAME_MISMATCH` / `_UNRESOLVED_TOOL_CALLS` | toolCall/tool 关联非法 |
| `SESSION_HISTORY_FULL` | 历史达到 `maxHistoryMessages` |
| `SESSION_HISTORY_INVALID_LIMIT` / `_INVALID_ARGUMENT` | 读取边界参数非法 |

Run 根创建相关错误（`RUNTIME_CLOSED`、`RUNTIME_ABORTED`、`RUN_ID_INVALID`、
`RUNTIME_INVALID_ARGUMENT`、`INVOCATION_ID_INVALID`、`RUN_FINISHED` 等）来自
`src/runtime/context.js`，原样透传。

## 10. 验证

```bash
node test/session-unit.mjs
```

测试使用 `os.tmpdir()` 临时目录、内存 Trace Store 夹具与合成数据；不修改 `process.env`，
不读取生产数据，不连接真实模型或外部服务。

## 11. 未实现 / 边界

- 不持久化 Session/历史/Trace（Trace 持久化仍归 Runtime Trace Port；本模块只内存保存历史）。
- 不提供 ChatStore、会话恢复/截断压缩、跨进程共享。
- 不实现自动多轮 Agent Loop、Prompt Assembly、Model Gateway、Tool Runtime（由其他模块负责）。
- 不进行 `manager` 自动清理已关闭 Session（注册表内存随 Manager 释放）；长生命周期中可按需创建新
  Manager。
- 不将 `metadata`/`internal` 写入 Trace；Trace 元数据仍由 Run 根白名单控制。
