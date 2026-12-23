// 群印象自动更新器（v3，2026-11-29）。
//
// 边界：
// - 只写 memory_impression_profile / memory_update_state；正文历史仍由 memory_impressions 持有。
// - 只处理“当前会话、当前成员”的发言；不跨群、不读私聊、不合并 Person。
// - prompt 只读 profile；本模块在静默窗口后台运行，不阻塞聊天。
// - 模型输出必须能指回窗口内消息；失败保留旧 profile，下一窗口重试。
import {
  parseProfileJson, validateRecentOutput, profileScopeLane,
  PROFILE_CANDIDATE_LIMIT, PROFILE_RECENT_LIMIT, PROFILE_STABLE_LIMIT
} from './profile.js';
import {
  planRecentContext, planRecentUpdate, planStableContext, planStableLanes, planStableUpdate
} from './update-plan.js';

const UPDATE_REQUIRED_METHODS = Object.freeze([
  'members', 'profileFor', 'listProfiles', 'updateState', 'saveUpdateState', 'saveProfile',
]);

const ERROR_REASON_CODES = Object.freeze({
  MEMORY_UPDATE_QUERY_FAILED: 'memory-update-query-failed',
  MEMORY_UPDATE_WRITE_UNAVAILABLE: 'memory-profile-write-unavailable',
  MEMORY_UPDATE_WRITE_UNCONFIRMED: 'memory-profile-write-unconfirmed',
  MEMORY_UPDATE_WRITE_FAILED: 'memory-profile-write-failed',
});

function errorMessage(error) {
  return String(error?.message ?? error);
}

function codedError(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function reasonCodeFor(error) {
  return ERROR_REASON_CODES[error?.code] ?? null;
}

function normalizeCapability(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.status !== 'string') {
    return { status: 'error', reasonCode: 'memory-update-capability-invalid-result' };
  }
  if (raw.status === 'available') return { status: 'available', reasonCode: null };
  if (raw.status === 'unsupported' || raw.status === 'unavailable') {
    return { status: raw.status, reasonCode: raw.reasonCode ?? null };
  }
  if (raw.status === 'error') {
    return {
      status: 'error',
      reasonCode: raw.reasonCode ?? 'memory-update-capability-query-failed',
      error: raw.error ? String(raw.error) : null,
    };
  }
  return { status: 'error', reasonCode: 'memory-update-capability-invalid-result' };
}

/**
 * 判断记忆更新业务能力，不读取具体存储实现（repository/SQLite）。
 * - 有 memoryUpdateCapability() 的实现可区分后端不支持与能力不可用；
 * - 其他实现按公开业务方法契约判定；实际写入仍会校验返回值，空实现不能算成功。
 */
function inspectMemoryUpdateCapability(memory) {
  if (!memory || typeof memory !== 'object') {
    return { status: 'unavailable', reasonCode: 'memory-update-unavailable', missing: [...UPDATE_REQUIRED_METHODS] };
  }
  if (typeof memory.memoryUpdateCapability === 'function') {
    let declared;
    try {
      declared = normalizeCapability(memory.memoryUpdateCapability());
    } catch (error) {
      return {
        status: 'error',
        reasonCode: 'memory-update-capability-query-failed',
        error: errorMessage(error),
      };
    }
    if (declared.status !== 'available') return declared;
  }
  const missing = UPDATE_REQUIRED_METHODS.filter(name => typeof memory[name] !== 'function');
  if (missing.length) {
    return { status: 'unavailable', reasonCode: 'memory-update-methods-unavailable', missing };
  }
  return { status: 'available', reasonCode: null };
}

const DEFAULTS = Object.freeze({
  enabled: true,
  quietMs: 30 * 60 * 1000,
  intervalMs: 12 * 60 * 60 * 1000,
  dailyCap: 2,
  minNewMessages: 8,
  maxMembersPerRun: 5,
  stableIntervalMs: 7 * 24 * 60 * 60 * 1000,
  recentTtlMs: 14 * 24 * 60 * 60 * 1000,
  tickMs: 5 * 60 * 1000,
  fallbackHour: 4,
  retryBackoffMs: 60 * 60 * 1000,
});

