// 有效订阅能力（S1 Phase 5 · O4 四态）。
//
// 目的：让 Owner 与普通群友看到"这条订阅到底会不会真的通知"，而不是把
// "创建成功"误读成"通知已生效"。
//
// 设计约束：
//   1. **不另建规则引擎**：逐类型判定直接复用 eligibility.decideEligibility，
//      与创建期 decision、发送前 recheckEligibility 是同一份判定。
//   2. **只读推导**：不抓取、不写库、不产生事件（CONTRACT §5.2 硬约束 5）。
//   3. **运行态与能力分离**：enabled/paused/deleted 是运行状态；能力状态只回答
//      "在定义与当前配置下，哪些事件类型能被通知"。暂停不改写能力结论。
//   4. preview / create / update / why / list 共用本文件，不各自拼字符串。
//
// 四态（CONTRACT §5.2）：
//   ACTIVE_NOTIFY     声明的类型全部可通知
//   PARTIAL_NOTIFY    只有部分可通知（必须列出被挡类型 + 原因码）
//   ACTIVE_RECORD_ONLY 可运行、会入库，但通知未生效（不得承诺即时通知）
//   REJECTED          连"记录"都不可靠（模块未启用 / 定义非法 / 能力无法解析）

import { classifyEvent, PRODUCERS } from './classify.js';
import { decideEligibility, capabilityVersionOf, notifyKindFor, isImmediateForMixed } from './eligibility.js';
import { EVENT_TYPES, DEADLINE_EVENT_TYPES } from './schema.js';
import { normalizeScope, isOwnerScope, policyAllowsImmediate } from './scope.js';
import { modelModeOf, processingOf } from './processing.js';

export const CAPABILITY_STATES = Object.freeze([
  'ACTIVE_NOTIFY', 'PARTIAL_NOTIFY', 'ACTIVE_RECORD_ONLY', 'REJECTED'
]);

export const CAPABILITY_STATE = Object.freeze({
  ACTIVE_NOTIFY: 'ACTIVE_NOTIFY',
  PARTIAL_NOTIFY: 'PARTIAL_NOTIFY',
  ACTIVE_RECORD_ONLY: 'ACTIVE_RECORD_ONLY',
  REJECTED: 'REJECTED'
});

/**
 * 稳定原因码。新增项必须同时写进本表与文档，禁止在调用点拼临时字符串。
 * MODEL_REJECTED 是 Owner 口径里的叫法，冻结契约（CONTRACT §4.4）的落库名是
 * MODEL_GATE_DROP；两者是同一件事，读取时互为别名，不新增第二个状态。
 */
export const CAPABILITY_REASON = Object.freeze({
  NOTIFY_OK: 'NOTIFY_OK',
  TYPE_NOT_ENABLED: 'TYPE_NOT_ENABLED',
  SCOPE_NOTIFY_OFF: 'SCOPE_NOTIFY_OFF',
  DELIVERY_DISABLED: 'DELIVERY_DISABLED',
  MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE',
  ANALYSIS_PENDING: 'ANALYSIS_PENDING',
  // D3：声明了但没有任何源会产出的类型 / Adapter 能力未验证（不得伪装为可通知）。
  TYPE_NOT_PRODUCIBLE: 'TYPE_NOT_PRODUCIBLE',
  TYPE_UNVERIFIED: 'TYPE_UNVERIFIED',
  UNAVAILABLE: 'UNAVAILABLE',
  INVALID_DEFINITION: 'INVALID_DEFINITION',
  CAPABILITY_UNRESOLVED: 'CAPABILITY_UNRESOLVED'
});

