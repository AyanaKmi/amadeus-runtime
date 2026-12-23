// 用户印象记忆初始基线（component = 'memory'，version 1）。
//
// 权威单位：一个成员一条记录；印象历史 append-only；来源引用与读模型为独立表。

import { defineMigration } from '../migrations.js';
import { memberKeyFor } from '../../bot/memory/model.js';

const MEMORY_BASELINE_DDL = `
CREATE TABLE memory_members (
  chat_key text not null,
  member_key text not null,
  user_id text not null default '',
  name text not null default '',
  revision integer not null,
  updated_at integer not null,
  last_consolidated_at integer not null default 0,
  member_json text not null check (json_valid(member_json)),
  primary key (chat_key, member_key)
) strict;

CREATE TABLE memory_chat_meta (
  chat_key text not null primary key,
  last_consolidated_at integer not null default 0,
  updated_at integer not null
) strict;

CREATE TABLE memory_impressions (
  chat_key text not null,
  member_key text not null,
  user_id text not null default '',
  digest text not null,
  seq integer not null,
  content text not null,
  created_at integer not null,
  first_seen_at integer not null,
  ended_at integer,
  active integer not null default 1 check (active in (0,1)), scope_id text, scope_ids_json text check (scope_ids_json is null or json_valid(scope_ids_json)), cross_scope integer not null default 0 check (cross_scope in (0,1)),
  primary key (chat_key, member_key, digest)
) strict;

CREATE TABLE memory_impression_refs (
  impression_id text not null,
  person_id text not null,
  platform text not null,
  platform_uid text not null,
  chat_key text not null,
  scope_kind text not null,
  scope_id text not null default '',
  evidence_ref text,
  link_revision integer,
  state text not null default 'active' check (state in ('active','pending_review')),
  created_at integer not null,
  primary key (impression_id, person_id)
) strict;

CREATE TABLE memory_impression_profile (
  chat_key text not null,
  member_key text not null,
  revision integer not null,
  stable_json text not null check (json_valid(stable_json)),
  recent_json text not null check (json_valid(recent_json)),
  candidates_json text not null default '[]' check (json_valid(candidates_json)),
  updated_at integer not null,
  last_confirmed_at integer not null default 0,
  source text not null default 'derived',
  primary key (chat_key, member_key)
) strict;

CREATE TABLE memory_update_state (
  chat_key text not null primary key,
  last_message_at integer not null default 0,
  last_update_at integer not null default 0,
  last_stable_at integer not null default 0,
  last_status text not null default 'idle',
  last_error text,
  last_watermark_json text not null default '{}' check (json_valid(last_watermark_json)),
  daily_date text not null default '',
  daily_count integer not null default 0,
  next_eligible_at integer not null default 0,
  running_since integer,
  updated_at integer not null
) strict;

CREATE INDEX idx_memory_members_user on memory_members(user_id, updated_at desc);

CREATE INDEX idx_memory_members_chat_updated on memory_members(chat_key, updated_at desc);

CREATE INDEX idx_memory_impressions_active on memory_impressions(chat_key, member_key, active, created_at);

CREATE INDEX idx_memory_impressions_user on memory_impressions(user_id, active, created_at desc);

CREATE INDEX idx_memory_impression_refs_person on memory_impression_refs(person_id, state, created_at desc);

CREATE INDEX idx_memory_impression_refs_account on memory_impression_refs(platform, platform_uid, state);

CREATE INDEX idx_memory_impression_refs_chat on memory_impression_refs(chat_key, state);

CREATE INDEX idx_memory_profile_updated on memory_impression_profile(chat_key, updated_at desc);

CREATE INDEX idx_memory_impressions_scope on memory_impressions(chat_key, scope_id);
`;

const MEMORY_BASELINE_TABLES = ['memory_members', 'memory_chat_meta', 'memory_impressions',
  'memory_impression_refs', 'memory_impression_profile', 'memory_update_state'];

export const MEMORY_MIGRATIONS = Object.freeze([
  defineMigration({
    component: 'memory',
    version: 1,
    id: 'memory:1:baseline',
    sql: MEMORY_BASELINE_DDL,
    verify: db => {
      const rows = db.prepare(
        `select name from sqlite_master where type='table' and name in (${MEMORY_BASELINE_TABLES.map(() => '?').join(',')})`,
      ).all(...MEMORY_BASELINE_TABLES);
      if (rows.length !== MEMORY_BASELINE_TABLES.length) {
        throw new Error(`memory@1 verify: expected ${MEMORY_BASELINE_TABLES.length} tables, got ${rows.length}`);
      }
      const refs = db.prepare("select sql from sqlite_master where type='table' and name='memory_impression_refs'").get();
      if (!/state\s+in\s*\(\s*'active'\s*,\s*'pending_review'\s*\)/i.test(String(refs?.sql ?? ''))) {
        throw new Error('memory@1 verify: refs state check missing');
      }
    },
  }),
]);

export const MEMORY_TABLES = Object.freeze([...MEMORY_BASELINE_TABLES]);

export const MEMORY_IMPRESSION_LIMIT = 20;
export const MEMORY_CONTENT_LIMIT = 300;

export function memberKeyOf(userId, name = '') {
  return memberKeyFor(userId, name);
}
