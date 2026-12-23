# Runtime 公共契约

`src/runtime/` 通过 Runtime Context 定义运行环境契约。Model Gateway、Session / Run、Tool Runtime 与 Prompt Runtime 是使用这些契约的同级组件。

- **聊天流程**　`examples/local-chat.mjs` 通过最小 Local Channel 与 Mock Provider 适配器，离线运行 `src/bot/chat/agent-runner.js`。
- **底层组件**　`src/runtime/{gateway,session,tools,prompt}` 提供独立的公开实现与回归验证基线。

## 1. 入口与模块

统一入口：`import { ... } from './src/runtime/index.js'`。

| 文件 | 来源类型 | 职责 |
|---|---|---|
| `src/runtime/config-port.js` | 公开独立实现（复用 `storage/config/{scalar,secrets}.js`） | 最小运行配置：显式配置 > 白名单 `AMADEUS_*` 环境变量 > 默认值；深冻结快照；拒绝凭据键名 |
| `src/runtime/path-port.js` | 公开独立实现 | 运行数据目录边界：`dataDir` 必须显式提供；规范化、`ensure()`、目录内解析、越界保护 |
| `src/runtime/credential-port.js` | 公开适配实现（复用 `models/provider-test-binding.js`） | 显式/环境凭据解析、Mock 无需凭据、缺失固定错误码、端点绑定；凭据值不外泄 |
| `src/runtime/trace-port.js` | 公开适配实现（复用 `observability/trace.js`、`trace-store.js`） | 实例级 Trace：run 创建、span/模型/工具事件、终态、查询、写入失败策略 |
| `src/runtime/logger-port.js` | 公开独立实现（复用 `observability/logger.js#formatLogArgument`） | 实例级有界日志与敏感值注册脱敏；不触碰全局 logger 单例 |
| `src/runtime/context.js` | 公开独立实现（组合端口 + `context-identity.js`） | `createRuntimeContext(options)`：组合依赖与 Runtime/Session/Run/Invocation 生命周期分层 |
| `src/runtime/index.js` | 公开独立实现 | 公共契约统一出口（re-export） |
| `src/runtime/context-identity.js` | 公开派生实现（含公开 overlays） | Run/Invocation 身份辅助：Invocation 视图从同一 Run 根派生，调用取消信号独立；来源与派生差异见 [源码来源说明](architecture/source-migration.md) |
| `src/runtime/gateway/` | 公开独立实现 | Provider Registry、Mock / OpenAI-compatible Provider、错误归一化、重试/预算、Usage 与 Trace 接入 |
| `src/runtime/session/` | 公开独立实现 | 内存 Session、独立历史、RunControl 状态机、终态保护与取消传播 |
| `src/runtime/tools/` | 公开独立实现 | 可信工具注册、Schema 校验、Policy/Approval、执行器、缓存/并发与示例工具 |
| `src/runtime/prompt/` | 公开独立实现（复用 `src/bot/prompt/`） | L1–L5 装配、来源/信任边界、Session 历史配对、工具投影与字符预算 |

## 2. 最小用法

```js
import { createRuntimeContext } from './src/runtime/index.js';

const rt = createRuntimeContext({
  env: process.env,                              // 只读取白名单 AMADEUS_* 变量
  dataDir: process.env.AMADEUS_DATA_DIR,         // 必须显式提供；无隐式 cwd 默认
  config: { provider: 'mock', model: 'mock-model', trace: { enabled: true } },
  signal: processSignal                          // 可选；宿主信号
});

try {
  const run = rt.createRun({ sessionId: 'demo' });
  const inv = run.invoke({ timeoutMs: 30000 });
  try {
    // 后续 Model Gateway：const credential = await rt.credentials.resolve({ mode: 'mock' });
    // 后续 Tool Runtime：把 inv.context 传给工具；用 inv.signal / inv.context.runSignal 取消
    run.modelCall({ call: 1, round: 1, model: run.model, ok: true });
    run.toolCall({ tool: 'demo_tool', call: 1, round: 1, ok: true });
  } finally {
    inv.dispose();
  }
  run.finish('ok');
  await rt.close();                              // 排空 Trace/日志；不删除数据目录
} finally {
  // 数据目录清理责任归调用方
}
```

