// 订阅管理授权（N1）：**纯函数**，无 IO、无时钟、无数据库。
//
// 目标模型（PLATFORM §3）：
//   - 管理权只来自 `subscription_acl`（person + 动作 + 资源）；
//   - 资源两级：整条订阅（pause/cancel/update_recipient）与"订阅×主体"（update_policy/update_source）；
//   - 多主体订阅的主体级动作只允许 Owner（v1 不做"只改我这一个主体"的写路径）；
//   - fail-closed：解析不到人、ACL 缺失、动作未授予，一律拒绝；只有"账号快照漂移"不拒绝。
//
// 本模块不判断 Owner、不判断作用域可见性——那两件事由调用方（tools/index）先做，
// 因为它们属于入口语义，不是 ACL 语义。

/** 可以授予的动作。`grant` 不在其中：v1 只有 Owner 能授权，且不可转授。 */
export const ACL_ACTIONS = Object.freeze(['pause', 'cancel', 'update_policy', 'update_source', 'update_recipient']);

/** 需要落到"订阅×主体"这一级的动作；其余动作落在整条订阅上。 */
export const SUBJECT_SCOPED_ACTIONS = Object.freeze(['update_policy', 'update_source']);

/**
 * 群内协作角色（P4，2026-12-15）：只做保守识别，不替代 ACL。
 *   - owner：Owner 私聊 / 结构性所有者；
 *   - creator：订阅 actor_id 指向的群发起人（管理权仍走既有 creator ACL）；
 *   - group-admin：可信群成员查询结果给出 owner/admin；
 *   - member：可信群成员信息给出 member；
 *   - unknown：查不到/角色非法/non-member（fail-closed，不授予管理员特权）；
 *   - none：不在同一作用域。
 */
export const SUBSCRIPTION_ROLE = Object.freeze({
  OWNER: 'owner',
  CREATOR: 'creator',
  GROUP_ADMIN: 'group-admin',
  MEMBER: 'member',
  UNKNOWN: 'unknown',
  NONE: 'none'
});

const GROUP_MEMBER_ROLE_VALUES = new Set(['owner', 'admin', 'member']);

/** 群成员 role 归一化；只接受白名单值，其余返回空串（未知）。 */
export function normalizeGroupMemberRole(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return GROUP_MEMBER_ROLE_VALUES.has(text) ? text : '';
}

export function isGroupAdminRole(value) {
  const role = normalizeGroupMemberRole(value);
  return role === 'owner' || role === 'admin';
}

/**
 * 纯函数：识别调用方对某条订阅的协作角色。
 * memberRole 必须来自可信的群成员查询；缺失时按 unknown 处理。
 */
export function subscriptionRole({ caller = null, subscription = null, memberRole = '' } = {}) {
  if (!caller || !subscription?.id) return { role: SUBSCRIPTION_ROLE.UNKNOWN, memberRole: '' };
  if (caller.owner) return { role: SUBSCRIPTION_ROLE.OWNER, memberRole: '' };
  const callerScope = caller.scope ?? null;
  const subScope = subscription.scope ?? { kind: 'owner', id: '' };
  if (callerScope?.kind === 'personal' && subScope.kind === 'personal'
    && String(callerScope.id ?? '') === String(subScope.id ?? '')) {
    return { role: SUBSCRIPTION_ROLE.OWNER, memberRole: '' };
  }
  if (callerScope?.kind !== 'group' || subScope.kind !== 'group'
    || String(callerScope.id ?? '') !== String(subScope.id ?? '')) {
    return { role: SUBSCRIPTION_ROLE.NONE, memberRole: '' };
  }
  if (caller.actor && String(subscription.actorId ?? '') === String(caller.actor)) {
    return { role: SUBSCRIPTION_ROLE.CREATOR, memberRole: normalizeGroupMemberRole(memberRole) };
  }
  const normalized = normalizeGroupMemberRole(memberRole);
  if (normalized === 'owner' || normalized === 'admin') {
    return { role: SUBSCRIPTION_ROLE.GROUP_ADMIN, memberRole: normalized };
  }
  if (normalized === 'member') return { role: SUBSCRIPTION_ROLE.MEMBER, memberRole: normalized };
  return { role: SUBSCRIPTION_ROLE.UNKNOWN, memberRole: '' };
}

export const ACCESS_CODE = Object.freeze({
  OK: 'OK',
  OWNER: 'OWNER',
  SELF_PERSONAL: 'SELF_PERSONAL',
  PERSON_UNRESOLVED: 'PERSON_UNRESOLVED',
  PERSON_MERGED: 'PERSON_MERGED',
  SUBSCRIPTION_MISSING: 'SUBSCRIPTION_MISSING',
  NO_SUBJECT_LINK: 'NO_SUBJECT_LINK',
  MULTI_SUBJECT_REQUIRES_OWNER: 'MULTI_SUBJECT_REQUIRES_OWNER',
  NO_ACL: 'NO_ACL',
  ACTION_NOT_GRANTED: 'ACTION_NOT_GRANTED',
  ACL_REVOKED: 'ACL_REVOKED',
  UNKNOWN_ACTION: 'UNKNOWN_ACTION'
});

