// Personal settings, documents and grants share the profile store's atomic transaction.
import { validNote } from './notes.js';
import { validIgnoredPrefixes } from './message-filter.js';
import { isQqIdString } from '../../../shared/identity-lexical.js';
import { parseChatKey } from '../../identity/chat-key.js';

const isCanonicalQqChatKey = value => {
  const parsed = parseChatKey(value);
  return parsed.ok && parsed.shape === 'qq';
};
export const USER_INFO_CATEGORIES = Object.freeze(['健康近况', '学习近况', '工作/项目', '兴趣偏好', '生活安排', '关系与社交', '待完成需求', '其他']);
const USER_INFO_ALIASES = new Map([
  ['健康', '健康近况'], ['健康近况', '健康近况'], ['身体', '健康近况'],
  ['学习', '学习近况'], ['学习近况', '学习近况'], ['学业', '学习近况'],
  ['工作', '工作/项目'], ['工作/项目', '工作/项目'], ['项目', '工作/项目'], ['职业', '工作/项目'],
  ['兴趣', '兴趣偏好'], ['兴趣偏好', '兴趣偏好'], ['爱好', '兴趣偏好'],
  ['生活', '生活安排'], ['生活安排', '生活安排'], ['作息', '生活安排'],
  ['关系', '关系与社交'], ['关系与社交', '关系与社交'], ['社交', '关系与社交'],
  ['计划', '待完成需求'], ['待完成需求', '待完成需求'], ['需求', '待完成需求'],
  ['其他', '其他'], ['未分类', '其他']
]);
export function userInfoCategory(value) {
  return USER_INFO_ALIASES.get(String(value ?? '').trim()) || '其他';
}
export const defaults = () => ({ privateReplies: true, libraryEnabled: false, autoCollect: false, aiOrganize: false, collectionGroups: [], personaGroups: [], personaDisclosureGroups: [], promptGroups: [], promptDisclosureGroups: [], promptCuratorManage: false, personaEnabled: false, personaUpdate: 'off', lockedPersonaFields: [], messageFilterEnabled:false, ignoredPrefixes:[],
  personaMode: 'default', personaSummary: true, personaSummaryGroups: [], personaAiEdit: false,
  groupInfoEnabled: false, syncEnabled: false, syncMode: 'manual', syncCategories: [], syncGroupId: '', preset: 'custom',
  // 本人用途授权：缺失=false 表示未设置、不参与。显式保存的 true/false 原样保留，不做批量迁移写入。
  privateMemory: false, needExtraction: false, growthParticipation: false, personalityParticipation: false,
  // 允许别人在群里用 /花费 @我 查询我的用量（本人查自己不受影响）。
  usageQueryVisible: true,
  aiContextEntries: 12, aiContextChars: 1200, aiMaxNotes: 3,
  ...L4_DEFAULTS });
// L4 用户偏好：只放本人可调的展示/行为项；未列的键不进入 settings。
export const L4_DEFAULTS = Object.freeze({
  l4ImageThresholdPrivate: 250,
  l4ImageThresholdGroup: 400,
  l4Sticker: 'on',
  l4Web: 'allow',
  l4ImageSearch: 'allow',
  l4Thinking: 'standard',
  l4Verbosity: '',
  // L4-A 自由文本附注：属于输出偏好，不是专属人设正文，不产生 Prompt Profile。
  l4Note: ''
});
export const L4_NOTE_MAX_CHARS = 2000;
export const L4_ENUMS = Object.freeze({
  l4Sticker: ['on', 'less', 'off'],
  l4Web: ['allow', 'deny'],
  l4ImageSearch: ['allow', 'deny'],
  l4Thinking: ['standard', 'deep'],
  l4Verbosity: ['', 'brief', 'balanced', 'detailed']
});
export const L4_THRESHOLD_LIMITS = Object.freeze({
  private: { min: 100, max: 2000 },
  group: { min: 200, max: 2000 }
});
// 本人可显式设置的用途授权键（缺失=未设置=不参与）。
export const PURPOSE_KEYS = Object.freeze({ privateMemory: 'memory', needExtraction: 'needs', growthParticipation: 'growth', personalityParticipation: 'personality' });
export const personaValues = {
  tone: ['neutral', 'warm', 'direct'], verbosity: ['brief', 'balanced', 'detailed'],
  advice: ['ask_first', 'when_requested', 'proactive']
};
export const personaLabels = {
  neutral: '平实', warm: '温和', direct: '直接', brief: '简短', balanced: '适中', detailed: '详细',
  ask_first: '建议前先询问', when_requested: '被问到时再建议', proactive: '可主动建议'
};
export const freshSpace = () => ({ version: 0, settings: defaults(), entries: [], shares: [], pending: [],
  persona: { version: 0, patch: {}, history: [] }, promptReviews: [], promptReviewSuspended: false,
  receipts: [], lastReflectionAt: 0 });
