// 认知三域（growth / review / personality）的谱系适配器（Batch 2 / T10）。
//
// 这些函数只在调用方**已经打开的业务事务**里调用：目标对象与来源边必须和
// 文档提交同生共死，所以统一走 auditInTx(db, ..., { strict: true })。
// strict 表示谱系写入失败要抛回业务层、让整份文档回滚；这里只把底层失败
// 改写为固定的 LINEAGE_WRITE_FAILED（原文保留在 cause），不改变回滚语义。
//
// detail 只放引用与计数：正文、claim、summary、prompt、消息内容都不进审计行；
// evidence 指向 cognition_documents:growth#<revision>，读取正文仍走受控入口。

import { objectUid, identity } from './identity.js';
import { auditInTx, lineageEnabled } from './runtime.js';

// 来源有界：一次派生最多登记 32 条来源，去重后按出现顺序截断。
const MAX_SOURCES = 32;
const SOURCE_TYPES = new Set(['episode', 'insight', 'personality_version']);

function cognitionUid(objectType, objectId, revision = null) {
  return objectUid({ domain: 'cognition', objectType, objectId, revision });
}

/** material → 对应会话消息 UID；没有 chatKey/localId 时跳过（不伪造来源）。 */
function materialUid(material) {
  if (!material || !material.chatKey) return null;
  const localId = Array.isArray(material.localIds) && material.localIds.length ? material.localIds[0] : material.localId;
  if (localId === null || localId === undefined || localId === '') return null;
  return identity.message(material.chatKey, localId);
}

/** 来源描述符：UID 字符串 / {type:'material', material} / {type,id,revision}。 */
function sourceUid(source) {
  if (!source) return null;
  if (typeof source === 'string') return source;
  const type = String(source.type ?? source.objectType ?? '');
  if (type === 'material') return materialUid(source.material ?? source);
  if (!SOURCE_TYPES.has(type)) return null;
  const id = source.id ?? source.objectId;
  if (id === null || id === undefined || id === '') return null;
  return cognitionUid(type, id, source.revision ?? source.version ?? null);
}

function sourceUids(sources) {
  const list = [];
  const seen = new Set();
  for (const source of Array.isArray(sources) ? sources : []) {
    const uid = sourceUid(source);
    if (!uid || seen.has(uid)) continue;
    seen.add(uid);
    list.push(uid);
    if (list.length >= MAX_SOURCES) break;
  }
  return list;
}

/**
 * 谱系写入失败的稳定错误：保留回滚语义（调用方的业务事务仍会回滚），
 * 只把底层存储错误改写成一个 registry 可识别的固定码，避免被当成
 * 可重试的模型生成失败。底层原文只挂在 cause 上，不进入 message/持久化字段。
 */
function lineageWriteFailed(error, objectType) {
  const failure = new Error('lineage-write-failed');
  failure.code = 'LINEAGE_WRITE_FAILED';
  failure.lineageObjectType = String(objectType ?? '');
  failure.cause = error;
  return failure;
}

function recordDerive(db, { objectType, objectId, revision, sources, documentRevision, extra = null }) {
  if (documentRevision === null || documentRevision === undefined) return { recorded: false, reason: 'missing-revision' };
  const target = cognitionUid(objectType, objectId, revision ?? null);
  const uids = sourceUids(sources);
  const evidence = `cognition_documents:growth#${documentRevision}`;
  const objects = [{ uid: target, role: 'target' }];
  for (const uid of uids) if (uid !== target) objects.push({ uid, role: 'source' });
  try {
    return auditInTx(db, {
      operation: 'DERIVE',
      phase: 'commit',
      objectUid: target,
      objects,
      actor: 'cognition',
      purpose: 'cognition-lineage',
      target: 'sqlite:cognition_documents/growth',
      result: 'ok',
      evidence,
      detail: {
        payloadRef: evidence,
        objectType,
        objectId,
        revision: revision ?? null,
        sourceCount: uids.length,
        ...(extra ?? {}),
      },
      dedupeKey: `cognition:${objectType}:${objectId}:v${revision ?? ''}`,
    }, { strict: true });
  } catch (error) {
    throw lineageWriteFailed(error, objectType);
  }
}

/** 成长 episode：来源是 episode.evidence 指向的材料消息。 */
export function registerEpisode(db, episode, materials, { documentRevision } = {}) {
  const byId = new Map((Array.isArray(materials) ? materials : []).map(material => [material.id, material]));
  const sources = (Array.isArray(episode?.evidence) ? episode.evidence : [])
    .map(ref => byId.get(ref.materialId)).filter(Boolean)
    .map(material => ({ type: 'material', material }));
  return recordDerive(db, { objectType: 'episode', objectId: episode?.id, revision: null, sources, documentRevision });
}

/** 成长 insight：来源是它引用的 episode（版本化 UID 只在 insight 目标上使用）。 */
export function registerInsight(db, insight, episodes, { documentRevision } = {}) {
  const sources = (Array.isArray(episodes) ? episodes : []).filter(Boolean).map(episode => ({ type: 'episode', id: episode.id }));
  return recordDerive(db, { objectType: 'insight', objectId: insight?.id, revision: insight?.version, sources, documentRevision });
}

/** 回顾报告：来源由调用方按 manifest 映射好（material / episode / insight UID 或描述符）。 */
export function registerReport(db, report, sources, { documentRevision } = {}) {
  return recordDerive(db, {
    objectType: 'report', objectId: report?.id, revision: report?.version, sources, documentRevision,
    extra: { reportKind: report?.kind ?? null },
  });
}

/** 人格版本：来源是 change.manifest + baseVersion 旧版本。 */
export function registerPersonalityVersion(db, change, version, sources, { documentRevision } = {}) {
  return recordDerive(db, {
    objectType: 'personality_version', objectId: version?.id, revision: version?.number, sources, documentRevision,
    extra: { changeId: change?.id ?? null },
  });
}

/**
 * 报告 → 人格研究的显式选择决定。写入现有 audit 事件，不新建决策表；
 * detail 只放目标、版本与选择结果，报告正文仍只在 cognition_documents。
 */
export function registerReportResearchDecision(db, { reportId, revision, selected } = {}) {
  const target = cognitionUid('report', reportId, revision ?? null);
  try {
    return auditInTx(db, {
      operation: 'UPDATE',
      phase: 'commit',
      objectUid: target,
      objects: [{ uid: target, role: 'target' }],
      actor: 'console',
      purpose: 'report-research-selection',
      target: 'sqlite:cognition_documents/growth',
      result: 'ok',
      evidence: 'cognition_documents:growth',
      detail: {
        decision: selected ? 'research-selected' : 'research-cleared',
        targetType: 'growth.report',
        targetId: reportId,
        targetRevision: revision ?? null,
      },
      dedupeKey: `cognition:report:${reportId}:research:${revision ?? ''}`,
    });
  } catch (error) {
    throw lineageWriteFailed(error, 'report');
  }
}

/** 域接线用的开关读数：只有全局谱系运行时可用时才尝试登记。 */
export function cognitionLineageEnabled() {
  return lineageEnabled();
}
