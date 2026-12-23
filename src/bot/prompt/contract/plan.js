// Prompt 装配计划：语义层只做标签，物理顺序按稳定性分桶。
// 本模块只声明"哪段属于哪个桶、谁拥有、多稳定"，以及排序/校验工具；
// 真正渲染仍由 prompt.js / context-builder.js 负责。
// 契约：docs/design/prompt-layers.md §3。

import { createHash } from 'node:crypto';

/**
 * 六个桶，顺序即注入顺序。
 * cache=true 的桶进入系统提示前缀；B5 永远进用户消息。
 */
export const PROMPT_BUCKETS = Object.freeze([
  Object.freeze({ id: 'B0', key: 'identity', question: '我是谁', owner: 'system/owner', cache: true }),
  Object.freeze({ id: 'B1', key: 'safety', question: '我不能做什么', owner: 'system/owner', cache: true }),
  Object.freeze({ id: 'B2', key: 'participation', question: '怎么参与和表达', owner: 'system/config/chat', cache: true }),
  Object.freeze({ id: 'B3', key: 'user', question: '这个用户', owner: 'user', cache: true }),
  Object.freeze({ id: 'B4', key: 'tools', question: '我有什么工具', owner: 'run', cache: true }),
  Object.freeze({ id: 'B5', key: 'run', question: '这一轮发生了什么', owner: 'run', cache: false })
].map(Object.freeze));

export const SYSTEM_BUCKETS = Object.freeze(['B0', 'B1', 'B2', 'B3', 'B4']);
export const RUN_BUCKETS = Object.freeze(['B4', 'B5']);
export const OWNERS = Object.freeze(['system', 'owner', 'config', 'chat', 'user', 'run']);
export const STABILITIES = Object.freeze(['T0', 'T1', 'T2', 'T3', 'T4', 'T5']);

const BUCKET_ORDER = new Map(PROMPT_BUCKETS.map((bucket, index) => [bucket.id, index]));

/**
 * 段注册表。id 表示目标形态；legacyIds 列出当前 prompt.js 里仍在使用的 id，
 * 供覆盖检查与迁移映射使用。prefix 用于成组的段（template.*、dynamic.*）。
 */