/** 原因码 → 给人看的短句（不得把"没资格"说成"内容不重要"）。 */
export const REASON_TEXT = Object.freeze({
  NOTIFY_OK: '有通知路径',
  TYPE_NOT_ENABLED: '类型不在投递白名单（只入库）',
  SCOPE_NOTIFY_OFF: '所在作用域未开启通知（只入库）',
  DELIVERY_DISABLED: '投递总开关关闭（只入库）',
  MODEL_UNAVAILABLE: '要求模型筛选，但模型当前不可用（只入库）',
  ANALYSIS_PENDING: '等待模型筛选',
  TYPE_NOT_PRODUCIBLE: '该类型没有任何源会产出（声明了但不会发生）',
  TYPE_UNVERIFIED: 'Adapter 能力未验证，不能承诺通知',
  UNAVAILABLE: '订阅模块未启用',
  INVALID_DEFINITION: '订阅定义不完整',
  CAPABILITY_UNRESOLVED: '能力无法解析',
  // 事件级决策码（why 用；与 capability 状态码分属两层）
  RULE_EXCLUDED: '被关键词黑名单否决',
  RULE_MIN_PRIORITY: '分数低于下限',
  RULE_DAILY_LIMIT: '超过当日条数上限',
  MODEL_GATE_DROP: '模型判定不通知（模型拒绝）',
  MODEL_REJECTED: '模型判定不通知（模型拒绝）',
  MODEL_GATE_DEFERRED: '分析晚到，事件已进入投递，只补摘要',
  MODEL_BUDGET_TICK: '本轮分析预算用尽，留待下一轮',
  MODEL_BUDGET_DAILY: '当日分析预算用尽（未评估，不是模型拒绝）',
  MODEL_WAIT_TIMEOUT: '等待模型超时（未评估，不是模型拒绝）',
  MODEL_ERROR: '分析连续失败（未评估，不是模型拒绝）',
  CANCELLED_ON_TYPES_CHANGE: '投递白名单收窄，排队事件被取消（未发送）',
  CANCELLED_ON_POLICY: '作用域策略变更，排队事件被取消（未发送）',
  CANCELLED_ON_DELETE: '订阅删除，排队事件被取消（未发送）',
  DESTINATION_REVOKED: '目标解绑（只入库）',
  CLAIM_EXPIRED: '发送认领超时，结果不明',
  CLAIM_EXPIRED_UNFENCED: '认领后未取得授权栅栏即过期（从未提交发送）',
  SEND_CONFIRMED: '已发送并取得平台回执',
  SEND_FAILED: '发送明确失败',
  SEND_UNKNOWN: '发送结果不明（可能已送达，不自动重放）',
  SEND_UNKNOWN_OR_FAILED: '删除/取消发生在授权之后；外部发送结果以回执为准',
  LEGACY_UNKNOWN: '历史数据：没有决策证据，只能按状态解释',
  UNKNOWN: '结果不明（不能判定成功，也不能判定失败）'
});

/** 事件级决策码：规范名 + 展示别名（MODEL_REJECTED 不是第二个落库码）。 */
const REASON_ALIAS = { MODEL_REJECTED: 'MODEL_GATE_DROP' };

export function canonicalReason(code) {
  const raw = String(code ?? '');
  return REASON_ALIAS[raw] ?? raw;
}

/** 声明类型：没有 detect.types 的旧行按 kind/adapter 回退到建订阅时的默认值。 */
export function declaredTypesOf(definition = {}) {
  const declared = Array.isArray(definition?.detect?.types)
    ? definition.detect.types.map(String).filter(Boolean) : [];
  if (declared.length) return [...new Set(declared)];
  const adapter = definition?.sources?.[0]?.adapter;
  if (definition?.kind === 'deadline') return [...DEADLINE_EVENT_TYPES];
  if (adapter === 'live-status') return ['STATE_FLIPPED'];
  return EVENT_TYPES.filter(type => String(type).startsWith('CONTENT_'));
}

/**
 * 声明类型对应的"生产者映射"。
 *
 * 结构性豁免只认领域映射（classify.js），所以能力解析也必须先把 producer
 * 算对：开播只可能来自 live-status 边沿，期限类型只来自期限对账/到点；
 * 其余一律 content-diff（即使类型名长得像结构性，也会被判为 CONTENT）。
 */
export function producerForType(definition = {}, type = '') {
  const adapter = definition?.sources?.[0]?.adapter;
  if (definition?.kind === 'deadline' || DEADLINE_EVENT_TYPES.includes(String(type))) {
    return String(type) === 'DEADLINE_DUE' ? PRODUCERS.DEADLINE_DUE : PRODUCERS.DEADLINE_RECONCILE;
  }
  if (adapter === 'live-status' && String(type) === 'STATE_FLIPPED') return PRODUCERS.LIVE_STATUS_EDGE;
  return PRODUCERS.CONTENT_DIFF;
}

