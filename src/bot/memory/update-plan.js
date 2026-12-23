// 印象更新的纯规划层：lane 过滤、归一化、校验组合、去重/过期/来源域映射与收敛判断。
// 不访问存储、配置、时钟或模型；模型调用与持久化由 updater.js 负责。
import {
  activeRecent, normalizeProfileList, validateStableOutput as defaultValidateStableOutput, normKey,
  profileScopeFields, profileScopeKey, profileScopeLane,
  PROFILE_CANDIDATE_LIMIT, PROFILE_RECENT_LIMIT, PROFILE_STABLE_LIMIT, PROFILE_RECENT_TTL_MS,
} from './profile.js';

const STALE_STABLE_MS = 90 * 24 * 60 * 60 * 1000;

const scopeFieldsForLane = laneScope => profileScopeFields({ scopeId: laneScope });

/**
 * recent 更新的模型输入上下文：当前 lane 的 stable/recent。
 * profile.stable 为空时按 member.impressions 回退，来源默认 derived。
 */
export function planRecentContext({
  profile, member, laneScope = null, laneKey = profileScopeLane(laneScope), settings = {}, now,
} = {}) {
  const lane = laneKey ?? profileScopeLane(laneScope);
  const profileStable = (profile?.stable ?? []).filter(entry => profileScopeKey(entry) === lane);
  const laneStable = profileStable.length
    ? profileStable
    : (member?.impressions ?? []).filter(entry => profileScopeKey(entry) === lane);
  const stable = normalizeProfileList(laneStable, {
    now, kind: 'stable', source: profile?.source ?? 'derived', max: PROFILE_STABLE_LIMIT,
  }).map(entry => ({ ...entry, ...scopeFieldsForLane(laneScope) }));
  const laneRecent = (profile?.recent ?? []).filter(entry => profileScopeKey(entry) === lane);
  const recent = activeRecent(normalizeProfileList(laneRecent, {
    now, kind: 'recent', source: 'refresh', max: PROFILE_RECENT_LIMIT,
  }), { now, ttlMs: settings.recentTtlMs ?? PROFILE_RECENT_TTL_MS });
  return { stable, recent };
}

/**
 * 把已校验的 recent 模型输出合入当前 lane：
 * 新条目在前、现有 lane 在后；缺失的 expiresAt 补 createdAt + recentTtlMs；
 * 只保留/写入当前 lane 的 candidate。
 */
export function planRecentUpdate({
  profile, member, laneScope = null, laneKey = profileScopeLane(laneScope),
  validated, settings = {}, now,
} = {}) {
  const lane = laneKey ?? profileScopeLane(laneScope);
  const { stable, recent } = planRecentContext({ profile, member, laneScope, laneKey: lane, settings, now });
  const valid = validated ?? { recent: [], candidates: [] };
  const validRecent = Array.isArray(valid.recent) ? valid.recent : [];
  const validCandidates = Array.isArray(valid.candidates) ? valid.candidates : [];
  const laneFields = scopeFieldsForLane(laneScope);
  const recentNext = normalizeProfileList([
    ...validRecent.map(entry => ({ ...entry, ...laneFields })),
    ...recent,
  ], {
    now, kind: 'recent', source: 'refresh', max: PROFILE_RECENT_LIMIT,
  }).map(entry => ({
    ...entry,
    expiresAt: entry.expiresAt ?? (Number(entry.createdAt) + (settings.recentTtlMs ?? PROFILE_RECENT_TTL_MS)),
  }));
  const laneCandidates = (profile?.candidates ?? []).filter(entry => profileScopeKey(entry) === lane);
  const candidates = normalizeProfileList([
    ...validCandidates.map(entry => ({ ...entry, ...laneFields })),
    ...laneCandidates,
  ], {
    now, kind: 'candidate', source: 'refresh', max: PROFILE_CANDIDATE_LIMIT,
  });
  const changed = JSON.stringify({ recent: validRecent, candidates: validCandidates });
  const noChange = !validRecent.length && !validCandidates.length;
  return {
    changed, noChange,
    stable, recent,
    next: { stable, recentNext, candidates },
    projectionEntries: [...stable, ...recentNext],
  };
}

