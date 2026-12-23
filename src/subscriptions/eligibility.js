// 事件级通知资格与模型权限（S1 Phase 3）。
//
// 一件事只有同时满足"作用域允许通知、类型在白名单、订阅启用、投递启用"才算有资格；
// 模型只在 CONTENT + gate 时参与/阻塞。分类一律走 classify.js 的 classifyEvent
// （类型 + 生产者标记），不按 STRUCTURAL_TYPES 单独推断。
//
// 关键区分：
//   - 创建时的资格 = 当时配置快照（写进 decision_json.inputs）；
//   - 发送前的资格 = 用**当前**配置重算（delivery 认领后、调用 Sender 前复核）。
//   创建时允许 ≠ 永久允许，这正是 O2 的落点。

import { createHash } from 'node:crypto';
import { classifyEvent, EVENT_CLASS } from './classify.js';
import { policyAllowsImmediate } from './scope.js';
import { expandEventTypes } from './schema.js';

export const MODEL_MODES = Object.freeze(['none', 'enrich', 'gate']);
export const DEFAULT_MAX_WAIT_SEC = 3600;

/** 模型模式解析：订阅级 policy.modelScreen，缺省 inherit（跟随全局开关）。 */
export function resolveModelMode({ subscriptionConfig = {}, analysisConfig = {} } = {}) {
  const requested = MODEL_MODES.includes(subscriptionConfig?.policy?.modelScreen)
    ? subscriptionConfig.policy.modelScreen : 'inherit';
  const masterOn = analysisConfig?.enabled === true;
  // 显式 gate + 全局总开关关闭：**保留 gate 意图**，但模型不可用。
  // 这样事件不会被放行（违反"显式筛选"），而是在有界等待后按 MODEL_WAIT_TIMEOUT 终态化。
  if (!masterOn && requested === 'gate') {
    return { mode: 'gate', requested, reason: 'master-switch-off-gate-kept', modelAvailable: false };
  }
  if (!masterOn) return { mode: 'none', requested, reason: requested === 'inherit' ? 'global-disabled' : 'master-switch-off', modelAvailable: false };
  if (requested === 'inherit') return { mode: 'gate', requested, reason: 'inherit-global-enabled', modelAvailable: true };
  return { mode: requested, requested, reason: 'explicit', modelAvailable: true };
}

/** 结构性事件最多 enrich：不阻塞、不否决。 */
export function effectiveModelMode({ eventClass, mode }) {
  if (eventClass === EVENT_CLASS.STRUCTURAL) return mode === 'none' ? 'none' : 'enrich';
  return mode;
}

/**
 * N2：有效通知类型。
 *   - 开关关闭 → 旧语义：全局 `delivery.types`（空 = 不限），订阅级声明被忽略。
 *   - 开关打开且订阅显式声明 → declared ∩ 全局天花板；显式空数组 = 内容一律不通知。
 *   - 开关打开但未声明 → **内容一律不通知**（存量订阅保持"只入库"）。
 *     这样以后放宽全局天花板（加入 CONTENT_*）只会让显式声明的订阅开始推送，
 *     不会把沉默的大多数一起带响。结构性事件不走这条判断（由 classify 决定）。
 */
export function resolveNotifyTypes({ subscriptionConfig = null, deliveryConfig = {} } = {}) {
  // 类型别名（CONTENT_CREATED → CONTENT_BLOCK_ADDED）在两侧都展开：
  // 全局天花板写别名时，实际产出的 ADDED 事件也必须能过；反之亦然。
  const ceiling = expandEventTypes(Array.isArray(deliveryConfig?.types) ? deliveryConfig.types.map(String) : []);
  const enabled = deliveryConfig?.notifyTypesEnabled === true;
  if (!enabled) return { types: ceiling, explicit: false, ceiling };
  const declared = expandEventTypes(Array.isArray(subscriptionConfig?.notify?.types)
    ? subscriptionConfig.notify.types.map(String)
    : []);
  return {
    types: ceiling.length ? declared.filter(type => ceiling.includes(type)) : declared,
    explicit: true,
    ceiling
  };
}

/** 能力指纹：白名单 + 投递开关 + 分析总开关。用于事后解释"当时为什么能发"。 */export function capabilityVersionOf({ deliveryConfig = {}, analysisConfig = {} } = {}) {
  const types = [...(Array.isArray(deliveryConfig.types) ? deliveryConfig.types : [])].map(String).sort();
  const payload = JSON.stringify({ types, delivery: deliveryConfig.enabled === true, analysis: analysisConfig.enabled === true });
  return createHash('sha1').update(payload).digest('hex').slice(0, 16);
}

/** 内容事件里"真正新增了条目"的类型；mixed 模式只对它们即时。 */
const IMMEDIATE_CONTENT_TYPES = new Set(['CONTENT_CREATED', 'CONTENT_BLOCK_ADDED']);
const STRUCTURAL_EVENT_TYPES = new Set(['STATE_FLIPPED', 'DEADLINE_ADDED', 'DEADLINE_DUE', 'DEADLINE_MOVED', 'DEADLINE_REMOVED']);

