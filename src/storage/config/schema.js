// Config SQLite Schema（S3b-C，component = 'config'）。
//
// 设计边界（见 internal schema design notes）：
// - `effective_json` 是完整配置内容的权威表示；不把 Prompt/工具/Bot 字段拆成列。
//   投影列只保留真实消费者与诊断需要的最小事实（revision、内容版本、序号、来源）。
// - `config_current` 恰好一行（固定 id='default'）：当前权威指针 + 完整可运行配置。
// - `config_revisions` 追加式历史：**不含明文凭据**（`secret_policy='redacted-v1'`），
//   只保留去掉敏感叶子后的结构 + 每路径“是否存在 + 加盐摘要”。
//   因此历史 Revision 是审计/对比用，不是完整可回退快照；完整恢复只有
//   `config_current`（导出为 `full` 模式）。
// - Revision 使用 UUID 文本（沿用既有 `randomUUID()` 语义），`seq` 提供单调顺序；
//   `production_version` 沿用既有 `sha256-v1-<sha256(formatted text)>` 内容身份。

import { defineMigration } from '../migrations.js';

export const CONFIG_SCHEMA_VERSION = 1;
export const CONFIG_ID = 'default';
export const SECRET_POLICY = 'redacted-v1';

const CONFIG_DDL = `
create table config_current (
  config_id text not null primary key check (config_id = 'default'),
  revision text not null,
  seq integer not null check (seq >= 1),
  parent_revision text,
  production_version text not null,
  schema_version integer not null default 1,
  effective_json text not null check (json_valid(effective_json)),
  secret_salt text not null,
  secret_paths_json text check (secret_paths_json is null or json_valid(secret_paths_json)),
  payload_bytes integer not null,
  origin text not null,
  source text not null,
  updated_at integer not null
) strict;

create table config_revisions (
  rev_id text not null primary key,
  seq integer not null unique check (seq >= 1),
  parent_rev_id text,
  production_version text not null,
  schema_version integer not null,
  effective_json text not null check (json_valid(effective_json)),
  secrets_json text check (secrets_json is null or json_valid(secrets_json)),
  secret_policy text not null check (secret_policy in ('redacted-v1','none')),
  digest text not null,
  origin text not null,
  source text not null,
  created_at integer not null
) strict;

create index idx_config_revisions_created on config_revisions(created_at desc, seq desc);
`;

const VERIFY = db => {
  const tables = ['config_current', 'config_revisions'];
  const rows = db.prepare(
    `select name from sqlite_master where type='table' and name in (${tables.map(() => '?').join(',')})`,
  ).all(...tables);
  if (rows.length !== tables.length) throw new Error(`config@1 verify: expected ${tables.length} tables, got ${rows.length}`);
  const strict = db.prepare(
    `select count(*) as c from pragma_table_list where name in (${tables.map(() => '?').join(',')}) and strict = 1`,
  ).get(...tables);
  if (Number(strict.c) !== tables.length) throw new Error(`config@1 verify: STRICT tables ${strict.c}/${tables.length}`);
  const index = db.prepare("select name from sqlite_master where type='index' and name='idx_config_revisions_created'").get();
  if (!index) throw new Error('config@1 verify: missing idx_config_revisions_created');
  const uniqueness = db.prepare('select count(*) as c from pragma_index_list(\'config_revisions\') where "unique" = 1').get();
  if (Number(uniqueness.c) < 2) throw new Error('config@1 verify: seq unique index missing');
};

export const CONFIG_MIGRATIONS = Object.freeze([
  defineMigration({
    component: 'config',
    version: 1,
    id: 'config:1:current-and-revisions',
    sql: CONFIG_DDL,
    verify: VERIFY,
  }),
]);

export const CONFIG_TABLES = Object.freeze(['config_current', 'config_revisions']);
