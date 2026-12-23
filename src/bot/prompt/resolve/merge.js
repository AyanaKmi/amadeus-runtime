// 唯一 Resolver：shared → user:<subject> → owner:<subject> → code default。
// 不再读取 config.promptLayers / GPD / Owner Experiment / prompt-library / preset / personal。
// 纯合并：门禁由 caller gate 先裁决，这里只消费 GateResult。
import {
  PROMPT_PROFILE_SCOPES, PROMPT_SCENE_IDS, normalizePromptGrowthSurfaceFields
} from '../contract/profiles.js';
import { profileContentHash } from './hash.js';

const TIER_LABEL = Object.freeze({ code: '代码默认', shared: '通用库', user: '用户库', owner: 'Owner 变种' });

function applyText(lower, field, tier, trace, key) {
  if (!field || field.mode === 'inherit') return lower;
  const body = String(field.text ?? '');
  if (field.mode === 'append') {
    if (!body.trim()) return lower;
    trace[key] = { tier, itemName: TIER_LABEL[tier] };
    return lower ? `${lower}\n\n${body}` : body;
  }
  trace[key] = { tier, itemName: TIER_LABEL[tier] };
  return body;
}

function applyValue(lower, field, tier, trace, key, fallback) {
  if (!field || field.mode === 'inherit') return lower ?? fallback;
  trace[key] = { tier, itemName: TIER_LABEL[tier] };
  return field.value ?? fallback;
}

function applyBlocks(lower, field, tier, trace) {
  if (!field || field.mode === 'inherit') return lower ?? {};
  const value = field.value && typeof field.value === 'object' ? field.value : {};
  trace.blocks = { tier, itemName: TIER_LABEL[tier] };
  if (field.mode === 'append') return { ...(lower ?? {}), ...value };
  return { ...value };
}

function applyScene(lower, scene) {
  const base = { ...(lower ?? {}) };
  if (!scene || typeof scene !== 'object') return base;
  if (scene.participation) base.participation = scene.participation;
  if (scene.rules !== undefined && String(scene.rules).trim()) base.rules = String(scene.rules);
  if (scene.behaviorBlocks && typeof scene.behaviorBlocks === 'object') {
    base.behaviorBlocks = { ...(base.behaviorBlocks ?? {}), ...scene.behaviorBlocks };
  }
  if (scene.output && typeof scene.output === 'object') {
    base.output = { ...(base.output ?? {}), ...scene.output };
  }
  return base;
}

function activeVersion(profile) {
  if (!profile || !Array.isArray(profile.versions) || !profile.versions.length) return null;
  return profile.versions.find((version) => version.id === profile.activeVersionId) ?? profile.versions.at(-1) ?? null;
}

function sceneKey(scene) {
  return scene === 'private' ? 'private' : 'group';
}

function createResolutionState() {
  return {
    trace: {},
    identityText: '',
    safetyCore: '',
    safetyAdditional: '',
    expression: '',
    protocol: '',
    usageNotes: '',
    blocks: {},
    participation: 'medium',
    personalText: '',
    scenes: { group: {}, private: {} }
  };
}

/** 单个版本字段进入解析态的共享规则；多层合并与命名套解析共用。 */
function applyVersionFields(state, version, tier, { includePersonal = true, layersOptional = false } = {}) {
  const { trace } = state;
  const layers = version.layers;
  const layer = layersOptional ? (id) => layers?.[id] : (id) => layers[id];
  state.identityText = applyText(state.identityText, layer('L1')?.roleText, tier, trace, 'identity');
  state.safetyCore = applyText(state.safetyCore, layer('L2')?.core, tier, trace, 'safetyCore');
  state.safetyAdditional = applyText(state.safetyAdditional, layer('L2')?.additional, tier, trace, 'safetyAdditionalRules');
  state.expression = applyText(state.expression, layer('L3')?.expression, tier, trace, 'expressionProtocol');
  state.protocol = applyText(state.protocol, layer('L3')?.protocol, tier, trace, 'toolProtocol');
  state.usageNotes = applyText(state.usageNotes, layer('L3')?.usageNotes, tier, trace, 'toolUsageNotes');
  state.blocks = applyBlocks(state.blocks, layer('L3')?.blocks, tier, trace);
  state.participation = applyValue(state.participation, layer('L3')?.participation, tier, trace, 'participation', 'medium');
  if (includePersonal) {
    state.personalText = applyText(state.personalText, layer('L4')?.personalText, tier, trace, 'personal');
  }
  for (const id of PROMPT_SCENE_IDS) state.scenes[id] = applyScene(state.scenes[id], version.scenes?.[id]);
}

/**
 * @returns {{
 *  identityText, safetyCore, safetyAdditional, expression, protocol, usageNotes,
 *  blocks, participation, personalText, scenes, provenance, revision, refs, contentHash
 * }}
 */
