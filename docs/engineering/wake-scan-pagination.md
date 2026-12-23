# 工程案例：有界未读扫描与积压唤醒

先核对分页扫描的结果与边界，再查看性能基准。正确性与耗时分别验证。

- 公开源码：`src/bot/chat/wake-scan.js`
- 正确性测试：`test/engineering-cases-unit.mjs`（wake-scan 分组）
- 性能基准：`benchmarks/run.mjs`、`benchmarks/lib/unread-log.mjs`

## 问题现象

会话积压大量未读消息时，扫描逻辑需要回答三个问题：是否存在唤醒触发、本轮处理到哪条消息为止、扫描期间任务被暂停/停止或新消息到达时如何收手。固定探测上限的做法会在真实积压上产生三类故障：

1. **固定上限截断**：唤醒触发位于第 501 条、第 1001 条或更靠后时，只探测前 500 条会得出"没有触发"的错误结论，触发被遗漏或被当作普通积压归档。
2. **时间戳游标丢/重**：同一毫秒内到达的多条消息时间戳相同，用时间戳作为分页游标会跳过整批同时间戳消息，或反复读取同一批消息、重复执行判定（例如随机参与判定被多次调用）。
3. **扫描与消费竞态**：扫描需要跨多页让出事件循环。若中途暂停、停止，后续页不应继续被判定或消费；若扫描期间有新消息到达，旧批次不能把新消息误归档，新消息应留给下一轮。

## 复现方式

正确性测试直接复现上述故障（合成 1200 / 10000 条未读消息，内存 reader）：

```sh
node test/engineering-cases-unit.mjs
```

其中的 wake-scan 检查覆盖：触发在 499/500/501/1001 条；10000 条末尾触发；相同时间戳 1200 条触发在 1001；扫描期间追加第 1201 条；三处暂停/停止失效点；active 模式只探测 1 条；verified 模式边界定位；read/self 过滤先于 limit；畸形页与重复 id；无 cursor API 的旧 reader。

基准运行方式：

```sh
node benchmarks/run.mjs
node benchmarks/run.mjs --out report.json --samples 51 --warmup 5
```

最小调用形态：

```js
import { scanWakeUnread, WAKE_SCAN_BATCH_SIZE } from './src/bot/chat/wake-scan.js';

const result = await scanWakeUnread({
  store,                    // 需提供 peekUnreadAfter(chatKey, afterId, limit, beforeId)
  chatKey: 'group:synthetic',
  highWaterId: 1200,        // 扫描开始时快照的 local id 上界（含）
  checkInvalid: () => (paused ? 'paused' : null),
  decide: (entry) => ({ shouldWake: entry.isTrigger === true }),
});
```

## 根因

- 把"是否存在触发"与"一次读多少条"混在同一个固定数量的探测里。只要触发落在探测窗口之外，逻辑上就无法区分"没有触发"与"还没扫到"。
- 时间戳不是唯一游标。消息按 local id 严格递增，分页边界必须基于 local id，时间戳只用于批次边界与过滤。
- 扫描是跨页异步过程，调用方状态（暂停、停止、会话失效）和新消息写入可能发生在任意一次 `await` 之间；扫描本身只读，不负责消费，但必须在每个页前后复核任务资格，并用快照上界隔离新消息。

## 原实现限制与公开案例边界

- 本模块是纯扫描边界：不写已读、不落库、不调用模型、不注册定时器；`yieldControl` 由调用方注入（默认 `setImmediate`，无该函数时退回 `setTimeout(0)`）。消费与归档仍由调用方完成。
- 三种模式由调用方按场景选择，模块只计算边界：`active`（活跃会话，总是响应，只探测最早未读 1 条）；`verified` 且给定有限 `floorTs`（已知批次存在触发，跨页定位最早不早于下界的未读边界）；`verified` 无下界（只探测是否存在未读）；默认 mechanical（逐条判定，直到首个被接受的触发）。
- 兼容没有 `peekUnreadAfter` 的旧 reader：退回 `peekUnread(chatKey, limit)` 后按游标过滤。该兼容路径只适合单页能覆盖全部未读的场景；积压超过页大小时无法跨页，这是旧 reader 的限制。
- 完整运行时中的编排器接线、drain/已读落库、模型调用与消费恢复不在本公开案例内。
- 基准读取器是镜像生产光标语义的内存夹具，不是 SQLite `ChatStore`；它不测冷加载或 SQL 查询计划。

## 设计方案

`src/bot/chat/wake-scan.js` 的结构：

