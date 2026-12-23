# 工程案例与复现基准

两个工程案例均可用合成数据离线复现，无需网络、数据库文件、模型或外部渠道。

`wake-scan.js` 使用同源源码，`context-identity.js` 是包含公开 overlays 的派生实现。来源差异见[源码来源说明](../architecture/source-migration.md)。

| 案例 | 主题 | 公开源码入口 | 正确性验证 | 性能基准 | 文档 |
|---|---|---|---|---|---|
| 有界未读扫描 | 数据结构 / 分页 / 积压唤醒 | `src/bot/chat/wake-scan.js` | `test/engineering-cases-unit.mjs` | `benchmarks/run.mjs` | [wake-scan-pagination.md](wake-scan-pagination.md) |
| Run / Invocation Context identity | 可靠性 / 一致性 / 隔离 | `src/runtime/context-identity.js` | `test/engineering-cases-unit.mjs` | 不适用（无规模相关路径） | [run-context-identity.md](run-context-identity.md) |

## 复现命令

在仓库根目录、Node.js（>= 22.5）下直接运行，无需安装依赖：

```sh
node test/engineering-cases-unit.mjs     # 正确性测试：18 项检查
node benchmarks/run.mjs                  # 性能基准：输出 JSON 报告
node benchmarks/run.mjs --out report.json --samples 51 --warmup 5
```

根 `package.json` 提供等价的脚本别名（以当时文件为准）：

```sh
npm run test:engineering
npm run benchmark
```

正确性测试与性能基准相互独立：`test/engineering-cases-unit.mjs` 覆盖语义、边界与故障路径；`benchmarks/run.mjs` 只测有界扫描在合成积压上的扫描边界与耗时，并在计时之外做一次结果校验。

## 确定性指标与耗时

两个案例都把**确定性指标**作为主要比较依据：

- 扫描页数、读取器调用次数、扫描条目数、决策次数、页大小上界、结果来源条目、高水位边界、调用信号是否独立、根上下文的属性形状。
- 墙钟耗时（p50 / p95）只是特定机器与 Node 版本下的观测值，随环境变化，不作为跨环境硬门禁。

基准结果会记录 Node 版本、平台、CPU 与测量参数。不要把本目录或基准报告中的某次耗时当作跨机器性能承诺。

## 来源与边界

- `src/bot/chat/wake-scan.js` 与上游运行时的分页扫描模块同源，内容与导出符号一致。
- `src/runtime/context-identity.js` 以上游上下文身份 helper 为源，合并公开 overlays 扩展后作为公开派生实现保留（不再声明为逐字同源）。
- `test/engineering-cases-unit.mjs`、`benchmarks/**` 和本目录文档是面向公开仓库编写的验证与说明。合成读取器镜像了生产光标读取器的语义（按 local id 有序、二分跳过游标、前向收集、跳过 read/self、受 limit 与 beforeId 约束），但不是 SQLite 存储实现。
- 完整运行时的编排器、已读落库、模型调用、工具执行与渠道生命周期不在本目录范围内。相关集成验证需要完整运行时，公开案例只承诺这里声明的纯函数契约。