`Mock` 是确定性离线 Provider，用于验证请求/响应、工具调用回填、错误与取消语义；真实远程模型验收仍为 `NOT_RUN`。本页 Session 由 `src/runtime/session/` 的公开内存实现提供；聊天主链的 SessionRegistry/ChatStore 位于 `src/bot/chat/`，Runtime Context 本身接受调用方传入的 Session 引用；Chat SQLite 通过 `createPublicChatStore({ backend: 'sqlite', file | dataDir })` 显式启用，完整 Session SQLite 尚未公开接入。

## 3. 配置端口

```js
const cfg = createConfigPort({ config = {}, env = process.env });
cfg.get('trace.enabled', fallback?);   // 点路径读取
cfg.snapshot();                        // 深冻结的不可变快照
cfg.revision();                        // 'cfg-<sha256 前 16 位>'，内容寻址
```

优先级（逐字段）：**显式 `config` > `env` 白名单变量 > `RUNTIME_CONFIG_DEFAULTS`**。

默认值：`logLevel: 'info'`、`logToConsole: false`、`provider: 'mock'`、`model: 'mock-model'`、`timeoutMs: 60000`、`maxRounds: 8`、`trace.enabled: false`、`trace.sampleRate: 1`、`trace.maxSpans: 128`、`trace.failOpen: true`、`dataDir: null`、`logDir: null`、`baseUrl: null`。

环境变量白名单（`RUNTIME_CONFIG_ENV`）：`AMADEUS_DATA_DIR`、`AMADEUS_LOG_DIR`、`AMADEUS_LOG_LEVEL`、`AMADEUS_LOG_CONSOLE`、`AMADEUS_PROVIDER`、`AMADEUS_MODEL`、`AMADEUS_BASE_URL`、`AMADEUS_TIMEOUT_MS`、`AMADEUS_MAX_ROUNDS`、`AMADEUS_TRACE_ENABLED`、`AMADEUS_TRACE_SAMPLE_RATE`、`AMADEUS_TRACE_MAX_SPANS`、`AMADEUS_TRACE_FAIL_OPEN`。

行为与错误：

- 配置中出现敏感键名（如 `apiKey` / `token` / `password` / `secret`，含嵌套）→ `ConfigPortError('RUNTIME_CONFIG_SECRET_NOT_ALLOWED', field)`，错误只含字段路径，不含值；
- 未知字段、类型/范围非法、环境布尔值非 `1/true/0/false` → `RUNTIME_CONFIG_INVALID`（消息不含值）；
- `env` 在构造时读取并固化；不修改 `process.env`；两个实例互不影响；
- 配置快照不可变；可变运行状态（Signal、Trace、日志、Run 状态）全部在 Runtime/Run 上，不写回 ConfigPort。

## 4. 数据目录端口

```js
const paths = createPathPort({ dataDir, logDir = null, cwd = process.cwd() });
paths.root / paths.logs / paths.traces / paths.cwd;
paths.ensure();                  // 幂等 mkdir + 目录校验
paths.resolveInside(...parts);   // 数据目录内解析；逃逸抛 PATH_ESCAPE
paths.describe();
```

- `dataDir` **必须显式给出**（参数 / `AMADEUS_DATA_DIR` / ConfigPort），无隐式默认；缺失抛 `PathPortError('PATH_DATA_DIR_REQUIRED')`；
- 相对路径按 `cwd` 规范化；拒绝空串、控制字符、过长路径与文件系统根；
- `logDir` 缺省 `<dataDir>/logs`；`traces` 固定为 `<dataDir>/traces`；
- `runtime.close()` 只 abort/finish/排空 Trace 与日志，**不删除数据目录**；清理责任归调用方；
- 仅词法规范化，不做 realpath / 符号链接解析、无跨进程锁。

## 5. 凭据端口

```js
const creds = createCredentialPort({ apiKey?, envVar = 'AMADEUS_API_KEY', env = process.env,
  providerId = 'default', baseUrl?, onSecret? });
await creds.resolve({ providerId?, mode?, baseUrl?, model? });
creds.describe({ providerId?, mode? });
```

- 显式注入 → `{ source: 'port', reference: 'port:explicit', apiKey }`（`apiKey` 非枚举）；
- 环境变量 → `{ source: 'env', reference: 'env:AMADEUS_API_KEY', apiKey }`；
- Mock（`providerId === 'mock'` 或 `mode === 'mock'`）→ `{ source: 'mock', reference: null, mock: true }`，不读环境变量、不含 `apiKey`；
- 缺失 → `CredentialError('CREDENTIAL_MISSING', ...)`；只含固定 `code` / `providerId` / `reference`；
- 构造时给出 `baseUrl` 时，`resolve` 必须携带同一规范化端点，否则 `CREDENTIAL_BINDING_MISMATCH`；未配置 `baseUrl` 时不做绑定校验（网关必须显式传入绑定端点）；
- 不持久化、不落盘、不打印；`JSON.stringify` / `Object.keys` / 展开运算不包含密钥值。