export const PROMPT_SEGMENTS = Object.freeze([
  // B0 我是谁
  Object.freeze({ id: 'identity.base', layer: 'L1', bucket: 'B0', owner: 'system', stability: 'T0', order: 10 }),
  Object.freeze({ id: 'identity.role', layer: 'L1', bucket: 'B0', owner: 'owner', stability: 'T1', order: 20 }),

  // B1 边界
  Object.freeze({ id: 'safety.core', layer: 'L2', bucket: 'B1', owner: 'system', stability: 'T0', order: 10 }),
  Object.freeze({ id: 'safety.owner', layer: 'L2', bucket: 'B1', owner: 'owner', stability: 'T1', order: 20 }),

  // B2 怎么参与和表达
  Object.freeze({ id: 'expression.protocol', layer: 'L3', bucket: 'B2', owner: 'system', stability: 'T0', order: 10, legacyIds: ['tools.expression'] }),
  Object.freeze({ id: 'tools.protocol', layer: 'L3', bucket: 'B2', owner: 'system', stability: 'T0', order: 20, legacyIds: ['tools.protocol', 'behavior.delivery'] }),
  Object.freeze({ id: 'participation.private', layer: 'L3', bucket: 'B2', owner: 'config', stability: 'T1', order: 30, legacyIds: ['behavior.private'] }),
  Object.freeze({ id: 'participation.group', layer: 'L3', bucket: 'B2', owner: 'chat', stability: 'T3', order: 40, legacyIds: ['behavior.anti-ai', 'behavior.conversation', 'behavior.speak-or-not', 'behavior.group-rhythm'] }),
  Object.freeze({ id: 'scene.media', layer: 'L3', bucket: 'B2', owner: 'config', stability: 'T1', order: 50, legacyIds: ['behavior.qq-media', 'behavior.qq-scene'] }),
  Object.freeze({ id: 'scene.search', layer: 'L3', bucket: 'B2', owner: 'config', stability: 'T1', order: 60, legacyIds: ['behavior.qq-search', 'behavior.qq-scene'] }),
  Object.freeze({ id: 'scene.forward', layer: 'L3', bucket: 'B2', owner: 'system', stability: 'T0', order: 70, legacyIds: ['behavior.quote-and-at', 'behavior.qq-forward', 'behavior.qq-scene'] }),
  Object.freeze({ id: 'scene.format', layer: 'L3', bucket: 'B2', owner: 'system', stability: 'T0', order: 80, legacyIds: ['behavior.stickers', 'behavior.qq-format', 'behavior.qq-scene'] }),
  Object.freeze({ id: 'scene.rules', layer: 'L3', bucket: 'B2', owner: 'owner', stability: 'T3', order: 85 }),
  Object.freeze({ id: 'scene.output', layer: 'L3', bucket: 'B2', owner: 'owner', stability: 'T3', order: 86 }),
  Object.freeze({ id: 'tools.owner-notes', layer: 'L3', bucket: 'B2', owner: 'owner', stability: 'T1', order: 90 }),
  Object.freeze({ id: 'memory.rules', layer: 'L3', bucket: 'B2', owner: 'config', stability: 'T1', order: 95, legacyIds: ['behavior.memory'] }),
  Object.freeze({ id: 'tools.admin-rules', layer: 'L3', bucket: 'B2', owner: 'owner', stability: 'T1', order: 100, legacyIds: ['tools.legacy-custom-rules'] }),

  // B3 这个用户
  Object.freeze({ id: 'personal.note', layer: 'L4', bucket: 'B3', owner: 'user', stability: 'T2', order: 9 }),
  Object.freeze({ id: 'personal.set', layer: 'L4', bucket: 'B3', owner: 'user', stability: 'T2', order: 10, prefix: 'personal.' }),
  Object.freeze({ id: 'personal.boundary', layer: 'L4', bucket: 'B3', owner: 'system', stability: 'T2', order: 11 }),
  Object.freeze({ id: 'personal.target', layer: 'L4', bucket: 'B3', owner: 'user', stability: 'T2', order: 12, prefix: 'personal.target-' }),
  Object.freeze({ id: 'l4.preference', layer: 'L4', bucket: 'B3', owner: 'user', stability: 'T2', order: 13, prefix: 'l4.' }),
  Object.freeze({ id: 'template.block', layer: 'L3', bucket: 'B3', owner: 'user', stability: 'T2', order: 20, prefix: 'template.' }),
  Object.freeze({ id: 'template.anti-ai', layer: 'L3', bucket: 'B3', owner: 'user', stability: 'T2', order: 21 }),
  Object.freeze({ id: 'template.conversation', layer: 'L3', bucket: 'B3', owner: 'user', stability: 'T2', order: 22 }),
  Object.freeze({ id: 'template.speak-or-not', layer: 'L3', bucket: 'B3', owner: 'user', stability: 'T2', order: 23 }),
  Object.freeze({ id: 'template.group-rhythm', layer: 'L3', bucket: 'B3', owner: 'user', stability: 'T2', order: 24 }),
  Object.freeze({ id: 'template.private', layer: 'L3', bucket: 'B3', owner: 'user', stability: 'T2', order: 25 }),
  Object.freeze({ id: 'template.quote', layer: 'L3', bucket: 'B3', owner: 'user', stability: 'T2', order: 26 }),
  Object.freeze({ id: 'template.memory', layer: 'L3', bucket: 'B3', owner: 'user', stability: 'T2', order: 27 }),
  Object.freeze({ id: 'template.sticker', layer: 'L3', bucket: 'B3', owner: 'user', stability: 'T2', order: 28 }),
  Object.freeze({ id: 'template.qq-text', layer: 'L3', bucket: 'B3', owner: 'user', stability: 'T2', order: 29 }),
  Object.freeze({ id: 'prefs.expression', layer: 'L4', bucket: 'B3', owner: 'user', stability: 'T2', order: 30, legacyIds: ['dynamic.user-overlay'] }),
  Object.freeze({ id: 'addressing', layer: 'L1', bucket: 'B3', owner: 'user', stability: 'T2', order: 40, legacyIds: ['dynamic.identity'] }),
  Object.freeze({ id: 'override.owner', layer: 'L4', bucket: 'B3', owner: 'owner', stability: 'T2', order: 50 }),

  // B4 工具（每轮可变，放在系统提示末尾）
  Object.freeze({ id: 'tools.skills', layer: 'L3', bucket: 'B4', owner: 'run', stability: 'T4', order: 10, legacyIds: ['tools.skills-and-runtime'] }),
  Object.freeze({ id: 'tools.index', layer: 'L3', bucket: 'B4', owner: 'run', stability: 'T5', order: 20, legacyIds: ['tools.optional-index'] }),

  // B5 每轮：逐 Provider 显式登记，不再用 dynamic. 前缀兜底。
  Object.freeze({ id: 'dynamic.role', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 10 }),
  Object.freeze({ id: 'dynamic.persona-role', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 20 }),
  Object.freeze({ id: 'dynamic.user-overlay', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 30 }),
  Object.freeze({ id: 'dynamic.stickers', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 40 }),
  Object.freeze({ id: 'dynamic.memory', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 50 }),
  Object.freeze({ id: 'dynamic.memory-recent', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 60 }),
  Object.freeze({ id: 'dynamic.cross-chat-memory', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 70 }),
  Object.freeze({ id: 'dynamic.read', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 80 }),
  Object.freeze({ id: 'dynamic.read-empty', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 90 }),
  Object.freeze({ id: 'dynamic.new-read', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 100 }),
  Object.freeze({ id: 'dynamic.identity', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 110 }),
  Object.freeze({ id: 'dynamic.quoted-history', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 120 }),
  Object.freeze({ id: 'dynamic.unread', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 130 }),
  Object.freeze({ id: 'dynamic.new-members', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 140 }),
  Object.freeze({ id: 'dynamic.active-topic', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 150 }),
  Object.freeze({ id: 'dynamic.personality', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 160 }),
  Object.freeze({ id: 'dynamic.growth', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 170 }),
  Object.freeze({ id: 'dynamic.corpus-hint', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 180 }),
  Object.freeze({ id: 'dynamic.context-hint', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 190 }),
  Object.freeze({ id: 'dynamic.source-priority', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 200 }),
  Object.freeze({ id: 'dynamic.coverage', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 210 }),
  Object.freeze({ id: 'dynamic.sources', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 220 }),
  Object.freeze({ id: 'dynamic.guide', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 230 }),
  Object.freeze({ id: 'dynamic.time', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 240 }),
  Object.freeze({ id: 'dynamic.proactive', layer: 'L5', bucket: 'B5', owner: 'run', stability: 'T4', order: 250 })
].map(Object.freeze));

