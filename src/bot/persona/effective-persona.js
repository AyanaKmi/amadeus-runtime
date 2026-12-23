// 专属人设的唯一有效投影规则（纯函数，无 store/privacy/runtime 依赖）。
// 手写正文在前、已批准 AI 偏好附后；是否启用与可用由注入的隐私接口决定。

/**
 * 有效个性化正文的唯一优先级组合：手写正文在前，已批准 AI 偏好附后。
 */
export function composePersonaText({ manualText = '', aiText = '' } = {}) {
  return [String(manualText ?? ''), String(aiText ?? '')].filter(Boolean).join('\n');
}

/**
 * 解析某个用户的有效专属人设投影。
 * @param {object} input
 * @param {string} input.userId
 * @param {string} [input.manualText] 资料中的手写正文（由调用方读取）
 * @param {object|null} [input.privacy] 隐私策略适配器：ready / settings / personaPreferenceText | personaText
 * @param {boolean} [input.omitVerbosity]
 * @returns {{text:string, manual:string, ai:string, enabled:boolean, available:boolean, source:'profile'}}
 */
export function resolveEffectivePersona({
  userId,
  manualText = '',
  privacy = null,
  omitVerbosity = false,
} = {}) {
  const id = String(userId ?? '');
  const manual = String(manualText ?? '');
  let enabled = true;
  let available = true;
  let ai = '';
  if (privacy) {
    if (privacy.ready !== true) {
      enabled = false;
      available = false;
    } else {
      try {
        enabled = privacy.settings(id)?.personaEnabled === true;
      } catch {
        enabled = false;
        available = false;
      }
      try {
        if (typeof privacy.personaPreferenceText === 'function') {
          ai = String(privacy.personaPreferenceText(id, { omitVerbosity }) ?? '');
        } else if (enabled && typeof privacy.personaText === 'function') {
          ai = String(privacy.personaText(id, { omitVerbosity }) ?? '');
        }
      } catch { ai = ''; }
    }
  }
  const aiText = String(ai ?? '');
  return {
    text: enabled ? composePersonaText({ manualText: manual, aiText }) : '',
    manual,
    ai: aiText,
    enabled,
    available,
    source: 'profile',
  };
}