// ── D3：Adapter → 可产出事件类型（静态能力表） ──────────────────────────
//
// 只登记**当前代码路径真的会产出**的类型：
//   - 内容适配器走 diffBlocks → classify()，只会产出 CONTENT_BLOCK_ADDED / MODIFIED；
//     CONTENT_CREATED 作为同一能力的声明别名保留（"有新内容"这件事确实会通知），
//     但不谎称它有自己的产出路径。
//   - live-status 只在边沿判定成立时产出 STATE_FLIPPED（service 里 stateFlip 分支）。
//   - FIELD_CHANGED / CONTENT_BLOCK_REMOVED 目前**没有**任何生产路径
//     （见 adapters/field-watch.js 顶部注释），所以不登记。
//   - 期限订阅（kind=deadline）不走块级差，产物是 DEADLINE_*。
const CONTENT_DIFF_TYPES = Object.freeze(['CONTENT_CREATED', 'CONTENT_BLOCK_ADDED', 'CONTENT_BLOCK_MODIFIED']);

export const ADAPTER_PRODUCIBLE_TYPES = Object.freeze({
  'steam-news-api': CONTENT_DIFF_TYPES,
  rss: CONTENT_DIFF_TYPES,
  'web-html': CONTENT_DIFF_TYPES,
  'field-watch': CONTENT_DIFF_TYPES,
  mediawiki: CONTENT_DIFF_TYPES,
  'bilibili-dynamic': CONTENT_DIFF_TYPES,
  'battlefield6-matches': CONTENT_DIFF_TYPES,
  'github-release': CONTENT_DIFF_TYPES,
  'live-status': Object.freeze(['STATE_FLIPPED'])
});

/** 每条 Source 单独解析"实际可产出类型"；未知 adapter 标记为未验证（不猜）。 */
export function sourceCapabilitiesOf(definition = {}) {
  const isDeadline = definition?.kind === 'deadline';
  return (definition?.sources ?? []).map((source, index) => {
    const adapter = String(source?.adapter ?? '');
    const known = ADAPTER_PRODUCIBLE_TYPES[adapter];
    // 期限订阅不走块级差（service 的 isDeadline 分支），产物只有 DEADLINE_*；
    // 因此不能把内容适配器的 CONTENT_* 也算进"可产出"。
    const types = isDeadline ? new Set(DEADLINE_EVENT_TYPES) : new Set(Array.isArray(known) ? known : []);
    return {
      index,
      adapter,
      verified: Array.isArray(known),
      producibleTypes: [...types]
    };
  });
}

/**
 * 某声明类型是否真的会被产出：
 *   - 任一已验证源能产出 → producible；
 *   - 否则若有未验证源 → unverified（不得承诺通知）；
 *   - 否则 → not producible（声明了但不会发生）。
 */
export function productionOf(type, sources = []) {
  const verified = sources.filter(source => source.verified && source.producibleTypes.includes(type));
  if (verified.length) return { producible: true, unverified: false, sourceIndexes: verified.map(source => source.index) };
  const unverified = sources.filter(source => !source.verified);
  if (unverified.length) return { producible: false, unverified: true, sourceIndexes: unverified.map(source => source.index) };
  return { producible: false, unverified: false, sourceIndexes: [] };
}

/** 运行态：与能力状态刻意分开，暂停不等于"通知能力不足"。 */
export function runtimeOf(subscription, { moduleReady = true } = {}) {
  if (!moduleReady) return { state: 'unavailable', enabled: null };
  if (!subscription) return { state: 'unknown', enabled: null };
  const enabled = subscription.enabled !== false;
  return { state: enabled ? 'active' : 'paused', enabled };
}

function rejected(base, code, detail = null) {
  return {
    ...base,
    state: CAPABILITY_STATE.REJECTED,
    code,
    reasons: [code],
    notifiableTypes: [],
    blockedTypes: base.declaredTypes.map(type => ({ type, code, eventClass: null })),
    ...(detail ? { detail } : {})
  };
}

/**
 * 顶层通知形态（展示口径）：有 notify.mode 时按 eligibility.notifyKindFor 取，
 * 不再直接用作用域策略 —— 那正是"这条是 daily，却显示成群内只入库"的来源。
 * mixed 同时具备即时与汇总两半时展示为 immediate+digest。
 */
