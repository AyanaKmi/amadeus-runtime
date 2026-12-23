// Subscription 独立数据库初始基线 DDL（component = 'subscriptions'，version 1）。
// 原 1 个带旧列对齐/回填的迁移收敛为单一完整初始定义；后续变更只能新增版本。
// 审核/运行历史仍由业务 retention 管理，不依赖旧迁移函数。

export const SUBSCRIPTION_BASELINE_DDL = `
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL,
  next_check_at TEXT NOT NULL,

  next_normal_check_at TEXT,
  last_check_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  origin_json TEXT NOT NULL DEFAULT '{}',
  scope_kind TEXT NOT NULL DEFAULT 'owner',
  scope_id TEXT NOT NULL DEFAULT '',
  actor_id TEXT NOT NULL DEFAULT 'owner',
  schedule_mode TEXT NOT NULL DEFAULT 'scheduled',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT, auto_paused_reason TEXT, auto_paused_at TEXT);

CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  source_index INTEGER NOT NULL,
  adapter TEXT NOT NULL,
  url TEXT NOT NULL,
  fetch_key TEXT,
  etag TEXT,
  last_modified TEXT,
  last_ok_at TEXT,
  anomaly_state TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  not_modified_count INTEGER NOT NULL DEFAULT 0,
  fetch_count INTEGER NOT NULL DEFAULT 0,
  content_key TEXT, failing_since TEXT, health_state TEXT, quarantine_reason TEXT, quarantine_at TEXT, next_probe_at TEXT, probe_attempts INTEGER NOT NULL DEFAULT 0, anomaly_streak INTEGER NOT NULL DEFAULT 0, anomaly_since TEXT, last_attempt_at TEXT, last_attempt_result TEXT, last_attempt_code TEXT, last_success_snapshot_at TEXT, anomaly_alerted_at TEXT, rebase_pending INTEGER NOT NULL DEFAULT 0);

CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  taken_at TEXT NOT NULL,
  normalize_version INTEGER NOT NULL DEFAULT 1,
  body TEXT NOT NULL,
  blocks_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  UNIQUE(source_id, taken_at)
);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  source_id TEXT,
  type TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  title TEXT,
  url TEXT,
  payload_json TEXT NOT NULL,
  analysis TEXT,
  priority INTEGER NOT NULL DEFAULT 50,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  claimed_at TEXT,
  notified_at TEXT,
  trace_id TEXT,

  snapshot_id TEXT,
  run_id TEXT,
  subscription_revision INTEGER,
  fetch_id TEXT,

  delivery_decision_json TEXT,
  delivery_decision_code TEXT,

  delivery_snapshot_id TEXT,

  schema_version INTEGER,
  event_kinds TEXT,
  dedupe_key TEXT NOT NULL UNIQUE,
  notify TEXT, notify_version INTEGER, delivery_cancelled INTEGER NOT NULL DEFAULT 0, delivery_receipt TEXT, event_scope_kind TEXT, retry_at TEXT, producer TEXT, decision_json TEXT, decision_code TEXT, model_mode TEXT, analysis_deadline TEXT, analysis_attempts INTEGER NOT NULL DEFAULT 0, capability_version TEXT, fence_at TEXT, receipt_late TEXT, eligible INTEGER);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  source_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  result TEXT NOT NULL,
  http_status INTEGER,
  bytes INTEGER,
  duration_ms INTEGER,
  error_code TEXT,
  error_message TEXT,

  trigger TEXT,
  fetch_id TEXT
);

CREATE TABLE subscription_revisions (
  subscription_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  definition_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (subscription_id, revision)
);

CREATE TABLE delivery_snapshots (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  chat_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'prepared',
  reason TEXT,
  message_ids_json TEXT,
  event_ids_json TEXT NOT NULL,
  subscription_ids_json TEXT NOT NULL,
  content_text TEXT,
  markdown_source TEXT,
  page_count INTEGER,
  page_ranges_json TEXT,
  page_manifest_json TEXT,
  link_text TEXT,
  overflow_count INTEGER NOT NULL DEFAULT 0,
  render_version TEXT
);

CREATE TABLE deadlines (
  subscription_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  deadline_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  start_at TEXT NOT NULL,
  start_local TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (subscription_id, deadline_id)
);

CREATE TABLE scope_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE TABLE subject_aliases (
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL, person_key TEXT,
  PRIMARY KEY (scope_kind, scope_id, alias)
);

CREATE TABLE scope_policies (
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  notify TEXT NOT NULL,
  allow_immediate INTEGER NOT NULL DEFAULT 0,
  upgrade_approval TEXT NOT NULL DEFAULT 'none',
  approved_at TEXT,
  approved_by TEXT,
  updated_at TEXT NOT NULL, notify_version INTEGER NOT NULL DEFAULT 0, digest_at TEXT, digest_weekday INTEGER, digest_timezone TEXT,
  PRIMARY KEY (scope_kind, scope_id)
);

CREATE TABLE module_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE subjects (
  subject_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE subject_identities (
  subject_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  external_id TEXT NOT NULL,
  label TEXT,
  scope_kind TEXT NOT NULL DEFAULT 'owner',
  scope_id TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL,
  PRIMARY KEY (subject_id, kind, external_id)
);

CREATE TABLE content_items (
  source_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  adapter TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'item',
  title TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  published_at TEXT,
  text TEXT NOT NULL DEFAULT '',
  data_json TEXT NOT NULL DEFAULT '{}',
  content_hash TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (source_id, item_key)
);

CREATE TABLE subscription_lifecycle (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    subscription_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    scope_kind TEXT NOT NULL DEFAULT 'owner',
    scope_id TEXT NOT NULL DEFAULT '',
    revision_before INTEGER,
    revision_after INTEGER,
    detail_json TEXT
  );

CREATE TABLE subscription_subjects (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    relation TEXT NOT NULL DEFAULT 'about',
    created_by TEXT NOT NULL DEFAULT 'owner',
    created_at TEXT NOT NULL
  );

CREATE TABLE subscription_acl (
    id TEXT PRIMARY KEY,
    resource_kind TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    actions_json TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active',
    granted_by TEXT NOT NULL,
    granted_at TEXT NOT NULL,
    revoked_at TEXT,
    account_platform TEXT,
    account_uid TEXT,
    account_snapshot_at TEXT
  );

CREATE TABLE notify_recipients (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    target_kind TEXT NOT NULL DEFAULT 'personal',
    target_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active',
    source TEXT NOT NULL DEFAULT 'self',
    granted_by TEXT NOT NULL,
    granted_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (subscription_id, person_id)
  );

CREATE TABLE subscription_upgrade_requests (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL,
    scope_kind TEXT NOT NULL,
    scope_id TEXT NOT NULL DEFAULT '',
    actor_id TEXT NOT NULL,
    from_mode TEXT,
    to_mode TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    requested_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by TEXT,
    applied_revision INTEGER,
    note TEXT
  );

CREATE INDEX idx_sources_sub ON sources(subscription_id);

CREATE INDEX idx_snapshots_source ON snapshots(source_id, taken_at DESC);

CREATE INDEX idx_events_sub ON events(subscription_id, detected_at DESC);

CREATE INDEX idx_events_status ON events(status);

CREATE INDEX idx_runs_sub ON runs(subscription_id, started_at DESC);

CREATE INDEX idx_delivery_snapshots_chat ON delivery_snapshots(chat_key, created_at DESC);

CREATE INDEX idx_deadlines_due ON deadlines(status, start_at);

CREATE INDEX idx_scope_audit ON scope_audit(scope_kind, scope_id, actor_id, action, at);

CREATE INDEX idx_aliases_subject ON subject_aliases(scope_kind, scope_id, subject_kind, subject_id);

CREATE INDEX idx_identities_external ON subject_identities(kind, external_id);

CREATE INDEX idx_content_items_sub ON content_items(subscription_id, published_at DESC);

CREATE INDEX idx_content_items_source ON content_items(source_id, last_seen_at DESC);

CREATE INDEX idx_content_items_key ON content_items(item_key);

CREATE INDEX idx_subs_scope ON subscriptions(scope_kind, scope_id, created_at);

CREATE INDEX idx_subs_actor ON subscriptions(scope_kind, scope_id, actor_id, created_at);

CREATE INDEX idx_subs_due ON subscriptions(next_check_at, id)
    WHERE enabled = 1 AND deleted_at IS NULL AND schedule_mode != 'on-demand';

CREATE INDEX idx_aliases_person ON subject_aliases(person_key);

CREATE INDEX idx_events_detected_scope ON events(detected_at DESC, event_scope_kind);

CREATE INDEX idx_events_status_detected ON events(status, detected_at DESC);

CREATE INDEX idx_lifecycle_sub ON subscription_lifecycle(subscription_id, at);

CREATE INDEX idx_lifecycle_scope ON subscription_lifecycle(scope_kind, scope_id, at);

CREATE UNIQUE INDEX idx_subjects_pair ON subscription_subjects(subscription_id, subject_id);

CREATE INDEX idx_acl_person ON subscription_acl(person_id, state);

CREATE INDEX idx_acl_resource ON subscription_acl(resource_kind, resource_id, state);

CREATE INDEX idx_recipients_person ON notify_recipients(person_id, state);

CREATE INDEX idx_recipients_sub ON notify_recipients(subscription_id, state);

CREATE INDEX idx_upgrade_state ON subscription_upgrade_requests(state, expires_at);

CREATE INDEX idx_upgrade_sub ON subscription_upgrade_requests(subscription_id, state);
`;
