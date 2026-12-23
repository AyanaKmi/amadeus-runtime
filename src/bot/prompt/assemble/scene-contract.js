// 场景契约：固定文案与场景选择中与平台模板解耦的纯部分。
// 不依赖 QQ 平台默认模板、行为块或表情包策略。
/** 场景装配只有一个版本标识。 */
export const SCENE_BEHAVIOR_MODE = 'v1';

export const CONVERSATION_RULES_VERSION = '3';

/** 场景装配只有一个版本标识。 */
export function selectPromptTemplate({ scene } = {}) {
  const resolvedScene = scene === 'private' ? 'private' : 'group';
  return { resolvedScene, effectiveMode: SCENE_BEHAVIOR_MODE, sceneText: resolvedScene };
}