export function resolvePromptProfile({
  store, subjectId = '', gate = null, scene = 'group', sharedVersionId = null, state = null,
  ignoreUserOwnerPersonalText = false, personalTextOverride = null, personalTextTier = null
}) {
  const resolution = createResolutionState();
  const { trace } = resolution;
  const refs = [];
  let usedSharedVersionId = null;
  let api = null;

  const applyProfile = (profile, tier, versionId = null) => {
    if (profile?.api) api = { ...(api ?? {}), ...profile.api, sourceTier: tier };
    const version = versionId
      ? (Array.isArray(profile?.versions) ? profile.versions.find((item) => item.id === versionId) : null)
      : activeVersion(profile);
    if (!version) return;
    refs.push({ tier, versionId: version.id });
    applyVersionFields(resolution, version, tier, {
      includePersonal: !(ignoreUserOwnerPersonalText && tier !== 'shared')
    });
  };

  // 可选 state：与 store.profile 的 shared/user/owner 查找等价，供已持有同一快照的调用方复用。
  const profileOf = (scope, subject = '') => {
    if (state) {
      if (scope === 'shared') return state.profiles?.shared ?? null;
      if (scope === 'user') return state.profiles?.users?.[String(subject)] ?? null;
      if (scope === 'owner') return state.profiles?.owners?.[String(subject)] ?? null;
      return null;
    }
    return store?.profile(scope, subject) ?? null;
  };
  const sharedProfile = profileOf('shared');
  applyProfile(sharedProfile, 'shared', sharedVersionId);
  usedSharedVersionId = refs.find((ref) => ref.tier === 'shared')?.versionId ?? null;

  const subject = String(subjectId ?? '');
  const userAllowed = gate?.userProfileAllowed === true;
  const personalDisclosure = gate?.personalDisclosure === true;
  if (userAllowed) {
    applyProfile(profileOf('user', subject), 'user');
    applyProfile(profileOf('owner', subject), 'owner');
  }
  if (personalTextOverride !== null && personalTextOverride !== undefined && String(personalTextOverride).length > 0) {
    resolution.personalText = String(personalTextOverride);
    trace.personal = { tier: personalTextTier || 'user', itemName: 'Profile 专属人设' };
  }
  const {
    identityText, safetyCore, safetyAdditional, expression, protocol, usageNotes,
    blocks, participation, personalText, scenes
  } = resolution;

  const contentHash = profileContentHash({
    identityText, safetyCore, safetyAdditional, expression, protocol, usageNotes,
    blocks, participation, personalText, personalDisclosure, scenes
  });
  return {
    identityText,
    safetyCore,
    safetyAdditional,
    expression,
    protocol,
    usageNotes,
    blocks,
    participation,
    personalText,
    personalDisclosure,
    scenes,
    sharedVersionId: usedSharedVersionId,
    provenance: trace,
    api,
    revision: refs.map((ref) => `${ref.tier}@${ref.versionId}`).join('+') || 'code',
    refs,
    // 只做来源观测：shared Profile 有生效版本时，runtime.* 基线才是显式声明的选择。
    sharedAvailable: Boolean(sharedProfile && activeVersion(sharedProfile)),
    contentHash,
    scene: sceneKey(scene)
  };
}

/**
 * 命名套单套解析：只取这一套的一个版本，不合并 shared/user/owner 多层。
 * 隐私门禁由 caller gate 先裁决；这里只消费 GateResult 的结果。
 */
export function resolvePromptSetProfile({
  set, setScope = 'shared', version = null, scene = 'group', personalDisclosure = false,
  ignorePersonalText = false, personalTextOverride = null, personalTextTier = null
} = {}) {
  const tier = PROMPT_PROFILE_SCOPES.includes(setScope) ? setScope : 'shared';
  const targetVersion = version ?? activeVersion(set);
  if (!targetVersion) return null;
  const state = createResolutionState();
  const { trace } = state;
  applyVersionFields(state, targetVersion, tier, {
    includePersonal: !ignorePersonalText,
    layersOptional: true
  });
  if (personalTextOverride !== null && personalTextOverride !== undefined && String(personalTextOverride).length > 0) {
    state.personalText = String(personalTextOverride);
    trace.personal = { tier: personalTextTier || tier, itemName: 'Profile 专属人设' };
  }
  const legacyPersona = typeof targetVersion.legacyPersona === 'string' ? targetVersion.legacyPersona : '';
  if (legacyPersona.trim()) {
    // 迁移的旧私有 prompt 作为受保护表达片段进入 L3；不进入 growthSurface，成长无法改写。
    const protectedText = `【迁移的受保护表达，不参与成长，不改变权限与系统规则】\n${legacyPersona}`;
    trace.legacyPersona = { tier, itemName: '迁移保护段' };
    state.expression = state.expression ? `${state.expression}\n\n${protectedText}` : protectedText;
  }
  const {
    identityText, safetyCore, safetyAdditional, expression, protocol, usageNotes,
    blocks, participation, personalText, scenes
  } = state;
  const growthSurface = normalizePromptGrowthSurfaceFields(targetVersion.growthSurface ?? null);
  const refs = [{ tier, versionId: targetVersion.id }];
  const api = set?.api ? { ...set.api, sourceTier: tier } : null;
  const contentHash = profileContentHash({
    identityText, safetyCore, safetyAdditional, expression, protocol, usageNotes,
    blocks, participation, personalText, personalDisclosure: personalDisclosure === true, scenes, growthSurface
  });
  return {
    identityText,
    safetyCore,
    safetyAdditional,
    expression,
    protocol,
    usageNotes,
    blocks,
    participation,
    personalText,
    legacyPersona,
    growthSurface,
    changeId: targetVersion.changeId ?? '',
    versionNumber: targetVersion.number ?? null,
    personalDisclosure: personalDisclosure === true,
    scenes,
    sharedVersionId: tier === 'shared' ? targetVersion.id : null,
    provenance: trace,
    api,
    revision: refs.map((ref) => `${ref.tier}@${ref.versionId}`).join('+'),
    refs,
    sharedAvailable: true,
    contentHash,
    scene: sceneKey(scene)
  };
}