function capabilityNotify({ scope, mode, scopePolicy, declaredTypes = [] }) {
  if (!mode) return isOwnerScope(scope) ? 'immediate' : (scopePolicy?.notify ?? 'none');
  if (mode === 'mixed') {
    const canImmediate = isOwnerScope(scope) || policyAllowsImmediate(scopePolicy);
    const hasImmediate = declaredTypes.some(type => isImmediateForMixed({ type }));
    if (canImmediate && hasImmediate) {
      const digest = notifyKindFor({ scope, mode, scopePolicy });
      return digest === 'digest' ? 'immediate+digest' : (isOwnerScope(scope) ? 'immediate' : 'qq-immediate');
    }
  }
  return notifyKindFor({ scope, mode, scopePolicy });
}

function deliveryKindOf(notify) {
  if (notify === 'immediate+digest') return 'immediate+digest';
  if (!notify || notify === 'none') return 'none';
  return String(notify).endsWith('digest') ? 'digest' : 'immediate';
}

/**
 * 解析一条订阅（或一份待创建的定义）的有效通知能力。
 *
 * @param {object}  args
 * @param {object?} args.definition     定义（preview 用；create 后可用 subscription.config）
 * @param {object?} args.subscription   订阅行（决定 runtime；enabled 不参与能力判定）
 * @param {object?} args.scope          作用域；缺省取 subscription.scope
 * @param {object?} args.scopePolicy    作用域策略 {notify, version}
 * @param {object}  args.deliveryConfig 当前投递配置 {enabled, types, intervalSec, digest}
 * @param {object}  args.analysisConfig 当前分析配置 {enabled, maxPerTick, maxWaitSec}
 * @param {boolean} args.moduleReady    订阅模块是否可用
 * @param {Date}    args.now            注入时钟
 */
export function resolveCapability({
  definition = null, subscription = null, scope = null, scopePolicy = null,
  deliveryConfig = {}, analysisConfig = {}, moduleReady = true, now = new Date()
} = {}) {
  const config = definition ?? subscription?.config ?? null;
  const resolvedScope = normalizeScope(scope ?? subscription?.scope ?? { kind: 'owner', id: '' });
  const base = {
    version: 1,
    resolvableAt: toIso(now),
    scope: resolvedScope,
    runtime: runtimeOf(subscription, { moduleReady }),
    declaredTypes: [],
    notifiableTypes: [],
    blockedTypes: [],
    reasons: [],
    requiresAnalysis: false
  };

  if (!moduleReady) return rejected(base, CAPABILITY_REASON.UNAVAILABLE);
  if (!config || !Array.isArray(config.sources) || !config.sources.length) {
    return rejected(base, CAPABILITY_REASON.INVALID_DEFINITION);
  }

  const declaredTypes = declaredTypesOf(config);
  base.declaredTypes = declaredTypes;
  if (!declaredTypes.length) return rejected(base, CAPABILITY_REASON.CAPABILITY_UNRESOLVED);

  // D3：先算"这些类型真的会从哪些源产出"，再叠加通知策略。两者都满足才算可通知。
  const sources = sourceCapabilitiesOf(config);
  base.sources = sources;
  base.unverifiedSources = sources.filter(source => !source.verified).map(source => ({ index: source.index, adapter: source.adapter }));

  const notify = capabilityNotify({
    scope: resolvedScope, mode: config?.notify?.mode ?? null, scopePolicy, declaredTypes
  });
  const processing = processingOf(config, { analysisConfig });
  const model = { mode: modelModeOf(processing), requested: config?.policy?.modelScreen ?? 'inherit', modelAvailable: analysisConfig?.enabled === true };
  const deliveryTypes = Array.isArray(deliveryConfig?.types) ? deliveryConfig.types.map(String) : [];

  // 能力判定用"启用中的同一份定义"，这样暂停不会把能力改成"不可用"。
  const synthetic = { enabled: true, scope: resolvedScope, config };

  const notifiableTypes = [];
  const blockedTypes = [];
  const reasons = new Set();
  let requiresAnalysis = false;

  for (const type of declaredTypes) {
    const producer = producerForType(config, type);
    const production = productionOf(type, sources);
    const eventClass = classifyEvent({ type, producer }).eventClass;
    if (!production.producible) {
      blockedTypes.push({
        type,
        code: production.unverified ? CAPABILITY_REASON.TYPE_UNVERIFIED : CAPABILITY_REASON.TYPE_NOT_PRODUCIBLE,
        eventClass
      });
      reasons.add(production.unverified ? CAPABILITY_REASON.TYPE_UNVERIFIED : CAPABILITY_REASON.TYPE_NOT_PRODUCIBLE);
      continue;
    }
    const decision = decideEligibility({
      event: { type, producer }, subscription: synthetic, scopePolicy, deliveryConfig, analysisConfig
    });
    // 显式 gate + 模型不可用：事件会在等待上限后落 stored，不能对外说"可以通知"。
    if (decision.eligible && decision.requiresModelWait && decision.modelAvailable === false) {
      blockedTypes.push({ type, code: CAPABILITY_REASON.MODEL_UNAVAILABLE, eventClass });
      reasons.add(CAPABILITY_REASON.MODEL_UNAVAILABLE);
      continue;
    }
    if (!decision.eligible) {
      blockedTypes.push({ type, code: decision.code, eventClass });
      reasons.add(decision.code);
      continue;
    }
    if (decision.requiresModelWait) requiresAnalysis = true;
    notifiableTypes.push(type);
  }

  let state;
  if (!notifiableTypes.length) state = CAPABILITY_STATE.ACTIVE_RECORD_ONLY;
  else if (blockedTypes.length) state = CAPABILITY_STATE.PARTIAL_NOTIFY;
  else state = CAPABILITY_STATE.ACTIVE_NOTIFY;
  if (!reasons.size) reasons.add(CAPABILITY_REASON.NOTIFY_OK);

  const capabilityVersion = capabilityVersionOf({ deliveryConfig, analysisConfig });

  return {
    ...base,
    state,
    code: [...reasons][0],
    notify,
    // 投递节奏：immediate=逐条；*digest=汇总；immediate+digest=两半并存；none=关。
    delivery: deliveryKindOf(notify),
    declaredTypes,
    notifiableTypes,
    blockedTypes,
    reasons: [...reasons],
    requiresAnalysis,
    modelMode: model.mode,
    requestedMode: model.requested,
    modelAvailable: model.modelAvailable !== false,
    modelScreen: config?.policy?.modelScreen ?? 'inherit',
    processing,
    capabilityVersion,
    inputs: {
      deliveryEnabled: deliveryConfig?.enabled !== false,
      deliveryTypes,
      analysisEnabled: analysisConfig?.enabled === true,
      scopePolicyNotify: scopePolicy?.notify ?? null,
      scopePolicyVersion: scopePolicy?.version ?? null,
      scopePolicyAllowImmediate: scopePolicy?.allowImmediate === true,
      scopePolicyUpgradeApproval: scopePolicy?.upgradeApproval ?? 'none'
    }
  };
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.now());
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

