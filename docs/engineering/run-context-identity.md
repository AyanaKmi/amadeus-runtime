# 工程案例：Run / Invocation Context identity

先核对 Run 与 Invocation 的身份隔离，再查看性能基准。正确性与耗时分别验证。

- 公开源码：`src/runtime/context-identity.js`
- 正确性测试：`test/engineering-cases-unit.mjs`（context-identity 分组）
- 性能基准：不适用（无规模相关循环；单次调用只做 O(1) 属性转发与 Proxy 构造）

## 问题现象

同一次 Run 可能连续发起多个工具调用，每个调用有独立的取消/超时信号；而 Run 级状态（例如执行容量计数、提醒尝试记录、去重状态）通常用 `WeakMap` 以 Run Context 为键保存。若每个调用直接拿到不同对象、或把调用信号写回共享 Context，会出现真实故障：

1. **Run 状态分裂**：调用层为每个工具创建了新 Context 对象，`WeakMap.get(invokeCtx)` 读不到 Run 级状态，导致容量计数、去重或已尝试的副作用记录按调用各算一份。
2. **同级调用互相取消**：多个工具共享同一个 Context 上的 `runSignal`，一个调用超时/取消后，其他仍在运行的同级调用一起被中断，或反过来 Run 取消无法传播到调用。
3. **调用的写入污染 Run**：工具或中间件执行 `ctx.runSignal = localSignal`、`delete ctx.runSignal` 或 `Object.defineProperty`，把共享 Context 的 Run 信号替换掉，影响后续调用。
4. **序列化/枚举变化**：为隔离信号而在 Context 上挂隐藏字段或改变 `ownKeys`，会改变日志、序列化或指纹；对冻结对象使用 Proxy 时，若 `get` 陷阱为不可配置、不可写属性返回不同值，会直接抛 `TypeError`。

## 复现方式

```sh
node test/engineering-cases-unit.mjs
```

context-identity 分组的 8 项检查覆盖：同一 Run 的兄弟视图与嵌套视图解析到同一根；普通读写/删除/定义透传；不同 Run 隔离；以根为键的 `WeakMap` 状态在多个视图间共享；调用信号相互独立、Run 取消通过组合信号传播；`runSignal` 覆盖只读且不产生可见字段；无信号/无 `runSignal` 的兼容直通；冻结根、不可配置可写属性、访问器属性、冻结且无 `runSignal` 的根都遵守 Proxy 不变量；Run 结束/重放与新 Run 的状态隔离。

最小调用形态（信号组合由调用方完成，本 helper 不负责组合）：

```js
import { createInvocationContext, runContextOf } from './src/runtime/context-identity.js';

// 根 Context 每个 Run 一个；runSignal 是 Run 级取消信号。
const root = { chatKey: 'group:synthetic', runSignal: runController.signal };

// 每次工具调用传入"Run 信号 + 调用局部信号"的组合结果。
const callSignal = AbortSignal.any([runController.signal, callController.signal]);
const view = createInvocationContext(root, callSignal);

view.runSignal;          // callSignal（读取覆盖）
view.chatKey;            // 'group:synthetic'（普通属性透传）
runContextOf(view);      // root：所有 Run 级 WeakMap 状态都以此对象为键
runContextOf(root);      // root
```

## 根因

- 状态归属与调用隔离是两个不同层次：Run 级状态必须绑定到稳定的根对象；调用级取消只应覆盖在视图的 `runSignal` 上，不能复制 Context 再分散状态键。
- 共享 Context 上的 `runSignal` 是 Run 信号，不能作为调用信号的写入口。需要一个按调用创建的 Proxy 视图：读取 `runSignal` 返回调用组合信号，写入/删除/定义被抑制；其他属性操作透传到根。
- JavaScript Proxy 有强制不变量：当根上的 `runSignal` 是不可配置、不可写的数据属性（例如冻结对象），`get` 陷阱不能返回别的值；`set/deleteProperty/defineProperty` 陷阱也不能谎报成功。必须区分"可覆盖"与"不可覆盖"的根属性形态，否则会在冻结 Context 上抛错或实际改写根。

## 实现限制与公开案例边界

- 本模块只提供 `runContextOf` 与 `createInvocationContext` 两个 helper；Run 信号与调用信号的组合、超时、`AbortController` 的生命周期由调用方负责（测试中用 `AbortSignal.any` 模拟真实调用方）。
- 视图到根的映射是模块级 `WeakMap`，不暴露字段、不保存强引用；视图随引用消失后可达性由 GC 管理。本案例只验证行为隔离，不测 GC 或内存泄漏。
- 工具执行前守卫、`prepare → execute` 复核、同批工具执行与 `runAgent` 的多轮集成不在公开仓库中；公开案例只验证 helper 契约，不声称覆盖完整工具调用链。
- 模块不把视图登记为根：对视图再次创建视图（嵌套视图）仍解析到最初根；但对普通 Proxy 对象的通用拦截依赖目标默认行为，公开案例只验证自带视图与普通对象的组合。

## 设计方案

`src/runtime/context-identity.js` 的结构：

