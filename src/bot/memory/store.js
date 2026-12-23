// 用户印象记忆核心服务：只依赖注入的存储仓储与显式外部能力，不读取全局配置/身份。
// 生产运行时入口见 ./memory.js（注入 memberNotes / preferredName）；独立使用见 ./index.js。
import { AsyncLocalStorage } from 'node:async_hooks';
import { isQqIdString } from '../../../shared/identity-lexical.js';
import {
  activeRecent, ageLabel, deriveProfileFromMember, normalizeProfileList, profileScopeFields, profileScopeKey,
  profileScopeLane, profileScopeLaneFields, withProfileScopeLane,
  PROFILE_CANDIDATE_LIMIT, PROFILE_RECENT_LIMIT, PROFILE_STABLE_LIMIT
} from './profile.js';
import {
  carryProvenance, contentDigest, isQqMemberId, memberKeyFor, MEMORY_CONTENT_LIMIT,
  MEMORY_IMPRESSION_LIMIT, provenanceByContent,
} from './model.js';
import { derivedVisible, normalizeProvenance } from '../context-scope/application/derived.js';
import { provenanceFields } from '../context-scope/core/provenance.js';

// Carries a trusted request witness through asynchronous consolidation only;
// MemoryStore remains the data owner and synchronous persistence authority.
const requestWrite = new AsyncLocalStorage();
function assertRequestWrite(chatKey) {
  const context = requestWrite.getStore();
  if (!context) return;
  if (context.scope !== chatKey) throw Object.assign(Error('数据范围不匹配'), { status: 403, code: 'DATA_SCOPE_FORBIDDEN' });
  context.authority.assertScope(chatKey);
}

function fallbackNameKey(name) {
  return memberKeyFor('', name);
}

function readSetFor(chatKey, readSet) {
  return String(chatKey ?? '').startsWith('group:') ? null : readSet;
}

/** 条目级来源域：无标签 = legacy，只对 all 可见；群聊读取不受私聊域收窄。 */
function entryVisible(entry, readSet) {
  if (!readSet || readSet.mode === 'all') return true;
  return derivedVisible(entry, readSet);
}

export class MemoryStore {
  withCommitGuard(authority, scope, fn) {
    authority.assertScope(scope);
    return requestWrite.run({authority, scope}, fn);
  }
  constructor({
    repository = null, now = Date.now, preferredName = null, memberNotes = null, logger = null,
  } = {}) {
    if (!repository || typeof repository.getMember !== 'function') throw new Error('MemoryStore requires SQLite repository');
    this.repository = repository;
    this.backend = repository.backend ?? 'custom';
    this.cache = new Map(); // chatKey -> Map(userId|_n_xx, member)
    this.now = typeof now === 'function' ? now : Date.now;
    this.preferredName = typeof preferredName === 'function' ? preferredName : () => '';
    this.memberNotes = memberNotes && typeof memberNotes.read === 'function' && typeof memberNotes.write === 'function'
      ? memberNotes : null;
    this.logger = logger ?? console;
  }