export function validPersona(patch) {
  return patch && typeof patch === 'object' && !Array.isArray(patch)
    && Object.entries(patch).every(([key, value]) => personaValues[key]?.includes(value));
}
function validL4Settings(settings = {}) {
  const threshold = (value, min, max) => value === undefined
    || (Number.isInteger(value) && (value === 0 || (value >= min && value <= max)));
  return threshold(settings.l4ImageThresholdPrivate, L4_THRESHOLD_LIMITS.private.min, L4_THRESHOLD_LIMITS.private.max)
    && threshold(settings.l4ImageThresholdGroup, L4_THRESHOLD_LIMITS.group.min, L4_THRESHOLD_LIMITS.group.max)
    && (settings.l4Note === undefined || (typeof settings.l4Note === 'string'
      && settings.l4Note.length <= L4_NOTE_MAX_CHARS && !settings.l4Note.includes('\u0000')))
    && Object.entries(L4_ENUMS).every(([key, values]) => settings[key] === undefined || values.includes(settings[key]));
}
export function validateSpaces(spaces) {
  if (!spaces || typeof spaces !== 'object' || Array.isArray(spaces) || Object.keys(spaces).length > 500) return false;
  if (JSON.stringify(spaces).length > 16 * 1024 * 1024) return false;
  return Object.entries(spaces).every(([id, s]) => isQqIdString(id) && s
    && Number.isSafeInteger(s.version) && s.version >= 0
    && (s.onboarding === undefined || (s.onboarding && ['sending', 'sent', 'unknown', 'configuring', 'pending', 'applied', 'skipped'].includes(s.onboarding.status)
      && (s.onboarding.draft === undefined || (s.onboarding.draft && ['scope', 'memory', 'corpus', 'needs', 'ready'].includes(s.onboarding.draft.step)
        && Array.isArray(s.onboarding.draft.groups) && s.onboarding.draft.groups.length <= 20 && s.onboarding.draft.groups.every(id => isQqIdString(id))))))
    && ['libraryEnabled', 'autoCollect', 'personaEnabled'].every(k => typeof s.settings?.[k] === 'boolean')
    && (s.settings.privateReplies === undefined || typeof s.settings.privateReplies === 'boolean')
    && (s.settings.aiOrganize === undefined || typeof s.settings.aiOrganize === 'boolean')
    && (s.settings.recordingPaused === undefined || typeof s.settings.recordingPaused === 'boolean')
    && (s.recordingPause === undefined || (s.recordingPause && ['autoCollect', 'aiOrganize', 'groupInfoEnabled'].every(k => typeof s.recordingPause[k] === 'boolean') && ['off', 'review', 'auto'].includes(s.recordingPause.personaUpdate)))
    && (s.settings.messageFilterEnabled === undefined || typeof s.settings.messageFilterEnabled === 'boolean')
    && (s.settings.ignoredPrefixes === undefined || validIgnoredPrefixes(s.settings.ignoredPrefixes))
    && (s.settings.collectionGroups === undefined || (Array.isArray(s.settings.collectionGroups) && s.settings.collectionGroups.length <= 20 && s.settings.collectionGroups.every(id => isQqIdString(id))))
    && (s.settings?.personaMode === undefined || ['default', 'scoped'].includes(s.settings.personaMode))
    && (s.settings?.personaSummary === undefined || typeof s.settings.personaSummary === 'boolean')
    && (s.settings?.personaSummaryGroups === undefined || (Array.isArray(s.settings.personaSummaryGroups) && s.settings.personaSummaryGroups.length <= 20 && s.settings.personaSummaryGroups.every(id => isQqIdString(id))))
    && (s.settings?.personaAiEdit === undefined || typeof s.settings.personaAiEdit === 'boolean')
    && (s.settings?.promptCuratorManage === undefined || typeof s.settings.promptCuratorManage === 'boolean')
    && ['privateMemory', 'needExtraction', 'growthParticipation', 'personalityParticipation'].every(k => s.settings?.[k] === undefined || typeof s.settings[k] === 'boolean')
    && ['personaGroups','personaDisclosureGroups','promptGroups','promptDisclosureGroups'].every(k => s.settings[k] === undefined || (Array.isArray(s.settings[k]) && s.settings[k].length <= 20 && s.settings[k].every(id => isQqIdString(id))))
    && (s.noteAttempts === undefined || (Array.isArray(s.noteAttempts) && s.noteAttempts.length <= 32 && s.noteAttempts.every(a => typeof a.key === 'string' && a.key.length <= 200 && Number.isFinite(a.at))))
    && (s.organizedMessageIds === undefined || (Array.isArray(s.organizedMessageIds) && s.organizedMessageIds.length <= 500 && s.organizedMessageIds.every(id => typeof id === 'string' && id.length <= 100)))
    && (s.interactions === undefined || (Array.isArray(s.interactions) && s.interactions.length <= 100 && s.interactions.every(r => /^ps_[a-f0-9]{32}$/.test(r.entryId) && isCanonicalQqChatKey(r.chatKey) && typeof r.text === 'string' && r.text.length <= 600 && typeof r.runId === 'string' && r.runId.length <= 100 && Number.isFinite(r.at))))
    && (s.settings.lockedPersonaFields === undefined || (Array.isArray(s.settings.lockedPersonaFields) && s.settings.lockedPersonaFields.every(k => Object.hasOwn(personaValues, k))))
    && ['off', 'review', 'auto'].includes(s.settings?.personaUpdate)
    && ['groupInfoEnabled', 'syncEnabled'].every(k => s.settings?.[k] === undefined || typeof s.settings[k] === 'boolean')
    && (s.settings?.syncMode === undefined || ['manual', 'auto'].includes(s.settings.syncMode))
    && (s.settings?.syncCategories === undefined || (Array.isArray(s.settings.syncCategories) && s.settings.syncCategories.length <= USER_INFO_CATEGORIES.length && s.settings.syncCategories.every(c => USER_INFO_CATEGORIES.includes(c))))
    && (s.settings?.syncGroupId === undefined || s.settings.syncGroupId === '' || isQqIdString(s.settings.syncGroupId))
    && (s.settings?.preset === undefined || ['off', 'private', 'group', 'auto', 'all', 'custom'].includes(s.settings.preset))
    && (s.settings?.aiContextEntries === undefined || Number.isInteger(s.settings.aiContextEntries) && s.settings.aiContextEntries >= 0 && s.settings.aiContextEntries <= 500)
    && (s.settings?.aiContextChars === undefined || Number.isInteger(s.settings.aiContextChars) && s.settings.aiContextChars >= 200 && s.settings.aiContextChars <= 20000)
    && (s.settings?.aiMaxNotes === undefined || Number.isInteger(s.settings.aiMaxNotes) && s.settings.aiMaxNotes >= 1 && s.settings.aiMaxNotes <= 20)
    && validL4Settings(s.settings)
    && Array.isArray(s.entries) && s.entries.length <= 500 && s.entries.every(e =>
      /^ps_[a-f0-9]{32}$/.test(e.id) && Number.isSafeInteger(e.revision) && e.revision > 0
      && typeof e.title === 'string' && e.title.length <= 120 && typeof e.body === 'string' && e.body.length <= 12000
      && typeof e.category === 'string' && e.category.length <= 80 && Number.isFinite(Date.parse(e.updatedAt)) && (e.note === undefined || validNote(e.note)))
    && Array.isArray(s.shares) && s.shares.length <= 1000 && s.shares.every(g =>
      /^ps_[a-f0-9]{32}$/.test(g.id) && ['public', 'group'].includes(g.visibility)
      && (g.visibility !== 'group' || isQqIdString(g.groupId))
      && typeof g.body === 'string' && g.body.length <= 12000 && Number.isSafeInteger(g.revision) && (g.note === undefined || validNote(g.note)))
    && Array.isArray(s.pending) && s.pending.length <= 20
    && Array.isArray(s.receipts) && s.receipts.length <= 128
    && validPersona(s.persona?.patch) && Array.isArray(s.persona?.history) && s.persona.history.length <= 20);
}