function localDate(now) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function pickSettings(raw = {}) {
  const out = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    if (raw[key] === undefined || raw[key] === null) continue;
    out[key] = typeof DEFAULTS[key] === 'boolean' ? raw[key] !== false : Number(raw[key]);
  }
  out.quietMs = Math.max(5 * 60 * 1000, out.quietMs);
  out.intervalMs = Math.max(60 * 60 * 1000, out.intervalMs);
  out.dailyCap = Math.max(1, Math.min(12, out.dailyCap));
  out.minNewMessages = Math.max(1, out.minNewMessages);
  out.maxMembersPerRun = Math.max(1, Math.min(20, out.maxMembersPerRun));
  out.stableIntervalMs = Math.max(24 * 60 * 60 * 1000, out.stableIntervalMs);
  out.recentTtlMs = Math.max(24 * 60 * 60 * 1000, out.recentTtlMs);
  out.tickMs = Math.max(60 * 1000, out.tickMs);
  out.fallbackHour = Math.max(0, Math.min(23, out.fallbackHour));
  return out;
}

function resolveSettingsFromConfig(config) {
  return pickSettings(config?.memory?.impressionUpdate ?? {});
}

export class MemoryImpressionUpdater {
  #timer = null;

  constructor({
    memory, store, profiles = null, privacy = null, complete = null, getConfig = () => ({}),
    now = Date.now, isChatBusy = () => false, isScopeManaged = null, onEvent = () => {}, log = () => {},
    resolveSettings = null, modelConfigured = null,
  } = {}) {
    if (!memory) throw new Error('MemoryImpressionUpdater requires memory');
    this.memory = memory;
    this.store = store;
    this.profiles = profiles;
    this.privacy = privacy;
    this.complete = typeof complete === 'function' ? complete : null;
    this.getConfig = getConfig;
    this.now = now;
    this.isChatBusy = isChatBusy;
    this.isScopeManaged = isScopeManaged;
    this.onEvent = onEvent;
    this.log = log;
    // 可选注入：显式设置与模型配置判定，默认保持从 getConfig 读取的既有行为。
    this.resolveSettings = typeof resolveSettings === 'function' ? resolveSettings : null;
    this.modelConfigured = typeof modelConfigured === 'function' ? modelConfigured : null;
    this.running = false;
    this.runningChats = new Set();
  }

  settings() {
    return this.resolveSettings ? this.resolveSettings(this.getConfig()) : resolveSettingsFromConfig(this.getConfig());
  }

