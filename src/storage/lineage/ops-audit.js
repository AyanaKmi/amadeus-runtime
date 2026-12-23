// 操作级审计辅助（S6-C 预备）：仓储在**自己的事务内**调用。
//
// 两类事件：
// - 文档写：cognition/profiles/growth/observation 的每次整文档提交 = 一条事件
//   （STORE/UPDATE/DELETE + 版本边），解决「人格/成长修订没有逐操作来源链」；
// - 批次删除：retention/prune/trim 这类批量 SQL 不逐行审计，而是**一次批次一条事件**
//   （计数 + 采样 id + 条件），不假装逐行可回溯。
//
// 未启用谱系时 auditInTx 是廉价 no-op；这里不做任何业务判断。

import { auditInTx } from './runtime.js';
import { objectUid } from './identity.js';

/** 文档对象的版本 UID：cognition:document:<domain>#<revision>。 */
function documentUid(domain, revision) {
  return objectUid({
    domain: 'cognition', objectType: 'document', objectId: String(domain),
    revision: revision === null || revision === undefined ? null : String(revision),
  });
}

/**
 * 记录一次文档提交。
 *
 * @param {object} db 已绑定谱系库的连接（仓储持有的同一个）
 * @param {object} input
 * @param {string} input.domain 文档域（profiles/growth/observation…）
 * @param {number|null} input.revision 新 revision；DELETE 时可为 null
 * @param {number|null} [input.previousRevision]
 * @param {string|null} [input.writer]
 * @param {string} [input.reason]
 * @param {string|null} [input.sha256]
 * @param {number|null} [input.bytes]
 * @param {number|null} [input.indexRows]
 * @param {object|null} [input.collections] 各集合条目数（写后）
 * @param {boolean} [input.deleted]
 * @param {string} [input.actor]
 */
export function auditDocumentWrite(db, {
  domain, revision = null, previousRevision = null, writer = null, reason = 'update',
  sha256 = null, bytes = null, indexRows = null, collections = null, deleted = false, actor = 'cognition',
} = {}) {
  const key = String(domain);
  const operation = deleted ? 'DELETE' : (previousRevision === null || Number(previousRevision) === 0 ? 'STORE' : 'UPDATE');
  const targetUid = documentUid(key, deleted ? null : revision);
  const objects = [{ uid: targetUid, role: 'target' }];
  if (!deleted && previousRevision !== null && Number(previousRevision) > 0) {
    objects.push({ uid: documentUid(key, previousRevision), role: 'source' });
  }
  return auditInTx(db, {
    operation,
    phase: 'commit',
    objectUid: targetUid,
    objects,
    actor,
    purpose: `cognition-document-${String(reason || 'update')}`,
    target: `sqlite:cognition_documents/${key}`,
    result: 'ok',
    contentHash: sha256 ?? null,
    bytesDelta: deleted ? null : bytes,
    evidence: `sqlite:cognition_documents/${key}#${deleted ? 'deleted' : revision}`,
    detail: {
      documentDomain: key, writer, reason, previousRevision,
      indexRows, collections,
    },
    dedupeKey: deleted ? null : `cognition:${key}:${revision}:${sha256 ?? ''}`,
  });
}

/**
 * 记录一次批量删除（不逐行）。
 *
 * @param {object} db
 * @param {object} input
 * @param {string} input.domain 业务域（chat/reminder/session…）
 * @param {string} input.table 物理表
 * @param {number} input.count 实际删除行数
 * @param {string} [input.objectType] 批次对象类型（默认 <domain>_batch）
 * @param {string} [input.batchId]
 * @param {string[]} [input.sampledIds]
 * @param {object} [input.criteria]
 * @param {number} [input.bytes]
 * @param {string} [input.reason]
 */
export function auditBatchDelete(db, {
  domain, table, count, objectType = null, batchId = null, sampledIds = [], criteria = null,
  bytes = 0, reason = null, actor = 'maintenance', extra = null,
} = {}) {
  const rows = Number(count) || 0;
  if (!rows) return { recorded: false, reason: 'empty-batch' };
  const id = String(batchId ?? `${domain}-${Date.now().toString(36)}`);
  return auditInTx(db, {
    operation: 'DELETE',
    phase: 'commit',
    domain: String(domain),
    objectType: String(objectType ?? `${domain}_batch`),
    objectId: id,
    actor,
    purpose: reason ?? `${domain}-batch-delete`,
    target: `sqlite:${table}`,
    result: 'ok',
    bytesDelta: bytes ? -Math.abs(Number(bytes)) : null,
    batchId: id,
    evidence: `sqlite:${table}`,
    detail: {
      count: rows,
      sampledIds: (Array.isArray(sampledIds) ? sampledIds : []).slice(0, 20),
      criteria: criteria ?? null,
      ...(extra && typeof extra === 'object' ? extra : {}),
    },
  });
}
