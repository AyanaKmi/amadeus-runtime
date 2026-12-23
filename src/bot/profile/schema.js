// 用户资料：每用户一份私聊/群聊人设与隐私开关。
// 单份专属人设：privatePart.text 是当前正文，personaHistory 保留版本历史。
// 边界：本文件不读配置、不写磁盘；只做格式校验、迁移与纯函数。

import { validateSpaces } from '../privacy/schema.js';
import { validateWorkflowProfiles } from './workflow-profile-schema.js';
import { isQqIdString } from '../../../shared/identity-lexical.js';
export const PROFILE_SCHEMA_VERSION = 1;
export const MAX_PERSONA_CHARS = 2000;
export const MAX_PERSONA_HISTORY = 20;
export const MAX_PROFILES = 500;

const PERSONA_SOURCES = Object.freeze(['user', 'default', 'rollback']);

export function isUserId(value) {
  return isQqIdString(value);
}

/** 把当前单份正文压进 personaHistory（最多 20 条）。资料编辑与隐私审核共用。 */
export function archivePersona(profile, at) {
  const text = String(profile?.privatePart?.text ?? '');
  if (!text.trim()) return;
  const item = {
    text,
    title: String(profile.personaTitle ?? '').slice(0, 120),
    source: profile.personaSource === 'default' ? 'default' : 'user',
    at: profile.updatedAt || at,
    ...(profile.personaMeta && typeof profile.personaMeta === 'object' ? profile.personaMeta : {})
  };
  profile.personaHistory = [...(Array.isArray(profile.personaHistory) ? profile.personaHistory : []), item].slice(-MAX_PERSONA_HISTORY);
}

export function normalizePersonaText(value) {
  return String(value ?? '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, MAX_PERSONA_CHARS);
}

/** 人设标题：单行、最多 120 字；空标题允许（界面显示“未命名”）。 */
export function normalizePersonaTitle(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\u0000/g, '')
    .trim()
    .slice(0, 120);
}

/** 用于列表与 prompt 的一行摘要；不改变原文。 */
export function personaSummary(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
}

export function emptyProfile(userId, now) {
  return {
    userId: String(userId),
    privatePart: { text: '' },
    personaHistory: [],
    personaTitle: '',
    personaSource: 'user',
    privacy: { shareMemoryToGroup: false, contributeToCorpus: false },
    canSetPersona: true,
    globalImpressions: [],
    updatedAt: new Date(now).toISOString()
  };
}

