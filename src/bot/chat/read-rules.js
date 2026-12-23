// 私聊上下文规则：新开档（floor）、持续范围（range）、下一条（next）。
//
// 规则只描述“不读哪些消息”，不保存正文，也不替代 Run 级 readScope：
// orchestrator 在每次 Run 开始时把 active 规则编译成一份额外的 readScope，
// 再与本人一次性的 /不看 intent 合并。群聊不使用本模块。
import { randomUUID } from 'node:crypto';
import { mergeReadScopes, normalizeReadScope } from './read-eligibility.js';

export const READ_RULE_KINDS = Object.freeze(['floor', 'range', 'next']);

function ruleBase(chatKey, rule, scope, source) {
  return normalizeReadScope({
    ...scope,
    chatKey,
    issuedBy: rule.createdBy,
    issuedAt: rule.createdAt,
    revision: rule.revision,
    source,
  });
}

function nextMessageAfter(store, chatKey, afterTs) {
  const rows = store.recent(chatKey, { limit: 200, includeSelf: false, forModel: true }) ?? [];
  return rows.find(row => Number(row?.ts) > Number(afterTs) && !row?.isPoke && !row?.recalled) ?? null;
}

/**
 * Compile active rules for one Run.
 * @returns {{scope: object|null, rules: object[], consumedRuleIds: string[], persistent: boolean}}
 */
export function resolveReadRules({ store, chatKey, now = Date.now() } = {}) {
  const rules = store.listReadRules(chatKey, { status: 'active', now });
  const scopes = [];
  const consumedRuleIds = [];
  for (const rule of rules) {
    if (rule.kind === 'floor') {
      const floorTs = Number(rule.payload?.floorTs);
      if (Number.isSafeInteger(floorTs) && floorTs > 0) {
        scopes.push(ruleBase(chatKey, rule, { floorTs }, 'read-rule:floor'));
      }
      continue;
    }
    if (rule.kind === 'range') {
      const payload = rule.payload?.scope;
      if (payload) scopes.push(ruleBase(chatKey, rule, payload, 'read-rule:range'));
      continue;
    }
    if (rule.kind === 'next') {
      const row = nextMessageAfter(store, chatKey, rule.payload?.afterTs ?? rule.createdAt);
      if (!row) continue;
      scopes.push(ruleBase(chatKey, rule, {
        excludedLocalIds: [row.id],
        excludedMids: row.mid == null ? [] : [row.mid],
      }, 'read-rule:next'));
      consumedRuleIds.push(rule.ruleId);
    }
  }
  return {
    scope: mergeReadScopes(scopes.filter(Boolean)),
    rules,
    consumedRuleIds,
    persistent: rules.some(rule => rule.kind !== 'next') || consumedRuleIds.length > 0,
  };
}

export function consumeReadRules(store, chatKey, ruleIds = [], { now = Date.now() } = {}) {
  for (const ruleId of ruleIds) store.setReadRuleStatus(chatKey, ruleId, 'consumed', { now });
}

export function addFloorRule({ store, chatKey, createdBy, now = Date.now(), label = null } = {}) {
  // 同一私聊只保留一个生效中的起点；再次新开档时把旧起点标记为取消，
  // 但恢复仍是“取消全部规则”，所以旧上文不会丢。
  for (const rule of store.listReadRules(chatKey, { status: 'active' })) {
    if (rule.kind === 'floor') store.setReadRuleStatus(chatKey, rule.ruleId, 'cancelled', { now });
  }
  return store.addReadRule({
    ruleId: randomUUID(), chatKey, kind: 'floor',
    payload: { floorTs: now }, label, createdBy, createdAt: now,
  });
}

export function addRangeRule({ store, chatKey, descriptor, summary = null, createdBy, now = Date.now(), label = null, expiresAt = null } = {}) {
  return store.addReadRule({
    ruleId: randomUUID(), chatKey, kind: 'range',
    payload: { scope: { ...descriptor, chatKey }, summary }, label,
    createdBy, createdAt: now, expiresAt,
  });
}

export function addNextRule({ store, chatKey, createdBy, now = Date.now(), label = null } = {}) {
  return store.addReadRule({
    ruleId: randomUUID(), chatKey, kind: 'next',
    payload: { afterTs: now }, label, createdBy, createdAt: now,
  });
}

export function clearReadRules({ store, chatKey, now = Date.now() } = {}) {
  return store.clearReadRules(chatKey, { now });
}