/** 稳定错误文案：工具与测试共用，避免每个入口各写一套。 */
export const ACCESS_HINT = Object.freeze({
  [ACCESS_CODE.PERSON_UNRESOLVED]: '没有找到你的 Person 绑定，无法确认管理权；先让 Owner 绑定你的平台账号与主体',
  [ACCESS_CODE.PERSON_MERGED]: '你的 Person 已合并，管理权需要 Owner 重新确认',
  [ACCESS_CODE.SUBSCRIPTION_MISSING]: '订阅不存在',
  [ACCESS_CODE.NO_SUBJECT_LINK]: '这条订阅还没有关联主体，暂时只能由 Owner 管理',
  [ACCESS_CODE.MULTI_SUBJECT_REQUIRES_OWNER]: '这条订阅关联了多个主体，修改只允许 Owner 操作',
  [ACCESS_CODE.NO_ACL]: '这条订阅没有授权给你管理；需要 Owner 授予 pause / update_policy',
  [ACCESS_CODE.ACTION_NOT_GRANTED]: '你没有这个动作的权限；让 Owner 授予对应动作',
  [ACCESS_CODE.ACL_REVOKED]: '你的管理权限已被撤销；需要重新授权',
  [ACCESS_CODE.UNKNOWN_ACTION]: '未知的管理动作'
});

/** 数据库行 → 判定用的最小形状。容忍 snake_case（测试夹具）与 camelCase（store 映射）。 */
export function normalizeAclRow(row = {}) {
  let actions = row.actions;
  if (!Array.isArray(actions)) {
    try {
      actions = JSON.parse(row.actionsJson ?? row.actions_json ?? '[]');
    } catch {
      actions = [];
    }
  }
  return {
    id: String(row.id ?? ''),
    personId: String(row.personId ?? row.person_id ?? ''),
    resourceKind: String(row.resourceKind ?? row.resource_kind ?? ''),
    resourceId: String(row.resourceId ?? row.resource_id ?? ''),
    actions: actions.map(String),
    state: String(row.state ?? 'active'),
    grantedBy: row.grantedBy ?? row.granted_by ?? null,
    accountUid: row.accountUid ?? row.account_uid ?? null
  };
}

function hasAction(acl, action) {
  return Array.isArray(acl.actions) && acl.actions.includes(action);
}

/**
 * 纯判定：这个人对这条订阅能不能做这个动作。
 * @param {object} args
 * @param {{personId?:string, mergedInto?:string|null}} args.principal
 * @param {{id:string}} args.subscription
 * @param {Array<{id:string, subjectId:string}>} args.subjectPairs 该订阅的"订阅×主体"行
 * @param {Array<object>} args.acls 该 person 在该订阅上的 ACL（含 revoked，用于给出准确原因码）
 * @param {string} args.action
 * @returns {{allowed:boolean, code:string, aclId:string|null}}
 */
export function decideAccess({ principal = null, subscription = null, subjectPairs = [], acls = [], action = '' } = {}) {
  if (!ACL_ACTIONS.includes(String(action))) return { allowed: false, code: ACCESS_CODE.UNKNOWN_ACTION, aclId: null };
  if (!subscription || !subscription.id) return { allowed: false, code: ACCESS_CODE.SUBSCRIPTION_MISSING, aclId: null };
  if (!principal || !principal.personId) return { allowed: false, code: ACCESS_CODE.PERSON_UNRESOLVED, aclId: null };
  if (principal.mergedInto && String(principal.mergedInto) !== String(principal.personId)) {
    return { allowed: false, code: ACCESS_CODE.PERSON_MERGED, aclId: null };
  }

  const wantsSubjectScope = SUBJECT_SCOPED_ACTIONS.includes(String(action));
  // 没有主体关联时（例如纯内容订阅），主体级动作退化成订阅级：没有别的所有者需要保护。
  const subjectScoped = wantsSubjectScope && subjectPairs.length > 0;
  if (wantsSubjectScope && subjectPairs.length > 1) {
    // 多主体下"改整条订阅的策略"会波及别人的源，v1 只允许 Owner。
    const matched = subjectPairs.filter(pair => acls.some(acl => acl.state === 'active'
      && String(acl.personId) === String(principal.personId)
      && acl.resourceKind === 'subject' && String(acl.resourceId) === String(pair.id)
      && hasAction(acl, action)));
    if (matched.length !== subjectPairs.length) {
      return { allowed: false, code: ACCESS_CODE.MULTI_SUBJECT_REQUIRES_OWNER, aclId: null };
    }
  }

  const active = acls.filter(acl => acl.state === 'active' && String(acl.personId) === String(principal.personId));
  if (!active.length) {
    const revoked = acls.some(acl => acl.state === 'revoked' && String(acl.personId) === String(principal.personId) && hasAction(acl, action));
    return { allowed: false, code: revoked ? ACCESS_CODE.ACL_REVOKED : ACCESS_CODE.NO_ACL, aclId: null };
  }

  for (const acl of active) {
    if (!hasAction(acl, action)) continue;
    if (subjectScoped) {
      if (acl.resourceKind !== 'subject') continue;
      if (!subjectPairs.some(pair => String(pair.id) === String(acl.resourceId))) continue;
      return { allowed: true, code: ACCESS_CODE.OK, aclId: acl.id };
    }
    if (acl.resourceKind === 'subscription' && String(acl.resourceId) === String(subscription.id)) {
      return { allowed: true, code: ACCESS_CODE.OK, aclId: acl.id };
    }
  }

  const revoked = acls.some(acl => acl.state === 'revoked' && String(acl.personId) === String(principal.personId) && hasAction(acl, action));
  return { allowed: false, code: revoked ? ACCESS_CODE.ACL_REVOKED : ACCESS_CODE.ACTION_NOT_GRANTED, aclId: null };
}

/**
 * "结构性所有者"：Owner 与本人私聊的订阅归属不靠 ACL 表达。
 * 这两类不参与授受，也不应因为没回填 ACL 而被锁死。
 */
export function structuralOwner({ caller = null, subscription = null } = {}) {
  if (!subscription) return false;
  if (caller?.owner) return true;
  return caller?.scope?.kind === 'personal'
    && String(subscription.scope?.kind ?? '') === 'personal'
    && String(subscription.scope?.id ?? '') === String(caller.scope.id ?? '');
}
