// S6：身份声明（Claim）队列 —— 主体绑定“本人声明 / Owner 确认”的唯一写入口径。
//
// 边界：
//   - 只写 `person_subject_links` 的状态（claimed / confirmed / revoked），复用仓储的
//     revision 与审计；不改 ACL、不改可见性、不建新表、不建唯一索引。
//   - 冲突预检是应用层：一个主体只能有一个 canonical Person 以 confirmed `owns/operates`
//     持有。仓储没有 partial unique index（那需要单独批准），所以每次写入前查一遍，
//     冲突明确报 `SUBJECT_ALREADY_OWNED`，不静默覆盖。
//   - `follows` 不参与“所有者”冲突判定；声明仍需作用域与证据。
//   - Tag 不在本文件：多对多 Tag 需要新增表与迁移，另行评审。

export const CLAIM_RELATIONS = Object.freeze(['owns', 'operates', 'follows']);
export const CLAIM_EVIDENCE = Object.freeze(['owner', 'message', 'subscription', 'import']);
export const CLAIM_STATES = Object.freeze(['claimed', 'confirmed', 'revoked']);

const OWNER_RELATIONS = Object.freeze(['owns', 'operates']);

function claimError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, status: extra.status ?? 400, ...extra });
}

function text(value, field, { max = 500 } = {}) {
  const out = String(value ?? '').trim();
  if (!out) throw claimError('CLAIM_INVALID', `缺少 ${field}`, { field });
  if (out.length > max) throw claimError('CLAIM_INVALID', `${field} 过长`, { field });
  return out;
}

function normalize(input = {}, { requireScope = true, requireEvidence = true } = {}) {
  const personId = text(input.personId, 'personId', { max: 160 });
  const subjectId = text(input.subjectId, 'subjectId', { max: 160 });
  const relation = String(input.relation ?? 'owns').trim() || 'owns';
  if (!CLAIM_RELATIONS.includes(relation)) {
    throw claimError('CLAIM_INVALID', `未知关系：${relation}（可用：${CLAIM_RELATIONS.join(' / ')}）`, { field: 'relation' });
  }
  const evidenceType = CLAIM_EVIDENCE.includes(String(input.evidenceType ?? ''))
    ? String(input.evidenceType) : null;
  if (requireEvidence && !evidenceType) {
    throw claimError('CLAIM_INVALID', `证据类型必须是 ${CLAIM_EVIDENCE.join(' / ')}`, { field: 'evidenceType' });
  }
  const evidenceRef = input.evidenceRef == null ? null : String(input.evidenceRef).trim().slice(0, 500);
  const scope = input.claimScope;
  const claimScope = scope && typeof scope === 'object' && scope.kind
    ? { kind: text(scope.kind, 'claimScope.kind', { max: 40 }), id: scope.id == null ? null : String(scope.id) }
    : null;
  if (requireScope && !claimScope) {
    throw claimError('CLAIM_INVALID', 'claimed 必须带声明作用域 claimScope', { field: 'claimScope' });
  }
  return { personId, subjectId, relation, evidenceType, evidenceRef, claimScope };
}

/** 冲突预检：该主体是否已被另一个 canonical Person confirmed 持有。 */
function conflictFor(service, { personId, subjectId, relation }) {
  if (!OWNER_RELATIONS.includes(relation)) return null;
  const owners = service.subjectOwners({ subjectId, relations: [...OWNER_RELATIONS] }) ?? [];
  const others = owners.filter(owner => String(owner.personId) !== String(personId));
  if (!others.length) return null;
  return claimError(
    'SUBJECT_ALREADY_OWNED',
    `主体 ${subjectId} 已被 ${others[0].personId} 确认持有；先由 Owner 撤销或改绑，不能静默覆盖`,
    { status: 409, subjectId, owners: others.map(owner => ({ personId: owner.personId, relation: owner.relation })) }
  );
}

