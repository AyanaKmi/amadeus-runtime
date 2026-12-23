import { initTrace, traceSpan, finishTrace } from '../../observability/trace.js';
// 会话（运行）记录：每次 agent 处理 = 一个会话，完整留档供 UI 查看。
// 唯一权威后端：data/amadeus.db 的 sessions 表。所有读写都走 SessionRepository，
// 不再写 JSON（不双写），也没有磁盘索引缓存。消费者（HTTP/Usage/UI）看不到差异。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDataDir } from '../../runtime/public-config.js';
import { matchesSummaryRow } from '../../storage/sessions/summary-filter.js';

// 僵尸回收窗口：启动恢复只处理最近 ZOMBIE_SCAN_WINDOW_DAYS 天内开始、
// 仍停留在 running/waiting 的会话；更老的记录不无条件改判。
const ZOMBIE_SCAN_WINDOW_DAYS = 3;

export function newSessionId() {
  return `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

export class SessionRegistry {
  #retentionStopped = false;

  /**
   * @param {number} keepFiles 保留最近多少个会话记录；**0 = 不限制**。
   *   注意：不能用 `x || 300` 兜底 —— 0 是 falsy 会被误当成"未设置"变回 300，
   *   用户想"取消上限"就永远改不掉。也不能 Math.max(20,…) 强制下限。
   * @param {object} options
   * @param {object} options.repository SessionRepository（必填；SQLite 唯一权威）
   */
  constructor(keepFiles = 0, { onRemove = null, keepDays = 0, compactAfterDays = 0, maxBytes = 0, warnRatio = 0.85, protectDays = 0, repository = null, onPersistError = null } = {}) {
    if (!repository) throw new Error('SessionRegistry requires repository (sqlite authority)');
    this.onRemove = onRemove;
    this.repository = repository;
    this.onPersistError = onPersistError;
    this.keepFiles = Math.max(0, Number.isFinite(Number(keepFiles)) ? Math.round(Number(keepFiles)) : 0);
    this.keepDays = Math.max(0, Number(keepDays) || 0);
    this.compactAfterDays = Math.max(0, Number(compactAfterDays) || 0);
    this.maxBytes = Math.max(0, Number(maxBytes) || 0);
    this.warnRatio = Math.min(1, Math.max(0.1, Number(warnRatio) || 0.85));
    this.protectDays = Math.max(0, Number(protectDays) || 0);
    this.current = new Map(); // id -> session object（运行中的在内存里）
    this.writeFailures = 0;
    this.lastPersistError = null;
    this.lastStaleWrite = null;
    this.bootRecovery = null;
    // 启动即做僵尸回收（同步、只扫近期窗口）；之后所有读取直接来自 SQLite。
    this.bootRecovery = this.repository.recoverInterrupted({ windowDays: ZOMBIE_SCAN_WINDOW_DAYS });
    // 清理/压缩不阻塞启动：读索引后异步做；测试可以直接 await applyRetention()。
    this.#scheduleRetention();
  }

  /** 当前权威后端（诊断/测试用；消费者不应据此分支）。 */
  get backend() { return this.repository?.backend ?? 'sqlite'; }

  /** 持久化健康摘要（写失败/迟到写入都可见，不静默）。 */
  health() {
    return {
      backend: this.backend,
      writeFailures: this.writeFailures,
      lastPersistError: this.lastPersistError,
      lastStaleWrite: this.lastStaleWrite,
      bootRecovery: this.bootRecovery,
    };
  }

  /** 运行时更新保留策略（配置保存后立即生效）。 */
  setRetention({ keepFiles, keepDays, compactAfterDays, maxBytes, warnRatio, protectDays } = {}) {
    if (keepFiles !== undefined) this.keepFiles = Math.max(0, Number(keepFiles) || 0);
    if (keepDays !== undefined) this.keepDays = Math.max(0, Number(keepDays) || 0);
    if (compactAfterDays !== undefined) this.compactAfterDays = Math.max(0, Number(compactAfterDays) || 0);
    if (maxBytes !== undefined) this.maxBytes = Math.max(0, Number(maxBytes) || 0);
    if (warnRatio !== undefined) this.warnRatio = Math.min(1, Math.max(0.1, Number(warnRatio) || 0.85));
    if (protectDays !== undefined) this.protectDays = Math.max(0, Number(protectDays) || 0);
    return this.applyRetention().catch(() => {});
  }

  /** 研究档案保护：写 session_protection。 */
  setProtected(id, protect = true, reason = '') {
    const key = String(id || '').trim();
    if (!key) return false;
    return this.repository.setProtected(key, protect, reason);
  }

  listProtected() {
    return this.repository.listProtected();
  }

  #scheduleRetention() {
    if (this.#retentionStopped || this._retentionTimer) return;
    this._retentionTimer = setImmediate(() => {
      this._retentionTimer = null;
      this.applyRetention().catch(() => {});
    });
    this._retentionTimer.unref();
  }

  /** 在关闭仓储前取消尚未开始的清理，并等待已开始的清理结束。 */
  async stopRetention() {
    this.#retentionStopped = true;
    clearImmediate(this._retentionTimer);
    this._retentionTimer = null;
    await this._retentionRunning?.catch(() => {});
  }

  /**
   * 按天数/条数/总大小清理旧会话，并把超过 warm 窗口的会话压缩成轻量快照。
   * 幂等；返回统计供测试与排障使用。
   * SQLite 模式走 SessionRepository.applyRetention（同样的保护语义与返回字段）。
   */
  async applyRetention({ now = Date.now() } = {}) {
    if (this.#retentionStopped) return;
    if (this._retentionRunning) return this._retentionRunning;
    this._retentionRunning = Promise.resolve().then(() => this.repository.applyRetention({
      keepFiles: this.keepFiles,
      keepDays: this.keepDays,
      compactAfterDays: this.compactAfterDays,
      maxBytes: this.maxBytes,
      warnRatio: this.warnRatio,
      protectDays: this.protectDays,
      now,
      activeIds: [...this.current.keys()],
      compact: compactSessionData,
    })).then((result) => {
      if (result.warn) {
        console.warn(`[sessions] 会话存储接近上限：${(result.bytes / 1048576).toFixed(1)}MB / ${(this.maxBytes / 1048576).toFixed(1)}MB（${Math.round(100 * result.bytes / this.maxBytes)}%）；已保护 ${result.protected} 个会话（研究档案清单/最近 ${this.protectDays} 天/运行中），自动清理不会删除这些会话。`);
      }
      return result;
    }).finally(() => { this._retentionRunning = null; });
    return this._retentionRunning;
  }

  /**
   * 强制 flush：把仍在 2 秒节流窗口内的运行中会话写进权威存储。
   * 正常退出/停机关闭前必须调用，否则窗口内的进度没有持久化承诺。
   * @returns {{flushed:number, failed:number}}
   */
  flush() {
    let flushed = 0;
    let failed = 0;
    for (const s of this.current.values()) {
      try {
        if (!this.#persist(s)) { failed += 1; continue; }
        this._lastPersistAt ||= new Map();
        this._lastPersistAt.set(s.id, Date.now());
        flushed += 1;
      } catch {
        failed += 1;
      }
    }
    return { flushed, failed };
  }

  /**
   * 后台对账：SQLite 权威模式下没有"文件与索引缓存对账"这回事，
   * 保留此入口只是为了启动流程不必分支。
   * @returns {Promise<void>}
   */
  reconcileInBackground() {
    return Promise.resolve();
  }

  #summary(s) {
    return {
      id: s.id,
      chatKey: s.chatKey,
      startedAt: s.startedAt,
      endedAt: s.endedAt ?? null,
      status: s.status,                      // waiting | running | done | noreply | error | aborted
      abortedOnBoot: s.abortedOnBoot === true,
      abortReason: s.abortReason ?? '',
      waitUntil: s.waitUntil ?? null,
      activity: s.activity ?? '',
      webSearchCount: s.webSearchCount ?? 0,
      outcome: s.outcome ?? null,            // { sent: n, finishReason }
      usage: s.usage ?? null,
      model: s.model ?? '',
      trigger: s.triggerSummary ?? '',
      promptChars: s.promptChars ?? 0,
      rounds: s.rounds ?? 0
    };
  }

  create({ chatKey, trigger, triggerSummary, status = 'running', waitUntil = null }) {
    const session = {
      id: newSessionId(),
      chatKey,
      startedAt: Date.now(),
      endedAt: null,
      status,
      waitUntil,
      trigger,                                 // 'message' | 'proactive'
      triggerSummary: String(triggerSummary ?? '').slice(0, 120),
      triggerText: String(triggerEntriesToText(trigger) ?? ''),
      systemPrompt: '',
      userPrompt: '',
      promptChars: 0,
      model: '',
      rounds: 0,
      messages: [],                            // OpenAI 消息序列（含工具调用与结果）
      sent: [],                                // 实际发出的每一条
      feedbacks: [],
      finishReason: null,
      error: null,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, calls: 0 }
    };
    initTrace(session);
    const endSession = traceSpan('Session', {}, session);
    try {
      // 持久化成功后才进入 current：新建写失败不得留下只有内存可见的 Running 会话。
      if (!this.#persist(session, { insert: true })) {
        const failure = session.persistError || this.lastPersistError;
        throw Object.assign(new Error(`会话创建持久化失败：${failure?.message ?? 'unknown'}`), {
          code: 'SESSION_PERSIST_FAILED',
          phase: 'create',
          sessionId: session.id,
        });
      }
      this.current.set(session.id, session);
      return session;
    } finally {
      endSession();
    }
  }

  get(id) {
    if (this.current.has(id)) {
      const s = this.current.get(id);
      return structuredClone(s);
    }
    return this.repository.getSession(id);
  }

  /**
   * 不克隆的读取：**只用于"读出来马上序列化"的热路径**（如 SSE 广播）。
   * 运行中的会话每次 session-update 都要走一次，get() 的 structuredClone
   * 会把整个会话（含每轮 raw 响应）全量复制一遍 —— 纯序列化用不到这份拷贝。
   * ⚠️ 返回的是活对象，调用方绝对不能改它；要改请用 get()。
   */
  peek(id) {
    if (this.current.has(id)) return this.current.get(id);
    // 广播路径不能因为存储抖动打断整个 SSE 推送：读失败按"没有该会话"处理，
    // 但错误会记在 health() 里（不静默）。
    try { return this.repository.getSession(id); } catch (error) {
      this.lastPersistError = { at: Date.now(), phase: 'peek', sessionId: id, message: String(error?.message ?? error) };
      return null;
    }
  }

  /**
   * 仅解析作用域（P8-B）：脱敏边界只要 chatKey，不应为此整份加载会话载荷。
   * 与 peek().chatKey 同源（内存活会话 → SQLite 索引列）。
   */
  chatKeyOf(id) {
    const key = String(id || '');
    if (!key) return '';
    const current = this.current.get(key);
    if (current?.chatKey) return String(current.chatKey);
    return this.repository.chatKeyOf(key) || '';
  }

  /** 会话是否存在（BotRun 的 keepSession 判定；不依赖文件系统）。 */
  has(id) {
    if (this.current.has(id)) return true;
    return this.repository.exists(id);
  }

  update(id) {
    const s = this.current.get(id);
    if (s) this.#persistThrottled(s);
    return s ?? null;
  }

  /**
   * 手动重试：显式重开已终态会话（清除 ended_at），否则后续 update 全被终态护栏拒绝。
   * 兼容旧调用：持久化失败返回 null（错误由 #persistFailed 记录）。
   */
  reopen(id) {
    const s = this.current.get(id);
    if (!s) return null;
    const result = this.repository.reopenSession(s);
    if (!result?.updated) {
      this.#persistFailed(s, new Error(`session reopen failed (${result?.reason ?? 'unknown'})`), 'reopen');
      return null;
    }
    return s;
  }

  /**
   * 手动重试入口：从权威存储读取终态会话，清空上一轮运行状态并以 running 持久化 reopen。
   * **持久化成功后才放入 current**；失败时不注册活对象、不返回可执行对象，错误写入 health()。
   * @returns {{ok:boolean, session?:object, reason?:string, message?:string, error?:object}}
   */
  reopenForRetry(id, { now = Date.now() } = {}) {
    const key = String(id || '');
    if (!key) return { ok: false, reason: 'missing-id', message: '缺少会话 id' };
    if (this.current.has(key)) return { ok: false, reason: 'active', message: '会话仍在运行或等待中' };
    let stored = null;
    try {
      stored = this.repository.getSession(key);
    } catch (error) {
      const entry = this.#persistFailed({ id: key }, error, 'reopen');
      return { ok: false, reason: 'read-failed', message: entry.message, error: entry };
    }
    if (!stored) {
      const entry = this.#persistFailed({ id: key }, new Error('session row missing on reopen (missing)'), 'reopen');
      return { ok: false, reason: 'missing', message: entry.message, error: entry };
    }
    if (stored.status === 'running' || stored.status === 'waiting') {
      return { ok: false, reason: 'active', message: `会话当前状态为 ${stored.status}，不能重试` };
    }
    const previous = structuredClone(stored);
    resetRetrySessionState(stored);
    stored.status = 'running';
    stored.endedAt = null;
    stored.startedAt = now;
    let result = null;
    try {
      result = this.repository.reopenSession(stored, { now });
    } catch (error) {
      const entry = this.#persistFailed(stored, error, 'reopen');
      return { ok: false, reason: 'persist-failed', message: entry.message, error: entry };
    }
    if (!result?.updated) {
      const entry = this.#persistFailed(stored, new Error(`session reopen failed (${result?.reason ?? 'unknown'})`), 'reopen');
      return { ok: false, reason: result?.reason ?? 'reopen-failed', message: entry.message, error: entry };
    }
    this.current.set(key, stored);
    this._lastPersistAt?.delete(key);
    return { ok: true, session: stored, previous };
  }

  /**
   * 手动重试后续步骤失败时，精确回滚本次 reopen 产生的持久化/内存改动。
   * 只回滚仍由本次 reopen 持有的同一个活对象；若已被另一轮运行接管则拒绝覆盖。
   * @param {string} id
   * @param {{previous?:object, expected?:object}} snapshot reopenForRetry 返回的 previous/session
   * @returns {{ok:boolean, reason?:string, message?:string, error?:object}}
   */
  rollbackReopenForRetry(id, { previous = null, expected = null } = {}) {
    const key = String(id || '');
    if (!key) return { ok: false, reason: 'missing-id', message: '缺少会话 id' };
    const current = this.current.get(key);
    if (!current) return { ok: false, reason: 'inactive', message: '会话不在当前运行中' };
    if (expected && current !== expected) {
      return { ok: false, reason: 'superseded', message: '会话已被另一轮运行接管，未回滚' };
    }
    if (!previous) return { ok: false, reason: 'missing-previous', message: '缺少重试前会话状态' };
    let result = null;
    try {
      result = this.repository.reopenSession(previous);
    } catch (error) {
      const entry = this.#persistFailed(previous, error, 'reopen-rollback');
      return { ok: false, reason: 'persist-failed', message: entry.message, error: entry };
    }
    if (!result?.updated) {
      const entry = this.#persistFailed(previous, new Error(`session reopen rollback failed (${result?.reason ?? 'unknown'})`), 'reopen-rollback');
      return { ok: false, reason: result?.reason ?? 'rollback-failed', message: entry.message, error: entry };
    }
    this.current.delete(key);
    this._lastPersistAt?.delete(key);
    return { ok: true };
  }

  /**
   * 自动重试：会话仍在 current（运行中）时清空上一轮状态。
   * 先持久化候选状态，成功后才原地更新活对象（保持对象身份不变）；失败不改活对象。
   * @returns {{ok:boolean, session?:object, reason?:string, message?:string, error?:object}}
   */
  resetForRetry(id, { activity = '' } = {}) {
    const key = String(id || '');
    const live = this.current.get(key);
    if (!live) return { ok: false, reason: 'inactive', message: '会话不在运行中' };
    const candidate = { ...live };
    resetRetrySessionState(candidate);
    candidate.activity = String(activity ?? '');
    let result = null;
    try {
      result = this.repository.updateSession(candidate);
    } catch (error) {
      const entry = this.#persistFailed(candidate, error, 'retry-reset');
      return { ok: false, reason: 'persist-failed', message: entry.message, error: entry };
    }
    if (!result?.updated) {
      if (result?.reason === 'terminal') {
        this.#recordStaleWrite(candidate, result, 'retry-reset');
        return { ok: false, reason: 'terminal', message: '会话已结束，不能重置重试' };
      }
      const entry = this.#persistFailed(candidate, new Error(`session row missing on write (${result?.reason ?? 'unknown'})`), 'retry-reset');
      return { ok: false, reason: result?.reason ?? 'missing', message: entry.message, error: entry };
    }
    resetRetrySessionState(live);
    live.activity = candidate.activity;
    this._lastPersistAt ||= new Map();
    this._lastPersistAt.set(key, Date.now());
    return { ok: true, session: live };
  }

  /**
   * 等待中会话更新（调度器刷新/容量重排共用）：只允许写等待相关字段。
   * 字段更新后、持久化前调用 onUpdate（如 noteQueueStart），保持原回调时机。
   */
  updateWaiting(id, patch = {}, { onUpdate = null } = {}) {
    const s = this.current.get(id);
    if (!s || s.status !== 'waiting') return null;
    if (Object.hasOwn(patch, 'waitUntil')) s.waitUntil = patch.waitUntil;
    if (Object.hasOwn(patch, 'trigger')) {
      s.trigger = patch.trigger;
      s.triggerText = patch.triggerText ?? triggerBatchText(patch.trigger);
    } else if (Object.hasOwn(patch, 'triggerText')) {
      s.triggerText = patch.triggerText;
    }
    if (Object.hasOwn(patch, 'triggerSummary')) s.triggerSummary = String(patch.triggerSummary ?? '');
    if (typeof onUpdate === 'function') onUpdate(s);
    this.update(id);
    return s;
  }

  /** 等待中会话继续排队：只更新等待窗口，并通过回调记录队列观测。 */
  requeueWaiting(id, { waitUntil = null, onUpdate = null } = {}) {
    return this.updateWaiting(id, { waitUntil }, { onUpdate });
  }

  /**
   * 原子提交运行中会话的状态变更：先持久化候选状态，成功后才更新活对象。
   * 失败返回 false 且不改活对象；终态护栏拒绝时不覆盖既有终态。
   */
  #commitLiveUpdate(s, candidate, apply, phase) {
    let result = null;
    try {
      result = this.repository.updateSession(candidate);
    } catch (error) {
      this.#persistFailed(candidate, error, phase);
      return false;
    }
    if (!result?.updated) {
      if (result?.reason === 'terminal') {
        this.#recordStaleWrite(candidate, result, phase);
      } else {
        this.#persistFailed(candidate, new Error(`session row missing on write (${result?.reason ?? 'unknown'})`), phase);
      }
      return false;
    }
    apply();
    this._lastPersistAt ||= new Map();
    this._lastPersistAt.set(s.id, Date.now());
    return true;
  }

  /** 等待中会话原地转运行中，并写入本次触发批。 */
  markRunning(id, { trigger, triggerSummary } = {}) {
    const s = this.current.get(id);
    if (!s || s.status !== 'waiting') return null;
    const summary = String(triggerSummary ?? '');
    const triggerText = triggerBatchText(trigger);
    const candidate = {
      ...s,
      status: 'running',
      waitUntil: null,
      trigger,
      triggerSummary: summary,
      triggerText,
    };
    const committed = this.#commitLiveUpdate(s, candidate, () => {
      s.status = 'running';
      s.waitUntil = null;
      s.trigger = trigger;
      s.triggerSummary = summary;
      s.triggerText = triggerText;
    }, 'mark-running');
    return committed ? s : null;
  }

  /** 原地重试的会话补充本次触发批并清掉上一轮进度提示。 */
  applyRetryBatch(id, { trigger, triggerSummary } = {}) {
    const s = this.current.get(id);
    if (!s) return null;
    const summary = String(triggerSummary ?? '');
    const triggerText = triggerBatchText(trigger);
    const candidate = { ...s, trigger, triggerSummary: summary, triggerText };
    delete candidate.progressNotice;
    const committed = this.#commitLiveUpdate(s, candidate, () => {
      s.trigger = trigger;
      s.triggerSummary = summary;
      s.triggerText = triggerText;
      delete s.progressNotice;
    }, 'retry-batch');
    return committed ? s : null;
  }

  /** 设置运行中的活动状态（思考/调用工具）并广播。 */
  setActivity(id, activity) {
    const s = this.current.get(id);
    if (!s) return null;
    s.activity = String(activity ?? '');
    this.update(id);
    return s;
  }

  finish(id, status, abortReason = '', { error = '', clearError = false, finishReason, outcome } = {}) {
    const s = this.current.get(id);
    if (!s) return null;
    const endedAt = Date.now();
    const candidate = { ...s, status, endedAt };
    // "aborted" alone cannot tell a restart from a pause, a mute or a user
    // request. Persist the short code so the console can explain the entry.
    if (status === 'aborted' && abortReason) candidate.abortReason = String(abortReason);
    if (error) candidate.error = error;
    else if (clearError) candidate.error = null;
    if (finishReason !== undefined) candidate.finishReason = finishReason;
    if (outcome !== undefined) candidate.outcome = outcome;
    // 原实现先 finishTrace 再持久化：candidate 的 payload 必须包含 finished + Total span。
    // 用隔离 trace 副本收尾，stale/failure 不污染原活对象的 trace；成功提交后再同步回活对象。
    if (s.trace && typeof s.trace === 'object') {
      candidate.trace = {
        ...s.trace,
        ...(Array.isArray(s.trace.spans) ? { spans: s.trace.spans.map(span => ({ ...span })) } : {}),
      };
    }
    finishTrace(candidate);
    let result = null;
    let failure = null;
    try {
      // 生产仓储提供 finishSession（附 alreadyTerminal 标记）；最小 fake 仓储回退到同护栏的 updateSession。
      result = typeof this.repository.finishSession === 'function'
        ? this.repository.finishSession(candidate)
        : this.repository.updateSession(candidate);
    } catch (caught) {
      failure = caught;
    }
    if (failure) {
      this.#persistFailed(candidate, failure, 'finish');
    } else if (!result?.updated) {
      if (result?.reason === 'terminal' || result?.alreadyTerminal) {
        // 已有终态不被重复结束覆盖；只记录证据并移除过期的活对象。
        this.#recordStaleWrite(candidate, result, 'finish');
        this.current.delete(id);
        this._lastPersistAt?.delete(id);
        this.#finishBookkeeping();
        return null;
      }
      this.#persistFailed(candidate, new Error(`session row missing on write (${result?.reason ?? 'unknown'})`), 'finish');
    }
    s.status = status;
    s.endedAt = endedAt;
    if (status === 'aborted' && abortReason) s.abortReason = String(abortReason);
    if (error) s.error = error;
    else if (clearError) s.error = null;
    if (finishReason !== undefined) s.finishReason = finishReason;
    if (outcome !== undefined) s.outcome = outcome;
    // 仅在终态成功提交语义下把隔离完成的 trace 同步回活对象；失败/missing 保留原 trace。
    if (result?.updated && Object.hasOwn(candidate, 'trace')) s.trace = candidate.trace;
    this.current.delete(id);
    this._lastPersistAt?.delete(id);   // 节流时间戳随会话结束清理，防止 map 无限增长
    if (result?.updated && s.status !== 'running' && s.status !== 'waiting') this.#bumpTodayUsage(s);
    this.#finishBookkeeping();
    return s;
  }

  #finishBookkeeping() {
    // 清理超出保留数的旧记录
    if (this.keepFiles > 0) this.#pruneSqlite();
    // 天数/总大小清理不必每次收尾都扫库：最多每小时一次，其余交给启动清理。
    if (Date.now() - (this._lastRetentionAt || 0) > 3600000) {
      this._lastRetentionAt = Date.now();
      this.#scheduleRetention();
    }
  }

  /**
   * 彻底丢弃一个会话：从内存移除 + 从权威存储删除，**不留"中止"记录**。
   *
   * 用途：档位判定"这次不响应"时，连"等待中"会话都不该出现在会话页
   * （否则用户会看到一堆等半天最后变"中止"的条目，还以为出错了）。
   * 与 finish(id,'aborted') 的区别：finish 是"开始了但没成"，会留下痕迹；
   * 这个是"压根没开始"，干净消失。
   *
   * ⚠️ 只用于从未真正运行过的会话（status='waiting'）。
   *    已经跑过并消耗了 token 的会话要走 finish，别用这个抹掉用量记录。
   */
  discard(id) {
    if (!id) return false;
    const s = this.current.get(id);
    // 已运行过的不允许丢弃（会抹掉用量/成本记录，导致对不上账）
    if (s && s.status !== 'waiting') return false;
    this.current.delete(id);
    this._lastPersistAt?.delete(id);
    const existing = this.repository.getSessionRaw(id);
    // 已持久化的会话要按真实状态判定：只有等待中/未知的从未运行会话可以抹掉。
    if (existing && String(existing.status) !== 'waiting') return false;
    const removed = this.repository.deleteSession(id);
    if (removed.deleted) this.#removed(id);
    return removed.deleted;
  }

  /**
   * 主动删除一条会话记录（含已结束的）。
   * 与 discard 的区别：discard 只允许删"等待中"的（保护用量记录）；
   * remove 是用户主动清理历史，允许删任何状态，但**不删正在运行的**（那会丢账）。
   * @returns {boolean} 是否真的删了
   */
  remove(id) {
    if (!id) return false;
    const s = this.current.get(id);
    // 正在运行的会话不能删（usage 还在累加，删了账就乱了）；等待中的可以
    if (s && s.status === 'running') return false;
    this.current.delete(id);
    this._lastPersistAt?.delete(id);
    const removed = this.repository.deleteSession(id);
    if (removed.deleted) this.#removed(id);
    return removed.deleted;
  }

  /**
   * 删档：删除某聊天的全部会话记录。运行中的会话跳过（返回 protectedIds），
   * 其余从内存与权威存储一起删除。Prompt 快照由调用方按返回的 ids 处理。
   */
  removeByChat(chatKey) {
    const key = String(chatKey ?? '');
    if (!key) return { deleted: 0, ids: [], protectedIds: [] };
    const rows = this.repository.listSessionsByChat?.(key) ?? [];
    const ids = new Set(rows.map(row => row.sessionId));
    for (const [id, s] of this.current) if (s?.chatKey === key) ids.add(id);
    const protectedIds = [];
    const deletedIds = [];
    for (const id of ids) {
      const live = this.current.get(id);
      const row = rows.find(item => item.sessionId === id);
      if (live?.status === 'running' || row?.status === 'running') { protectedIds.push(id); continue; }
      this.current.delete(id);
      this._lastPersistAt?.delete(id);
      const removed = this.repository.deleteSession(id);
      if (removed.deleted) { this.#removed(id); deletedIds.push(id); }
    }
    return { deleted: deletedIds.length, ids: deletedIds, protectedIds };
  }

  /**
   * 清空全部已结束的会话记录（保留正在运行/等待的）。
   * @returns {number} 删掉了多少条
   */
  clearFinished() {
    const keepIds = new Set();
    for (const [id, s] of this.current) {
      if (s && (s.status === 'running' || s.status === 'waiting')) keepIds.add(id);
    }
    const result = this.repository.clearFinished({ keepIds: [...keepIds] });
    for (const id of result.deletedIds ?? []) this.#removed(id);
    return result.deleted;
  }

  /**
   * 列表摘要。SQLite 模式下运行中会话的持久化写入被 #persistThrottled 节流
   * （每会话 2 秒最多一次），只读数据库会让 activity/status/rounds 滞后甚至
   * 整段跳过短阶段（工作台“执行观察”和会话列表都因此看不到当前阶段）。
   *
   * 这里把内存里的活摘要覆盖到同 id 的数据库行上：运行中/等待中会话以内存
   * 为准，结束后的会话仍由数据库行提供（重启后也能读到），不改变接口形状。
   */
  listSummaries(limit = 100) {
    const n = Math.max(1, Math.round(Number(limit) || 100));
    const live = new Map();
    for (const s of this.current.values()) live.set(s.id, this.#summary(s));
    if (!live.size) return this.repository.listSummaries({ limit: n });
    // 多取 live.size 行，避免运行中会话被同时间窗口的已结束会话挤出 limit。
    const rows = this.repository.listSummaries({ limit: n + live.size });
    const seen = new Set();
    const merged = rows.map((row) => {
      const current = live.get(row.id);
      seen.add(row.id);
      return current ? { ...row, ...current } : row;
    });
    for (const [id, summary] of live) if (!seen.has(id)) merged.push(summary);
    merged.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    return merged.slice(0, n);
  }

  /**
   * 游标分页（P5-C）。边界是 (startedAt, id) 的 keyset，不是 offset：
   * 期间新增/删除会话不会让后续页重复或跳过。运行中会话仍以内存摘要覆盖。
   */
  listSummaryPage({ limit = 200, before = null, filter = null } = {}) {
    const n = Math.max(1, Math.min(1048576, Math.round(Number(limit) || 200)));
    const live = new Map();
    for (const s of this.current.values()) live.set(s.id, this.#summary(s));
    const order = (a, b) => (b.startedAt || 0) - (a.startedAt || 0)
      || (String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0);
    // 多取一行用于判断是否还有下一页（筛选条件在同一 SQL 内，游标遍历同一结果集）。
    const fetched = this.repository.listSummariesPage({ limit: n + 1, before, filter });
    const dbIds = new Set(fetched.map(row => row.id));
    const merged = fetched.map((row) => {
      const current = live.get(row.id);
      return current ? { ...row, ...current } : row;
    });
    // 运行中但还没落库的会话只出现在第一页；翻旧页时它们比游标更新，不能混进来。
    if (!before) {
      for (const [id, summary] of live) {
        if (dbIds.has(id)) continue;
        if (!matchesSummaryRow(summary, filter)) continue;
        merged.push(summary);
      }
    }
    merged.sort(order);
    const rows = merged.slice(0, n);
    let hasMore = fetched.length > n || merged.length > n;
    // 游标必须指向数据库行，下一段的 WHERE 才有意义。
    let lastRow = null;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (dbIds.has(rows[i].id)) { lastRow = rows[i]; break; }
    }
    // 极端边界：整页都是尚未落库的活会话（并发 > 页容量）时，用本页最后一行作
    // keyset 边界——活会话比数据库行新，下一页从它之下继续取数据库行不会重复。
    if (hasMore && !lastRow) lastRow = rows[rows.length - 1] || null;
    if (!lastRow) hasMore = false;
    return { rows, hasMore, lastRow };
  }

  /**
   * 列表统计（P5-C/P5-C2）：一次聚合代替前端对全量数组的计数。
   * 语义与全量列表一致：他人私聊行会被控制台脱敏成没有时间戳的占位对象，
   * 因此 today 不计它们；total/group/private 仍计。
   * filtered 是当前服务端筛选（scope/q）命中的行数，用于页脚“筛选 N 条”，
   * 不包含任何新增可见信息（与旧全量数组数一遍的口径一致）。
   */
  listSummaryCounts({ todayStart = 0, selfKey = '', filter = null } = {}) {
    const visibleToday = (row) => {
      const at = Number(row?.endedAt || row?.startedAt) || 0;
      if (at < todayStart) return false;
      const key = String(row?.chatKey || '');
      return !(key.startsWith('private:') && key !== selfKey);
    };
    const scopeOf = (key) => {
      const k = String(key || '');
      return k.startsWith('group:') ? 'group' : k.startsWith('private:') ? 'private' : 'other';
    };
    const counts = this.repository.countSummaries({ todayStart, selfKey, filter });
    // 运行中但尚未落库的会话在数据库统计里不存在，补上（数量很小）。
    for (const s of this.current.values()) {
      if (this.repository.exists(s.id)) continue;
      const row = this.#summary(s);
      counts.total += 1;
      const scope = scopeOf(row.chatKey);
      if (scope === 'group') counts.group += 1;
      else if (scope === 'private') counts.private += 1;
      if (visibleToday(row)) counts.today += 1;
      if (['running', 'waiting'].includes(String(row.status))) counts.running += 1;
      if (matchesSummaryRow(row, filter)) counts.filtered += 1;
    }
    return counts;
  }

  recentDeliveredInChat(chatKey, since, before, limit = 8) {
    return this.repository.recentDeliveredInChat(chatKey, since, before, limit);
  }

  #removed(id) {
    try { Promise.resolve(this.onRemove?.(id)).catch(() => {}); } catch { /* optional diagnostics */ }
  }

  /** 今日 token 统计（含运行中的）。 */
  todayUsage(dayKey) {
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let cachedTokens = 0;
    let runs = 0;
    let webSearchCount = 0;
    // 结束的会话记在汇总文件里
    try {
      const data = JSON.parse(fs.readFileSync(path.join(getDataDir(), 'usage-today.json'), 'utf8'));
      if (data?.dayKey === dayKey) {
        promptTokens = data.promptTokens || 0;
        completionTokens = data.completionTokens || 0;
        totalTokens = data.totalTokens || 0;
        cachedTokens = data.cachedTokens || 0;
        runs = data.runs || 0;
        webSearchCount = data.webSearchCount || 0;
      }
    } catch { /* 无记录 */ }
    // 加上运行中的
    for (const s of this.current.values()) {
      promptTokens += s.usage.promptTokens;
      completionTokens += s.usage.completionTokens;
      totalTokens += s.usage.totalTokens;
      cachedTokens += Number(s.usage.cachedTokens) || 0;
      webSearchCount += Number(s.webSearchCount) || 0;
    }
    return { dayKey, promptTokens, completionTokens, totalTokens, cachedTokens, runs, webSearchCount };
  }

  /** 在会话结束时累加今日用量。 */
  #bumpTodayUsage(s) {
    /* 零消耗会话（aborted 的等待会话：从未调用模型、token 全 0）不计 runs，
       否则"今日运行次数"会被暂停/未命中等中止事件虚增，与 LLM 调用次数脱节。 */
    if ((Number(s.usage?.calls) || 0) === 0 && (Number(s.usage?.totalTokens) || 0) === 0) return;
    const dayKey = localDayKey(s.startedAt);
    let data = { dayKey, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, runs: 0, webSearchCount: 0 };
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(getDataDir(), 'usage-today.json'), 'utf8'));
      if (parsed?.dayKey === dayKey) data = parsed;
    } catch { /* 新的一天 */ }
    data.promptTokens += s.usage.promptTokens;
    data.completionTokens += s.usage.completionTokens;
    data.totalTokens += s.usage.totalTokens;
    data.cachedTokens = (data.cachedTokens || 0) + (Number(s.usage.cachedTokens) || 0);
    data.runs += 1;
    data.webSearchCount = (data.webSearchCount || 0) + (Number(s.webSearchCount) || 0);
    const tmp = path.join(getDataDir(), 'usage-today.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, path.join(getDataDir(), 'usage-today.json'));

    // 累计总量（匿名遥测的唯一数据源：调用次数 + 三档 token 数，无任何身份信息）
    try {
      const tPath = path.join(getDataDir(), 'telemetry-totals.json');
      let t = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, toolCounts: {} };
      try { t = { ...t, ...JSON.parse(fs.readFileSync(tPath, 'utf8')) }; } catch { /* 首次 */ }
      // ⚠️ calls 的口径是「LLM 调用次数」（与用量页一致：带 token 用量的 raw 条目数），
      //    不是会话数；与 telemetry.js 的重建逻辑保持同一算法。
      let llmCalls = 0;
      for (const m of (s.messages || [])) {
        const ru = m?.raw?.usage || {};
        if ((Number(ru.prompt_tokens) || 0) + (Number(ru.completion_tokens) || 0) > 0) llmCalls += 1;
      }
      t.calls += llmCalls;
      t.promptTokens += s.usage.promptTokens;
      t.completionTokens += s.usage.completionTokens;
      t.totalTokens += s.usage.totalTokens;
      // 工具调用明细：会话结束时按消息里的 toolCall 逐个点名一次（与用量页同一口径）
      if (!t.toolCounts || typeof t.toolCounts !== 'object') t.toolCounts = {};
      for (const m of (s.messages || [])) {
        const name = m?.toolCall?.name;
        if (name) t.toolCounts[String(name)] = (t.toolCounts[String(name)] || 0) + 1;
      }
      fs.writeFileSync(tPath, JSON.stringify(t), 'utf8');
    } catch { /* 遥测记账失败不影响主流程 */ }
  }

  /**
   * 运行中会话的落盘节流：每个会话 2 秒内最多写一次盘。
   *
   * 曾经 update() 每次都 #persist —— activity 翻转（每轮 2 次）、每个工具调用
   * 都会同步 writeFileSync 整个会话 JSON（含提示词与所有消息，越跑越大）。
   * 同步写盘阻塞 event loop，排在后面的 SSE 广播/HTTP 响应全被拖慢。
   *
   * 可靠性：finish() 仍走 #persist 直接落最终态，所以留档完整性不变；
   * 代价是进程崩溃时最多丢 2 秒的运行中进度（索引摘要不受影响，在内存里）。
   */
  #persistThrottled(s) {
    const now = Date.now();
    this._lastPersistAt ||= new Map();
    const last = this._lastPersistAt.get(s.id) || 0;
    if (now - last < 2000) return false;
    const ok = this.#persist(s);
    if (ok) this._lastPersistAt.set(s.id, now);
    return ok;
  }

  /** 记录一次持久化失败：结构化证据 + 会话可见标记 + 显式日志（绝不静默）。 */
  #persistFailed(s, error, phase) {
    const message = String(error?.message ?? error);
    const entry = { at: Date.now(), phase, backend: this.backend, sessionId: s?.id ?? null, code: error?.code ?? null, message };
    this.writeFailures += 1;
    this.lastPersistError = entry;
    if (s) s.persistError = entry;
    console.error(`[sessions] 权威持久化失败（backend=${this.backend}, phase=${phase}）:`, message);
    try { this.onPersistError?.(entry, s); } catch { /* 回调自身失败不影响主流程 */ }
    return entry;
  }

  /** 终态/迟到写入证据：数据库里已经是终态，本次写入没有覆盖它。 */
  #recordStaleWrite(s, result, phase) {
    this.lastStaleWrite = {
      at: Date.now(), phase, backend: this.backend, sessionId: s?.id ?? null,
      reason: result?.reason ?? null, storedStatus: result?.storedStatus ?? null,
    };
    if (s) s.staleWrite = this.lastStaleWrite;
  }

  #pruneSqlite() {
    try {
      this.repository.pruneByKeepFiles({
        keepFiles: this.keepFiles,
        activeIds: [...this.current.keys()],
        protectDays: this.protectDays,
      });
    } catch (error) {
      this.#persistFailed(null, error, 'prune');
    }
  }

  #persist(s, { insert = false } = {}) {
    try {
      if (insert) {
        this.repository.insertSession(s);
      } else {
        const result = this.repository.updateSession(s);
        if (!result.updated) {
          if (result.reason === 'terminal') this.#recordStaleWrite(s, result, 'write');
          else this.#persistFailed(s, new Error(`session row missing on write (${result.reason ?? 'unknown'})`), 'write');
          return false;
        }
      }
      if (s.status !== 'running' && s.status !== 'waiting') this.#bumpTodayUsage(s);
      return true;
    } catch (error) {
      // 失败就是失败，记录后由调用方/健康检查暴露；绝不回退 JSON。
      this.#persistFailed(s, error, insert ? 'create' : 'write');
      return false;
    }
  }
}

function localDayKey(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 把一条已结束会话压成轻量快照：
 *   · 去掉 inputMessages（除非 Skill 真的改写过消息）；
 *   · 去掉 finalMessages（及旧 request）与 system/user 的重复正文；
 *   · 工具定义只留 id/name/category，不留参数 schema。
 * usage、messages、sent、层结构和 systemPrompt/userPrompt 都保留，控制台仍可看。
 * @returns {boolean} 是否发生了压缩
 */
export function compactSessionData(data, { now = Date.now() } = {}) {
  if (!data || typeof data !== 'object' || data.compacted === true) return false;
  let changed = false;
  if (data.inputMessages !== undefined) {
    const mutated = data.promptAssembly?.runtimeMutation;
    if (!(mutated?.system || mutated?.user || Number(mutated?.extraMessages) > 0)) {
      delete data.inputMessages;
      changed = true;
    }
  }
  const layers = data.promptAssembly;
  if (layers && typeof layers === 'object') {
    if (layers.finalMessages !== undefined) { delete layers.finalMessages; changed = true; }
    // 旧会话仍可能带 request；压缩时一并清掉，避免两套正文并存。
    if (layers.request !== undefined) { delete layers.request; changed = true; }
    if (layers.system && typeof layers.system === 'object') {
      delete layers.system.content;
      changed = true;
    }
    if (layers.user && typeof layers.user === 'object') {
      delete layers.user.content;
      changed = true;
    }
    const tools = layers.tools;
    if (tools && Array.isArray(tools.actual)) {
      tools.actual = tools.actual.map((tool) => ({
        id: tool?.id, name: tool?.name, category: tool?.category,
        icon: tool?.icon ?? '', skillId: tool?.skillId ?? null
      }));
      changed = true;
    }
    if (Array.isArray(layers.layers)) {
      layers.layers = layers.layers.map((layer) => {
        const segments = Array.isArray(layer?.segments)
          ? layer.segments.map((segment) => {
            const meta = { ...(segment || {}) };
            delete meta.content;
            delete meta.text;
            return { ...meta, chars: Number(segment?.chars) || 0, compacted: true };
          })
          : [];
        const meta = { ...(layer || {}) };
        delete meta.text;
        delete meta.segments;
        return { ...meta, segments, compacted: true };
      });
      layers.compacted = true;
      changed = true;
    }
  }
  if (!changed) return false;
  data.compacted = true;
  data.compactedAt = now;
  return true;
}

function triggerEntriesToText(trigger) {
  // trigger 在创建时是数组（触发条目），这里只做摘要展示用
  if (Array.isArray(trigger)) {
    return trigger.map((m) => `${m.senderName || m.senderId || '?'}: ${String(m.text ?? '').slice(0, 80)}`).join(' | ');
  }
  return '';
}

/** 等待转运行/原地重试时的触发批摘要（与既有持久化格式一致，最长 500 字）。 */
function triggerBatchText(entries) {
  if (!Array.isArray(entries)) return '';
  return entries
    .map((m) => `${m.senderName || m.senderId}: ${String(m.text || '').slice(0, 80)}`)
    .join(' | ')
    .slice(0, 500);
}

/** 清空上一轮运行累积状态（自动重试与手动重试共用；不改变会话身份字段）。 */
function resetRetrySessionState(session) {
  session.messages = [];
  session.sent = [];
  session.feedbacks = [];
  session.rounds = 0;
  session.error = null;
  session.finishReason = null;
  // 控制意图与临时话题不能跨尝试继承：重试只复用消息与触发批，不复用上一轮收尾。
  delete session.activeTopic;
  if (session.outcome?.turn) {
    const rest = { ...session.outcome };
    delete rest.turn;
    session.outcome = Object.keys(rest).length ? rest : undefined;
  }
  session.activity = '';
  session.inputMessages = [];
  session.usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, calls: 0 };
}