const TARGET_TEXT = (scope, notify) => {
  if (notify === 'none') return '未开启';
  if (isOwnerScope(scope)) return 'Owner 私聊';
  if (notify === 'owner-digest') return `Owner 私聊（汇总本群 ${scope.id}）`;
  if (scope.kind === 'group') return `本群（${scope.id}）`;
  return '本人私聊';
};

const TIMING_TEXT = (capability, deliveryConfig = {}) => {
  if (capability.notify === 'none') return '不会发送';
  if (capability.notify === 'immediate+digest') return '逐条 + 每日/每周汇总发送';
  if (String(capability.notify).endsWith('digest')) return '每日汇总发送';
  const interval = Math.max(15, Number(deliveryConfig?.intervalSec) || 60);
  return `逐条发送（每 ${interval} 秒检查待发队列）`;
};

/**
 * 回执文案（工具与 API 共用）。
 * 红线：ACTIVE_RECORD_ONLY / REJECTED 不得出现"会推送到…"这类无条件承诺。
 */
export function formatCapability(capability, { deliveryConfig = {}, includeRuntime = true } = {}) {
  if (!capability) return '';
  const { state, scope } = capability;
  const target = TARGET_TEXT(scope, capability.notify);
  const timing = TIMING_TEXT(capability, deliveryConfig);
  const blocked = capability.blockedTypes.map(item => `${item.type}（${item.code}）`).join('、');
  let text;
  if (state === CAPABILITY_STATE.REJECTED) {
    text = `通知无法解析（REJECTED）：${REASON_TEXT[capability.code] ?? capability.code}。这条订阅连"记录"都不可靠，不应视为已创建成功。`;
  } else if (state === CAPABILITY_STATE.ACTIVE_RECORD_ONLY) {
    const why = [...new Set(capability.blockedTypes.map(item => item.code))]
      .map(code => REASON_TEXT[code] ?? code).join('；');
    text = `通知尚未生效（ACTIVE_RECORD_ONLY）：只会检测并入库，不会发往平台。原因：${why}。`;
  } else if (state === CAPABILITY_STATE.PARTIAL_NOTIFY) {
    text = `部分类型可通知（PARTIAL_NOTIFY）：发到${target}，${timing}；可通知 ${capability.notifiableTypes.join('、')}；不通知 ${blocked}。`;
  } else {
    text = `订阅通知已生效（ACTIVE_NOTIFY）：发到${target}，${timing}；可通知 ${capability.notifiableTypes.join('、')}。`;
    if (capability.requiresAnalysis) {
      text += '其中内容类型会先经模型筛选，未评估/超时不会通知。';
    }
    text += '平台是否真正收到取决于目标绑定与发送结果，这里只承诺"会尝试通知"。';
  }
  if (includeRuntime && capability.runtime?.state === 'paused') {
    text += '（订阅当前已暂停：恢复后才开始检查；暂停不改变上面的能力结论。）';
  }
  if (capability.unverifiedSources?.length) {
    text += `（未验证的 Adapter：${capability.unverifiedSources.map(item => item.adapter || '(未知)').join('/')}；不承诺这些源的通知）`;
  }
  return text;
}