  // ── 持久化原语（SQLite 唯一实现）────────────────────────────────
  #loadMember(chatKey, userId, name = '', memberKey = '') {
    return this.repository.getMember(chatKey, userId, name, memberKey);
  }

  #saveMember(chatKey, member) {
    return this.repository.putMember({
      chatKey,
      memberKey: member.memberKey,
      userId: member.userId,
      name: member.name,
      impressions: member.impressions,
      updatedAt: member.updatedAt,
      lastConsolidatedAt: member.lastConsolidatedAt,
    });
  }

  #deleteMember(chatKey, userId, name = '') {
    return this.repository.deleteMember(chatKey, userId, name);
  }

  #loadMeta(chatKey) {
    return this.repository.getMeta(chatKey);
  }

  #saveMeta(chatKey, at) {
    return this.repository.putMeta(chatKey, { lastConsolidatedAt: at });
  }

  #findCachedMember(map, userId = '', name = '') {
    const uid = String(userId ?? '').trim();
    if (uid) {
      for (const [key, member] of map) {
        if (String(member.userId ?? '').trim() === uid) return { key, member };
      }
      return null;
    }
    const nm = String(name ?? '').trim();
    if (!nm) return null;
    for (const [key, member] of map) {
      if (!String(member.userId ?? '').trim() && String(member.name ?? '').trim() === nm) {
        return { key, member };
      }
    }
    return null;
  }

  #loadChatMap(chatKey) {
    const map = new Map();
    for (const member of this.repository.listMembers(chatKey)) {
      map.set(member.memberKey, {
        memberKey: member.memberKey,
        userId: member.userId,
        name: member.name,
        impressions: member.impressions,
        updatedAt: member.updatedAt,
        lastConsolidatedAt: member.lastConsolidatedAt,
      });
    }
    return map;
  }

  listChats() {
    return this.repository.listChats();
  }

  #ensureChat(chatKey) {
    assertRequestWrite(chatKey);
    if (!this.cache.has(chatKey)) {
      const map = this.#loadChatMap(chatKey);
      this.#mergeNameDuplicates(chatKey, map);
      this.cache.set(chatKey, map);
    }
    return this.cache.get(chatKey);
  }

  /**
   * 合并"同一个人被存成两份"的历史数据。
   *
   * 背景：早期没有 平台账号时会按名字落文件（_n_xxx.json）。后来拿到 平台账号再次写入时，
   * 会新建 <QQ>.json，但旧的 _n_ 文件不会被清理 → 同一个人在记忆里出现两次，
   * 印象重复、整理时互相干扰，也让"印象总数"虚高。
   *
   * 规则：无 平台账号的条目，只要有同名（且该名字对应的条目有 平台账号），
   * 就把它的印象并入该 平台账号条目，然后删除 _n_ 文件。
   */
  #mergeNameDuplicates(chatKey, map) {
    const nameToKey = new Map();
    for (const [key, m] of map.entries()) {
      const uid = String(m.userId || '').trim();
      const nm = String(m.name || '').trim();
      if (uid && nm) nameToKey.set(nm, key);
    }
    const toDelete = [];
    for (const [key, m] of map.entries()) {
      const uid = String(m.userId || '').trim();
      if (uid) continue;                       // 已有 平台账号，不是兜底条目
      const nm = String(m.name || '').trim();
      const targetKey = nameToKey.get(nm);
      if (!targetKey || targetKey === key) continue;
      const target = map.get(targetKey);
      if (!target) continue;

      const seen = new Set(target.impressions.map((e) => e.content));
      let added = 0;
      for (const e of m.impressions) {
        if (seen.has(e.content)) continue;
        seen.add(e.content);
        target.impressions.push({ ...e });
        added += 1;
      }
      if (added) {
        target.impressions.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        target.updatedAt = Math.max(Number(target.updatedAt) || 0, Number(m.updatedAt) || 0);
        this.#saveMember(chatKey, {
          ...target,
          memberKey: target.memberKey ?? targetKey,
        });
      }
      // 删除已被并入的兜底条目
      this.#deleteMember(chatKey, '', nm);
      toDelete.push(key);
      this.logger.log?.(`[memory] 合并重复记忆：${nm}（无 平台账号）→ ${String(target.userId || '').trim()}，并入 ${added} 条`);
    }
    for (const k of toDelete) map.delete(k);
  }

  #saveProfileFromImpressions(chatKey, memberKey, impressions, { source = 'owner', append = false } = {}) {
    if (!this.repository?.getProfile || !this.repository?.putProfile) return null;
    const key = String(memberKey ?? '').trim();
    if (!key) return null;
    const profile = this.repository.getProfile(chatKey, key);
    if (!profile) return null;
    const existing = append ? (profile.stable ?? []) : [];
    const stable = normalizeProfileList([
      ...existing,
      ...(Array.isArray(impressions) ? impressions : []).map(item => ({
        content: item?.content ?? item,
        createdAt: item?.createdAt,
        source,
        pinned: source === 'owner' ? true : undefined,
        ...profileScopeFields(item),
      })),
    ], { now: this.now(), kind: 'stable', source, max: PROFILE_STABLE_LIMIT });
    return this.repository.putProfile({
      chatKey, memberKey: key, stable,
      recent: profile.recent ?? [], candidates: profile.candidates ?? [], source,
    });
  }

  #appendRaw(chatKey, userId, name, content, createdAt = null, provenance = null) {
    const now = this.now();
    const map = this.#ensureChat(chatKey);
    const uid = String(userId ?? '').trim();
    const logicalKey = memberKeyFor(uid, name);
    let memberKey = logicalKey;
    let member = null;
    const cached = this.#findCachedMember(map, uid, name);
    if (cached) {
      memberKey = cached.key;
      member = cached.member;
    } else {
      const loaded = this.#loadMember(chatKey, userId, name);
      memberKey = String(loaded?.memberKey || logicalKey);
      member = map.get(memberKey) || loaded;
    }
    const entry = {
      content: String(content ?? '').slice(0, MEMORY_CONTENT_LIMIT),
      createdAt: Number(createdAt) || now,
      ...provenanceFields(normalizeProvenance(provenance)),
    };
    if (!member.impressions.some((e) => e.content === entry.content)) {
      // 先落盘再改内存缓存：存储失败时不能留下“缓存里有、磁盘没有”的印象。
      const next = {
        ...member,
        impressions: [...member.impressions, entry],
        userId: String(userId ?? member.userId ?? ''),
        name: String(name || member.name || ''),
        updatedAt: now,
        memberKey,
      };
      this.#saveMember(chatKey, next);
      map.set(memberKey, next);
      return entry;
    }
    return entry;
  }

  /** 记一条对群友的印象。extra: { userId, target, provenance } */
  append(chatKey, category, content, extra = {}) {
    if (category !== 'memberImpression') return null;
    const userId = String(extra.userId ?? '').trim();
    const target = String(extra.target ?? '').trim().slice(0, 60);
    if (!userId && !target) return null;
    const entry = this.#appendRaw(chatKey, userId, target || userId, content, this.now(), extra.provenance);
    if (entry) {
      const map = this.#ensureChat(chatKey);
      const cached = this.#findCachedMember(map, userId, target || userId);
      const profileKey = cached?.key ?? memberKeyFor(userId, target || userId);
      this.#saveProfileFromImpressions(chatKey, profileKey, [entry], { source: 'append', append: true });
    }
    // 来源域是内部字段，不回传给模型/调用方。
    return entry ? { content: entry.content, createdAt: entry.createdAt } : null;
  }

  /** 所有成员的印象（扁平列表，兼容旧消费方）。readSet 先过滤再排序。 */
  query(chatKey, category = '', { readSet = null } = {}) {
    if (category && category !== 'memberImpression') return { [category]: [] };
    const map = this.#ensureChat(chatKey);
    const memberImpression = [];
    const scope = readSetFor(chatKey, readSet);
    for (const m of map.values()) {
      for (const e of m.impressions) {
        if (!entryVisible(e, scope)) continue;
        memberImpression.push({
          userId: String(m.userId || ''),
          target: String(m.name || m.userId || '某人'),
          content: e.content,
          createdAt: e.createdAt
        });
      }
    }
    memberImpression.sort((a, b) => b.createdAt - a.createdAt);
    return { memberImpression };
  }

  /** 成员级视图（记忆页签用）。readSet 先过滤，不把不可见条目再按最近 N 条截断。 */
  members(chatKey, { readSet = null } = {}) {
    const map = this.#ensureChat(chatKey);
    const list = [];
    const scope = readSetFor(chatKey, readSet);
    for (const m of map.values()) {
      const impressions = scope ? m.impressions.filter(e => entryVisible(e, scope)) : m.impressions;
      if (!impressions.length) continue;
      list.push({
        memberKey: m.memberKey ?? (String(m.userId || '').trim() || undefined),
        userId: String(m.userId || ''),
        name: String(m.name || m.userId || '某人'),
        impressions: impressions.map((e) => ({ ...e })),
        updatedAt: m.updatedAt,
        lastConsolidatedAt: m.lastConsolidatedAt
      });
    }
    list.sort((a, b) => b.updatedAt - a.updatedAt);
    return list;
  }

  /** 单个成员的印象（含空成员）。 */
  getMember(chatKey, userId) {
    const map = this.#ensureChat(chatKey);
    const cached = this.#findCachedMember(map, userId, '');
    const m = cached?.member || this.#loadMember(chatKey, String(userId));
    return {
      userId: String(m.userId || userId || ''),
      name: String(m.name || ''),
      impressions: (m.impressions || []).map((e) => ({ ...e })),
      updatedAt: Number(m.updatedAt) || 0
    };
  }

  #replaceMemberImpressions(chatKey, { userId, name, contents, source }) {
    const uid = String(userId ?? '').trim();
    const map = this.#ensureChat(chatKey);
    const cached = this.#findCachedMember(map, uid, name);
    const old = cached?.member || this.#loadMember(chatKey, uid, name);
    const finalName = String(name ?? '').trim().slice(0, 60) || String(old.name || '').trim() || uid;
    const list = Array.isArray(contents) ? contents : [contents];
    const now = this.now();
    const prior = provenanceByContent(old.impressions);
    const impressions = list
      .map((s) => String(s ?? '').trim())
      .filter(Boolean)
      .slice(0, MEMORY_IMPRESSION_LIMIT)
      .map((content) => {
        const clipped = content.slice(0, MEMORY_CONTENT_LIMIT);
        return { content: clipped, createdAt: now, ...carryProvenance(prior, clipped) };
      });
    const memberKey = String(old.memberKey || cached?.key || memberKeyFor(uid, finalName));
    const member = {
      userId: uid,
      name: finalName,
      impressions,
      updatedAt: now,
      lastConsolidatedAt: old.lastConsolidatedAt || 0,
      memberKey,
    };
    this.#saveMember(chatKey, member);
    map.set(memberKey, member);
    if (!member.impressions.length) this.repository.deleteProfile?.(chatKey, memberKey);
    else this.#saveProfileFromImpressions(chatKey, memberKey, member.impressions, { source });
    return member;
  }

  /** 编辑群友印象（管理端）：平台账号由调用方提供，自动回填名字，保存备注到配置。 */
  editMemberImpression(chatKey, { userId, name = '', note = '', impressions = [] }) {
    const uid = String(userId ?? '').trim();
    if (!isQqMemberId(uid)) throw new Error('userId 必须是数字 平台账号');
    const member = this.#replaceMemberImpressions(chatKey, { userId: uid, name, contents: impressions, source: 'owner' });
    // 备注属于外部配置存储：由注入的 memberNotes 适配器读写，记忆服务不读取全局配置。
    if (note !== undefined && note !== null) {
      if (!this.memberNotes) {
        throw Object.assign(Error('印象已保存，备注未确认保存，请重新读取后核对'), {status:503,code:'MEMORY_NOTE_PARTIAL'});
      }
      const notes = { ...(this.memberNotes.read() || {}) };
      const n = String(note ?? '').trim();
      if (n) notes[uid] = n;
      else delete notes[uid];
      try { this.memberNotes.write(notes); }
      catch { throw Object.assign(Error('印象已保存，备注未确认保存，请重新读取后核对'), {status:503,code:'MEMORY_NOTE_PARTIAL'}); }
    }
    return {
      userId: member.userId,
      name: member.name,
      impressions: member.impressions.map((e) => ({ ...e })),
      updatedAt: member.updatedAt,
      note: String(note ?? '').trim()
    };
  }

  /** 手动替换某成员的全部印象（管理端编辑用）。返回更新后的成员。 */
  replaceMember(chatKey, userId, name, contents) {
    const uid = String(userId ?? '').trim();
    if (!isQqMemberId(uid)) throw new Error('userId 必须是数字 平台账号');
    const member = this.#replaceMemberImpressions(chatKey, { userId: uid, name, contents, source: 'consolidate' });
    return {
      userId: member.userId,
      name: member.name,
      impressions: member.impressions.map((e) => ({ ...e })),
      updatedAt: member.updatedAt
    };
  }

  /** 删除某成员的印象。 */
  removeMember(chatKey, userId) {
    const uid = String(userId ?? '').trim();
    if (!isQqMemberId(uid)) return false;
    const map = this.#ensureChat(chatKey);
    const cached = this.#findCachedMember(map, uid, '');
    const m = cached?.member || this.#loadMember(chatKey, uid);
    this.#deleteMember(chatKey, uid, m.name);
    map.delete(cached?.key ?? m.memberKey ?? uid);
    return true;
  }

  /**
   * 删除一个会话的**全部**记忆（记忆页「删除本会话记忆」按钮）。
   * 成员文件、_meta.json、旧版单文件与备份一并清掉；目录本身保留
   * （可能是挂载点/被占用，删不掉也无妨——里面已空）。
   * SQLite 后端删除成员行并结束 impression 投影（历史保留，物理清理属 S5）。
   * @returns {boolean} 是否删掉了东西
   */
  removeChat(chatKey) {
    assertRequestWrite(chatKey);
    const result = this.repository.deleteChat(chatKey);
    this.cache.delete(chatKey);
    return Number(result?.deletedMembers ?? 0) > 0;
  }

  /** 删档：物理删除本会话的全部印象历史（不同于 removeChat 的“结束投影”）。 */
  purgeChat(chatKey) {
    assertRequestWrite(chatKey);
    const result = this.repository.purgeChat(chatKey);
    this.cache.delete(chatKey);
    return result;
  }


  remove(chatKey, category, { userId = '', target = '', content = '', readSet = null } = {}) {
    if (category !== 'memberImpression') return false;
    const map = this.#ensureChat(chatKey);
    const scope = readSetFor(chatKey, readSet);
    let removed = false;
    const removable = entry => (content ? entry.content === content : true) && entryVisible(entry, scope);
    for (const [key, m] of [...map.entries()]) {
      const hit = userId
        ? String(m.userId) === String(userId)
        : (target ? String(m.name || m.userId) === String(target).trim() : false);
      if (!hit) continue;
      const before = m.impressions.length;
      m.impressions = m.impressions.filter(entry => !removable(entry));
      if (m.impressions.length === before) continue;
      removed = true;
      if (!m.impressions.length) {
        map.delete(key);
        this.#deleteMember(chatKey, m.userId, m.name);
      } else {
        m.updatedAt = this.now();
        this.#saveMember(chatKey, m);
        // 成员印象被删减后旧派生 profile 可能仍含被删正文；清掉投影让读路径按剩余扁平印象重建。
        this.repository.deleteProfile?.(chatKey, m.memberKey ?? key);
      }
    }
    return removed;
  }

  clear(chatKey) {
    const map = this.#ensureChat(chatKey);
    for (const m of map.values()) {
      this.#deleteMember(chatKey, m.userId, m.name);
    }
    map.clear();
    this.#saveMeta(chatKey, this.now());
  }

  /**
   * S8：本群内按 Person 聚合有效印象。同一 Person 的多个账号在本群内合并，不跨群。
   *
   * 身份来源按优先级：
   * 1. `memory_impression_refs` 的 `active` 引用（写入时身份）；
   * 2. 可选 `identityLookup(account)` 的**当前** confirmed 链接——只用于没有 ref、
   *    也没有 `pending_review` ref 的旧印象，读时派生，不写库、不伪造历史；
   * 3. 其余回退账号视图。
   *
   * `pending_review` 的旧引用（拆分/改绑）不派生，避免用当前身份掩盖待复核状态。
   * 没有任何 ref 且没有任何一条能派生时返回 null，调用方回退账号视图。
   */
  personGroups(chatKey, { identityLookup = null, readSet = null } = {}) {
    if (!this.repository?.impressionRefs || !this.repository?.impressionContents) return null;
    let refs, contents;
    try {
      refs = this.repository.impressionRefs({ chatKey, limit: 1000 }) ?? [];
      contents = this.repository.impressionContents({ chatKey, readSet: readSetFor(chatKey, readSet) }) ?? [];
    } catch { return null; }
    const scope = readSetFor(chatKey, readSet);
    if (scope) contents = contents.filter(item => entryVisible(item, scope));
    if (!contents.length) return null;
    const lookup = typeof identityLookup === 'function' ? identityLookup : null;
    if (!refs.length && !lookup) return null;
    const refsById = new Map();
    for (const ref of refs) {
      if (!refsById.has(ref.impressionId)) refsById.set(ref.impressionId, []);
      refsById.get(ref.impressionId).push(ref);
    }
    const personCache = new Map();
    const resolvePerson = account => {
      if (!lookup || !account) return null;
      const key = String(account);
      if (personCache.has(key)) return personCache.get(key);
      let personId = null;
      try {
        const resolved = lookup(key);
        personId = typeof resolved === 'string' ? resolved : resolved?.personId;
        personId = personId ? String(personId) : null;
      } catch { personId = null; }
      personCache.set(key, personId);
      return personId;
    };
    const nameByUser = new Map((this.members(chatKey) || []).map(member => [String(member.userId), member.name]));
    const groups = new Map();
    let activeAny = false;
    let derivedAny = false;
    for (const item of contents) {
      const refList = refsById.get(item.impressionId) ?? [];
      const ref = refList.find(entry => entry.state === 'active') ?? null;
      const pendingRef = refList.find(entry => entry.state === 'pending_review') ?? null;
      const account = String(ref?.platformUid || item.userId || item.memberKey || '');
      let personId = ref?.personId ? String(ref.personId) : null;
      if (personId) activeAny = true;
      let derived = false;
      let source = null;
      if (!personId && !pendingRef) {
        const current = resolvePerson(account);
        if (current) { personId = current; derived = true; source = 'current-link'; derivedAny = true; }
      }
      // 有 active Person 引用时按 Person 聚合；没有引用（旧行/pending）退回账号分组，
      // 不能因为群里有其他人的引用就把这些印象从投影里丢掉。
      const key = personId ? `person:${personId}` : `account:${account}`;
      if (!groups.has(key)) groups.set(key, {
        personId, accounts: new Set(), names: new Set(), impressions: [],
        legacy: !ref && !pendingRef && !derived && !item.userId,
      });
      const group = groups.get(key);
      if (account) group.accounts.add(account);
      const name = this.preferredName(account) || nameByUser.get(account) || '';
      if (name) group.names.add(name);
      group.impressions.push({ ...item, personId, derived, source, pendingReview: Boolean(pendingRef && !personId) });
    }
    if (!activeAny && !derivedAny) return null;
    return [...groups.values()]
      .map(group => {
        const seen = new Set();
        const impressions = group.impressions
          .sort((a, b) => a.createdAt - b.createdAt)
          .filter(item => {
            if (seen.has(item.content)) return false;
            seen.add(item.content);
            return true;
          });
        const derived = impressions.length > 0 && impressions.every(item => item.derived);
        return {
          personId: group.personId,
          accounts: [...group.accounts].sort(),
          name: [...group.names][0] || '',
          legacy: group.legacy,
          derived,
          source: derived ? 'current-link' : null,
          impressions,
        };
      })
      .filter(group => group.impressions.length)
      .sort((a, b) => (b.impressions.at(-1)?.createdAt || 0) - (a.impressions.at(-1)?.createdAt || 0));
  }

  /**
   * P4.5/v3：本会话是否存在带来源域的印象（后台更新器据此停止整批重写）。
   * SQLite 仓储有原生查询时优先使用；无原生查询的自定义/JSON 后端回退扫描有效成员条目。
   * 查询异常直接向上抛出，调用方必须保守按“受管作用域”处理而不是当作无作用域。
   */
  hasScopedImpressions(chatKey) {
    if (typeof this.repository.hasScopedImpressions !== 'function') {
      throw Error('memory-scoped-query-unavailable');
    }
    return this.repository.hasScopedImpressions(chatKey) === true;
  }

  /** v3：读取一个成员的 profile；没有行返回 null（调用方用 derived fallback）。严格模式下查询失败向上抛出。 */
  profileFor(chatKey, memberKey, { strict = false } = {}) {
    if (!this.repository?.getProfile) return null;
    try { return this.repository.getProfile(chatKey, memberKey); } catch (error) { if (strict) throw error; return null; }
  }

  /** v3：列出会话内全部 profile（静默更新用）。严格模式下查询失败向上抛出。 */
  listProfiles(chatKey, { strict = false } = {}) {
    if (!this.repository?.listProfiles) return [];
    try { return this.repository.listProfiles(chatKey) ?? []; } catch (error) { if (strict) throw error; return []; }
  }

  /**
   * v3：后台印象更新（profile 读写 + 更新状态）的能力查询。与 identityRefsState 一样
   * 用结构化状态区分“后端不支持 / 能力不可用 / 查询失败”，不触碰业务数据。
   * 旧 JSON 后端没有 profile/update_state 持久化，保持后台更新跳过行为。
   */
  memoryUpdateCapability() {
    let putProfile;
    try { putProfile = this.repository.putProfile; }
    catch (error) {
      return {
        status: 'error',
        reasonCode: 'memory-profile-capability-query-failed',
        error: String(error?.message ?? error),
      };
    }
    if (typeof putProfile !== 'function') {
      return {
        status: 'unavailable',
        reasonCode: 'memory-profile-write-unavailable',
        backend: this.repository.backend ?? 'custom',
      };
    }
    return { status: 'available', reasonCode: null, backend: this.repository.backend ?? 'custom' };
  }

  /** v3：写 profile（stable/recent/candidates）。只写读模型，不改 memory_impressions 历史。 */
  saveProfile(chatKey, memberKey, { stable = [], recent = [], candidates = [], source = 'derived' } = {}) {
    assertRequestWrite(chatKey);
    if (!this.repository?.putProfile) return null;
    return this.repository.putProfile({ chatKey, memberKey, stable, recent, candidates, source });
  }

  /**
   * 按来源域合并 profile：只替换该域的行，保留其他域的行。
   * 每个域仍受 stable/recent/candidate 条数上限约束；非 all 读取按条目来源过滤。
   */
  saveProfileForScope(chatKey, memberKey, {
    stable = [], recent = [], candidates = [], source = 'refresh', scopeId = null, now = null,
  } = {}) {
    assertRequestWrite(chatKey);
    if (!this.repository?.putProfile) return null;
    const at = now ?? this.now();
    // 写入前严格校验 scopeId；非法值不得被静默降级成 crossScope 或错误 lane。
    const laneKey = profileScopeLane(scopeId);
    let profile = null;
    try { profile = this.repository.getProfile?.(chatKey, String(memberKey)) ?? null; } catch { profile = null; }
    const merge = (existing, next, kind, max) => {
      const groups = new Map();
      for (const entry of Array.isArray(existing) ? existing : []) {
        const key = profileScopeKey(entry);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(entry);
      }
      groups.set(laneKey, Array.isArray(next) ? next.map(entry => withProfileScopeLane(entry, scopeId)) : []);
      const out = [];
      for (const list of groups.values()) {
        out.push(...normalizeProfileList(list, { now: at, kind, source, max }));
      }
      return out;
    };
    return this.repository.putProfile({
      chatKey,
      memberKey,
      source,
      stable: merge(profile?.stable, stable, 'stable', PROFILE_STABLE_LIMIT),
      recent: merge(profile?.recent, recent, 'recent', PROFILE_RECENT_LIMIT),
      candidates: merge(profile?.candidates, candidates, 'candidate', PROFILE_CANDIDATE_LIMIT),
    });
  }

  /** v3：静默调度状态。 */
  updateState(chatKey) {
    return this.repository?.getUpdateState ? this.repository.getUpdateState(chatKey) : null;
  }

  saveUpdateState(chatKey, patch = {}) {
    assertRequestWrite(chatKey);
    return this.repository?.putUpdateState ? this.repository.putUpdateState(chatKey, patch) : null;
  }

  listUpdateStates() {
    return this.repository?.listUpdateStates ? this.repository.listUpdateStates() : [];
  }

  /**
   * v3：把 profile 的 stable+recent 同步成扁平投影。profile 仍是 prompt 权威；
   * 这一步只让 userImpressions（跨会话/资料页）看到同一份内容，不反向覆盖 profile。
   */
  writeMemberImpressions(chatKey, userId, name, entries) {
    const uid = String(userId ?? '').trim();
    if (!isQqMemberId(uid)) return null;
    const map = this.#ensureChat(chatKey);
    const old = map.get(uid) || this.#loadMember(chatKey, uid, name);
    const now = this.now();
    const prior = provenanceByContent(old.impressions);
    const impressions = (Array.isArray(entries) ? entries : [])
      .map(item => {
        const content = String(item?.content ?? item ?? '').slice(0, MEMORY_CONTENT_LIMIT);
        return {
          content,
          createdAt: Number(item?.createdAt) || now,
          ...carryProvenance(prior, content),
        };
      })
      .filter(item => item.content)
      .slice(0, 20);
    const member = {
      userId: uid,
      name: String(name || old.name || uid),
      impressions,
      updatedAt: now,
      lastConsolidatedAt: Number(old.lastConsolidatedAt) || 0,
      memberKey: uid,
    };
    this.#saveMember(chatKey, member);
    map.set(uid, member);
    return member;
  }

  /**
   * 按来源域同步扁平投影：只替换该域的行，保留其他域的历史。
   * 用于后台按域更新，避免整批重写把 tagged 条目压成无标签。
   */
  writeMemberImpressionsForScope(chatKey, userId, name, entries, { scopeId = null, now = null } = {}) {
    const uid = String(userId ?? '').trim();
    if (!isQqMemberId(uid)) return null;
    const at = now ?? this.now();
    const laneKey = profileScopeLane(scopeId);
    const laneFields = profileScopeLaneFields(scopeId);
    const map = this.#ensureChat(chatKey);
    const old = map.get(uid) || this.#loadMember(chatKey, uid, name);
    const keep = (old.impressions ?? []).filter(entry => profileScopeKey(entry) !== laneKey);
    const seen = new Set();
    const next = [];
    for (const item of Array.isArray(entries) ? entries : []) {
      const content = String(item?.content ?? item ?? '').slice(0, MEMORY_CONTENT_LIMIT);
      if (!content || seen.has(content)) continue;
      seen.add(content);
      next.push({
        content,
        createdAt: Number(item?.createdAt) || at,
        ...laneFields,
      });
    }
    const member = {
      userId: uid,
      name: String(name || old.name || uid),
      impressions: [...keep, ...next].slice(-MEMORY_IMPRESSION_LIMIT),
      updatedAt: at,
      lastConsolidatedAt: Number(old.lastConsolidatedAt) || 0,
      memberKey: uid,
    };
    this.#saveMember(chatKey, member);
    map.set(uid, member);
    return member;
  }

  /**
   * v3：prompt 的 stable / recent 投影。只有该会话已有 profile 时才返回；
   * 没有 profile 的旧会话返回 null，调用方回退旧的扁平投影（行为不变）。
   *
   * stable：同一 Person 的多个账号在本群内合并（identityLookup 存在时）；recent 按账号。
   * 每条 line 带 userId/memberKey/digest/personId/profileRevision，供 onSource 使用。
   */
  profileSections(chatKey, { userIds = null, byPerson = false, identityLookup = null, now = null, readSet = null } = {}) {
    if (!this.repository?.listProfiles) return null;
    const at = now ?? this.now();
    const scope = readSetFor(chatKey, readSet);
    let profiles;
    try { profiles = this.repository.listProfiles(chatKey) ?? []; } catch { return null; }
    if (!profiles.length) return null;
    const profileByMember = new Map(profiles.map(item => [String(item.memberKey), item]));
    const memberMap = new Map((this.members(chatKey) || []).map(member => [String(member.memberKey ?? member.userId ?? ''), member]));
    // profile 可能比扁平成员记录活得更久（Owner 清空扁平印象但保留 profile）：
    // 读模型仍要能看到；没有 QQ 的 memberKey 只按账号兜底。
    for (const profile of profiles) {
      const key = String(profile.memberKey);
      if (memberMap.has(key)) continue;
      memberMap.set(key, {
        memberKey: key,
        userId: /^\d+$/.test(key) ? key : '',
        name: '',
        impressions: [],
      });
    }
    const members = [...memberMap.values()].filter(member => member.memberKey || member.userId);
    const filter = userIds ? new Set([...userIds].map(String)) : null;
    const personMap = new Map();
    if (byPerson) {
      try {
        for (const group of this.personGroups(chatKey, { identityLookup }) ?? []) {
          if (!group.personId) continue;
          for (const account of group.accounts) personMap.set(String(account), { personId: group.personId, name: group.name });
        }
      } catch { /* Person 不可用时按账号投影 */ }
    }

    const stableGroups = new Map();
    const recentRows = [];
    for (const member of members) {
      const uid = String(member.userId || '');
      const memberKey = String(member.memberKey ?? uid);
      if (!memberKey) continue;
      const profile = profileByMember.get(memberKey) ?? null;
      const fallback = deriveProfileFromMember(member, { now: at });
      const rawStable = profile ? profile.stable : fallback.stable;
      const filteredStable = scope ? (rawStable ?? []).filter(entry => entryVisible(entry, scope)) : (rawStable ?? []);
      const stableEntries = normalizeProfileList(filteredStable, { now: at, kind: 'stable', source: profile?.source, max: PROFILE_STABLE_LIMIT });
      const rawRecent = profile ? (profile.recent ?? []) : [];
      const filteredRecent = scope ? rawRecent.filter(entry => entryVisible(entry, scope)) : rawRecent;
      const recentEntries = activeRecent(normalizeProfileList(filteredRecent, { now: at, kind: 'recent', source: profile?.source, max: PROFILE_RECENT_LIMIT }), { now: at });
      const revision = profile?.revision ?? 0;
      const label = this.preferredName(uid) || member.name || uid || '某人';
      const person = personMap.get(uid);
      const stableKey = person?.personId ? `person:${person.personId}` : `account:${uid || memberKey}`;
      if (stableEntries.length) {
        if (!stableGroups.has(stableKey)) stableGroups.set(stableKey, {
          personId: person?.personId ?? null, accounts: new Set(), name: person?.name || label, entries: [],
        });
        const group = stableGroups.get(stableKey);
        if (uid) group.accounts.add(uid);
        for (const entry of stableEntries) group.entries.push({ ...entry, userId: uid, memberKey, profileRevision: revision });
      }
      if (recentEntries.length && (!filter || filter.has(uid))) {
        for (const entry of recentEntries) recentRows.push({
          ...entry, userId: uid, memberKey, name: label, profileRevision: revision,
          personId: person?.personId ?? null,
        });
      }
    }

    const stable = [...stableGroups.values()]
      .filter(group => !filter || group.accounts.size === 0 || [...group.accounts].some(account => filter.has(account)))
      .map(group => {
        const seen = new Set();
        const lines = [];
        for (const entry of group.entries) {
          const key = String(entry.content).normalize('NFKC').toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          lines.push(this.#profileLine(entry, group.name, group.personId, false, at));
          if (lines.length >= PROFILE_STABLE_LIMIT) break;
        }
        return {
          personId: group.personId, accounts: [...group.accounts].sort(), name: group.name, lines,
        };
      })
      .filter(group => group.lines.length)
      .slice(0, 15);

    const recent = recentRows.slice(0, 15).map(entry => this.#profileLine(entry, this.preferredName(entry.userId) || entry.name || entry.userId, entry.personId, true, at));
    // 非 all 域：没有任何可见 profile 行时交给扁平印象回退；有则用更丰富的 stable/recent。
    if (scope && !stable.length && !recent.length) return null;
    const stableText = stable.flatMap(group => group.lines.map(line => line.text)).join('\n');
    const recentText = recent.map(line => line.text).join('\n');
    return { stable, recent, stableText, recentText };
  }

  #profileLine(entry, label, personId, recent, now) {
    const content = String(entry.content ?? '').slice(0, 120);
    return {
      text: recent
        ? `- ${label}：${content}（${ageLabel(entry, now)}）`
        : `- ${label}：${content}`,
      content,
      userId: String(entry.userId ?? ''),
      memberKey: entry.memberKey ?? null,
      digest: contentDigest(content),
      createdAt: Number(entry.createdAt) || 0,
      personId: personId ? String(personId) : null,
      derived: entry.source === 'derived' || !entry.source,
      pinned: entry.pinned === true,
      needsReview: entry.needsReview === true,
      profileRevision: Number(entry.profileRevision) || 0,
      kind: recent ? 'recent' : 'stable',
    };
  }

  /**
   * 生成提示词里的【对群友的印象】摘要。
   * opts.userIds 提供时只包含这些成员（相关成员注入，控制 token）。
   * opts.byPerson=true 时优先用 S8 引用/当前身份按 Person 聚合；不可用时自动回退账号视图。
   * opts.identityLookup(account) 只用于无 ref 的旧印象的读时派生，必须由调用方在
   * `person.enabled` 时提供；它返回唯一 confirmed Person，失败返回 null。
   */
  formatForPrompt(chatKey, { userIds = null, onSource = null, byPerson = false, identityLookup = null, readSet = null } = {}) {
    if (byPerson) {
      const groups = this.personGroups(chatKey, { identityLookup, readSet });
      if (groups) {
        const filter = userIds ? new Set([...userIds].map(String)) : null;
        const picked = filter
          ? groups.filter(group => group.legacy || group.accounts.some(account => filter.has(account)))
          : groups.slice(0, 15);
        if (!picked.length) return '';
        const lines = ['【对群友的印象】'];
        for (const group of picked) {
          const who = group.name || group.personId;
          for (const entry of group.impressions.slice(-3)) {
            const line = `- ${who}：${entry.content}`;
            lines.push(line);
            try {
              onSource?.(line, {
                chatKey, userId: entry.userId, memberKey: entry.memberKey, digest: entry.digest,
                createdAt: entry.createdAt, personId: group.personId,
                derived: entry.derived === true, source: entry.source ?? null,
              });
            } catch { /* optional observer */ }
          }
        }
        return lines.join('\n');
      }
    }
    const all = this.members(chatKey, { readSet });
    if (!all.length) return '';
    const filter = userIds ? new Set([...userIds].map(String)) : null;
    const picked = filter
      ? all.filter((m) => !m.userId || filter.has(String(m.userId)))  // 无 平台账号的旧数据始终带上
      : all.slice(0, 15);
    if (!picked.length) return '';
    const lines = ['【对群友的印象】'];
    for (const m of picked) {
      const memberKey = m.memberKey ?? (String(m.userId || '').trim() || null);
      if (!memberKey) continue;
      const who = this.preferredName(m.userId) || m.name || String(m.userId || '') || '某人';
      for (const e of m.impressions.slice(-3)) {
        const line = `- ${who}：${e.content}`;
        lines.push(line);
        // S6-B：把“实际进入 Prompt 的印象”连同可复现身份交给观察者，
        // 不复制正文（digest 与 memory_impressions 的投影口径一致）。
        const digest = contentDigest(String(e.content).trim().slice(0, MEMORY_CONTENT_LIMIT));
        try {
          onSource?.(line, {
            chatKey, userId: m.userId, memberKey, digest, createdAt: e.createdAt,
          });
        } catch { /* optional observer */ }
      }
    }
    return lines.join('\n');
  }

  /** 跨会话取某用户的印象；排除当前会话，最多 limit 条。用于用户授权的记忆互通。 */
  userImpressions(userId, { excludeChatKey = '', limit = 6, readSet = null } = {}) {
    const id = String(userId ?? '').trim();
    if (!id) return [];
    return this.repository.userImpressions(id, { excludeChatKey, limit, readSet });
  }

  /**
   * S8：当前账号写入的印象身份引用。只返回本账号；跨账号读取必须另行授权，
   * 这里不按 personId 自动展开。
   *
   * 读取失败/能力缺失不再伪装成空结果：调用方必须能区分“查询成功且无引用”
   * 与“无法证明”。需要结构化状态时用 identityRefsState。
   */
  identityRefsState(userId, { chatKey = null, state = null, limit = 200 } = {}) {
    const id = String(userId ?? '').trim();
    if (!id) {
      return { status: 'not-applicable', reasonCode: 'no-identity-subject', refs: [], complete: true };
    }
    if (typeof this.repository.impressionRefs !== 'function') {
      return { status: 'unavailable', reasonCode: 'identity-refs-unavailable', refs: [], complete: false };
    }
    const effectiveLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
    try {
      const rows = this.repository.impressionRefs({ platformUid: id, chatKey, state, limit: effectiveLimit });
      if (!Array.isArray(rows)) {
        return { status: 'error', reasonCode: 'identity-refs-invalid-result', refs: [], complete: false };
      }
      if (rows.some(row => row?.legacyUnresolved === true)) {
        return {
          status: 'ok', reasonCode: 'legacy-ref-identity-unresolved',
          refs: rows, complete: false,
        };
      }
      return { status: 'ok', reasonCode: null, refs: rows, complete: rows.length < effectiveLimit };
    } catch (error) {
      return {
        status: 'error', reasonCode: 'identity-refs-query-failed', refs: [], complete: false,
        error: error?.message ? String(error.message) : String(error),
      };
    }
  }

  identityRefs(userId, options = {}) {
    const result = this.identityRefsState(userId, options);
    if (result.status === 'ok') return result.refs;
    if (result.status === 'not-applicable') return [];
    const unavailable = result.status === 'unavailable';
    throw Object.assign(
      Error(unavailable ? '记忆身份引用能力不可用' : '记忆身份引用读取失败'),
      {
        code: unavailable ? 'MEMORY_IDENTITY_REFS_UNAVAILABLE' : 'MEMORY_IDENTITY_REFS_FAILED',
        reasonCode: result.reasonCode,
        ...(result.error ? { cause: result.error } : {}),
      }
    );
  }

  /**
   * S8：由调用方注入账号 → Person 解析能力（不反向依赖身份模块）。
   * 记忆领域负责 QQ 账号校验、resolver 包装与引用字段标准化；仓储无该能力时返回 false。
   * resolveAccount 可为回调，或带 resolveAccount 方法的对象（如 PersonService）。
   * @param {{resolveAccount?: Function|object, isQqIdString?: Function}|null} [options]
   */
  bindIdentityResolver(options = null) {
    if (!this.repository || typeof this.repository.setIdentityResolver !== 'function') return false;
    const resolveAccount = options?.resolveAccount ?? null;
    const resolve = typeof resolveAccount === 'function'
      ? resolveAccount
      : typeof resolveAccount?.resolveAccount === 'function'
        ? resolveAccount.resolveAccount.bind(resolveAccount)
        : null;
    if (!resolve) {
      this.repository.setIdentityResolver(null);
      return false;
    }
    const acceptQqId = typeof options?.isQqIdString === 'function' ? options.isQqIdString : isQqIdString;
    this.repository.setIdentityResolver(({ userId }) => {
      const id = String(userId ?? '').trim();
      if (!acceptQqId(id)) return null;
      try {
        const resolved = resolve({ platform: 'example', namespace: 'platform', id });
        if (!resolved?.personId) return null;
        return {
          personId: resolved.personId,
          platform: 'example',
          platformUid: id,
          linkRevision: resolved.link?.id ?? null,
        };
      } catch { return null; }
    });
    return true;
  }

  /**
   * S8：账号拆分/改绑/撤销后把旧 link_revision 下的印象引用标为 pending_review。
   * 领域入口负责字段标准化；无身份引用 sidecar 的后端返回 0（与既有跳过行为一致）。
   */
  markAccountSplitPendingReview({ platform = 'example', platformUid = '', linkRevision = null } = {}) {
    if (!this.repository || typeof this.repository.markImpressionRefsPendingReview !== 'function') return 0;
    const uid = String(platformUid ?? '');
    if (!uid || linkRevision === null || linkRevision === undefined) return 0;
    return Number(this.repository.markImpressionRefsPendingReview({
      platform: String(platform ?? 'example'),
      platformUid: uid,
      linkRevision,
    })) || 0;
  }

  readSharedImpressionSource(chatKey, userId, memberKey = '') {
    // Resolve the exact source, independently of the current cross-chat ranking and limit.
    return this.#loadMember(chatKey, userId, '', memberKey).impressions ?? [];
  }

  // ── 自动整理（consolidation）──

  consolidationState(chatKey) {
    const map = this.#ensureChat(chatKey);
    let total = 0;
    let lastConsolidatedAt = 0;
    const members = [];
    for (const m of map.values()) {
      total += m.impressions.length;
      lastConsolidatedAt = Math.max(lastConsolidatedAt, m.lastConsolidatedAt || 0);
      members.push({
        userId: String(m.userId || ''),
        name: String(m.name || m.userId || ''),
        count: m.impressions.length,
        lastConsolidatedAt: m.lastConsolidatedAt || 0
      });
    }
    return {
      lastConsolidatedAt: this.#loadMeta(chatKey).lastConsolidatedAt || lastConsolidatedAt,
      counts: { memberImpression: total },
      members
    };
  }

  /**
   * 记录一次整理完成的时间。
   * 同时写会话级 _meta.json（供冷却判断）与各成员文件的 lastConsolidatedAt。
   * userIds 为空时只更新会话级时间。
   */
  markConsolidated(chatKey, at = null, userIds = []) {
    assertRequestWrite(chatKey);
    const effectiveAt = Number(at) || this.now();
    try {
      this.#saveMeta(chatKey, effectiveAt);
    } catch (error) {
      this.logger.warn?.('[memory] 写整理时间失败:', error?.message ?? error);
    }
    const map = this.#ensureChat(chatKey);
    for (const uid of userIds || []) {
      const key = String(uid ?? '').trim();
      if (!key) continue;
      const cached = this.#findCachedMember(map, key, '');
      const m = cached?.member || map.get(key) || map.get(memberKeyFor(key, ''));
      if (!m) continue;
      m.lastConsolidatedAt = effectiveAt;
      try { this.#saveMember(chatKey, m); } catch { /* ignore */ }
    }
  }

  /**
   * 用整理结果整体替换本会话的印象（按成员写回各自文件）。
   * next.memberImpression: [{ userId?, target?, content }]
   */
  replaceConsolidated(chatKey, next) {
    const cut = (s, n) => String(s ?? '').trim().slice(0, n);
    const now = this.now();
    const groups = new Map(); // memberKey -> { userId, name, key, contents }
    for (const item of Array.isArray(next?.memberImpression) ? next.memberImpression.slice(0, 15) : []) {
      const content = cut(item?.content, MEMORY_CONTENT_LIMIT);
      if (!content) continue;
      const userId = cut(item?.userId, 40) || '';
      const name = cut(item?.target, 60) || userId;
      const key = memberKeyFor(userId, name);
      if (!groups.has(key)) groups.set(key, { userId, name, key, contents: [] });
      groups.get(key).contents.push(content);
    }
    const map = this.#ensureChat(chatKey);
    // 同一原文的整理结果沿用旧条目的来源域；改写后的新表述不能猜归属。
    const prior = provenanceByContent([...map.values()].flatMap(m => m.impressions));
    // 删除所有现有成员（整理结果会重建）
    for (const m of map.values()) {
      this.#deleteMember(chatKey, m.userId, m.name);
    }
    map.clear();
    for (const g of groups.values()) {
      for (const content of g.contents) {
        this.#appendRaw(chatKey, g.userId, g.name, content, now, prior.get(content) ?? null);
      }
      const member = this.#loadMember(chatKey, g.userId, g.name);
      member.lastConsolidatedAt = now;
      member.updatedAt = now;
      const memberKey = String(member.memberKey || g.key);
      this.#saveMember(chatKey, { ...member, memberKey });
      map.set(memberKey, { ...member, memberKey });
    }
    this.#saveMeta(chatKey, now);
    const totalAfter = [...map.values()].reduce((n, m) => n + m.impressions.length, 0);
    return { memberImpression: groups.size ? this.query(chatKey).memberImpression : [], count: totalAfter };
  }
}
