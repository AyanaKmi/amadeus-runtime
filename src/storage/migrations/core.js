// 基础设施初始基线（component = 'core'，baseline version 1）。
//
// 发行前重建基线：由原 core@1..@4 收敛为单一完整初始定义；后续变更只能新增版本。
// 包含基础设施表、存储观测、身份/审计/谱系/Artifact 与维护控制。

import { defineMigration } from '../migrations.js';

const CORE_BASELINE_DDL = `
CREATE TABLE db_meta (
  key text not null primary key,
  value text not null
) strict;

CREATE TABLE storage_instances (
  instance_id text not null primary key,
  data_dir text not null,
  created_at integer not null,
  app_version text,
  layout integer not null default 1
) strict;

CREATE TABLE maintenance_locks (
  task text not null primary key,
  run_id text not null,
  expires_at integer not null
) strict;

CREATE TABLE maintenance_runs (
  id text not null primary key,
  task text not null,
  status text not null check (status in ('running','ok','partial','failed','unknown')),
  started_at integer not null,
  finished_at integer,
  cursor_json text check (cursor_json is null or json_valid(cursor_json)),
  scanned integer not null default 0,
  changed integer not null default 0,
  error_code text,
  dry_run integer not null default 0 check (dry_run in (0,1))
) strict;

CREATE TABLE storage_metrics (
  taken_at integer not null,
  metric text not null,
  target text not null,
  value real not null,
  primary key (taken_at, metric, target)
) strict;

CREATE TABLE storage_events (
  id integer primary key autoincrement,
  at integer not null,
  level text not null check (level in ('info','warn','error')),
  kind text not null,
  code text,
  target text,
  detail_json text check (detail_json is null or json_valid(detail_json))
) strict;

CREATE TABLE lineage_objects (
  object_uid text not null primary key,
  domain text not null,
  object_type text not null,
  object_id text not null,
  revision text not null default '',
  identity_kind text not null default 'native'
    check (identity_kind in ('native','composite','fingerprint','legacy','unresolved')),
  content_hash text,
  first_seen_at integer not null,
  last_seen_at integer not null,
  state text not null default 'active'
    check (state in ('active','archived','deleted','missing','unresolved','superseded')),
  metadata_json text check (metadata_json is null or json_valid(metadata_json)),
  unique (domain, object_type, object_id, revision)
) strict;

CREATE TABLE audit_events (
  event_id text not null primary key,
  at integer not null,
  created_at integer not null,
  operation text not null
    check (operation in ('INGEST','STORE','READ','USE','UPDATE','DERIVE','LINK','UNLINK',
                         'OUTPUT','ARCHIVE','RESTORE','MIGRATE','DELETE','REJECT','FAIL',
                         'SCAN','SCHEDULE','CONFIRM','RECONCILE','ALERT','CONTROL')),
  phase text not null default 'commit'
    check (phase in ('intent','attempt','commit','confirm','fail','unknown','reconciled')),
  domain text not null,
  object_type text not null,
  object_id text not null,
  object_revision text not null default '',
  object_uid text not null,
  actor text,
  session_id text,
  task_id text,
  run_id text,
  request_id text,
  trace_id text,
  batch_id text,
  purpose text,
  target text,
  result text not null default 'ok'
    check (result in ('ok','failed','rejected','unknown','partial')),
  error_code text,
  content_hash text,
  bytes_delta integer,
  evidence text,
  detail_json text check (detail_json is null or json_valid(detail_json)),
  dedupe_key text,
  unique (dedupe_key)
) strict;

CREATE TABLE audit_event_objects (
  event_id text not null,
  role text not null check (role in ('source','target','context')),
  object_uid text not null,
  primary key (event_id, role, object_uid)
) strict;

CREATE TABLE lineage_edges (
  edge_id text not null primary key,
  source_uid text not null,
  target_uid text not null,
  operation text not null,
  event_id text not null,
  created_at integer not null,
  state text not null default 'active' check (state in ('active','unlinked','archived','deleted')),
  unique (source_uid, target_uid, operation, event_id)
) strict;

CREATE TABLE artifacts (
  artifact_id text not null primary key,
  content_hash text,
  location text not null,
  size integer,
  mime text,
  created_at integer not null,
  updated_at integer not null,
  source_uid text,
  created_by_event text,
  state text not null default 'active'
    check (state in ('active','archived','missing','deleted','quarantined','superseded')),
  retention text,
  metadata_json text check (metadata_json is null or json_valid(metadata_json))
) strict;

CREATE TABLE artifact_locations (
  artifact_id text not null,
  location text not null,
  first_seen_at integer not null,
  last_seen_at integer not null,
  state text not null default 'active' check (state in ('active','moved','missing')),
  primary key (artifact_id, location)
) strict;

CREATE TABLE artifact_references (
  id integer primary key autoincrement,
  artifact_id text not null,
  ref_uid text not null,
  role text not null default 'reference',
  state text not null default 'active'
    check (state in ('active','historical','stale','recoverable','unresolved','removed')),
  created_at integer not null,
  removed_at integer,
  evidence text,
  unique (artifact_id, ref_uid, role)
) strict;

CREATE TABLE maintenance_leases (
  task text not null primary key,
  owner text not null,
  run_id text,
  fence integer not null default 1,
  acquired_at integer not null,
  renewed_at integer not null,
  expires_at integer not null
) strict;

CREATE TABLE maintenance_schedules (
  task text not null primary key,
  enabled integer not null default 0 check (enabled in (0,1)),
  interval_ms integer not null,
  next_run_at integer,
  last_run_at integer,
  last_status text,
  dry_run integer not null default 1 check (dry_run in (0,1)),
  paused_reason text,
  updated_at integer not null
) strict;

CREATE TABLE maintenance_control (
  key text not null primary key,
  value text not null,
  updated_at integer not null,
  updated_by text
) strict;

CREATE TABLE maintenance_alerts (
  alert_id text not null primary key,
  at integer not null,
  code text not null,
  severity text not null check (severity in ('info','warn','error','critical')),
  status text not null default 'open' check (status in ('open','acknowledged','resolved')),
  detail_json text check (detail_json is null or json_valid(detail_json)),
  resolved_at integer,
  unique (alert_id)
) strict;

CREATE TABLE lineage_artifacts_meta (
  key text not null primary key,
  value text not null,
  updated_at integer not null
) strict;

CREATE INDEX idx_maintenance_runs_task_started on maintenance_runs(task, started_at desc);

CREATE INDEX idx_maintenance_runs_status on maintenance_runs(status, started_at desc);

CREATE INDEX idx_storage_metrics_metric_taken on storage_metrics(metric, taken_at desc);

CREATE INDEX idx_storage_events_at on storage_events(at desc);

CREATE INDEX idx_storage_events_kind_at on storage_events(kind, at desc);

CREATE INDEX idx_lineage_objects_lookup on lineage_objects(domain, object_type, object_id, revision);

CREATE INDEX idx_lineage_objects_state on lineage_objects(state, last_seen_at desc);

CREATE INDEX idx_lineage_objects_type on lineage_objects(domain, object_type, last_seen_at desc);

CREATE INDEX idx_audit_events_at on audit_events(at desc, event_id desc);

CREATE INDEX idx_audit_events_object on audit_events(object_uid, at desc);

CREATE INDEX idx_audit_events_domain on audit_events(domain, at desc);

CREATE INDEX idx_audit_events_operation on audit_events(operation, at desc);

CREATE INDEX idx_audit_events_session on audit_events(session_id, at desc);

CREATE INDEX idx_audit_events_task on audit_events(task_id, at desc);

CREATE INDEX idx_audit_events_trace on audit_events(trace_id, at desc);

CREATE INDEX idx_audit_events_result on audit_events(result, at desc);

CREATE INDEX idx_audit_event_objects_uid on audit_event_objects(object_uid, event_id);

CREATE INDEX idx_lineage_edges_source on lineage_edges(source_uid, created_at desc);

CREATE INDEX idx_lineage_edges_target on lineage_edges(target_uid, created_at desc);

CREATE INDEX idx_lineage_edges_event on lineage_edges(event_id);

CREATE INDEX idx_artifacts_state on artifacts(state, updated_at desc);

CREATE INDEX idx_artifacts_location on artifacts(location);

CREATE INDEX idx_artifacts_hash on artifacts(content_hash);

CREATE INDEX idx_artifacts_source on artifacts(source_uid);

CREATE INDEX idx_artifact_refs_artifact on artifact_references(artifact_id, state);

CREATE INDEX idx_artifact_refs_ref on artifact_references(ref_uid, state);

CREATE INDEX idx_maintenance_alerts_status on maintenance_alerts(status, at desc);

CREATE INDEX idx_maintenance_alerts_code on maintenance_alerts(code, at desc);
`;

const CORE_TABLES = ['db_meta', 'storage_instances', 'maintenance_locks', 'maintenance_runs', 'storage_metrics', 'storage_events',
  'lineage_objects', 'audit_events', 'audit_event_objects', 'lineage_edges', 'artifacts', 'artifact_locations',
  'artifact_references', 'maintenance_leases', 'maintenance_schedules', 'maintenance_control', 'maintenance_alerts',
  'lineage_artifacts_meta'];

export const CORE_MIGRATIONS = Object.freeze([
  defineMigration({
    component: 'core',
    version: 1,
    id: 'core:1:baseline',
    sql: CORE_BASELINE_DDL,
    verify: db => {
      const rows = db.prepare(
        `select name from sqlite_master where type='table' and name in (${CORE_TABLES.map(() => '?').join(',')})`,
      ).all(...CORE_TABLES);
      if (rows.length !== CORE_TABLES.length) {
        throw new Error(`core@1 verify: expected ${CORE_TABLES.length} tables, got ${rows.length}`);
      }
    },
  }),
]);