## 6. Trace 与日志端口

```js
const trace = createTracePort({ directory?, enabled = true, sampleRate = 1, maxSpans = 128,
  failOpen = true, logger?, store?, now? });
const runTrace = trace.begin({ runId, sessionId?, model?, startedAt? });
const end = runTrace.span('LLM', { call, round, model, ok });
runTrace.record(stage, meta);
runTrace.modelCall({ call, round, model, provider?, invocationId?, usage, ok, error?, errorCode?, cancelReason?, durationMs? });
runTrace.toolCall({ tool, call?, callId?, round, ok, blocked? });
const record = runTrace.finish(status); // 'ok' | 'error' | 'cancelled'
await trace.readRuns({ runId, from, to, limit }); trace.readRun(runId); trace.stats(); await trace.close();
```

- 复用 `TraceStore`，每实例一份；记录结构与 `observability/trace.js#buildRunRecord` 同口径；
- span 元数据只接受白名单字段；LLM span 额外允许短 slug 形式的 `provider`、`invocationId`、`errorCode`、`cancelReason`；不写 Prompt 正文、参数、结果、消息、URL、错误原文或密钥；`error` 只落固定标记 `operation-failed`；
- 终态 `finish()` 自动补 `Total`；重复 `finish()` 返回 `null`，之后的 span/modelCall/toolCall 为 no-op；
- 写入失败按 `failOpen` 处理：`true` 记 `logger.warn('trace', { code: 'TRACE_WRITE_FAILED', phase })` 并返回 `null`；`false` 抛 `TracePortError('TRACE_WRITE_FAILED', phase)`；
- `TraceStore.append` 异步落盘，**立即查询/断言前先 `await trace.close()` 或 `await rt.close()`**。

```js
const logger = createLoggerPort({ directory = null, level = 'info', mirrorConsole = false, maxEntries = 200 });
logger.addSecret(value);    // 注册脱敏值
logger.debug/info/warn/error(module, ...args);
logger.recent(limit?); logger.entries(limit?); logger.setLevel(level); logger.flush(); logger.writeFailures;
```

- 每实例独立内存环形缓冲与可选文件目录，不读取 `AMADEUS_LOG_DIR`，不触碰全局 logger 单例；
- 参数先经 `formatLogArgument` 归一，再对已注册敏感值做字面替换 `[redacted]`；
- 写盘失败只累计 `writeFailures` 并吞掉；无日志轮转/保留清理。

## 7. Runtime Context 与生命周期

```js
const rt = createRuntimeContext({
  config?, env?, dataDir?, logDir?, cwd?, apiKey?, credentialEnvVar?,
  clock?, signal?, instanceId?, ensureDirectories?,
  configPort?, pathPort?, credentialPort?, tracePort?, loggerPort?
});
rt.config / rt.paths / rt.credentials / rt.logger / rt.trace / rt.clock / rt.signal / rt.closed / rt.instanceId;
rt.abort(reason?);                              // 停止接收新 Run（RUNTIME_ABORTED），传播到在途 Run/Invocation
rt.createRun({ runId?, sessionId?, session?, model?, signal? });
await rt.close(); rt.runStateOf(ctx); // 同 runStateOf
```

| 层 | 创建/所有者 | 状态/隔离 | 结束 |
|---|---|---|---|
| Runtime | `createRuntimeContext(options)` | 实例级 config/paths/credentials/logger/trace/clock/runtimeSignal；实例间完全独立，无全局容器 | `rt.abort()` 停止接收新 Run 并传播信号；`rt.close()`：置 closed、abort runtimeSignal、取消活跃 Run、`trace.close()`、日志 flush；幂等；不删数据目录；之后 `createRun` 抛 `RUNTIME_CLOSED` |
| Session | `runtime/session` 的 `createSessionManager`；Context 仅保存不透明引用 | 会话身份、独立历史与活动 Run 归 Session Manager；Runtime Context 本身不实现 Session 状态机 | `session.close()` / `manager.close()` / `rt.close()` |
| Run | `rt.createRun(...)` 或 `session.createRun(...)` 的 `RunControl.run` | 稳定根对象、独立 `runSignal`、独立 Trace run、独立 WeakMap 状态 | `run.finish(status)` / `run.cancel()` / `run.abortRun()` / `RunControl.finish()` / `rt.close()`；终态不可覆盖；`finish` 清理其 Invocation |
| Invocation | `run.invoke(...)` | `context-identity` 视图：`runSignal` 为调用级信号；`abort()/dispose()` 与 `context.abort()/context.cancel()` 只作用于本调用 | `invoke.dispose()` / `invoke.abort()`、Run finish、Runtime close、timeout 自动 abort |

