// DeliveryOutcome：唯一权威的投递结果翻译与判定。
//
// 权威实现位于 src/capabilities/delivery/outcome.js，平台无关，由 QQ / 企微 / 微信
// 自动化与未来平台 Sender 共用。
//
// 只做翻译与纯 helper，不执行传输、不另建状态机。
//
// 语义边界：
// - `sent` = 本轮全部分片收到平台发送确认（不等同于收件人已读）。
// - `deduped` 只表示命中「已确认成功」的本地记录（必须带 dedupeSource='confirmed'），不是新发送。
// - `partial` = 有 confirmed/deduped，同时有 failed/unknown；不得报告为已送达或自动重试。
// - `failed` = 所有分片均为明确 pre-send 阻塞/取消或明确远端拒绝；只有 retryable===true 才可自动重试。
// - `unknown` = 结果不明（包含空/缺失/未分类异常/在途/unknown-hold）；不得折叠为 failed、不得升级成功。
// - 存档失败只进入 archiveState/archiveFailures，不改变发送事实，也不触发重发。
//
// 平台 Sender 契约（只翻译事实，不新增状态机）：
// - Sender 返回 `{ sent, failed, unknown?, deduped?, dedupeSource?, archive*, ... }` 批次事实，
//   由 normalizeSendBatchResult 归一为 DeliveryOutcome；抛出的异常由 outcomeFromError 翻译。
// - 空/缺失/畸形/未分类结果必须保持 unknown，绝不升级为 sent，也不得折叠为 failed。
// - 只有 failed 且显式 retryable===true 才允许自动重试；unknown/partial/deduped 永不自动重试。
// - deduped 必须来自已确认成功的本地记录（dedupeSource:'confirmed'），否则降级为 unknown。
// - 平台确认差异保持可表示：sent 分片的 messageId 可缺省（null），回执确认但无传输 ID
//   仍以 confirmed 分片事实表示，不伪造 messageId，也不因此改写确认状态。
// - 明确 pre-send/取消/远端拒绝应携带 phase 或平台错误码；其余传输异常按 unknown 保守处理。

const PRE_SEND_INVALID_CODES = new Set([
  'SEND_INVALID_INPUT',
  // 通道/路由类拒绝发生在提交传输层之前：明确、不可重试。
  'CHANNEL_METHOD_UNSUPPORTED',
  'CHANNEL_NOT_READY',
  'SENDER_UNKNOWN_CHANNEL',
  'CHANNEL_UNKNOWN_TARGET',
  'SENDER_STOPPED',
  'SEND_BLOCKED',
  'DELIVERY_PERSIST_FAILED',
  'DELIVERY_SKIPPED',
  'DELIVERY_ASSET_MISSING',
  'DELIVERY_ASSET_UNAVAILABLE',
]);
const PRE_SEND_RETRYABLE_CODES = new Set(['SEND_RATE_LIMITED']);
const PRE_SEND_CODES = new Set([...PRE_SEND_INVALID_CODES, ...PRE_SEND_RETRYABLE_CODES]);
const CANCELLED_CODES = new Set(['SEND_CANCELLED']);
const REMOTE_REJECT_CODES = new Set(['SEND_REJECTED', 'WECOM_REJECTED', 'SEND_REJECTED']);
const IN_FLIGHT_CODES = new Set(['SEND_IN_FLIGHT']);
const UNKNOWN_HOLD_CODES = new Set(['SEND_UNKNOWN_HOLD']);
const OUTCOME_STATES = new Set(['sent', 'deduped', 'partial', 'failed', 'unknown']);
const ARCHIVE_STATES = new Set(['stored', 'not-required', 'failed', 'mixed']);

function itemId(prefix, index) {
  return `${prefix}:${index}`;
}

function textOf(value) {
  if (value === null || value === undefined) return '';
  return String(value);
}

function reasonOf(item, fallback = 'send failed') {
  const raw = item && typeof item === 'object'
    ? (item.reason ?? item.error ?? item.message ?? item.errorMessage)
    : item;
  const text = textOf(raw).trim();
  return text || fallback;
}

function codeOf(value) {
  return value === null || value === undefined || value === '' ? null : String(value);
}

function joinReasons(entries, fallback = null) {
  const list = [...new Set(entries.map(entry => textOf(entry?.reason).trim()).filter(Boolean))];
  return list.length ? list.join('；') : fallback;
}

function firstErrorCode(entries, fallback = null) {
  for (const entry of entries) {
    const code = codeOf(entry?.code);
    if (code) return code;
  }
  return codeOf(fallback);
}

/**
 * 单个失败事实（来自 result.failed 或异常）的权威分类。
 * 明确 pre-send/取消/远端拒绝 -> failed；其余（未知 phase/code、transport）-> unknown。
 */
