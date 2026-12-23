// N1 授权服务层：把 store 的 ACL 行与纯函数 access.js 接起来。
//
// 边界：
//   - 只做"读行 → 拆资源 → 调纯函数"；不做作用域可见性判断（那属于工具/入口）。
//   - 授权写库与 lifecycle 审计由 store 在同一事务完成；本层只做参数拆解与动作分组。
//   - v1 只接受 Owner 调用（tools 层校验），本层不重复判断调用者身份。

import { ACL_ACTIONS, SUBJECT_SCOPED_ACTIONS, ACCESS_CODE, decideAccess, structuralOwner } from './access.js';

function aclError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

/**
 * @param {object} deps.store 订阅 store
 * @param {Function} deps.log  授权变更日志
 */
export function createAclAccess({ store, log = () => {} } = {}) {
  function subjectLinks(subscriptionId) {
    return store.listSubjectLinks(subscriptionId);
  }

  function list({ personId = null, subscriptionId = null, includeRevoked = false } = {}) {
    return store.listAcl({ personId, subscriptionId, includeRevoked });
  }

  /**
   * 授权：按动作粒度拆成 1–2 行（整条订阅 / 订阅×主体）。
   * 返回本次写入或合并后的 ACL 行数组。
   */
  function grant({ subscriptionId, personId, actions = [], actor = 'owner', account = null } = {}) {
    const subscription = store.get(subscriptionId);
    if (!subscription) throw aclError('NOT_FOUND', `订阅不存在：${subscriptionId}`, { status: 404 });
    const wanted = [...new Set((Array.isArray(actions) ? actions : []).map(String).filter(Boolean))]
      .filter(action => ACL_ACTIONS.includes(action));
    if (!wanted.length) {
      throw aclError('INVALID_ACTION', `可用动作：${ACL_ACTIONS.join(' / ')}`, { status: 400, allowed: [...ACL_ACTIONS] });
    }

    const pairs = subjectLinks(subscriptionId);
    const subjectActions = wanted.filter(action => SUBJECT_SCOPED_ACTIONS.includes(action));
    const subscriptionActions = wanted.filter(action => !SUBJECT_SCOPED_ACTIONS.includes(action));
    if (subjectActions.length) {
      if (pairs.length > 1) {
        throw aclError('MULTI_SUBJECT_REQUIRES_OWNER', '多主体订阅的主体级动作 v1 不开放给关联者', { status: 409 });
      }
      // 没有主体关联（纯内容订阅）：没有别的所有者需要保护，退化成订阅级授权。
      if (!pairs.length) subscriptionActions.push(...subjectActions);
    }
    const scopedSubjectActions = pairs.length ? subjectActions : [];

    const grants = [];
    if (subscriptionActions.length) {
      grants.push(store.upsertAcl({
        resourceKind: 'subscription', resourceId: subscriptionId, personId,
        actions: subscriptionActions, actor, account, subscriptionId
      }));
    }
    if (scopedSubjectActions.length) {
      grants.push(store.upsertAcl({
        resourceKind: 'subject', resourceId: pairs[0].id, personId,
        actions: scopedSubjectActions, actor, account, subscriptionId
      }));
    }
    log(`[subscriptions][acl] grant ${personId} → ${subscriptionId}: ${wanted.join(',')} by ${actor}（${grants.length} 行）`);
    return grants;
  }

  function revoke({ id, actor = 'owner' } = {}) {
    const row = store.revokeAcl({ id, actor });
    log(`[subscriptions][acl] revoke acl=${row.id} person=${row.personId} by ${actor}`);
    return row;
  }

  /**
   * 判定管理动作。
   * 传入的 principal 可带 `service`（PersonService），用于沿 merged_into 解析 canonical。
   */
  function judge({ caller = null, principal = null, subscription = null, action = '', actions = [action] } = {}) {
    if (!subscription) {
      return { allowed: false, basis: 'acl', code: ACCESS_CODE.SUBSCRIPTION_MISSING, aclId: null };
    }
    if (structuralOwner({ caller, subscription })) {
      return { allowed: true, basis: 'structural-owner', code: ACCESS_CODE.OWNER, aclId: null };
    }
    let mergedInto = null;
    if (principal?.service && typeof principal.service.resolveById === 'function' && principal.personId) {
      try {
        mergedInto = principal.service.resolveById(principal.personId)?.mergedInto ?? null;
      } catch {
        mergedInto = null;
      }
    }
    const person = principal?.personId ? { personId: principal.personId, mergedInto, qq: principal.qq ?? null } : null;
    const pairs = person ? subjectLinks(subscription.id) : [];
    const acls = person
      ? store.listAcl({ personId: person.personId, subscriptionId: subscription.id, includeRevoked: true })
      : [];
    let decision;
    for (const action of actions) {
      decision = decideAccess({ principal: person, subscription, subjectPairs: pairs, acls, action });
      if (!decision.allowed) break;
    }
    return { ...decision, allowed: decision?.allowed === true, basis: 'acl', subjectPairCount: pairs.length, aclCount: acls.length };
  }

  return { actions: ACL_ACTIONS, subjectLinks, list, grant, revoke, judge };
}