// L 层契约（S1）：每个注册项必须有作用域、编辑策略、是否运行时事实、版本策略与来源。
// 这里只声明“谁能改、在什么范围、是不是运行时事实”，具体写入路径仍由各域实现。
export const PROMPT_SCOPES = Object.freeze(['global', 'scene', 'chat', 'self', 'authorized-group', 'run']);
export const PROMPT_EDIT_POLICIES = Object.freeze(['code', 'owner', 'user', 'runtime']);
export const PROMPT_VERSION_POLICIES = Object.freeze(['immutable', 'current-revision', 'runtime-only']);

const contract = (scope, editPolicy, runtimeFact, versionPolicy, source, canonicalOf = null) => Object.freeze({
  scope, editPolicy, runtimeFact, versionPolicy, source,
  ...(canonicalOf ? { canonicalOf } : {})
});

export const PROMPT_SEGMENT_CONTRACTS = Object.freeze({
  'identity.base': contract('global', 'code', true, 'immutable', 'runtime.identity'),
  'identity.role': contract('chat', 'owner', false, 'current-revision', 'persona.roleText'),
  'safety.core': contract('global', 'owner', false, 'current-revision', 'runtime.safety'),
  'safety.owner': contract('global', 'owner', false, 'current-revision', 'profiles.safety.additional'),
  'expression.protocol': contract('global', 'owner', false, 'current-revision', 'runtime.expression'),
  'tools.protocol': contract('global', 'owner', false, 'current-revision', 'profiles.protocol'),
  'participation.private': contract('scene', 'owner', false, 'current-revision', 'persona.participation'),
  'participation.group': contract('scene', 'owner', false, 'current-revision', 'persona.participation'),
  'scene.media': contract('scene', 'owner', false, 'current-revision', 'prompt.behavior'),
  'scene.search': contract('scene', 'owner', false, 'current-revision', 'prompt.behavior'),
  'scene.forward': contract('scene', 'owner', false, 'current-revision', 'prompt.behavior'),
  'scene.format': contract('scene', 'owner', false, 'current-revision', 'prompt.behavior'),
  'scene.rules': contract('scene', 'owner', false, 'current-revision', 'profiles.scenes.rules'),
  'scene.output': contract('scene', 'owner', false, 'current-revision', 'profiles.scenes.output'),
  'tools.owner-notes': contract('global', 'owner', false, 'current-revision', 'profiles.usageNotes'),
  'memory.rules': contract('global', 'owner', false, 'current-revision', 'prompt.behavior'),
  'tools.admin-rules': contract('global', 'owner', false, 'current-revision', 'config.customRules'),
  'personal.note': contract('self', 'user', false, 'current-revision', 'privacy.l4Note'),
  'personal.set': contract('self', 'user', false, 'current-revision', 'privacy.personal'),
  'personal.boundary': contract('self', 'code', false, 'immutable', 'prompt.personal-boundary'),
  'personal.target': contract('self', 'user', false, 'current-revision', 'prompt-profiles', 'personal.set'),
  'l4.preference': contract('self', 'user', false, 'current-revision', 'l4-preference'),
  'template.block': contract('self', 'user', false, 'current-revision', 'prompt.template'),
  'template.anti-ai': contract('self', 'user', false, 'current-revision', 'prompt.template', 'template.block'),
  'template.conversation': contract('self', 'user', false, 'current-revision', 'prompt.template', 'template.block'),
  'template.speak-or-not': contract('self', 'user', false, 'current-revision', 'prompt.template', 'template.block'),
  'template.group-rhythm': contract('self', 'user', false, 'current-revision', 'prompt.template', 'template.block'),
  'template.private': contract('self', 'user', false, 'current-revision', 'prompt.template', 'template.block'),
  'template.quote': contract('self', 'user', false, 'current-revision', 'prompt.template', 'template.block'),
  'template.memory': contract('self', 'user', false, 'current-revision', 'prompt.template', 'template.block'),
  'template.sticker': contract('self', 'user', false, 'current-revision', 'prompt.template', 'template.block'),
  'template.qq-text': contract('self', 'user', false, 'current-revision', 'prompt.template', 'template.block'),
  'prefs.expression': contract('self', 'user', false, 'current-revision', 'profiles.expression'),
  addressing: contract('run', 'runtime', true, 'runtime-only', 'identity.request'),
  'override.owner': contract('self', 'owner', false, 'current-revision', 'overrides.replace'),
  'tools.skills': contract('run', 'runtime', true, 'runtime-only', 'skills/runtime-extra'),
  'tools.index': contract('run', 'runtime', true, 'runtime-only', 'tool-registry.tier'),
  'dynamic.role': contract('run', 'runtime', true, 'runtime-only', 'roles.projection', 'identity.role'),
  'dynamic.persona-role': contract('run', 'runtime', true, 'runtime-only', 'persona.roleText', 'identity.role'),
  'dynamic.user-overlay': contract('run', 'runtime', true, 'runtime-only', 'profiles.userOverlay', 'prefs.expression'),
  'dynamic.stickers': contract('run', 'runtime', true, 'runtime-only', 'sticker.library'),
  'dynamic.memory': contract('run', 'runtime', true, 'runtime-only', 'memory.impressions'),
  'dynamic.memory-recent': contract('run', 'runtime', true, 'runtime-only', 'memory.impressions.recent'),
  'dynamic.cross-chat-memory': contract('run', 'runtime', true, 'runtime-only', 'profiles.crossChatMemory'),
  'dynamic.read': contract('run', 'runtime', true, 'runtime-only', 'store.history'),
  'dynamic.read-empty': contract('run', 'runtime', true, 'runtime-only', 'store.history'),
  'dynamic.new-read': contract('run', 'runtime', true, 'runtime-only', 'store.history'),
  'dynamic.identity': contract('run', 'runtime', true, 'runtime-only', 'identity.request', 'addressing'),
  'dynamic.quoted-history': contract('run', 'runtime', true, 'runtime-only', 'store.history'),
  'dynamic.unread': contract('run', 'runtime', true, 'runtime-only', 'store.unread'),
  'dynamic.new-members': contract('run', 'runtime', true, 'runtime-only', 'memory.newMemberImpressions'),
  'dynamic.active-topic': contract('run', 'runtime', true, 'runtime-only', 'chatActive.topic'),
  'dynamic.personality': contract('run', 'runtime', true, 'runtime-only', 'roles.personality'),
  'dynamic.growth': contract('run', 'runtime', true, 'runtime-only', 'growth.insights'),
  'dynamic.corpus-hint': contract('run', 'runtime', true, 'runtime-only', 'corpus.suggest'),
  'dynamic.context-hint': contract('run', 'runtime', true, 'runtime-only', 'chat.context-resolver'),
  'dynamic.source-priority': contract('run', 'runtime', true, 'runtime-only', 'prompt.source-priority'),
  'dynamic.coverage': contract('run', 'runtime', true, 'runtime-only', 'sources.coverage'),
  'dynamic.sources': contract('run', 'runtime', true, 'runtime-only', 'sources.preload'),
  'dynamic.guide': contract('run', 'runtime', true, 'runtime-only', 'prompt.guide'),
  'dynamic.time': contract('run', 'runtime', true, 'runtime-only', 'runtime.clock'),
  'dynamic.proactive': contract('run', 'runtime', true, 'runtime-only', 'orchestrator.proactive')
});