function classifyFailure(raw, id) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const code = codeOf(source.code ?? (typeof raw === 'string' ? null : undefined));
  const phase = codeOf(source.phase ?? source.deliveryPhase) ?? null;
  const reason = reasonOf(raw, typeof raw === 'string' ? (raw.trim() || 'send failed') : 'send failed');
  const cancelled = CANCELLED_CODES.has(code) || phase === 'cancelled' || source.cause === 'cancelled';
  const preSend = !cancelled && (phase === 'pre-send' || PRE_SEND_CODES.has(code));
  const remoteRejected = !preSend && !cancelled && (phase === 'transport-rejected' || REMOTE_REJECT_CODES.has(code));

  if (cancelled || preSend || remoteRejected) {
    const normalizedPhase = phase ?? (remoteRejected ? 'transport-rejected' : 'pre-send');
    const invalidNonRetryable = PRE_SEND_INVALID_CODES.has(code);
    const retryable = cancelled || remoteRejected || invalidNonRetryable ? false : source.retryable === true;
    const category = cancelled ? 'cancelled' : (preSend ? 'pre-send' : 'remote-rejected');
    return {
      kind: 'failed',
      category,
      entry: {
        itemId: id,
        messageId: null,
        reason,
        code,
        phase: normalizedPhase,
        retryable,
      },
    };
  }

  return {
    kind: 'unknown',
    category: 'unknown',
    entry: {
      itemId: id,
      messageId: null,
      reason,
      code,
      phase: phase ?? null,
      retryable: false,
    },
  };
}

function preSendCause(category, entry) {
  if (category === 'cancelled') return 'cancelled';
  if (category === 'remote-rejected') return 'remote-rejected';
  if (!category || category !== 'pre-send') return 'pre-send';
  const code = codeOf(entry?.code);
  if (code === 'SEND_INVALID_INPUT') return 'pre-send-invalid';
  if (code === 'SEND_RATE_LIMITED') return 'pre-send-retryable';
  return 'pre-send';
}

function causeForFailureCategories(categories, entries = []) {
  if (!categories.length) return 'pre-send';
  if (categories.every(category => category === 'cancelled')) return 'cancelled';
  if (categories.every(category => category === 'remote-rejected')) return 'remote-rejected';
  if (categories.every(category => category === 'pre-send')) {
    const codes = entries.map(entry => codeOf(entry?.code));
    if (codes.length && codes.every(code => code === 'SEND_INVALID_INPUT')) return 'pre-send-invalid';
    if (codes.length && codes.every(code => code === 'SEND_RATE_LIMITED')) return 'pre-send-retryable';
    return 'pre-send';
  }
  // 混合明确失败（如 pre-send + remote-rejected）：仍确定未确认发送，按最保守的 pre-send 归类。
  return categories.includes('pre-send') ? 'pre-send' : categories[0];
}

function unknownBatchCause(unknownEntries, unknownMeta = []) {
  const phases = unknownMeta.length ? unknownMeta.map(meta => meta.phase) : unknownEntries.map(entry => entry.phase);
  if (phases.length && phases.every(phase => phase === 'in-flight' || IN_FLIGHT_CODES.has(codeOf(phase)))) return 'in-flight';
  if (phases.length && phases.every(phase => phase === 'unknown-hold' || UNKNOWN_HOLD_CODES.has(codeOf(phase)))) return 'unknown-hold';
  if (unknownMeta.length && unknownMeta.every(meta => meta.dedupeSourceUnconfirmed)) return 'unclassified';
  if (unknownEntries.length && unknownEntries.every(entry => codeOf(entry.code) === 'DEDUPE_SOURCE_UNCONFIRMED')) return 'unclassified';
  if (unknownEntries.length && unknownEntries.every(entry => codeOf(entry.code) === 'MISSING_PART_FACT')) return 'unclassified';
  return 'batch-unconfirmed';
}

function archiveAggregate(items, result = {}) {
  const states = [];
  const failures = [];
  for (const item of items) {
    const state = textOf(item?.archiveState).trim();
    if (ARCHIVE_STATES.has(state) && state !== 'mixed') states.push(state);
    const rawFailures = Array.isArray(item?.archiveFailures) ? item.archiveFailures : [];
    for (const failure of rawFailures) {
      if (!failure) continue;
      const entry = { itemId: textOf(failure.itemId || item.itemId || '') || null };
      const code = codeOf(failure.code ?? failure.errorCode);
      if (code) entry.code = code;
      failures.push(entry);
    }
    if (state === 'failed' && !rawFailures.length) {
      const entry = { itemId: textOf(item.itemId || '') || null };
      const code = codeOf(item.archiveErrorCode ?? item.errorCode);
      if (code) entry.code = code;
      failures.push(entry);
    }
  }
  const resultFailures = Array.isArray(result?.archiveFailures) ? result.archiveFailures : [];
  for (const failure of resultFailures) {
    if (!failure) continue;
    const entry = { itemId: textOf(failure.itemId ?? '') || null };
    const code = codeOf(failure.code ?? failure.errorCode);
    if (code) entry.code = code;
    failures.push(entry);
  }
  const unique = new Set(states);
  let archiveState = null;
  if (unique.size === 1) archiveState = [...unique][0];
  else if (unique.size > 1) archiveState = 'mixed';
  else if (ARCHIVE_STATES.has(result?.archiveState)) archiveState = result.archiveState;
  if (failures.length && (!archiveState || archiveState === 'stored' || archiveState === 'not-required')) {
    archiveState = archiveState ? 'mixed' : 'failed';
  }
  return {
    archiveState,
    archiveFailures: failures.length ? failures : null,
  };
}