- `WAKE_SCAN_BATCH_SIZE = 500`：默认页大小。每次读取上限由 `batchSize` 限制，存储层返回的页也受 `beforeId` 上界约束。
- `pageFrom(store, chatKey, cursor, limit, beforeId)`：优先使用 `store.peekUnreadAfter`，并再次过滤 `afterId < id <= beforeId`；兼容旧 `peekUnread` 时过滤后 `slice(0, limit)`。
- 主循环（mechanical / verified）：每次循环先 `await yieldNow()`，在读取前、读取后各调用一次 `checkInvalid()`；返回非空原因时立即返回当前状态并带 `invalid`。游标只增不减：`id <= nextCursor` 或非有限 id 被跳过，避免畸形页导致死循环或重复计数。读取页为空时结束；`cursor >= highWaterId` 或 `page.length < limit` 时结束，避免在快照上界处多发一次空页读取。
- `highWaterId` / `beforeId`：扫描快照的 local id 上界（含）。扫描期间新到的条目 id 更大，不会被本批扫描、计数或判定；下一轮重新快照后再处理。
- `active` 且未 verified：先让出、复核、读取第一条未读（`limit=1`），再复核，命中即返回 `hasTrigger=true`、`batchFloorTs=first.ts`；空会话返回 `empty=true`。工作量与会话积压规模无关。
- `verified` 且 `floorTs` 有限：跨页扫描，统计所有 `ts >= floorTs` 的未读条目并取最早时间戳作为 `batchFloorTs`；页遍历完后返回。`verified` 无有限下界：只需判断是否存在未读，读取 1 条即返回。
- 返回值包含 `invalid / empty / scanned / pages / hasTrigger / batchFloorTs / decision / highWaterId`，不包含任何写操作结果。

## 实际代码入口

- 扫描算法：`src/bot/chat/wake-scan.js` 的 `scanWakeUnread`、`WAKE_SCAN_BATCH_SIZE`、`defaultWakeScanYield`。
- 基准读取器：`benchmarks/lib/unread-log.mjs` 的 `createSyntheticUnreadLog`、`createUnreadReader`。读取器按 local id 对数组做二分，跳过游标之前与 `beforeId` 之后的条目，跳过 `read/self`，收集到 `limit` 即停。
- 基准运行器：`benchmarks/run.mjs`，三个场景：`mechanical_tail`（末尾触发）、`verified_floor_tail`（`floorTs` 为末尾时间戳）、`active_first`（活跃模式首条）。
- 正确性测试：`test/engineering-cases-unit.mjs` 的 10 个 wake-scan 检查。

## 实测结果

### 正确性

`node test/engineering-cases-unit.mjs` 退出码 0，18 项检查全部通过（其中 wake-scan 10 项）：

- 触发位于 499/500/501/1001 条时分别扫描 499/500/501/1001 条，页数为 1/1/2/3，决策次数等于扫描条数，均命中来源条目。
- 10000 条末尾触发：20 页、扫描 10000 条、读取器调用 20 次、决策 10000 次、单页不超过 500 条。
- 1200 条相同时间戳、触发在 1001：按 local id 顺序逐条判定，无跳过、无重复。
- 高水位 1200 时扫描期间追加第 1201 条：本轮只扫描 1..1200，1201 保持未读；下一轮快照 1201 后命中。
- 暂停/停止：首轮 yield 后失效（扫描 500 条后停止）、首轮读取前失效（0 次读取）、读取后立即失效（1 次读取、0 条判定）三种时序都不继续。
- `active` 模式在 100000 条积压下仍只读 1 条、1 页、1 次决策；空会话返回 `empty=true`。
- `verified` 有限下界跨页得到最早边界；无下界只读 1 条。
- read/self 过滤发生在 limit 之前：1200 条里混合 600 条已读与 120 条 self，触发 1002 时只扫描 401 条未读、1 页即命中。
- 畸形页（重复 id、`NaN`、`null`）不会卡住游标；非数组页按空页处理。
- 旧 reader 无 cursor API 时，300 条积压单页内可正确命中第 299 条。

### 基准（合成数据）

参考环境为单个 Node.js 24.x（Windows x64）进程；每个场景 5 次预热、51 次计时样本；`performance.now()`；nearest-rank 计算 p50/p95；`yieldControl` 为 async 空函数（只测扫描循环与内存读取器，不含事件循环调度延迟）。数据：N 条全未读合成消息，local id 为 1..N，`ts = base + id*1000`，每次扫描使用 `highWaterId = N` 的快照；每页上限 500。具体耗时会随机器、Node 版本与负载变化，仅作数量级观测，不构成跨环境性能承诺。