/**
 * stable 整理的 lane 上下文：当前 lane 归一化后的 stable/candidates、90 天待复核标记、
 * 以及仍活跃的 recent（保留原始条目，仅按 TTL 过滤）。
 */
export function planStableContext({ profile, laneKey = 'legacy', settings = {}, now } = {}) {
  const stable = normalizeProfileList((profile?.stable ?? []).filter(entry => profileScopeKey(entry) === laneKey), {
    now, kind: 'stable', source: 'consolidate', max: PROFILE_STABLE_LIMIT,
  });
  const candidates = normalizeProfileList((profile?.candidates ?? []).filter(entry => profileScopeKey(entry) === laneKey), {
    now, kind: 'candidate', source: 'refresh', max: PROFILE_CANDIDATE_LIMIT,
  });
  const stale = stable.some(entry => !entry.pinned && now - Number(entry.lastConfirmedAt || entry.createdAt) > STALE_STABLE_MS);
  const laneRecent = (profile?.recent ?? []).filter(entry => profileScopeKey(entry) === laneKey);
  const recent = activeRecent(laneRecent, { now, ttlMs: settings.recentTtlMs ?? PROFILE_RECENT_TTL_MS });
  return { stable, candidates, stale, recent };
}

/** 列出 profile 需要整理的 lane（顺序与旧实现一致；带域时跳过 legacy 与非 scope lane）。 */
export function planStableLanes(profile, { scoped = false } = {}) {
  const lanes = new Set();
  for (const entry of [...(profile?.stable ?? []), ...(profile?.candidates ?? [])]) {
    const key = profileScopeKey(entry);
    if (scoped && key === 'legacy') continue;
    lanes.add(key);
  }
  if (!scoped) lanes.add('legacy');
  const out = [];
  for (const laneKey of lanes) {
    if (scoped && !laneKey.startsWith('scope:')) continue;
    const laneScope = laneKey.startsWith('scope:') ? laneKey.slice(6) : null;
    out.push({ laneKey, laneScope });
  }
  return out;
}

/**
 * 把 stable 整理模型输出收敛到当前 lane：
 * - 非法 JSON / 非法输出 / 空输出（已有 stable）均不写入；
 * - pinned 条目始终保留；
 * - 复用已有条目时保留 prior 的 createdAt/lastConfirmedAt/pinned；
 * - candidates 写入清空，recent 只保留活跃条目。
 */
export function planStableUpdate({
  profile, laneKey = 'legacy', laneScope = null, parsed, settings = {}, now,
  validateStableOutput = defaultValidateStableOutput,
} = {}) {
  const context = planStableContext({ profile, laneKey, settings, now });
  const { stable, candidates, recent: recentActive } = context;
  const skipped = reason => ({ ran: false, changed: false, reason, ...context, next: null, projectionEntries: [] });
  if (!parsed) return skipped('invalid-json');
  const known = new Set([...stable, ...candidates].map(entry => normKey(entry.content)));
  const next = validateStableOutput(parsed, { now, known, max: PROFILE_STABLE_LIMIT });
  if (!next) return skipped('invalid-output');
  // 空输出不当作“全部删除”：stable 整理只允许收敛，不允许一次清空。
  if (!next.length && stable.length) return skipped('empty-output');
  const byContent = new Map([...stable, ...candidates].map(entry => [normKey(entry.content), entry]));
  const pinned = stable.filter(entry => entry.pinned);
  const laneFields = scopeFieldsForLane(laneScope);
  const merged = normalizeProfileList([
    ...pinned,
    ...next.map(entry => {
      const prior = byContent.get(normKey(entry.content));
      return prior ? {
        ...prior, ...entry,
        createdAt: prior.createdAt, lastConfirmedAt: prior.lastConfirmedAt, pinned: prior.pinned,
      } : entry;
    }),
  ], { now, kind: 'stable', source: 'consolidate', max: PROFILE_STABLE_LIMIT })
    .map(entry => ({ ...entry, ...laneFields }));
  return {
    ran: true, changed: true, reason: null,
    ...context,
    next: { stable: merged, recent: recentActive, candidates: [], source: 'consolidate' },
    projectionEntries: [...merged, ...recentActive],
  };
}