function withArchiveFields(outcome, archive) {
  if (archive.archiveState) outcome.archiveState = archive.archiveState;
  if (archive.archiveFailures?.length) outcome.archiveFailures = archive.archiveFailures;
  return outcome;
}

/**
 * 从 Sender 的批次结果生成规范 DeliveryOutcome（所有平台 Sender 的唯一入口）。
 * 兼容旧调用方只给 sent/failed 的形状；空/缺失/畸形/undefined 一律保持 unknown，
 * 不会升级为 sent。分片可缺省 messageId（回执确认无传输 ID 仍计入 confirmed），
 * deduped 必须带 dedupeSource==='confirmed'。
 * @param {object} result Sender 返回的 { sent, failed, unknown?, deduped?, ... } 事实
 * @returns {object} DeliveryOutcome
 */
export function normalizeSendBatchResult(result) {
  const source = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
  const sentRaw = Array.isArray(source.sent) ? source.sent : [];
  const failedRaw = Array.isArray(source.failed) ? source.failed : [];
  const unknownRaw = Array.isArray(source.unknown) ? source.unknown : [];
  const dedupedRaw = Array.isArray(source.deduped) ? source.deduped : [];
  const resultDedupeSource = source.dedupeSource === 'confirmed' ? 'confirmed' : null;

  const sent = [];
  const deduped = [];
  const failed = [];
  const unknown = [];
  const failedCategories = [];
  const unknownMeta = [];
  const archiveItems = [];

  sentRaw.forEach((item, index) => {
    const id = itemId('part', index);
    if (!item || typeof item !== 'object') {
      const entry = {
        itemId: id, messageId: null, reason: 'missing sent part fact',
        code: 'MISSING_PART_FACT', phase: null, retryable: false,
      };
      unknown.push(entry);
      unknownMeta.push({ phase: null, missingFact: true });
      return;
    }
    if (item.deduped === true) {
      const dedupeSource = item.dedupeSource === 'confirmed' ? 'confirmed'
        : (resultDedupeSource === 'confirmed' ? 'confirmed' : null);
      if (dedupeSource === 'confirmed') {
        deduped.push({
          itemId: id,
          reason: textOf(item.reason ?? source.reason ?? 'local-dedupe-window'),
          dedupeSource: 'confirmed',
        });
      } else {
        const entry = {
          itemId: id, messageId: null, reason: textOf(item.reason ?? 'dedupe source unconfirmed'),
          code: 'DEDUPE_SOURCE_UNCONFIRMED', phase: null, retryable: false,
        };
        unknown.push(entry);
        unknownMeta.push({ phase: null, dedupeSourceUnconfirmed: true });
      }
      return;
    }
    if (item.transportState === 'unknown' || item.phase === 'transport' && item.transportState === 'unknown') {
      const entry = {
        itemId: id, messageId: null, reason: reasonOf(item, 'send result unknown'),
        code: codeOf(item.code ?? source.errorCode), phase: codeOf(item.phase) ?? 'transport', retryable: false,
      };
      unknown.push(entry);
      unknownMeta.push({ phase: entry.phase });
      return;
    }
    if (item.transportState === 'failed' || item.transportState === 'rejected') {
      const classified = classifyFailure({
        ...item,
        error: item.error ?? item.reason ?? 'send failed',
        phase: item.phase ?? (item.transportState === 'rejected' ? 'transport-rejected' : undefined),
      }, id);
      if (classified.kind === 'failed') {
        failed.push(classified.entry);
        failedCategories.push(classified.category);
      } else {
        unknown.push(classified.entry);
        unknownMeta.push({ phase: classified.entry.phase });
      }
      return;
    }
    const messageId = item.messageId ?? item.mid ?? null;
    const entry = { itemId: id, messageId };
    const state = textOf(item.archiveState).trim();
    if (ARCHIVE_STATES.has(state)) entry.archiveState = state;
    const failureCode = codeOf(item.archiveErrorCode ?? item.archiveFailures?.[0]?.code);
    if (failureCode) entry.archiveErrorCode = failureCode;
    sent.push(entry);
    archiveItems.push({ ...entry, archiveFailures: item.archiveFailures });
  });

  failedRaw.forEach((item, index) => {
    const classified = classifyFailure(item, itemId('failed', index));
    if (classified.kind === 'failed') {
      failed.push(classified.entry);
      failedCategories.push(classified.category);
    } else {
      unknown.push(classified.entry);
      unknownMeta.push({ phase: classified.entry.phase });
    }
  });

  unknownRaw.forEach((item, index) => {
    const raw = item && typeof item === 'object' ? item : {};
    const entry = {
      itemId: textOf(raw.itemId).trim() || itemId('unknown', index),
      messageId: null,
      reason: reasonOf(item, 'send result unknown'),
      code: codeOf(raw.code ?? raw.errorCode),
      phase: codeOf(raw.phase ?? raw.deliveryPhase) ?? null,
      retryable: false,
    };
    unknown.push(entry);
    unknownMeta.push({ phase: entry.phase });
  });

  dedupedRaw.forEach((item, index) => {
    const raw = item && typeof item === 'object' ? item : {};
    const sourceTag = raw.dedupeSource === 'confirmed' ? 'confirmed'
      : (resultDedupeSource === 'confirmed' ? 'confirmed' : null);
    const id = textOf(raw.itemId).trim() || itemId('deduped', index);
    if (sourceTag === 'confirmed') {
      deduped.push({ itemId: id, reason: textOf(raw.reason ?? source.reason ?? 'local-dedupe-window'), dedupeSource: 'confirmed' });
    } else {
      const entry = {
        itemId: id, messageId: null, reason: textOf(raw.reason ?? 'dedupe source unconfirmed'),
        code: 'DEDUPE_SOURCE_UNCONFIRMED', phase: null, retryable: false,
      };
      unknown.push(entry);
      unknownMeta.push({ phase: null, dedupeSourceUnconfirmed: true });
    }
  });

  const counts = {
    confirmedPartCount: sent.length,
    dedupedPartCount: deduped.length,
    failedPartCount: failed.length,
    unknownPartCount: unknown.length,
  };
  const archive = archiveAggregate(archiveItems, source);
  const messageIds = sent.map(item => item.messageId).filter(value => value !== null && value !== undefined && value !== '');
  const allFailureEntries = [...failed, ...unknown];
  const errorCode = firstErrorCode(allFailureEntries, source.errorCode);

  if (!sent.length && !deduped.length && !failed.length && !unknown.length) {
    return withArchiveFields({
      state: 'unknown',
      reason: textOf(source.reason).trim() || 'empty-result',
      retryable: false,
      cause: 'unclassified',
      ...counts,
      sent: [],
      deduped: [],
      failed: [],
      unknown: [],
      errorCode: codeOf(source.errorCode),
      items: [],
    }, archive);
  }

  if (!sent.length && !deduped.length) {
    if (unknown.length) {
      const reason = joinReasons([...unknown, ...failed], 'unclassified send error');
      return withArchiveFields({
        state: 'unknown',
        reason,
        retryable: false,
        cause: unknownBatchCause(unknown, unknownMeta),
        ...counts,
        sent,
        deduped,
        failed,
        unknown,
        errorCode,
        items: [...failed, ...unknown],
      }, archive);
    }
    // 全部为明确失败
    const reason = joinReasons(failed, 'send failed');
    return withArchiveFields({
      state: 'failed',
      reason,
      retryable: failed.every(entry => entry.retryable === true),
      cause: causeForFailureCategories(failedCategories, failed),
      ...counts,
      sent,
      deduped,
      failed,
      unknown,
      errorCode,
      items: failed,
    }, archive);
  }

  if (failed.length || unknown.length) {
    return withArchiveFields({
      state: 'partial',
      reason: joinReasons([...failed, ...unknown], null),
      retryable: false,
      ...counts,
      sent,
      deduped,
      failed,
      unknown,
      ...(sent.length ? { messageIds } : {}),
      errorCode,
      items: [...sent, ...deduped, ...failed, ...unknown],
    }, archive);
  }

  if (!deduped.length) {
    return withArchiveFields({
      state: 'sent',
      reason: null,
      ...counts,
      sent,
      deduped,
      failed,
      unknown,
      messageIds,
      errorCode: null,
      items: sent,
    }, archive);
  }

  if (!sent.length) {
    return withArchiveFields({
      state: 'deduped',
      reason: deduped[0]?.reason ?? (textOf(source.reason).trim() || 'local-dedupe-window'),
      retryable: false,
      ...counts,
      sent,
      deduped,
      failed,
      unknown,
      dedupeSource: 'confirmed',
      errorCode: null,
      items: deduped,
    }, archive);
  }

  // confirmed + deduped 且无 failed/unknown：沿用 partial 语义，但 confirmedPartCount 准确。
  return withArchiveFields({
    state: 'partial',
    reason: null,
    retryable: false,
    ...counts,
    sent,
    deduped,
    failed,
    unknown,
    messageIds,
    errorCode: null,
    items: [...sent, ...deduped],
  }, archive);
}