| 积压 N | 场景 | 页数 / reader 调用 | 扫描条目 | 决策次数 | p50 (ms) | p95 (ms) |
|---:|---|---:|---:|---:|---:|---:|
| 100 | mechanical_tail | 1 | 100 | 100 | 0.018 | 0.035 |
| 100 | verified_floor_tail | 1 | 100 | 0 | 0.016 | 0.171 |
| 100 | active_first | 1 | 1 | 1 | 0.001 | 0.003 |
| 500 | mechanical_tail | 1 | 500 | 500 | 0.043 | 0.073 |
| 500 | verified_floor_tail | 1 | 500 | 0 | 0.046 | 0.073 |
| 500 | active_first | 1 | 1 | 1 | 0.001 | 0.007 |
| 501 | mechanical_tail | 2 | 501 | 501 | 0.063 | 0.130 |
| 501 | verified_floor_tail | 2 | 501 | 0 | 0.047 | 0.090 |
| 501 | active_first | 1 | 1 | 1 | 0.001 | 0.003 |
| 1000 | mechanical_tail | 2 | 1000 | 1000 | 0.033 | 0.095 |
| 1000 | verified_floor_tail | 2 | 1000 | 0 | 0.036 | 0.055 |
| 1000 | active_first | 1 | 1 | 1 | 0.001 | 0.001 |
| 10000 | mechanical_tail | 20 | 10000 | 10000 | 0.343 | 0.684 |
| 10000 | verified_floor_tail | 20 | 10000 | 0 | 0.189 | 0.276 |
| 10000 | active_first | 1 | 1 | 1 | 0.001 | 0.001 |
| 100000 | mechanical_tail | 200 | 100000 | 100000 | 2.422 | 2.972 |
| 100000 | verified_floor_tail | 200 | 100000 | 0 | 2.499 | 3.688 |
| 100000 | active_first | 1 | 1 | 1 | 0.000 | 0.001 |

确定性结论：页数与 reader 调用数恒为 `ceil(N / 500)`（`active_first` 恒为 1）；单页不超过 500 条；`active_first` 的扫描条数与决策次数不随 N 增长；`mechanical_tail` 与 `verified_floor_tail` 必须扫到快照末尾，扫描条数为 N。计时值仅代表上述环境，不作为跨环境硬门禁。

## 测量限制

- **不是 SQLite 基准**：读取器是内存数组夹具，镜像生产 `peekUnreadAfter` 的光标语义；不包含数据库连接、SQL 查询计划、行解码、冷加载或内存占用测量。生产冷读成本可能被存储层支配。
- **不测事件循环调度**：基准把 `yieldControl` 设为 async 空函数，因此不包含 `setImmediate`/定时器延迟；真实运行中让出控制权的成本取决于积压与事件循环负载。
- **小规模计时贴近分辨率**：N 较小或 `active_first` 的耗时接近 `performance.now()` 的分辨率且含 Promise/回调开销，p50/p95 有波动（例如 N=100 的 verified p95 为 0.171 ms，明显高于其 p50）。
- **计时内包含夹具记账**：reader 在计时区间内累计调用/返回行统计，`decide` 回调计数也计入；绝对值不能直接与生产吞吐对比。
- **单机单次运行**：51 个样本、5 次预热、一次运行；调度噪声与 CPU 频率变化未做隔离（未绑核、未禁用其他进程）。
- **快照前提**：实测中每次扫描传入 `highWaterId = N`。不传快照时，`verified` 模式在 N 恰为页大小整数倍时会多读一次空页来确定结束（当前实现观察，只说明调用契约，不构成性能承诺）。
- **合法性验证与基准分离**：基准只在计时之外验证一次确定性不变量；完整语义在 `test/engineering-cases-unit.mjs` 中验证，该测试使用内存夹具 reader，不连接真实存储。

## 剩余取舍

- **触发在末尾就是 O(N)**：mechanical 与 verified 需要读到触发/边界才能保证不遗漏；`active` 模式用 O(1) 探测换取"只要有未读就响应"的语义，二者面向不同会话状态，不能互相替代。
- **让出成本与吞吐**：每页一次 `await` 让出事件循环，利于公平性与失效响应，但会引入调度开销；批量大小是可调参数（默认 500），增大可减少让出次数、提高单页延迟与单页内存。
- **兼容旧 reader 的单页限制**：没有 `peekUnreadAfter` 的 reader 在积压超过一页时无法完整扫描；生产调用方应提供 cursor API。
- **扫描不负责消费**：消费、归档、已读落库以及"触发被撤回后重判"等编排语义需要完整运行时；公开案例只覆盖纯扫描边界。
- **分页读取与存储实现解耦**：公开案例不验证 SQLite 索引或 `beforeId` 在 SQL 层的下推；若将扫描逻辑接入存储实现，需要保持 `peekUnreadAfter` 的返回顺序、cursor 语义与过滤顺序。