const BY_ID = new Map();
const BY_LEGACY = new Map();
for (const segment of PROMPT_SEGMENTS) {
  BY_ID.set(segment.id, segment);
  for (const legacy of segment.legacyIds ?? []) {
    if (!BY_LEGACY.has(legacy)) BY_LEGACY.set(legacy, segment);
  }
}

const PREFIXED = PROMPT_SEGMENTS
  .filter((segment) => segment.prefix)
  .sort((a, b) => b.prefix.length - a.prefix.length);

/** 解析段 id（含 legacy 与前缀组）；未知返回 null。 */
export function resolveSegment(id) {
  const key = String(id ?? '');
  if (!key) return null;
  if (BY_ID.has(key)) return BY_ID.get(key);
  if (BY_LEGACY.has(key)) return BY_LEGACY.get(key);
  return PREFIXED.find((segment) => key.startsWith(segment.prefix)) ?? null;
}

export function bucketOf(id) {
  return resolveSegment(id)?.bucket ?? null;
}

/** 返回段对应的 L 层契约；未知段或未登记契约返回 null。 */
export function contractOf(id) {
  const segment = resolveSegment(id);
  return segment ? PROMPT_SEGMENT_CONTRACTS[segment.id] ?? null : null;
}

export function bucketRank(id) {
  const bucket = bucketOf(id);
  return bucket === null ? Number.POSITIVE_INFINITY : BUCKET_ORDER.get(bucket);
}