// ───────────────────────── 可信边界：最小内部形状校验 ─────────────────────────
// 归一化结果（normalizeSendBatchResult / outcomeFromError / Sender 的
// sendTextBatchWithOutcome）进入领域边界时只验证/接收一次，消费方不再各自猜形状。
// 注意：isConfirmed/isDedupeConfirmed/isRetryableFailure 保持契约中的纯判定语义，
// 调用方必须先经 trustedDeliveryOutcome() 得到可信结果。

function invalidOutcome(reasonCode) {
  const code = textOf(reasonCode).trim() || 'invalid-outcome';
  return {
    state: 'unknown',
    reason: `invalid-delivery-outcome:${code}`,
    retryable: false,
    cause: 'unclassified',
    confirmedPartCount: 0,
    dedupedPartCount: 0,
    failedPartCount: 0,
    unknownPartCount: 0,
    sent: [],
    deduped: [],
    failed: [],
    unknown: [],
    errorCode: 'SEND_INVALID_OUTCOME',
    items: [],
  };
}

function validPartEntry(entry) {
  return Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
    && typeof entry.itemId === 'string' && entry.itemId.trim().length > 0;
}

/**
 * 校验一个「已是内部 DeliveryOutcome 形状」的对象的事实一致性与计数守恒。
 * 只验证结构/矛盾，不证明对象来源；来源边界由 trustedDeliveryOutcome 在入口处理。
 */