/** 一行摘要（列表/事件类工具用）。 */
export function formatCapabilityShort(capability) {
  if (!capability) return '';
  switch (capability.state) {
    case CAPABILITY_STATE.ACTIVE_NOTIFY:
      return capability.requiresAnalysis ? '能力：可通知（内容先经模型筛选）' : '能力：可通知';
    case CAPABILITY_STATE.PARTIAL_NOTIFY:
      return `能力：部分通知（${[...new Set(capability.blockedTypes.map(item => item.code))].join('/')}）`;
    case CAPABILITY_STATE.ACTIVE_RECORD_ONLY:
      return `能力：只入库（通知未生效：${[...new Set(capability.blockedTypes.map(item => item.code))].join('/')}）`;
    default:
      return `能力：不可用（${capability.code}）`;
  }
}

/** 状态中文名（诊断输出用，避免让用户记英文枚举）。 */
export const CAPABILITY_STATE_TEXT = Object.freeze({
  ACTIVE_NOTIFY: '可通知',
  PARTIAL_NOTIFY: '部分通知',
  ACTIVE_RECORD_ONLY: '只入库（通知未生效）',
  REJECTED: '能力不可用'
});

/**
 * 单条事件的决策解释（x_subscription_why 用）。
 *
 * 只根据**已持久化证据**说话：
 *   decision_code / decision_json / analysis / model_mode / analysis_deadline /
 *   delivery_receipt / receipt_late / fence_at / delivery_cancelled。
 * 没有证据的历史行标 LEGACY_UNKNOWN，不猜"当时被模型拒了"。
 */
