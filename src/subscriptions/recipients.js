// N5a：收件人同意（谁愿意收到某条订阅的通知）。
//
// 边界：
//   - 只记录"本人明确开启"的收件关系；Owner 不能替别人开（授权与同意分离）。
//   - 不发送、不排任务：N4b 才会根据这张表扇出个人日报 job。
//   - 收件人按 person 存，目标是本人私聊（target_kind='personal', target_id=QQ）。
//   - 与 ACL 完全独立：有管理权≠愿意收通知，撤销管理权也不自动撤销收件同意。

import { notifyPlanOf } from './time-plan.js';

export function createRecipientsAccess({ store, log = () => {} } = {}) {
  function list({ subscriptionId = null, personId = null, includeRevoked = false } = {}) {
    return store.listRecipients({ subscriptionId, personId, includeRevoked });
  }

  /** 本人这个人有哪些订阅可以收（按主体关联推导），以及当前是否已开启。 */
  function overviewForPerson({ personId, subjectIds = [] } = {}) {
    const subjects = new Set((subjectIds ?? []).map(String));
    const rows = store.list({});
    const recipients = new Map(store.listRecipients({ personId, includeRevoked: false }).map(row => [row.subscriptionId, row]));
    const out = [];
    for (const subscription of rows) {
      const pairs = store.listSubjectLinks(subscription.id);
      if (!pairs.some(pair => subjects.has(String(pair.subjectId)))) continue;
      out.push({
        subscriptionId: subscription.id,
        name: subscription.name,
        enabled: recipients.has(subscription.id),
        window: notifyPlanOf(subscription.config ?? {}).window
      });
    }
    return out;
  }

  /**
   * 本人开启：对所有"关联到本人 confirmed 主体"的订阅记录收件同意。
   * 没有主体关联时返回空列表（不猜、不按名字匹配）。
   */
  function enableForPerson({ personId, qq, subjectIds = [] } = {}) {
    const person = String(personId ?? '');
    const target = String(qq ?? '');
    if (!person || !target) {
      return { enabled: [], total: 0, skipped: 'missing-person-or-qq' };
    }
    const subjects = new Set((subjectIds ?? []).map(String));
    if (!subjects.size) return { enabled: [], total: 0, skipped: 'no-confirmed-subjects' };
    const enabled = [];
    for (const subscription of store.list({})) {
      const pairs = store.listSubjectLinks(subscription.id);
      if (!pairs.some(pair => subjects.has(String(pair.subjectId)))) continue;
      store.upsertRecipient({
        subscriptionId: subscription.id, personId: person,
        targetId: target, targetKind: 'personal', source: 'self', actor: `person:${person}`
      });
      enabled.push({ subscriptionId: subscription.id, name: subscription.name });
    }
    log(`[subscriptions][recipients] enable person=${person} qq=${target.slice(-4).padStart(2, '**')} subs=${enabled.length}`);
    return { enabled, total: enabled.length };
  }

  /** 本人关闭：撤销自己的全部收件同意（单方，不需要 Owner 批准）。 */
  function disableForPerson({ personId } = {}) {
    const person = String(personId ?? '');
    if (!person) return { revoked: 0 };
    const rows = store.listRecipients({ personId: person });
    for (const row of rows) store.revokeRecipient({ id: row.id, actor: `person:${person}` });
    log(`[subscriptions][recipients] disable person=${person} revoked=${rows.length}`);
    return { revoked: rows.length };
  }

  return { list, overviewForPerson, enableForPerson, disableForPerson };
}