function outcome(result, code, changedCode) {
  return {
    code: result?.changed ? changedCode : 'CLAIM_UNCHANGED',
    changed: Boolean(result?.changed),
    revision: result?.revision ?? null,
    link: result?.link ?? null,
    state: result?.link?.state ?? null
  };
}

/** 本人声明（或 Owner 代声明）：写 claimed。幂等；已 confirmed 的链接不会被降级。 */
export function submitSubjectClaim(service, input = {}) {
  const claim = normalize(input);
  const conflict = conflictFor(service, claim);
  if (conflict) throw conflict;
  const result = service.linkSubject({ ...claim, state: 'claimed' });
  return outcome(result, null, 'CLAIM_SUBMITTED');
}

/** Owner 确认：claimed → confirmed。确认前重新做冲突预检（期间可能被别人确认）。 */
export function confirmSubjectClaim(service, input = {}) {
  const personId = String(input.personId ?? '');
  const subjectId = String(input.subjectId ?? '');
  const relation = String(input.relation ?? 'owns');
  // 复用原声明的作用域与证据：Owner 确认一条声明时不该被迫重填这些。
  const existing = personId && subjectId
    ? (service.listSubjectClaims({ state: 'claimed', limit: 1000 }) ?? []).find(link =>
      String(link.personId) === personId && String(link.subjectId) === subjectId && String(link.relation) === relation)
    : null;
  const claim = normalize({
    ...input,
    evidenceType: input.evidenceType ?? existing?.evidenceType ?? 'owner',
    evidenceRef: input.evidenceRef ?? existing?.evidenceRef ?? null,
    claimScope: input.claimScope ?? (existing?.claimScopeKind
      ? { kind: existing.claimScopeKind, id: existing.claimScopeId ?? null }
      : null)
  }, { requireScope: false });
  const conflict = conflictFor(service, claim);
  if (conflict) throw conflict;
  const result = service.linkSubject({
    ...claim, state: 'confirmed', confirmedBy: String(input.actor ?? 'owner')
  });
  return outcome(result, null, 'CLAIM_CONFIRMED');
}

/** 撤销一条仍处于 claimed 的声明；已 confirmed 的必须走 Owner 的 revokeSubject。 */
function revokeClaim(service, claim, { actor, code }) {
  const existing = (service.listSubjectClaims({ state: 'claimed', limit: 1000 }) ?? [])
    .find(link => String(link.personId) === claim.personId
      && String(link.subjectId) === claim.subjectId
      && String(link.relation) === claim.relation);
  if (!existing) {
    throw claimError('CLAIM_NOT_FOUND', '没有待确认的声明（或它已被确认/撤销）', { status: 404 });
  }
  const result = service.revokeSubject({
    personId: claim.personId, subjectId: claim.subjectId, relation: claim.relation, actor
  });
  return outcome(result, null, code);
}

/** Owner 驳回：只撤销 claimed；已 confirmed 的必须走 revokeSubject，避免误撤已核验关系。 */
export function rejectSubjectClaim(service, input = {}) {
  const claim = normalize(input, { requireScope: false, requireEvidence: false });
  return revokeClaim(service, claim, { actor: String(input.actor ?? 'owner'), code: 'CLAIM_REJECTED' });
}

/** 本人撤回自己的声明：同样只限 claimed；需要 Owner 确认的关系不能自己撤。 */
export function withdrawSubjectClaim(service, input = {}) {
  const claim = normalize(input, { requireScope: false, requireEvidence: false });
  return revokeClaim(service, claim, { actor: String(input.actor ?? 'self'), code: 'CLAIM_WITHDRAWN' });
}

/** 只读队列：默认 claimed。 */
export function listSubjectClaims(service, { state = 'claimed', limit = 200 } = {}) {
  const wanted = CLAIM_STATES.includes(String(state)) ? String(state) : 'claimed';
  const items = (service.listSubjectClaims({ state: wanted, limit }) ?? []).map(link => ({
    ...link,
    claimScope: link.claimScopeKind
      ? { kind: link.claimScopeKind, id: link.claimScopeId ?? null }
      : null
  }));
  return { state: wanted, items, total: items.length };
}