Run 根对象提供：`kind: 'run'`、`runId`、`sessionId`、`runSignal`、`invoke()`、`span()`、`modelCall()`、`toolCall()`、`abort()`、`abortRun()`、`cancel()`、`finish()`。

Invocation 句柄提供：`id`、`runId`、`context`（Invocation 视图）、`signal`、`aborted`、`abort()`、`dispose()`。

身份辅助：

- `runContextOf(view)` / `runIdentityOf(view)`：解析回稳定的 Run 根；
- `runStateOf(rootOrView)`：同一 Run 的 WeakMap 状态；`runStateOf(run) === runStateOf(view)`；不同 Run 严格不相等；
- 外部自定义 WeakMap 请用 `runContextOf(ctx)` 作为键，不要直接以视图对象为键；
- **单次调用取消**用 `inv.abort()` / `inv.dispose()` 或 `inv.context.abort()` / `inv.context.cancel()`；三者的作用域都是当前 Invocation，不会升级为 Run 取消。`inv.context.finish()` 明确抛出 `INVOCATION_CANNOT_FINISH_RUN`，防止误写 Run 终态。
- **Run 级取消**用 `run.abort()` / `run.abortRun()` / `run.cancel()`；**Runtime 级取消**用 `rt.abort()`。取消传播方向为 Runtime → Run → Invocation；Invocation 不向 Run 传播。

## 8. 隔离机制与明确边界

1. **无全局隐式配置**：ConfigPort 只读白名单 `AMADEUS_*`，不读未声明的运行时配置、不写 `process.env`；
2. **无全局单例写入**：不调用 trace/logger 的 `configure*`，TraceStore/日志缓冲按实例创建；
3. **数据目录显式**：PathPort 无默认 `dataDir`；每个 Runtime 使用自己的目录；
4. **凭据不出端口**：ConfigPort 拒绝凭据键；CredentialPort 非枚举 key + 安全错误；LoggerPort 注册脱敏；TracePort 白名单丢弃未授权字段；
5. **Run 身份不分裂**：Invocation 视图由 `createInvocationContext(run, localSignal, overlays)` 从同一根派生，根是 WeakMap 状态键；`runSignal`、`abort`、`cancel`、`finish` 为调用级覆盖，不修改根 Run；
6. **存储边界**：Chat SQLite 需通过 `createPublicChatStore` 或示例参数显式启用，默认内存；完整 Session SQLite 仓储与宿主尚未公开接入。

本页低层组件消费方式不包含自动 loop；聊天主链 Agent Loop 位于 `src/bot/chat/agent-runner.js`（见 [源码来源说明](architecture/source-migration.md)、[聊天主链执行流程](runtime/execution-flow.md)）。尚未实现：正式 CLI/HTTP 产品入口、持久化 Session/恢复账本、真实远程模型验收与完整跨轮交付对账。已公开组件的消费方式：

- **Model Gateway**：`createModelGateway({ runtime })`；从 `rt.config.get(...)` 读取配置；凭据用 `rt.credentials.resolve(...)`；错误归一为固定 `ModelError` code；使用 `run.modelCall(...)` 记录 Trace；复用 `model-execution/` 的预算与失败归一化；
- **Session / Run**：`createSessionManager({ runtime })` → `session.createRun()` → `RunControl`；显式驱动 Prompt/Gateway/Tool 步骤；不包含自动 loop；
- **Tool Runtime**：`createToolRegistry()` → `createToolPolicy()` → `createToolExecutor()`；Executor 为每次执行创建独立 Invocation，Permission/Approval 拒绝时 Handler 调用次数为 0；只把白名单元数据传给 `run.toolCall(...)`；
- **Prompt Runtime**：`createPromptAssembler()` 读取 Session 历史与调用方传入的模型可见工具定义，输出可直接交给 Gateway 的 `messages`/`tools`；
- **清理**：`finally { await rt.close(); }`，并清理自己的数据目录；Session 历史仅内存，不持久化。