export function emptyState() {
  return { schemaVersion: PROFILE_SCHEMA_VERSION, version: 0, profiles: {} };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validPersonaMeta(item) {
  return item && (item.reason === undefined || typeof item.reason === 'string' && item.reason.length <= 800)
    && (item.changeId === undefined || typeof item.changeId === 'string' && item.changeId.length <= 100)
    && (item.sourceCount === undefined || Number.isInteger(item.sourceCount) && item.sourceCount >= 0 && item.sourceCount <= 10000);
}

function validHistoryItem(item) {
  return isPlainObject(item)
    && typeof item.text === 'string' && item.text.length <= MAX_PERSONA_CHARS
    && typeof item.at === 'string' && Number.isFinite(Date.parse(item.at))
    && ['user', 'default', 'rollback'].includes(item.source)
    && (item.title === undefined || typeof item.title !== 'string' || item.title.length <= 120)
    && validPersonaMeta(item);
}

/**
 * 旧存档迁移：多候选人设只保留当前（或第一份）正文，删除旧形状。
 * 只修改传入对象，不做持久化。
 */
export function normalizeProfile(profile, now = Date.now()) {
  if (!isPlainObject(profile)) return profile;
  const at = new Date(now).toISOString();
  const legacy = Array.isArray(profile.personas) ? profile.personas.filter(isPlainObject) : [];
  if (legacy.length) {
    const active = legacy.find((item) => item.id === profile.activePersonaId) ?? legacy[0];
    if (typeof active.text === 'string') profile.privatePart = { text: active.text };
    if (typeof active.title === 'string') profile.personaTitle = active.title;
    if (PERSONA_SOURCES.includes(active.source)) profile.personaSource = active.source;
    if (Array.isArray(active.history)) profile.personaHistory = active.history.filter(validHistoryItem);
    if (active.meta) profile.personaMeta = active.meta;
  }
  delete profile.personas;
  delete profile.activePersonaId;
  if (!isPlainObject(profile.privatePart)) profile.privatePart = { text: '' };
  profile.privatePart.text = String(profile.privatePart.text ?? '');
  profile.personaHistory = Array.isArray(profile.personaHistory)
    ? profile.personaHistory.filter(validHistoryItem).slice(-MAX_PERSONA_HISTORY) : [];
  profile.personaTitle = normalizePersonaTitle(profile.personaTitle);
  profile.personaSource = PERSONA_SOURCES.includes(profile.personaSource) ? profile.personaSource : 'user';
  if (typeof profile.updatedAt !== 'string' || !Number.isFinite(Date.parse(profile.updatedAt))) profile.updatedAt = at;
  return profile;
}

export function normalizeState(state, now = Date.now()) {
  if (!isPlainObject(state) || !isPlainObject(state.profiles)) return state;
  for (const profile of Object.values(state.profiles)) normalizeProfile(profile, now);
  return state;
}

export function validateProfile(profile) {
  const errors = [];
  const p = isPlainObject(profile) ? profile : {};
  if (!isUserId(p.userId)) errors.push({ field: 'userId', code: 'INVALID_USER_ID' });
  for (const part of ['privatePart']) {
    const value = p[part];
    if (!isPlainObject(value) || typeof value.text !== 'string') {
      errors.push({ field: part, code: 'INVALID_PART' });
      continue;
    }
    if (value.text.length > MAX_PERSONA_CHARS) errors.push({ field: `${part}.text`, code: 'TOO_LONG' });
    if (value.text.includes('\u0000')) errors.push({ field: `${part}.text`, code: 'INVALID_TEXT' });
  }
  if (!isPlainObject(p.privacy)) errors.push({ field: 'privacy', code: 'INVALID_PRIVACY' });
  else {
    for (const key of ['shareMemoryToGroup', 'contributeToCorpus']) {
      if (typeof p.privacy[key] !== 'boolean') errors.push({ field: `privacy.${key}`, code: 'INVALID_BOOLEAN' });
    }
  }
  if (typeof p.canSetPersona !== 'boolean') errors.push({ field: 'canSetPersona', code: 'INVALID_BOOLEAN' });
  if (p.globalImpressions !== undefined) {
    if (!Array.isArray(p.globalImpressions) || p.globalImpressions.length > 20) {
      errors.push({ field: 'globalImpressions', code: 'INVALID_LIST' });
    } else {
      for (const [index, item] of p.globalImpressions.entries()) {
        if (!isPlainObject(item) || typeof item.content !== 'string' || !item.content.trim() || item.content.length > 300) {
          errors.push({ field: `globalImpressions.${index}.content`, code: 'INVALID_CONTENT' });
        }
        if (!isPlainObject(item) || typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt))) {
          errors.push({ field: `globalImpressions.${index}.createdAt`, code: 'INVALID_TIME' });
        }
      }
    }
  }
  if (p.personaMeta !== undefined && !validPersonaMeta(p.personaMeta)) errors.push({ field: 'personaMeta', code: 'INVALID_META' });
  if (p.personaHistory !== undefined) {
    if (!Array.isArray(p.personaHistory) || p.personaHistory.length > MAX_PERSONA_HISTORY) {
      errors.push({ field: 'personaHistory', code: 'INVALID_LIST' });
    } else {
      for (const [index, item] of p.personaHistory.entries()) {
        if (!validHistoryItem(item)) errors.push({ field: `personaHistory.${index}`, code: 'INVALID_ITEM' });
      }
    }
  }
  if (p.personaTitle !== undefined && (typeof p.personaTitle !== 'string' || p.personaTitle.length > 120)) {
    errors.push({ field: 'personaTitle', code: 'INVALID_TITLE' });
  }
  if (p.personaSource !== undefined && !['user', 'default', 'rollback'].includes(p.personaSource)) {
    errors.push({ field: 'personaSource', code: 'INVALID_SOURCE' });
  }
  if (typeof p.updatedAt !== 'string' || !Number.isFinite(Date.parse(p.updatedAt))) {
    errors.push({ field: 'updatedAt', code: 'INVALID_TIME' });
  }
  return { ok: errors.length === 0, errors };
}

export function validateState(state) {
  const errors = [];
  const s = isPlainObject(state) ? state : {};
  if (s.schemaVersion !== PROFILE_SCHEMA_VERSION) errors.push({ field: 'schemaVersion', code: 'UNSUPPORTED_SCHEMA' });
  if (!Number.isInteger(s.version) || s.version < 0) errors.push({ field: 'version', code: 'INVALID_VERSION' });
  if (!isPlainObject(s.profiles)) errors.push({ field: 'profiles', code: 'INVALID_PROFILES' });
  if (s.spaces !== undefined && !validateSpaces(s.spaces)) errors.push({ field: 'spaces', code: 'INVALID_PERSONAL_SPACES' });
  if (!validateWorkflowProfiles(s)) errors.push({ field: 'workflowProfiles', code: 'INVALID_WORKFLOW_PROFILES' });
  if (!errors.length) {
    const entries = Object.entries(s.profiles);
    if (entries.length > MAX_PROFILES) errors.push({ field: 'profiles', code: 'TOO_MANY' });
    for (const [key, profile] of entries) {
      if (key !== profile?.userId) errors.push({ field: `profiles.${key}.userId`, code: 'KEY_MISMATCH' });
      const check = validateProfile(profile);
      if (!check.ok) errors.push(...check.errors.map((error) => ({ ...error, field: `profiles.${key}.${error.field}` })));
    }
  }
  return { ok: errors.length === 0, errors };
}

export class ProfileError extends Error {
  constructor(code, message = '', status = 400) {
    super(message || code);
    this.name = 'ProfileError';
    this.code = code;
    this.status = status;
  }
}
