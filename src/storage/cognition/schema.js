// 认知数据（Profiles / Growth 文档 + 可重建索引）初始基线（component = 'cognition'，version 1）。

import { defineMigration } from '../migrations.js';

export const COGNITION_DOMAIN = Object.freeze({
  PROFILES: 'profiles',
  GROWTH: 'growth',
  MEMORY: 'memory',
});

export const COGNITION_COLLECTIONS = Object.freeze({
  profiles: ['profiles', 'spaces'],
  growth: [
    'materials', 'episodes', 'insights', 'jobs', 'usages', 'tombstones', 'suggestions',
    'reports', 'reviewJobs', 'behaviorCases',
    'observationPlans', 'observationJobs', 'observationThreads', 'observationDemands',
    'roleProfiles', 'roleGrants', 'roleJobs', 'roleProposals', 'roleUsages',
    'roleReceipts', 'roleSyncGroups',
    'personalityChanges', 'personalityCalls', 'personalityNotes',
    'personalityObservations', 'personalitySources', 'personalitySetPolicies', 'personalitySetWithdrawals',
  ],
});

const COGNITION_BASELINE_DDL = `
CREATE TABLE cognition_documents (
  domain text not null primary key,
  revision integer not null,
  bytes integer not null,
  sha256 text not null,
  state_json text not null check (json_valid(state_json)),
  created_at integer not null,
  updated_at integer not null,
  writer text
) strict;

CREATE TABLE cognition_index (
  domain text not null,
  collection text not null,
  item_id text not null,
  chat_key text,
  subject_id text,
  status text,
  version integer,
  created_at integer,
  updated_at integer,
  refs_json text check (refs_json is null or json_valid(refs_json)),
  primary key (domain, collection, item_id)
) strict;

CREATE TABLE cognition_document_revisions (
  domain text not null,
  revision integer not null,
  sha256 text not null,
  bytes integer not null,
  created_at integer not null,
  reason text,
  state_json text check (state_json is null or json_valid(state_json)),
  state_gzip blob,
  primary key (domain, revision),
  check (state_gzip is not null or state_json is not null)
) strict;

CREATE INDEX idx_cognition_index_chat on cognition_index(domain, chat_key);

CREATE INDEX idx_cognition_index_status on cognition_index(domain, collection, status);

CREATE INDEX idx_cognition_index_updated on cognition_index(updated_at desc);

CREATE INDEX idx_cognition_revisions_domain_created on cognition_document_revisions(domain, created_at desc);
`;

export const COGNITION_MIGRATIONS = Object.freeze([
  defineMigration({
    component: 'cognition',
    version: 1,
    id: 'cognition:1:baseline',
    sql: COGNITION_BASELINE_DDL,
    verify: db => {
      const names = ['cognition_documents', 'cognition_document_revisions', 'cognition_index'];
      const rows = db.prepare(
        `select name from sqlite_master where type='table' and name in (${names.map(() => '?').join(',')})`,
      ).all(...names);
      if (rows.length !== names.length) throw new Error(`cognition@1 verify: expected ${names.length} tables, got ${rows.length}`);
    },
  }),
]);

export const COGNITION_TABLES = Object.freeze(['cognition_documents', 'cognition_document_revisions', 'cognition_index']);

export const COGNITION_HISTORY_LIMIT = 50;