export function validateDeliveryOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) {
    return { ok: false, code: 'missing-outcome' };
  }
  if (!OUTCOME_STATES.has(outcome.state)) return { ok: false, code: 'unknown-state' };
  for (const bucket of ['sent', 'deduped', 'failed', 'unknown']) {
    if (!Array.isArray(outcome[bucket])) return { ok: false, code: 'missing-part-facts' };
  }
  for (const field of ['confirmedPartCount', 'dedupedPartCount', 'failedPartCount', 'unknownPartCount']) {
    const value = outcome[field];
    if (!Number.isSafeInteger(value) || value < 0) return { ok: false, code: 'invalid-count' };
  }
  if (outcome.confirmedPartCount !== outcome.sent.length
    || outcome.dedupedPartCount !== outcome.deduped.length
    || outcome.failedPartCount !== outcome.failed.length
    || outcome.unknownPartCount !== outcome.unknown.length) {
    return { ok: false, code: 'count-mismatch' };
  }
  for (const bucket of ['sent', 'deduped', 'failed', 'unknown']) {
    if (!outcome[bucket].every(validPartEntry)) return { ok: false, code: 'invalid-part-fact' };
  }
  if (outcome.retryable !== undefined && typeof outcome.retryable !== 'boolean') {
    return { ok: false, code: 'invalid-retryable' };
  }
  if (outcome.retryable === true && outcome.state !== 'failed') {
    return { ok: false, code: 'retryable-contradiction' };
  }
  // unknown 分片永远不能显式可重试（unknown+retryable 矛盾）。
  if (outcome.unknown.some(entry => entry.retryable === true)) {
    return { ok: false, code: 'unknown-retryable' };
  }
  // sent 条目不得携带未确认/失败/去重事实（sent 与失败事实矛盾）。
  for (const entry of outcome.sent) {
    if (entry.deduped === true) return { ok: false, code: 'sent-fact-contradiction' };
    if (entry.transportState !== undefined && entry.transportState !== 'confirmed') {
      return { ok: false, code: 'sent-fact-contradiction' };
    }
  }
  for (const entry of outcome.deduped) {
    if (entry.dedupeSource !== undefined && entry.dedupeSource !== 'confirmed') {
      return { ok: false, code: 'dedupe-source-unconfirmed' };
    }
  }
  if (outcome.dedupeSource !== undefined && outcome.dedupeSource !== 'confirmed') {
    return { ok: false, code: 'dedupe-source-unconfirmed' };
  }
  if (outcome.archiveState !== undefined && outcome.archiveState !== null
    && !ARCHIVE_STATES.has(outcome.archiveState)) {
    return { ok: false, code: 'invalid-archive-state' };
  }
  if (outcome.archiveFailures !== undefined && outcome.archiveFailures !== null
    && !Array.isArray(outcome.archiveFailures)) {
    return { ok: false, code: 'invalid-archive-failures' };
  }

  const { state } = outcome;
  const confirmed = outcome.sent.length;
  const deduped = outcome.deduped.length;
  const failed = outcome.failed.length;
  const unknown = outcome.unknown.length;

  if (state === 'sent') {
    if (!confirmed || deduped || failed || unknown) return { ok: false, code: 'state-contradiction' };
  } else if (state === 'deduped') {
    if (confirmed || !deduped || failed || unknown) return { ok: false, code: 'state-contradiction' };
    if (outcome.dedupeSource !== 'confirmed') return { ok: false, code: 'dedupe-source-unconfirmed' };
  } else if (state === 'failed') {
    if (confirmed || deduped || !failed || unknown) return { ok: false, code: 'state-contradiction' };
    if (outcome.retryable === true) {
      if (!outcome.failed.every(entry => entry.retryable === true)) {
        return { ok: false, code: 'retryable-contradiction' };
      }
      if (outcome.failed.some(entry => (
        entry.phase === 'cancelled' || entry.phase === 'transport-rejected'
        || CANCELLED_CODES.has(codeOf(entry.code)) || REMOTE_REJECT_CODES.has(codeOf(entry.code))
        || PRE_SEND_INVALID_CODES.has(codeOf(entry.code))
      ))) {
        return { ok: false, code: 'retryable-contradiction' };
      }
    }
  } else if (state === 'unknown') {
    if (confirmed || deduped) return { ok: false, code: 'state-contradiction' };
    if (!unknown && failed) return { ok: false, code: 'state-contradiction' };
  } else if (state === 'partial') {
    if (!confirmed && !deduped) return { ok: false, code: 'state-contradiction' };
    if (!failed && !unknown && !(confirmed && deduped)) return { ok: false, code: 'state-contradiction' };
    if (deduped && !outcome.deduped.every(entry => entry.dedupeSource === 'confirmed')) {
      return { ok: false, code: 'dedupe-source-unconfirmed' };
    }
  }
  return { ok: true, code: null };
}

