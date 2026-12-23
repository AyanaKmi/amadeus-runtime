// 独立记忆能力入口：不依赖 runtime/config、身份服务、Chat、Prompt 或观测模块。
//
// 最小用法：
//   const memory = new MemoryStore({ repository }); // repository 见 src/storage/memory/repository.js 契约
//   memory.append(chatKey, 'memberImpression', content, { userId, target, provenance });
//   recallCrossChat({ kind, chatKey, chatId, triggers, profilesEnabled, profilesReady, gateway });
//
// MemoryStore 的显式依赖：
//   repository      必填；实现 getMember/putMember/listMembers/deleteMember/listChats/getMeta/putMeta/
//                   deleteChat/purgeChat/userImpressions/hasScopedImpressions/impressionRefs/
//                   impressionContents/markImpressionRefsPendingReview/getProfile/putProfile/deleteProfile/
//                   listProfiles/getUpdateState/putUpdateState/listUpdateStates/setIdentityResolver 等契约
//   now             可选时钟函数
//   preferredName   可选显示名函数 (userId) => string
//   memberNotes     可选备注适配器 { read(), write(notes) }；未注入时备注写入返回 MEMORY_NOTE_PARTIAL
//   logger          可选日志对象 { log, warn }
// 生产运行时包装（注入配置/身份）见 ./memory.js。
export { MemoryStore } from './store.js';
export {
  MEMORY_IMPRESSION_LIMIT, MEMORY_CONTENT_LIMIT, contentDigest, isQqMemberId,
  normalizeEntryProvenance, normalizeImpressions, encodeProvenance, decodeProvenance,
  provenanceByContent, carryProvenance,
} from './model.js';
export {
  PROFILE_CONTENT_LIMIT, PROFILE_STABLE_LIMIT, PROFILE_RECENT_LIMIT, PROFILE_CANDIDATE_LIMIT,
  PROFILE_RECENT_TTL_MS, PROFILE_STABLE_REVIEW_MS,
  profileScopeFields, profileScopeKey, profileScopeLane, profileScopeLaneFields, withProfileScopeLane,
  normalizeProfileEntry, normalizeProfileList, deriveProfileFromMember, activeRecent, staleStable,
  ageLabel, profileLines, parseProfileJson, validateRecentOutput, validateStableOutput, normKey,
} from './profile.js';
export {
  DEFAULT_RECALL_LIMITS, memorySourceDigest, parsePendingRows, readPendingRefs,
  memoryPendingProvable, memoryItemAllowed, memorySourceProvable, createMemoryRecallGateway,
  recallCrossChat, verifySharedMemoryReferences,
} from './recall.js';
export {
  planRecentContext, planRecentUpdate, planStableContext, planStableLanes, planStableUpdate,
} from './update-plan.js';
export {
  MEMORY_APPEND_INVALID_USER_ID, MEMORY_APPEND_PRIVACY_DENIED,
  MEMORY_QUERY_SHIELD_NOTE, MEMORY_QUERY_SCOPE_NONE_NOTE,
  appendMemberImpression, queryMemberImpressions, removeMemberImpression,
} from './operations.js';
export { MemoryImpressionUpdater, MEMORY_UPDATE_DEFAULTS } from './updater.js';