- `runContextOf(ctx)`：对象/函数则查 `invocationRoots.get(ctx) ?? ctx`；非对象原样返回。嵌套视图因为其映射直接指向根，所以一次查找即可归一到根。
- `createInvocationContext(ctx, signal)`：
  - `ctx` 非对象时以 `{}` 为 target；无 `signal` 且 target 上没有 `runSignal` 时直接返回 target（保持旧调用对象的身份不变）。
  - `effectiveSignal = signal ?? target.runSignal`；`root = runContextOf(target)`；构造 Proxy，并把 `view → root` 写入 `invocationRoots`。
  - `get`：非 `runSignal` 直接 `Reflect.get`；`runSignal` 先看根属性描述符：若是不可配置、不可写的数据属性则返回根的实际值（保证不抛 `TypeError`）；若是无 getter 的不可配置访问器返回 `undefined`；否则返回 `effectiveSignal`。
  - `set`：非 `runSignal` 透传 `Reflect.set(object, key, value, object)`；`runSignal` 不写根：属性不存在时返回根是否可扩展；不可配置数据属性只在可写时报告成功；不可配置访问器只在有 setter 时报告成功；可配置属性返回成功（抑制写入）。
  - `deleteProperty`：非 `runSignal` 透传；`runSignal` 在属性存在且不可配置或根不可扩展时返回 `false`，否则返回 `true`（抑制删除）。
  - `defineProperty`：非 `runSignal` 透传；`runSignal` 先与根描述符做兼容性判断（配置性、可枚举性、数据/访问器类型、值是否相同、可写性），不兼容返回 `false`，兼容则报告成功但不改动根。
  - 不定义 `ownKeys` / `getOwnPropertyDescriptor` 陷阱：枚举、序列化与属性描述符都来自根，不会出现隐藏字段。
- 信号隔离：每个调用传入的组合信号不同，视图的 `runSignal` 返回各自调用信号；Run 信号本身不被调用方写回。调用局部信号 abort 只影响对应视图；Run 信号 abort 通过组合信号传播到所有未结束视图，但不影响调用局部控制器。

## 实际代码入口

- `src/runtime/context-identity.js`：`runContextOf`、`createInvocationContext`。
- 测试：`test/engineering-cases-unit.mjs` 中 8 个 `context-identity:` 检查（使用 `node:assert/strict`，纯内存对象与 `AbortController`，无临时目录、网络或外部进程）。

## 实测结果（Node.js 24.x，Windows x64，2026-12-18）

`node test/engineering-cases-unit.mjs` 退出码 0，18 项检查全部通过（context-identity 8 项）：

| 检查 | 结果 |
|---|---|
| 同一根的兄弟/嵌套视图解析一致；普通写、嵌套对象写、删除、定义透传 | PASS |
| 以根为键的 `WeakMap` 计数在 3 个兄弟视图 + 1 个嵌套视图上合计为 4；同字段的不同 Run 键互不可见 | PASS |
| 两个调用的组合信号互不影响；调用 abort 不改变根 Run 信号；Run abort 传播到视图且不 abort 调用局部控制器 | PASS |
| `runSignal` 的 set/delete/define 都不改根；`Object.keys`、`getOwnPropertyNames`、`JSON.stringify` 与根一致；无 `runSignal` 的根不会多出字段 | PASS |
| 无信号且根无 `runSignal` 时返回原对象；只有 `runSignal` 时仍创建视图且写入被抑制 | PASS |
| 冻结根：读取 `runSignal` 返回根值不抛错；set/delete/不兼容 define 抛 `TypeError`；兼容 define 不改根；普通属性写入自然失败 | PASS |
| 不可配置可写根允许读取覆盖但写/删被抑制；不可配置访问器根同样安全；冻结且无 `runSignal` 的根读取虚拟信号、写入抛错且根不变 | PASS |
| 重放时新视图仍绑定同一根；同字段新 Run 无旧状态；视图不解析到自身；无隐藏枚举字段 | PASS |

这是确定性行为验证，不包含耗时数字。

## 测量限制

- **不测 GC/内存**：`invocationRoots` 是 `WeakMap`（按构造为弱引用），但本案例没有运行 `--expose-gc` 的回收断言；"Run 结束后视图可回收"属于代码结构结论，不是本测试的测后事实。
- **不测完整调用链**：没有 `executeTool`、`runAgent`、工具守卫、超时、取消竞态或多轮模型交互；这些需要完整运行时，不在公开仓库。
- **组合信号由测试构造**：`AbortSignal.any` 在测试中模拟调用方的信号组合；helper 本身不组合信号、不创建 `AbortController`。
- **环境边界**：冻结属性上的 Proxy 不变量行为由 ECMAScript 规范定义，测试在 Node.js 24.x（Windows x64）上通过；其他符合规范的运行时理论上一致，但未在本案例中矩阵验证。
- **不验证内部注册表**：没有检查模块级 `WeakMap` 的实际条目数或符号键；只通过行为（不泄漏字段、不同 Run 隔离）间接验证。

## 剩余取舍

- **调用方必须正确组合信号**：`createInvocationContext(root, combinedSignal)` 传入什么就读取/暴露什么；只传 Run 信号会失去调用级隔离，只传局部信号会失去 Run 取消传播（本 helper 不替调用方兜底）。
- **根上的 `runSignal` 被抑制写回**：如果未来某调用方真的需要更新 Run 级信号，应替换根对象并开启新 Run，而不是在视图上写 `runSignal`；当前契约把视图上的写/删/定义定义为读覆盖的副作用抑制。
- **不可配置不可写根的读取无法覆盖**：冻结根的 `view.runSignal` 返回根的实际值而不是调用信号，这是 Proxy 不变量的要求；调用方若要给每次调用传独立取消信号，应避免把根 `runSignal` 冻结为不可写属性，或不要在冻结根上依赖调用级 `runSignal` 覆盖。
- **O(1) 但非零开销**：每次调用都会构造 Proxy 并做一次描述符查询；相对于工具执行成本可忽略，但若在高频热路径上为每个对象创建视图仍需评估。公开案例没有提供微基准，也不建议据此做性能承诺。
- **与完整运行时的边界**：工具守卫的状态一致性、Invocation 取消时底层执行容量占位、Run 结束后状态释放等集成语义依赖完整运行时；后续若公开这些模块，应复用本 helper 的契约并补充相应集成测试。
