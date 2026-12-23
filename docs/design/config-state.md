# 配置存储契约

运行时从 SQLite 读取配置。`config_current` 保存当前值，`config_revisions` 记录修订。

- **打开存储**　调用方必须显式提供 `file` 或 `dataDir`。
- **导出与恢复**　由调用方显式调用 `json-migration.js`。`config.json` 不作为运行时配置后端。

## 目录

- `src/storage/config/contract.js`：写入错误与受信生产状态标记；
- `src/storage/config/scalar.js`：按点路径读取配置标量；
- `src/storage/config/schema.js`：`config_current` / `config_revisions` SQLite schema 与版本升级；
- `src/storage/config/repository.js`：配置当前权威/修订仓储、CAS 提交与完整性报告；
- `src/storage/config/state.js`：`SqliteConfigState` 配置状态机；
- `src/storage/config/secrets.js`：敏感路径识别、历史修订脱敏与加盐摘要；
- `src/storage/config/version.js`：内容版本指纹 `sha256-v1-*`；
- `src/storage/config/json-migration.js`：全量/脱敏导出与恢复辅助（非运行时配置后端）；
- `src/storage/config/index.js`：SQLite 配置存储打开/升级/组装入口；
- `src/storage/baseline-identity.js`：新库基线标识的单一常量来源。

## 写入错误与收据

`contract.js`：

- `ConfigWriteError` 携带固定错误码、写入收据 `receipt` 与 HTTP 风格状态码；
- `configWriteFailure(error)` 仅将 `ConfigWriteError` 投影为可返回给调用方的结构化失败对象，其他错误返回 `null`。

设计目的：写入口统一返回确定错误码与有界收据，避免把内部异常细节直接暴露给上层或调用方。

## 受信生产状态

`contract.js` 使用一个进程内 `Symbol` 标记受信生产状态：

- `TRUSTED_PRODUCTION_STATE`；
- `markTrustedProductionState(target)`：给可信实现打标；
- `isTrustedProductionState(value)`：要求对象带标记且实现 `read()` 与 `inspectPersisted()`。

普通对象无法仅靠结构冒充受信状态，用于区分真正的生产配置源与任意传入对象。

## 标量读取

`scalar.js` 的 `readConfigScalar(source, dottedPath, fallback)` 按点路径安全读取嵌套配置值，找不到时返回 fallback。

## SQLite 配置存储

- `config_current` 只保留一行权威配置与指针；`config_revisions` 追加式保存历史；
- 历史修订不复制明文敏感叶子，只保留脱敏结构、路径是否存在与加盐摘要；
- `ConfigRepository` 以 revision + production_version 双 CAS 事务提交；
- `SqliteConfigState` 提供 `read()` / `transact()` / `inspectPersisted()` / `getProductionVersion()` 语义并标记为受信生产状态；
- `index.js` 是显式打开/升级入口；新空目录可初始化默认配置，schema 不兼容或损坏的数据库在写入前 fail-closed；
- `json-migration.js` 仅保留显式全量/脱敏导出与恢复辅助，导出报告不输出密钥值。

## 存储完整性配套

- `src/storage/backup.js`、`integrity.js`、`observability.js` 与 `src/storage/lifecycle/` 提供备份/恢复、完整性检查、容量投影与保守生命周期治理；设计与边界见 [模块地图](../module-map.md)。

## 当前未包含

- 应用层配置装配与运行时服务；
- 配置管理 CLI / HTTP 控制面与完整多进程写协调。