/** mixed 的"即时半边"：结构性事件或新增条目。能力展示与调度共用这一口径。 */
export function isImmediateForMixed({ type = null, eventClass = null } = {}) {
  return eventClass === EVENT_CLASS.STRUCTURAL
    || STRUCTURAL_EVENT_TYPES.has(String(type))
    || IMMEDIATE_CONTENT_TYPES.has(String(type));
}

/**
 * 事件的通知形态（2026-12-07；2026-12-08 增加通道闸门）。
 *   silent → 'none'（只入库）；immediate → 逐条；daily/weekly → 'digest'（汇总）；
 *   mixed → 结构事件与"新增条目"逐条，修改类进日报（动态/视频避免改一次推一次）。
 *
 * 即时形态必须同时被作用域允许（P1）：qq-digest 群只有 allow_immediate=1 才放行；
 * 否则回落为 none（只入库）或 mixed 的 digest 半边，绝不产出没人认领的 qq-immediate 事件。
 */
export function notifyKindFor({ scope = null, mode = null, scopePolicy = null, type = null, eventClass = null } = {}) {
  const owner = !scope || scope.kind === 'owner';
  const immediateKind = owner ? 'immediate' : 'qq-immediate';
  const immediateAllowed = owner || policyAllowsImmediate(scopePolicy);
  const digestAllowed = owner || String(scopePolicy?.notify ?? '').endsWith('digest');
  if (mode === 'silent') return 'none';
  if (mode === 'immediate') return immediateAllowed ? immediateKind : 'none';
  if (mode === 'mixed') {
    const immediatePart = isImmediateForMixed({ type, eventClass });
    if (immediatePart) return immediateAllowed ? immediateKind : (digestAllowed ? 'digest' : 'none');
    return digestAllowed ? 'digest' : 'none';
  }
  if (mode === 'daily' || mode === 'weekly') return digestAllowed ? 'digest' : 'none';
  return owner ? 'immediate' : (scopePolicy?.notify ?? 'none');
}

/**
 * 统一资格判定（创建时与发送前共用）。
 * @returns {{eligible:boolean, code:string, eventClass:string, basis:string, modelMode:string,
 *   requestedMode:string, modeReason:string, requiresModelWait:boolean, notify:string, capabilityVersion:string}}
 */
export function decideEligibility({ event = {}, subscription = null, scopePolicy = null, deliveryConfig = {}, analysisConfig = {} } = {}) {
  const { eventClass, basis } = classifyEvent(event);
  const resolved = resolveModelMode({ subscriptionConfig: subscription?.config ?? {}, analysisConfig });
  const modelMode = effectiveModelMode({ eventClass, mode: resolved.mode });
  const notify = notifyKindFor({ scope: subscription?.scope, mode: subscription?.config?.notify?.mode, scopePolicy, type: event?.type, eventClass });
  const gate = resolveNotifyTypes({ subscriptionConfig: subscription?.config ?? {}, deliveryConfig });
  const type = String(event?.type ?? '');
  const base = {
    eventClass, basis, modelMode, requestedMode: resolved.requested, modeReason: resolved.reason,
    modelAvailable: resolved.modelAvailable !== false,
    notify, capabilityVersion: capabilityVersionOf({ deliveryConfig, analysisConfig }),
    requiresModelWait: false,
    notifyTypes: gate.types,
    notifyTypesExplicit: gate.explicit
  };

  if (!subscription || subscription.enabled === false) return { ...base, eligible: false, code: 'SUBSCRIPTION_DISABLED' };
  // 只有显式 false 才算"总开关关闭"；未配置（历史调用方/单测）沿用旧行为，不因缺字段阻断。
  if (deliveryConfig.enabled === false) return { ...base, eligible: false, code: 'DELIVERY_DISABLED' };
  if (notify === 'none') return { ...base, eligible: false, code: 'SCOPE_NOTIFY_OFF' };
  // 结构性事件不受类型白名单限制（它由领域映射产出，不是"内容类型"）。
  if (eventClass === EVENT_CLASS.CONTENT) {
    if (gate.explicit ? !gate.types.includes(type) : (gate.types.length && !gate.types.includes(type))) {
      return { ...base, eligible: false, code: 'TYPE_NOT_ENABLED' };
    }
  }
  if (eventClass === EVENT_CLASS.CONTENT && modelMode === 'gate' && !event?.analysis) {
    return { ...base, eligible: true, code: 'ANALYSIS_PENDING', requiresModelWait: true };
  }
  return { ...base, eligible: true, code: 'NOTIFY_OK' };
}

/** 决策记录（写进 events.decision_json）。保证同一阶段只留一条最新结论。 */
export function decisionRecord({ stage, decision, now = new Date(), extra = {} } = {}) {
  return {
    version: 1,
    stage,
    code: decision.code,
    eligible: Boolean(decision.eligible),
    eventClass: decision.eventClass,
    classBasis: decision.basis,
    modelMode: decision.modelMode,
    requestedMode: decision.requestedMode,
    modelAvailable: decision.modelAvailable !== false,
    notify: decision.notify,
    notifyTypes: decision.notifyTypes ?? null,
    notifyTypesExplicit: decision.notifyTypesExplicit === true,
    requiresModelWait: Boolean(decision.requiresModelWait),
    capabilityVersion: decision.capabilityVersion,
    at: now.toISOString(),
    ...extra
  };
}