/** 是否为可接受的内部规范 DeliveryOutcome（结构完整且事实自洽）。 */
export function isTrustedOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return false;
  if (!OUTCOME_STATES.has(outcome.state)) return false;
  return validateDeliveryOutcome(outcome).ok;
}

const OUTCOME_COUNT_FIELDS = ['confirmedPartCount', 'dedupedPartCount', 'failedPartCount', 'unknownPartCount'];

function phaseForLegacyUnknown(raw) {
  const cause = textOf(raw?.cause).trim();
  if (cause === 'in-flight') return 'in-flight';
  if (cause === 'unknown-hold') return 'unknown-hold';
  return 'transport';
}

// 旧调用方/自定义 Sender 的最小状态形状（无分片数组/计数，但携带显式事实）。
// 只把显式事实翻译回既有 batch 输入交给 normalizeSendBatchResult，不另建归一化。
function legacyFailureEntry(raw) {
  const reason = reasonOf(raw, '').trim();
  if (!reason) return null;
  const code = codeOf(raw.errorCode ?? raw.code ?? null);
  const cause = textOf(raw.cause).trim();
  const cancelled = cause === 'cancelled' || CANCELLED_CODES.has(code);
  const remote = cause === 'remote-rejected' || REMOTE_REJECT_CODES.has(code);
  const phase = cancelled ? 'cancelled' : (remote ? 'transport-rejected' : 'pre-send');
  return {
    reason,
    code,
    phase,
    ...(cause ? { cause } : {}),
    retryable: raw.retryable === true,
  };
}

function trustedMinimalStateOutcome(raw) {
  const { state } = raw;
  if (state !== 'failed' && raw.retryable === true) return invalidOutcome('retryable-contradiction');
  const batch = {};
  for (const bucket of ['sent', 'deduped', 'failed', 'unknown']) {
    if (Array.isArray(raw[bucket])) batch[bucket] = raw[bucket];
  }
  for (const field of ['dedupeSource', 'archiveState', 'archiveFailures', 'reason', 'errorCode']) {
    if (raw[field] !== undefined) batch[field] = raw[field];
  }
  if (state === 'sent') {
    if (!batch.sent) {
      const ids = Array.isArray(raw.messageIds)
        ? raw.messageIds
          .filter(id => id !== null && id !== undefined && String(id).trim() !== '')
          .map(id => ({ messageId: id }))
        : (raw.messageId !== null && raw.messageId !== undefined && String(raw.messageId).trim() !== ''
          ? [{ messageId: raw.messageId }]
          : []);
      batch.sent = ids;
    }
    batch.deduped ??= [];
    batch.failed ??= [];
    batch.unknown ??= [];
  } else if (state === 'deduped') {
    if (raw.dedupeSource !== 'confirmed') return invalidOutcome('dedupe-source-unconfirmed');
    batch.sent ??= [{ deduped: true, dedupeSource: 'confirmed', reason: raw.reason }];
    batch.dedupeSource = 'confirmed';
    batch.failed ??= [];
  } else if (state === 'failed') {
    if (!batch.failed) {
      const entry = legacyFailureEntry(raw);
      batch.failed = entry ? [entry] : [];
    }
    batch.sent ??= [];
    batch.deduped ??= [];
    batch.unknown ??= [];
  } else if (state === 'unknown') {
    if (raw.retryable === true) return invalidOutcome('retryable-contradiction');
    batch.sent ??= [];
    batch.deduped ??= [];
    batch.failed ??= [];
    if (!batch.unknown && !batch.failed.length) {
      batch.failed = [{
        reason: reasonOf(raw, 'send result unknown'),
        phase: phaseForLegacyUnknown(raw),
        code: raw.errorCode ?? raw.code ?? null,
      }];
    }
    batch.unknown ??= [];
  } else if (state === 'partial') {
    if (!batch.sent && !batch.deduped) return invalidOutcome('missing-part-facts');
    batch.sent ??= [];
    batch.deduped ??= [];
    batch.failed ??= [];
    batch.unknown ??= [];
  }
  const normalized = normalizeSendBatchResult(batch);
  if (normalized.state !== state) {
    // failed 旧最小形状若缺可验证失败证据，normalize 会保守给 unknown：保留该 unknown。
    if (state === 'failed' && normalized.state === 'unknown') return normalized;
    if (state === 'deduped' && normalized.state === 'unknown') return invalidOutcome('dedupe-source-unconfirmed');
    return invalidOutcome('state-contradiction');
  }
  return normalized;
}