export function describeEventEvidence(event = {}) {
  const status = String(event.status ?? '');
  const receipt = event.deliveryReceipt ?? null;
  const late = event.receiptLate ?? null;
  const decision = event.decision ?? null;
  const deferred = event.analysis?._deferred ?? null;
  // P0：投递阶段结论优先于创建阶段；历史行没有 delivery 列时仍回退到 create/analysis。
  const rawCode = event.deliveryDecisionCode ?? event.decisionCode ?? decision?.code ?? deferred?.code ?? null;
  const code = canonicalReason(rawCode);

  const make = (category, reasonCode, text, extra = {}) => ({
    category, code: reasonCode, text, ...(code ? { storedCode: code } : {}), ...extra
  });

  // 1) 终态优先：发送侧事实高于分析侧判定（R7 之后两者不再互相覆盖）。
  if (status === 'notified') {
    const ids = Array.isArray(receipt?.messageIds) ? receipt.messageIds.filter(Boolean) : [];
    return make('delivered', 'SEND_CONFIRMED',
      `${REASON_TEXT.SEND_CONFIRMED}${ids.length ? `（messageIds ${ids.join('/')}）` : ''}${event.notifiedAt ? `，${shortStamp(event.notifiedAt)}` : ''}`);
  }
  if (status === 'failed') {
    return make('failed', 'SEND_FAILED', `${REASON_TEXT.SEND_FAILED}${receipt?.reason ? `（${receipt.reason}）` : ''}`);
  }
  if (status === 'unknown') {
    const lateIds = Array.isArray(late?.receipt?.messageIds) ? late.receipt.messageIds.filter(Boolean) : [];
    const extra = lateIds.length
      ? `；迟到回执显示曾发送（messageIds ${lateIds.join('/')}），但状态保持 UNKNOWN、不自动改写`
      : '';
    // Gate 1B / O2-B：Fence 前后分开说——前者可能已发出，后者确定没提交过发送。
    const unfenced = code === 'CLAIM_EXPIRED_UNFENCED';
    const claimExpired = unfenced || code === 'CLAIM_EXPIRED' || receipt?.reason === 'claim-expired';
    const why = unfenced
      ? '认领后未取得授权栅栏即过期（从未提交发送）'
      : claimExpired ? '租约到期未拿到回执（CLAIM_EXPIRED）' : REASON_TEXT.UNKNOWN;
    const reasonCode = unfenced ? 'CLAIM_EXPIRED_UNFENCED' : claimExpired ? 'CLAIM_EXPIRED' : 'UNKNOWN';
    // Gate 1B：过期时若已发生订阅/策略取消，保留取消证据；原因码仍是 CLAIM_EXPIRED*。
    const delivery = event.deliveryDecision ?? null;
    const cancelled = delivery?.cancelled === true || event.deliveryCancelled === true;
    const cancelNote = !cancelled ? ''
      : delivery?.preSendBlocked === true
        ? '；投递因订阅/策略取消而在授权栅栏前中止（从未提交发送）'
        : delivery?.cancelAfterFence === true
          ? '；投递因订阅/策略取消发生在授权栅栏之后（可能已提交发送，外部结果以回执为准）'
          : '；投递因订阅/策略取消（未取得发送回执）';
    return make('unknown', reasonCode, `${why}${cancelNote}${extra}`);
  }
  if (status === 'sending') {
    return make('sending', 'CLAIM_PENDING',
      `已认领第 ${Number(event.attempts ?? 1)} 次发送${event.fenceAt ? '（已过授权栅栏）' : '（未过栅栏）'}，结果待回执`);
  }

  // 2) 分析侧/资格侧决策。
  if (code && REASON_TEXT[code]) {
    const category = code.startsWith('MODEL_') ? 'model'
      : code.startsWith('RULE_') ? 'rule'
        : code.startsWith('CANCELLED_') ? 'cancelled'
          : code === 'TYPE_NOT_ENABLED' || code === 'SCOPE_NOTIFY_OFF' || code === 'DELIVERY_DISABLED'
            ? 'eligibility' : 'other';
    const extra = decision?.budgetTier ? { budgetTier: decision.budgetTier } : {};
    if (deferred && code === 'MODEL_GATE_DEFERRED') {
      return make('model', code, `${REASON_TEXT[code]}（事件当时已是 ${deferred.statusBefore ?? '投递态'}）`, extra);
    }
    return make(category, code, REASON_TEXT[code], extra);
  }

  // 3) 有分析但没决策码（Phase 3 之前写入）：只能解释为"模型判过"。
  if (event.analysis && status === 'suppressed') {
    return make('model', 'MODEL_GATE_DROP', `${REASON_TEXT.MODEL_GATE_DROP}（历史行没有 decision_code，按 analysis 推断）`);
  }
  if (status === 'suppressed') {
    return make('legacy', 'LEGACY_UNKNOWN', '被压制，但缺少原因码（历史数据），无法区分规则压制还是模型压制');
  }
  if (status === 'stored') {
    return make('legacy', 'LEGACY_UNKNOWN', '只是入库（历史数据缺少原因码）：可能是类型白名单/作用域关闭，也可能是预算收口');
  }
  if (status === 'pending') {
    const deadline = event.analysisDeadline ? Date.parse(event.analysisDeadline) : NaN;
    const waiting = Number.isFinite(deadline) && event.modelMode === 'gate'
      ? `（等待模型，截止 ${shortStamp(event.analysisDeadline)}）` : '';
    return make('pending', 'ANALYSIS_PENDING', `等待投递/分析${waiting}`);
  }
  return make('unknown', 'LEGACY_UNKNOWN', REASON_TEXT.LEGACY_UNKNOWN);
}

function shortStamp(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return raw;
  const date = new Date(parsed);
  const pad = number => String(number).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
