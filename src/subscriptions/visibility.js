// 订阅可见性（N5）：scope 只决定“资源属于谁”，能看见什么由「confirmed 主体关联 ∨ ACL」决定。
//
// 为什么单独一层：
//   - 归属（scope）、管理权（ACL）、可见性（本文件）、收件人（NotifyPlan）在目标架构里是
//     四个概念（PLATFORM §2）；把它们继续挤在 scope 里，会让“群资源”必然等于“全群可见”。
//   - 纯函数：不做 IO、不读配置、不判断 Owner 之外的身份语义。调用方给齐四样东西：
//     caller（谁在看）、actor（这个人的平台与 person）、订阅本身、以及该订阅的主体关联/ACL 行。
//
// 订阅 scope 仅绑定平台级 QQ 身份。连接级账号尚无可信订阅作用域，不能凭同名 scope 放行。

import { normalizeAclRow, isGroupAdminRole } from './access.js';

export const VISIBILITY_CODE = Object.freeze({
  DISABLED: 'VISIBILITY_DISABLED',
  OWNER: 'OWNER',
  PERSONAL_SELF: 'PERSONAL_SELF',
  GROUP_ADMIN: 'GROUP_ADMIN',
  SUBJECT_LINK: 'SUBJECT_LINK',
  ACL: 'ACL',
  UNSUPPORTED_ACTOR: 'PLATFORM_ACTOR_UNSUPPORTED',
  SCOPE_MISMATCH: 'SCOPE_MISMATCH',
  PERSON_UNRESOLVED: 'PERSON_UNRESOLVED',
  NOT_RELATED: 'NOT_RELATED'
});

export const VISIBILITY_HINT = Object.freeze({
  [VISIBILITY_CODE.PERSON_UNRESOLVED]: '没有找到你的 Person 绑定，无法判断这条订阅是否与你有关；先让 Owner 关联你的账号与主体',
  [VISIBILITY_CODE.UNSUPPORTED_ACTOR]: '当前身份无法验证订阅作用域',
  [VISIBILITY_CODE.NOT_RELATED]: '这条订阅没有关联到你的已确认主体，也没有授权给你；需要 Owner 建立主体关联或授权',
  [VISIBILITY_CODE.SCOPE_MISMATCH]: '这条订阅不属于当前会话'
});

const OWN_RELATIONS = new Set(['owns', 'operates']);

function sameScope(a, b) {
  return Boolean(a) && Boolean(b) && a.kind === b.kind && String(a.id ?? '') === String(b.id ?? '');
}

function confirmedSubjectIds(actor) {
  const links = Array.isArray(actor?.personSubjects) ? actor.personSubjects : [];
  return new Set(links
    .filter(link => String(link?.state ?? '') === 'confirmed' && OWN_RELATIONS.has(String(link?.relation ?? '')))
    .map(link => String(link?.subjectId ?? ''))
    .filter(Boolean));
}

/**
 * @param {object} args
 * @param {boolean} args.enabled          可见性开关（关 = 保持旧 scope 语义）
 * @param {object}  args.caller           { scope, owner }
 * @param {object}  args.actor            { platform, personId, personSubjects? }
 * @param {object}  args.subscription     { id, scope }
 * @param {Array}   args.subjectPairs     该订阅的「订阅×主体」行（含 subjectId）
 * @param {Array}   args.acls             该 person 在该订阅上的 ACL 行（含 revoked）
 * @param {string} [args.memberRole]      可信群成员角色（owner/admin/member）；缺省/未知按无特权
 * @returns {{visible:boolean, code:string, hint:string|null}}
 */
export function decideVisibility({
  enabled = true,
  caller = null,
  actor = null,
  subscription = null,
  subjectPairs = [],
  acls = [],
  memberRole = ''
} = {}) {
  const result = (visible, code) => ({
    visible, code, hint: visible ? null : (VISIBILITY_HINT[code] ?? null)
  });

  // 缺失、未知、连接级或未解析平台 actor 在开关、Owner、本人、管理员等任何放行分支之前拒绝；
  // 显式平台冲突同样优先拒绝。有效平台主体不要求已解析 Person（结构性分支仍可用）。
  if (!actor || typeof actor !== 'object' || Array.isArray(actor) ||
      actor.platform !== 'example' ||
      (actor.namespace !== undefined && actor.namespace !== 'platform') ||
      actor.connectionId != null || (actor.status !== undefined && actor.status !== 'resolved')) {
    return result(false, VISIBILITY_CODE.UNSUPPORTED_ACTOR);
  }
  if (!enabled) return result(true, VISIBILITY_CODE.DISABLED);
  if (!subscription?.id) return result(false, VISIBILITY_CODE.SCOPE_MISMATCH);
  if (caller?.owner) return result(true, VISIBILITY_CODE.OWNER);

  const callerScope = caller?.scope ?? null;
  if (!sameScope(callerScope, subscription.scope)) return result(false, VISIBILITY_CODE.SCOPE_MISMATCH);

  // 本人私聊里自己的订阅：结构性归属，不需要 Person/ACL。
  if (callerScope?.kind === 'personal' && subscription.scope?.kind === 'personal') {
    return result(true, VISIBILITY_CODE.PERSONAL_SELF);
  }

  // P4：本群可信管理员（群主/admin）能看本群订阅；非成员/未知角色不进入此分支（fail-closed）。
  if (callerScope?.kind === 'group' && subscription.scope?.kind === 'group' && isGroupAdminRole(memberRole)) {
    return result(true, VISIBILITY_CODE.GROUP_ADMIN);
  }

  if (!actor) return result(false, VISIBILITY_CODE.PERSON_UNRESOLVED);
  const personId = typeof actor.personId === 'string' ? actor.personId.trim() : '';
  if (!personId) return result(false, VISIBILITY_CODE.PERSON_UNRESOLVED);

  const linked = confirmedSubjectIds(actor);
  if (linked.size) {
    const hit = subjectPairs.some(pair => linked.has(String(pair?.subjectId ?? '')));
    if (hit) return result(true, VISIBILITY_CODE.SUBJECT_LINK);
  }

  const granted = (Array.isArray(acls) ? acls : [])
    .map(normalizeAclRow)
    .some(row => row.state === 'active' && String(row.personId) === personId);
  if (granted) return result(true, VISIBILITY_CODE.ACL);

  return result(false, VISIBILITY_CODE.NOT_RELATED);
}