  start() {
    if (this.#timer) return;
    const { tickMs } = this.settings();
    this.#timer = setInterval(() => { this.tick().catch(error => this.log('[memory] 印象更新 tick 失败:', error?.message ?? error)); }, tickMs);
    this.#timer.unref?.();
  }

  stop() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** 一次 tick 只串行处理，避免多个 chat 同时调模型。 */
  async tick() {
    const settings = this.settings();
    if (!settings.enabled || !this.complete || this.running) return;
    this.running = true;
    try {
      for (const chatKey of this.memory.listChats()) {
        if (this.runningChats.has(chatKey)) continue;
        await this.runChat(chatKey);
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * 处理一个 chat。返回可测试的结果；不抛出。
   * @returns {Promise<{status:'ok'|'skipped'|'error', reason?:string, updated?:number}>}
   */
  async runChat(chatKey, { force = false } = {}) {
    const settings = this.settings();
    if (!settings.enabled) return { status: 'skipped', reason: 'disabled' };
    if (!this.complete) return { status: 'skipped', reason: 'no-model' };
    const api = this.getConfig()?.api;
    const modelReady = this.modelConfigured ? this.modelConfigured(api) === true : Boolean(api?.model && api?.baseUrl);
    if (!modelReady) return { status: 'skipped', reason: 'no-model-config' };
    const capability = inspectMemoryUpdateCapability(this.memory);
    if (capability.status === 'unsupported' || capability.status === 'unavailable') {
      // 兼容既有调用方依赖的 reason；结构化差异（不支持/不可用）见 reasonCode 与 capabilityStatus。
      return {
        status: 'skipped',
        reason: 'no-sqlite',
        reasonCode: capability.reasonCode ?? (capability.status === 'unsupported'
          ? 'memory-profile-update-unsupported' : 'memory-update-unavailable'),
        capabilityStatus: capability.status,
        ...(capability.missing?.length ? { missing: capability.missing } : {}),
      };
    }
    if (capability.status !== 'available') {
      return {
        status: 'error',
        reason: capability.error ?? '记忆更新能力查询失败',
        reasonCode: capability.reasonCode ?? 'memory-update-capability-query-failed',
      };
    }
    if (this.runningChats.has(chatKey)) return { status: 'skipped', reason: 'running' };
    this.runningChats.add(chatKey);
    const now = this.now();
    let state = {};
    let stateLoaded = false;
    try {
      state = this.#query('updateState', [chatKey], '读取记忆更新状态') ?? {};
      stateLoaded = true;
      const lastMessageAt = this.#lastMessageAt(chatKey) || Number(state.lastMessageAt) || 0;
      if (!force) {
        if (Number(state.nextEligibleAt) > now) return { status: 'skipped', reason: 'backoff' };
        if (this.isChatBusy(chatKey)) return { status: 'skipped', reason: 'busy' };
        const fallback = this.#inFallbackWindow(now, state, settings);
        if (!fallback && lastMessageAt && now - lastMessageAt < settings.quietMs) {
          return { status: 'skipped', reason: 'not-quiet' };
        }
        if (now - (Number(state.lastUpdateAt) || 0) < settings.intervalMs) {
          return { status: 'skipped', reason: 'interval' };
        }
        const today = localDate(now);
        const dailyCount = state.dailyDate === today ? Number(state.dailyCount) || 0 : 0;
        if (dailyCount >= settings.dailyCap) return { status: 'skipped', reason: 'daily-cap' };
      }

      const dirty = this.#dirtyMembers(chatKey, state.watermarks ?? {}, now, settings, force);
      if (!dirty.length) {
        this.memory.saveUpdateState(chatKey, {
          lastMessageAt, lastStatus: 'ok', lastError: null, runningSince: null, updatedAt: now,
        });
        return { status: 'skipped', reason: 'no-dirty' };
      }

      this.memory.saveUpdateState(chatKey, {
        lastMessageAt, lastStatus: 'running', lastError: null, runningSince: now, updatedAt: now,
      });
      this.onEvent({ phase: 'impression-update-start', chatKey, members: Math.min(dirty.length, settings.maxMembersPerRun) });

      const watermarks = { ...(state.watermarks ?? {}) };
      let updated = 0;
      const errors = [];
      for (const item of dirty.slice(0, settings.maxMembersPerRun)) {
        try {
          const result = await this.#updateMember(chatKey, item, settings, now);
          if (result?.written) updated += 1;
          if (result?.lastId) watermarks[item.watermarkKey ?? item.member.userId] = result.lastId;
        } catch (error) {
          const code = reasonCodeFor(error);
          errors.push({ userId: item.member.userId, error: errorMessage(error), ...(code ? { reasonCode: code } : {}) });
        }
      }

      let stableRan = false;
      if (now - (Number(state.lastStableAt) || 0) >= settings.stableIntervalMs) {
        try {
          stableRan = await this.#stablePass(chatKey, settings, now);
        } catch (error) {
          const code = reasonCodeFor(error);
          errors.push({ userId: null, error: errorMessage(error), ...(code ? { reasonCode: code } : {}) });
        }
      }

      const today = localDate(now);
      const dailyCount = (state.dailyDate === today ? Number(state.dailyCount) || 0 : 0) + 1;
      const next = {
        lastMessageAt, lastUpdateAt: now, runningSince: null, watermarks,
        dailyDate: today, dailyCount,
        nextEligibleAt: errors.length ? now + settings.retryBackoffMs : 0,
        lastStatus: errors.length ? 'error' : 'ok',
        lastError: errors.length ? errors.map(item => item.error).join('; ').slice(0, 300) : null,
        updatedAt: now,
        ...(stableRan ? { lastStableAt: now } : {}),
      };
      this.memory.saveUpdateState(chatKey, next);
      this.onEvent({ phase: errors.length ? 'impression-update-error' : 'impression-update-done', chatKey, updated, errors: errors.length });
      const primaryReasonCode = errors.map(item => item.reasonCode).find(Boolean) ?? null;
      return {
        status: errors.length ? 'error' : 'ok', updated, errors: errors.length,
        ...(primaryReasonCode ? { reasonCode: primaryReasonCode } : {}),
      };
    } catch (error) {
      const message = errorMessage(error);
      // 状态读取本身失败时不拿默认空状态回写；其他失败仍尽力记录错误状态。
      if (stateLoaded) {
        try {
          this.memory.saveUpdateState(chatKey, {
            lastMessageAt: this.#lastMessageAt(chatKey) || Number(state.lastMessageAt) || 0,
            lastStatus: 'error', lastError: message.slice(0, 300), runningSince: null,
            nextEligibleAt: this.now() + settings.retryBackoffMs, updatedAt: this.now(),
          });
        } catch { /* 状态写失败不改变本次失败事实 */ }
      }
      this.onEvent({ phase: 'impression-update-error', chatKey, error: message });
      this.log(`[memory] 印象更新 ${chatKey} 失败:`, message);
      const code = reasonCodeFor(error);
      return { status: 'error', reason: message, ...(code ? { reasonCode: code } : {}) };
    } finally {
      this.runningChats.delete(chatKey);
    }
  }

  #query(method, args, label) {
    const fn = this.memory?.[method];
    if (typeof fn !== 'function') {
      throw codedError('MEMORY_UPDATE_QUERY_FAILED', `${label}失败：缺少业务方法 ${method}`);
    }
    try {
      return fn.apply(this.memory, args);
    } catch (error) {
      if (ERROR_REASON_CODES[error?.code]) throw error;
      throw codedError('MEMORY_UPDATE_QUERY_FAILED', errorMessage(error), error);
    }
  }

  async #writeProfile(method, args) {
    const fn = this.memory?.[method];
    if (typeof fn !== 'function') {
      throw codedError('MEMORY_UPDATE_WRITE_UNAVAILABLE', `记忆 profile 写入不可用：缺少业务方法 ${method}`);
    }
    let result;
    try {
      result = await fn.apply(this.memory, args);
    } catch (error) {
      if (ERROR_REASON_CODES[error?.code]) throw error;
      throw codedError('MEMORY_UPDATE_WRITE_FAILED', errorMessage(error), error);
    }
    // 空实现/null/空对象返回不能当写入成功：只有业务方法确认返回写入结果才推进 watermark。
    if (result === null || result === undefined || result === false
      || (typeof result === 'object' && !Array.isArray(result) && Object.keys(result).length === 0)) {
      throw codedError('MEMORY_UPDATE_WRITE_UNCONFIRMED', '记忆 profile 写入未确认（业务方法未返回写入结果）');
    }
    return result;
  }

  async #writeProjection(method, args) {
    const fn = this.memory?.[method];
    if (typeof fn !== 'function') return null;
    try {
      return await fn.apply(this.memory, args);
    } catch (error) {
      if (ERROR_REASON_CODES[error?.code]) throw error;
      throw codedError('MEMORY_UPDATE_WRITE_FAILED', errorMessage(error), error);
    }
  }

  #scopeManaged(chatKey) {
    try {
      if (typeof this.isScopeManaged === 'function') return this.isScopeManaged(chatKey) === true;
      // 生效域只适用于私聊；未注入回调时同 MemoryStore 的业务查询兜底，查询异常保守按带域处理。
      if (!String(chatKey).startsWith('private:')) return false;
      if (typeof this.memory?.hasScopedImpressions === 'function') return this.memory.hasScopedImpressions(chatKey) === true;
      return false;
    } catch { return true; }
  }