/**
 * 领域入口唯一校验/接收函数：
 * - 已是规范 DeliveryOutcome（带 state）：严格校验计数/分片/状态矛盾。
 * - 带 state 但缺少完整规范形状：若携带显式计数字段则按畸形拒绝；否则只接受
 *   旧调用方的最小显式事实（messageIds/messageId、failed+reason、unknown+reason、
 *   deduped+dedupeSource:'confirmed' 或显式数组），经 normalizeSendBatchResult 归一化。
 * - null/undefined/空/未知状态/畸形 {state:'sent'}/矛盾一律保守降级为 unknown
 *   （errorCode=SEND_INVALID_OUTCOME），绝不升级为 sent。
 * - 无 state 的旧 batch 形状直接交给 normalizeSendBatchResult 唯一归一化。
 */
export function trustedDeliveryOutcome(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalidOutcome('missing-outcome');
  if (raw.state === undefined) return normalizeSendBatchResult(raw);
  if (!OUTCOME_STATES.has(raw.state)) return invalidOutcome('unknown-state');
  // 成功状态与显式失败字段矛盾时不得按成功接收（含最小 state 形状）。
  if ((raw.state === 'sent' || raw.state === 'deduped') && (
    raw.ok === false || raw.success === false
    || (raw.transportState !== undefined && raw.transportState !== 'confirmed')
    || (raw.error !== undefined && raw.error !== null && raw.error !== false)
    || (raw.errorCode !== undefined && raw.errorCode !== null && raw.errorCode !== '')
  )) return invalidOutcome('success-failure-contradiction');
  const checked = validateDeliveryOutcome(raw);
  if (checked.ok) return raw;
  if (OUTCOME_COUNT_FIELDS.some(field => Object.hasOwn(raw, field))) return invalidOutcome(checked.code);
  return trustedMinimalStateOutcome(raw);
}

function outcomeFromFailures(failures, fallbackReason, fallbackCode = null) {
  const failed = [];
  const unknown = [];
  const failedCategories = [];
  const unknownMeta = [];
  for (const failure of failures) {
    const id = textOf(failure?.itemId).trim() || itemId('failed', failed.length + unknown.length);
    const classified = classifyFailure(failure, id);
    if (classified.kind === 'failed') {
      failed.push(classified.entry);
      failedCategories.push(classified.category);
    } else {
      unknown.push(classified.entry);
      unknownMeta.push({ phase: classified.entry.phase });
    }
  }
  const counts = {
    confirmedPartCount: 0,
    dedupedPartCount: 0,
    failedPartCount: failed.length,
    unknownPartCount: unknown.length,
  };
  const errorCode = firstErrorCode([...failed, ...unknown], fallbackCode);
  if (unknown.length) {
    return {
      state: 'unknown',
      reason: fallbackReason || joinReasons([...unknown, ...failed], 'unclassified send error'),
      retryable: false,
      cause: unknownBatchCause(unknown, unknownMeta),
      ...counts,
      sent: [],
      deduped: [],
      failed,
      unknown,
      errorCode,
      items: [...failed, ...unknown],
    };
  }
  if (failed.length) {
    return {
      state: 'failed',
      reason: fallbackReason || joinReasons(failed, 'send failed'),
      retryable: failed.every(entry => entry.retryable === true),
      cause: causeForFailureCategories(failedCategories, failed),
      ...counts,
      sent: [],
      deduped: [],
      failed,
      unknown,
      errorCode,
      items: failed,
    };
  }
  return {
    state: 'unknown',
    reason: fallbackReason || 'unclassified send error',
    retryable: false,
    cause: 'unclassified',
    ...counts,
    sent: [],
    deduped: [],
    failed: [],
    unknown: [],
    errorCode: codeOf(fallbackCode),
    items: [],
  };
}

/**
 * 从 Sender 抛出的异常生成 DeliveryOutcome（跨平台统一翻译）。
 * 默认 unknown：只有在结构化证据表明明确 pre-send/取消/远端拒绝时才允许 failed；
 * 只有 failed 且 retryable===true 才允许自动重试；unknown 永不升级为 sent 或 failed。
 * @param {unknown} error Sender 抛出的异常（可携带 code/deliveryPhase/retryable/deliveryFailures）
 * @returns {object} DeliveryOutcome
 */
