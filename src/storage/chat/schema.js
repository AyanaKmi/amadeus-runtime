// Chat / Message SQLite 初始基线（component = 'chat'，baseline version 1）。
//
// 消息身份 = (chat_key, local_id)；mid 可空且不唯一；排序按 local_id。
// 原 chat@1..@4 已收敛为单一完整初始定义，后续变更只能新增版本。

import { defineMigration } from '../migrations.js';

export const CHAT_SCHEMA_VERSION = 1;

export const CHAT_KINDS = Object.freeze(['group', 'private', 'other']);

/** chat_key → kind（真实数据只有 group:/private: 两种前缀）。 */
export function chatKindOf(chatKey) {
  const value = String(chatKey ?? '');
  if (value.startsWith('group:')) return 'group';
  if (value.startsWith('private:')) return 'private';
  return 'other';
}

/** 列字段（以及压缩信封）之外的字段一律进 extra_json。 */
export const MESSAGE_COLUMN_KEYS = Object.freeze([
  'id', 'mid', 'ts', 'senderId', 'senderName', 'text', 'self', 'read',
  'recalled', 'isPoke', 'atMe', 'atNames', 'origin', 'contextEligible',
  'directText', 'reply', 'media',
]);

const CHAT_BASELINE_DDL = `
CREATE TABLE chats (
  chat_key text not null primary key,
  kind text not null check (kind in ('group','private','other')),
  next_local_id integer not null default 1 check (next_local_id >= 1),
  last_human_id integer,
  last_human_at integer,
  deletion_watermark integer not null default 0 check (deletion_watermark >= 0),
  deleted_local_ids_json text check (deleted_local_ids_json is null or json_valid(deleted_local_ids_json)),
  created_at integer not null,
  updated_at integer not null,
  source_path text,
  source_hash text,
  imported_at integer
) strict;

CREATE TABLE chat_messages (
  chat_key text not null references chats(chat_key) on delete cascade,
  local_id integer not null,
  mid any,
  ts integer not null,
  sender_id text not null,
  sender_name text not null,
  text text not null,
  self integer not null check (self in (0,1)),
  read integer not null check (read in (0,1)),
  recalled integer check (recalled is null or recalled in (0,1)),
  is_poke integer check (is_poke is null or is_poke in (0,1)),
  at_me_state text check (at_me_state is null or at_me_state in ('null','true','false')),
  at_names_json text check (at_names_json is null or json_valid(at_names_json)),
  origin text,
  context_eligible integer check (context_eligible is null or context_eligible in (0,1)),
  direct_text text,
  reply_json text check (reply_json is null or json_valid(reply_json)),
  media_json text check (media_json is null or json_valid(media_json)),
  extra_json text check (extra_json is null or json_valid(extra_json)),
  payload_version integer not null default 1,
  primary key (chat_key, local_id)
) strict;

CREATE TABLE forward_records (
  id integer primary key,
  chat_key text not null references chats(chat_key) on delete cascade,
  mid integer not null,
  resid text,
  forwarder_name text,

  fetch_status text not null default 'pending' check (fetch_status in ('pending','running','succeeded','failed','deferred')),
  fetch_attempt_count integer not null default 0,
  fetch_started_at integer,
  fetch_lease_until integer,
  fetch_error_code text,

  snapshot_status text not null default 'none' check (snapshot_status in ('none','complete','partial','empty')),
  snapshot_gzip blob,
  snapshot_hash text,
  snapshot_schema_version integer not null default 1,

  source_node_total integer,
  snapshot_node_count integer not null default 0,
  readable_node_count integer not null default 0,
  excluded_node_count integer not null default 0,
  truncated_node_count integer not null default 0,
  content_complete integer not null default 0 check (content_complete in (0,1)),

  time_start integer,
  time_end integer,

  participant_stats_json text check (participant_stats_json is null or json_valid(participant_stats_json)),
  identity_state text not null default 'unknown' check (identity_state in ('self-all','self-partial','self-none','unknown')),
  identity_matched integer,
  identity_checked integer,

  summary_status text not null default 'pending' check (summary_status in ('pending','running','done','failed','skipped')),
  summary_json text check (summary_json is null or json_valid(summary_json)),
  summary_text text,
  summary_model text,
  summary_prompt_version text,
  summary_version integer not null default 1,
  summary_input_hash text,

  summary_attempt_count integer not null default 0,
  summary_started_at integer,
  summary_lease_until integer,
  summary_error_code text,
  summary_next_attempt_at integer,

  search_text text,

  created_at integer not null,
  updated_at integer not null,
  deleted_at integer,

  unique(chat_key, mid)
) strict;

CREATE TABLE outbound_ledger (
  chat_key text not null,
  day text not null,
  source text not null,
  messages integer not null default 0 check (messages >= 0),
  chars integer not null default 0 check (chars >= 0),
  updated_at integer not null,
  primary key (chat_key, day, source)
) strict;

CREATE TABLE chat_read_rules (
  rule_id text not null primary key,
  chat_key text not null,
  kind text not null check (kind in ('floor','range','next')),
  payload_json text not null check (json_valid(payload_json)),
  label text,
  created_by text not null,
  created_at integer not null,
  expires_at integer,
  status text not null default 'active' check (status in ('active','consumed','cancelled','expired')),
  revision integer not null default 1,
  updated_at integer not null
) strict;

CREATE INDEX idx_chat_messages_mid on chat_messages(chat_key, mid);

CREATE INDEX idx_chat_messages_ts on chat_messages(chat_key, ts);

CREATE INDEX idx_chat_messages_unread on chat_messages(chat_key, read, self);

CREATE INDEX idx_forward_records_chat_time on forward_records(chat_key, time_start desc);

CREATE INDEX idx_forward_records_fetch on forward_records(fetch_status, fetch_lease_until);

CREATE INDEX idx_forward_records_summary on forward_records(summary_status, summary_next_attempt_at);

CREATE INDEX idx_outbound_ledger_day on outbound_ledger(day);

CREATE INDEX idx_chat_read_rules_active on chat_read_rules(chat_key, status, expires_at);
`;

export const CHAT_MIGRATIONS = Object.freeze([
  defineMigration({
    component: 'chat',
    version: 1,
    id: 'chat:1:baseline',
    sql: CHAT_BASELINE_DDL,
    verify: db => {
      const names = ['chats', 'chat_messages', 'forward_records', 'outbound_ledger', 'chat_read_rules'];
      const rows = db.prepare(
        `select name from sqlite_master where type='table' and name in (${names.map(() => '?').join(',')})`,
      ).all(...names);
      if (rows.length !== names.length) throw new Error(`chat@1 verify: expected ${names.length} tables, got ${rows.length}`);
      const strict = db.prepare(
        `select count(*) as c from pragma_table_list where name in (${names.map(() => '?').join(',')}) and strict = 1`,
      ).get(...names);
      if (Number(strict.c) !== names.length) throw new Error(`chat@1 verify: STRICT tables ${strict.c}/${names.length}`);
      const fk = db.prepare('pragma foreign_key_list(chat_messages)').all().find(row => row.table === 'chats');
      if (!fk) throw new Error('chat@1 verify: chat_messages→chats foreign key missing');
    },
  }),
]);

export const CHAT_TABLES = Object.freeze(['chats', 'chat_messages', 'forward_records', 'outbound_ledger', 'chat_read_rules']);