  #lastMessageAt(chatKey) {
    try {
      const messages = this.store?.recent?.(chatKey, { limit: 2000 }) ?? [];
      const last = messages.at(-1);
      const ts = last?.ts;
      return typeof ts === 'number' ? ts : (Date.parse(String(ts ?? '')) || 0);
    } catch { return 0; }
  }

  #inFallbackWindow(now, state, settings) {
    const lastUpdate = Number(state.lastUpdateAt) || 0;
    if (!lastUpdate || now - lastUpdate < 24 * 60 * 60 * 1000) return false;
    const hour = new Date(now).getHours();
    return hour >= settings.fallbackHour && hour < settings.fallbackHour + 2;
  }

  #dirtyMembers(chatKey, watermarks, now, settings, force) {
    const memberList = this.#query('members', [chatKey], '读取记忆成员') ?? [];
    const memberMap = new Map(memberList.map(member => [String(member.memberKey ?? member.userId ?? ''), member]));
    for (const profile of this.#query('listProfiles', [chatKey, { strict: true }], '列出成员 profile') ?? []) {
      const key = String(profile.memberKey);
      if (memberMap.has(key)) continue;
      memberMap.set(key, { memberKey: key, userId: /^\d+$/.test(key) ? key : '', name: '', impressions: [] });
    }
    const members = [...memberMap.values()].filter(member => member.memberKey || member.userId);
    const memberByUid = new Map(members.map(member => [String(member.userId || ''), member]).filter(([uid]) => uid));
    let messages = [];
    try { messages = this.store?.recent?.(chatKey, { limit: 2000 }) ?? []; } catch { messages = []; }
    // 生效域私聊按写入域分道：每条消息只进入自己的域；旧消息（无 scopeId）不参与按域更新。
    const scoped = this.#scopeManaged(chatKey);
    const byLaneUser = new Map();
    for (const message of messages) {
      if (message?.self) continue;
      const uid = String(message?.senderId ?? '');
      if (!uid) continue;
      const scopeId = scoped ? (typeof message.scopeId === 'string' && message.scopeId ? message.scopeId : null) : null;
      if (scoped && !scopeId) continue;
      const key = `${scopeId ?? ''}\u0000${uid}`;
      if (!byLaneUser.has(key)) byLaneUser.set(key, { uid, scopeId, messages: [] });
      byLaneUser.get(key).messages.push(message);
    }
    const dirty = [];
    for (const lane of byLaneUser.values()) {
      const member = memberByUid.get(lane.uid);
      if (!member) continue;
      const watermarkKey = lane.scopeId ? `${lane.scopeId}:${lane.uid}` : lane.uid;
      const lastId = Number(watermarks[watermarkKey]) || 0;
      const fresh = lane.messages.filter(message => (Number(message.id) || 0) > lastId);
      if (!fresh.length) continue;
      dirty.push({
        member, messages: fresh, lastId: Number(fresh.at(-1)?.id) || lastId,
        scopeId: lane.scopeId, watermarkKey,
      });
    }
    const total = dirty.reduce((sum, item) => sum + item.messages.length, 0);
    if (!force && total < settings.minNewMessages && !dirty.some(item => item.messages.length >= 3)) return [];
    return dirty.sort((a, b) => b.messages.length - a.messages.length);
  }

  async #updateMember(chatKey, item, settings, now) {
    const uid = String(item.member.userId || '');
    const authority = this.privacy ?? this.profiles?.privacyPolicy;
    if (authority && typeof authority.canRecordMemory === 'function' && !authority.canRecordMemory(uid, chatKey)) {
      return { written: false, lastId: item.lastId };
    }
    const memberKey = String(item.member.memberKey ?? uid);
    const laneScope = item.scopeId ?? null;
    const laneKey = profileScopeLane(laneScope);
    const profile = this.#query('profileFor', [chatKey, memberKey, { strict: true }], '读取成员 profile');
    const { stable, recent } = planRecentContext({
      profile, member: item.member, laneScope, laneKey, settings, now,
    });
    const sample = item.messages.slice(-50).map(message => ({
      id: Number(message.id) || 0,
      text: String(message.text ?? '').slice(0, 200),
    })).filter(message => message.text);
    if (!sample.length) return { written: false, lastId: item.lastId };

    const prompt = this.#recentPrompt({ uid, label: item.member.name || uid, stable, recent, sample });
    const raw = await this.complete([{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }], {
      purpose: 'memory-impression-update', chatKey, userId: uid,
    });
    const parsed = parseProfileJson(typeof raw === 'string' ? raw : raw?.message?.content ?? raw?.content ?? '');
    if (!parsed) throw new Error('模型输出不是 JSON');
    const evidenceMids = new Set(sample.map(message => String(message.id)));
    const valid = validateRecentOutput(parsed, { now, evidenceMids, maxRecent: PROFILE_RECENT_LIMIT, maxCandidates: PROFILE_CANDIDATE_LIMIT });
    const plan = planRecentUpdate({
      profile, member: item.member, laneScope, laneKey, validated: valid, settings, now,
    });
    if (plan.noChange) return { written: false, lastId: item.lastId };
    if (laneScope) {
      await this.#writeProfile('saveProfileForScope', [chatKey, memberKey, {
        stable: plan.next.stable, recent: plan.next.recentNext, candidates: plan.next.candidates,
        source: 'refresh', scopeId: laneScope, now,
      }]);
      await this.#writeProjection('writeMemberImpressionsForScope', [chatKey, uid, item.member.name, plan.projectionEntries, { scopeId: laneScope, now }]);
    } else {
      await this.#writeProfile('saveProfile', [chatKey, memberKey, {
        stable: plan.next.stable, recent: plan.next.recentNext, candidates: plan.next.candidates, source: 'refresh',
      }]);
      // 扁平投影同步给 userImpressions（跨会话/资料页）；profile 仍是 prompt 权威。
      await this.#writeProjection('writeMemberImpressions', [chatKey, uid, item.member.name, plan.projectionEntries]);
    }
    return { written: true, lastId: item.lastId, changed: plan.changed };
  }

  async #stablePass(chatKey, settings, now) {
    const profiles = this.#query('listProfiles', [chatKey, { strict: true }], '列出成员 profile') ?? [];
    let ran = false;
    const scoped = this.#scopeManaged(chatKey);
    for (const profile of profiles) {
      const memberKey = String(profile.memberKey);
      for (const { laneKey, laneScope } of planStableLanes(profile, { scoped })) {
        const context = planStableContext({ profile, laneKey, settings, now });
        if (!context.candidates.length && !context.stale) continue;
        const prompt = this.#stablePrompt({ memberKey, stable: context.stable, candidates: context.candidates });
        const raw = await this.complete([{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }], {
          purpose: 'memory-impression-stable', chatKey, userId: memberKey,
        });
        const parsed = parseProfileJson(typeof raw === 'string' ? raw : raw?.message?.content ?? raw?.content ?? '');
        if (!parsed) continue;
        const plan = planStableUpdate({ profile, laneKey, laneScope, parsed, settings, now });
        if (!plan.ran) continue;
        if (laneScope) {
          await this.#writeProfile('saveProfileForScope', [chatKey, memberKey, {
            stable: plan.next.stable, recent: plan.next.recent, candidates: [], source: 'consolidate', scopeId: laneScope, now,
          }]);
          await this.#writeProjection('writeMemberImpressionsForScope', [chatKey, memberKey, '', plan.projectionEntries, { scopeId: laneScope, now }]);
        } else {
          await this.#writeProfile('saveProfile', [chatKey, memberKey, {
            stable: plan.next.stable, recent: plan.next.recent,
            candidates: [], source: 'consolidate',
          }]);
          await this.#writeProjection('writeMemberImpressions', [chatKey, memberKey, '', plan.projectionEntries]);
        }
        ran = true;
      }
    }
    return ran;
  }

  #recentPrompt({ uid, label, stable, recent, sample }) {
    return {
      system: '你是聊天机器人的印象更新模块。只输出严格 JSON 对象，不要 Markdown、不要解释。你只更新“近期变化”，不改变身份、账号归属或权限。',
      user: [
        `群友：${label}（平台账号 ${uid}）`,
        '【稳定印象】',
        stable.length ? stable.map(entry => `- ${entry.content}`).join('\n') : '（无）',
        '【近期变化】',
        recent.length ? recent.map(entry => `- ${entry.content}`).join('\n') : '（无）',
        '【最近发言】',
        sample.map(message => `#${message.id} ${message.text}`).join('\n'),
        '任务：从最近发言里提炼“近期变化”，并给出可晋升 stable 的候选。',
        '输出：{"recent":[{"content":"…","evidenceMid":"<#id>"}],"stableCandidates":[{"content":"…","evidenceMid":"<#id>"}]}',
        '规则：每条必须有 evidenceMid；recent 最多 3 条、每条 ≤120 字；不要写身份/关系的新事实；没有变化就输出空数组。',
      ].join('\n'),
    };
  }

  #stablePrompt({ memberKey, stable, candidates }) {
    return {
      system: '你是聊天机器人的长期印象整理模块。只输出严格 JSON 对象，不要 Markdown、不要解释。只能从给定条目里保留、合并或删除，不能新增事实。',
      user: [
        `成员：${memberKey}`,
        '【稳定印象】',
        stable.length ? stable.map(entry => `- ${entry.content}${entry.pinned ? '（Owner 固定）' : ''}`).join('\n') : '（无）',
        '【候选】',
        candidates.length ? candidates.map(entry => `- ${entry.content}`).join('\n') : '（无）',
        '任务：把候选晋升为稳定印象；删除过时/一次性内容；合并同义条目；Owner 固定的条目必须原样保留。',
        `输出：{"stable":["…"]}，最多 ${PROFILE_STABLE_LIMIT} 条，每条 ≤120 字。`,
      ].join('\n'),
    };
  }
}

export { DEFAULTS as MEMORY_UPDATE_DEFAULTS };