export function outcomeFromError(error) {
  const isObject = Boolean(error) && typeof error === 'object' && !Array.isArray(error);
  const message = isObject ? textOf(error?.message).trim() : textOf(error).trim();
  const reason = message || 'unclassified send error';

  const failures = isObject && Array.isArray(error?.deliveryFailures) ? error.deliveryFailures : null;
  if (failures && failures.length) {
    return outcomeFromFailures(failures, message || null, error?.code ?? null);
  }

  if (!isObject) {
    const entry = { itemId: 'error:0', messageId: null, reason, code: null, phase: null, retryable: false };
    return {
      state: 'unknown',
      reason,
      retryable: false,
      cause: 'unclassified',
      confirmedPartCount: 0,
      dedupedPartCount: 0,
      failedPartCount: 0,
      unknownPartCount: 1,
      sent: [],
      deduped: [],
      failed: [],
      unknown: [entry],
      errorCode: null,
      items: [entry],
    };
  }

  const code = codeOf(error.code);
  const phase = codeOf(error.deliveryPhase ?? error.phase) ?? null;
  const classified = classifyFailure({
    error: message || undefined,
    code,
    phase,
    retryable: error.retryable === true,
    cause: error.cause,
  }, 'error:0');

  if (classified.kind === 'failed') {
    const cause = preSendCause(classified.category, classified.entry);
    const outcomeReason = message || classified.entry.reason || 'send failed';
    return {
      state: 'failed',
      reason: outcomeReason,
      retryable: classified.entry.retryable === true,
      cause,
      confirmedPartCount: 0,
      dedupedPartCount: 0,
      failedPartCount: 1,
      unknownPartCount: 0,
      sent: [],
      deduped: [],
      failed: [{ ...classified.entry, reason: outcomeReason }],
      unknown: [],
      errorCode: code,
      items: [{ ...classified.entry, reason: outcomeReason }],
    };
  }

  let cause = 'unclassified';
  if (IN_FLIGHT_CODES.has(code) || phase === 'in-flight') cause = 'in-flight';
  else if (UNKNOWN_HOLD_CODES.has(code) || phase === 'unknown-hold') cause = 'unknown-hold';
  return {
    state: 'unknown',
    reason,
    retryable: false,
    cause,
    confirmedPartCount: 0,
    dedupedPartCount: 0,
    failedPartCount: 0,
    unknownPartCount: 1,
    sent: [],
    deduped: [],
    failed: [],
    unknown: [classified.entry],
    errorCode: code,
    items: [classified.entry],
  };
}

/**
 * 通过 Sender 发送文本并返回经信任边界归一化的 DeliveryOutcome。
 * - 优先使用 sendTextBatchWithOutcome（统一 DeliveryOutcome 契约），否则回落旧 sendTextBatch。
 * - 返回值一律经 trustedDeliveryOutcome：空/畸形/矛盾结果保持 unknown，绝不升级为 sent。
 * - 同步抛错或 rejected Promise（含普通异常/非对象）经 outcomeFromError 翻译：
 *   普通异常只得到 unknown（不可自动重试），只有显式 pre-send/取消/远端拒绝事实才可为 failed。
 * @param {object} sender 平台 Sender
 * @param {string} chatKey 目标会话
 * @param {string[]} messages 文本消息
 * @param {object} [options] 发送选项
 * @returns {Promise<object>} 规范 DeliveryOutcome
 */
export async function sendTextWithTrustedOutcome(sender, chatKey, messages, options = {}) {
  try {
    const send = typeof sender?.sendTextBatchWithOutcome === 'function'
      ? sender.sendTextBatchWithOutcome.bind(sender)
      : (typeof sender?.sendTextBatch === 'function' ? sender.sendTextBatch.bind(sender) : null);
    if (!send) {
      return outcomeFromError(new TypeError('Sender has no supported text batch method'));
    }
    const result = await send(chatKey, messages, options);
    return trustedDeliveryOutcome(result);
  } catch (error) {
    // 普通异常/非对象异常由 outcomeFromError 保守翻译为 unknown；显式 pre-send 事实才可为 failed。
    return outcomeFromError(error);
  }
}

/** 结果是否算「已确认送达」（只有 sent 满足；partial/deduped 都不算）。 */
export function isConfirmed(outcome) {
  return outcome?.state === 'sent';
}

/** deduped 只有来源为已确认成功的本地记录才有效。 */
export function isDedupeConfirmed(outcome) {
  return outcome?.state === 'deduped' && outcome?.dedupeSource === 'confirmed';
}

/** 是否为本契约认识的顶层状态。 */
export function isKnownOutcome(outcome) {
  return OUTCOME_STATES.has(outcome?.state);
}

/** 读取本轮新确认分片数；旧对象回退 sent/messageIds，缺失为 0。 */
export function confirmedPartCountOf(outcome) {
  if (!outcome || typeof outcome !== 'object') return 0;
  const count = Number(outcome.confirmedPartCount);
  if (Number.isFinite(count) && count >= 0) return Math.floor(count);
  if (outcome.state === 'sent') {
    if (Array.isArray(outcome.sent)) return outcome.sent.length;
    if (Array.isArray(outcome.messageIds)) return outcome.messageIds.length;
  }
  return 0;
}

/** failed 只有显式 retryable===true 才可自动重试。 */
export function isRetryableFailure(outcome) {
  return outcome?.state === 'failed' && outcome?.retryable === true;
}

export function describeOutcome(outcome) {
  if (!outcome) return 'none';
  if (outcome.state === 'sent') return `sent(${outcome.messageIds?.length ?? 0} ids)`;
  if (outcome.state === 'deduped') return `deduped(${outcome.reason})`;
  if (outcome.state === 'partial') {
    return `partial(sent=${outcome.sent?.length ?? outcome.confirmedPartCount ?? 0},failed=${outcome.failed?.length ?? outcome.failedPartCount ?? 0},deduped=${outcome.deduped?.length ?? outcome.dedupedPartCount ?? 0},unknown=${outcome.unknown?.length ?? outcome.unknownPartCount ?? 0})`;
  }
  if (outcome.state === 'failed') return `failed(${outcome.reason},retryable=${outcome.retryable},cause=${outcome.cause ?? 'unknown'})`;
  return `unknown(${outcome.reason},cause=${outcome.cause ?? 'unknown'})`;
}
