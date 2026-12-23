// 谱系/审计/Artifact 表定义已并入 core 初始基线（migrations/core.js）。
// 本模块只保留验证入口与表名映射，避免第二份 Schema 权威。

export function verifyLineageSchema(db) {
  const names = [
    'lineage_objects', 'audit_events', 'audit_event_objects', 'lineage_edges',
    'artifacts', 'artifact_locations', 'artifact_references',
    'maintenance_leases', 'maintenance_schedules', 'maintenance_control', 'maintenance_alerts',
    'lineage_artifacts_meta',
  ];
  const rows = db.prepare(
    `select name from sqlite_master where type='table' and name in (${names.map(() => '?').join(',')})`,
  ).all(...names);
  if (rows.length !== names.length) {
    throw new Error(`core verify: expected ${names.length} lineage tables, got ${rows.length}`);
  }
  const auditIndexes = db.prepare(
    "select count(*) as c from sqlite_master where type='index' and tbl_name='audit_events' and name like 'idx_audit_events_%'",
  ).get();
  if (Number(auditIndexes.c) < 8) throw new Error(`core verify: audit_events indexes ${auditIndexes.c}/8`);
}

export const LINEAGE_TABLES = Object.freeze({
  objects: 'lineage_objects',
  events: 'audit_events',
  eventObjects: 'audit_event_objects',
  edges: 'lineage_edges',
  artifacts: 'artifacts',
  artifactLocations: 'artifact_locations',
  artifactReferences: 'artifact_references',
  leases: 'maintenance_leases',
  schedules: 'maintenance_schedules',
  control: 'maintenance_control',
  alerts: 'maintenance_alerts',
  meta: 'lineage_artifacts_meta',
});