/** 按 (桶, 桶内顺序) 排序；未知 id 保持原相对位置并排在最后。 */
export function sortSegmentIds(ids) {
  return [...ids].sort((left, right) => {
    const a = resolveSegment(left);
    const b = resolveSegment(right);
    if (!a && !b) return 0;
    if (!a) return 1;
    if (!b) return -1;
    const byBucket = BUCKET_ORDER.get(a.bucket) - BUCKET_ORDER.get(b.bucket);
    return byBucket !== 0 ? byBucket : a.order - b.order;
  });
}

/** 系统提示前缀的短哈希，用于缓存观测；不代替内容比较。 */
export function planHash(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/** 契约自检：每个注册项必须有一条完整契约，且不能有孤儿契约。 */
export function validateContracts(segments = PROMPT_SEGMENTS) {
  const problems = [];
  for (const segment of segments) {
    const value = PROMPT_SEGMENT_CONTRACTS[segment.id];
    if (!value) { problems.push(`${segment.id}: missing contract`); continue; }
    if (!PROMPT_SCOPES.includes(value.scope)) problems.push(`${segment.id}: unknown scope ${value.scope}`);
    if (!PROMPT_EDIT_POLICIES.includes(value.editPolicy)) problems.push(`${segment.id}: unknown editPolicy ${value.editPolicy}`);
    if (!PROMPT_VERSION_POLICIES.includes(value.versionPolicy)) problems.push(`${segment.id}: unknown versionPolicy ${value.versionPolicy}`);
    if (typeof value.runtimeFact !== 'boolean') problems.push(`${segment.id}: runtimeFact must be boolean`);
    if (typeof value.source !== 'string' || !value.source.trim()) problems.push(`${segment.id}: source required`);
    if (value.runtimeFact === true && !['runtime', 'code'].includes(value.editPolicy)) {
      problems.push(`${segment.id}: runtime fact must be runtime/code owned`);
    }
    if (value.runtimeFact !== true && value.editPolicy === 'runtime') {
      problems.push(`${segment.id}: non-runtime fact cannot be runtime-only`);
    }
    if (value.canonicalOf && !PROMPT_SEGMENTS.some((candidate) => candidate.id === value.canonicalOf)) {
      problems.push(`${segment.id}: unknown canonicalOf ${value.canonicalOf}`);
    }
  }
  for (const id of Object.keys(PROMPT_SEGMENT_CONTRACTS)) {
    if (!segments.some((segment) => segment.id === id)) problems.push(`${id}: contract without segment`);
  }
  return problems;
}

/** 注册表自检：返回问题列表，空数组表示通过。 */
export function validatePlan(segments = PROMPT_SEGMENTS) {
  const problems = [];
  const ids = new Set();
  const orders = new Map();
  for (const segment of segments) {
    if (ids.has(segment.id)) problems.push(`duplicate id: ${segment.id}`);
    ids.add(segment.id);
    if (!BUCKET_ORDER.has(segment.bucket)) problems.push(`${segment.id}: unknown bucket ${segment.bucket}`);
    if (!OWNERS.includes(segment.owner)) problems.push(`${segment.id}: unknown owner ${segment.owner}`);
    if (!STABILITIES.includes(segment.stability)) problems.push(`${segment.id}: unknown stability ${segment.stability}`);
    if (segment.owner === 'run' && !RUN_BUCKETS.includes(segment.bucket)) {
      problems.push(`${segment.id}: run-owned segment outside ${RUN_BUCKETS.join('/')}`);
    }
    if (segment.bucket === 'B5' && segment.cache === true) {
      problems.push(`${segment.id}: B5 must not be cached`);
    }
    const key = `${segment.bucket}:${segment.order}`;
    if (orders.has(key)) problems.push(`${segment.id}: duplicate order ${key} (${orders.get(key)})`);
    orders.set(key, segment.id);
  }
  if (segments === PROMPT_SEGMENTS) problems.push(...validateContracts(segments));
  return problems;
}

/** 覆盖检查：列出没有被注册表解释的 id。 */
export function uncoveredIds(ids) {
  return ids.filter((id) => resolveSegment(id) === null);
}

/** B4 必须是系统提示最后一块。 */
export function isLastSystemBucket(bucketId) {
  return SYSTEM_BUCKETS[SYSTEM_BUCKETS.length - 1] === bucketId;
}
