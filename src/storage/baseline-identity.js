// 发行前重建后的数据库基线身份（写入 db_meta.schema_baseline）。
// 这里只是基线身份常量，不是 Schema 定义；Schema 仍由各领域 schema 模块注册。
export const SCHEMA_BASELINE = 'ma04-e3b1-1';
export const SCHEMA_BASELINE_META_KEY = 'schema_baseline';
