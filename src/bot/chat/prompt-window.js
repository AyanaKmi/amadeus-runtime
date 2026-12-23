import { parseChatKey } from '../../../shared/identity-lexical.js';

export { windowSystemLayers, WINDOW_TOOL_IDS } from '../prompt/assemble/window.js';

// QQ window mode is a QQ-privacy setting. Derive the subject ONLY from a
// canonical QQ private ChatKey; raw chatId (possibly a connector numeric id) is
// never sufficient to read QQ privacy settings.
export function usesWindowPrompt(kind, chatId, privacy, chatKey = '') {
  try {
    if (kind !== 'private' || privacy?.ready !== true) return false;
    const parsed = parseChatKey(chatKey);
    if (!parsed.ok || parsed.shape !== 'qq' || parsed.kind !== 'private') return false;
    const subject = parsed.externalId;
    if (chatId !== undefined && chatId !== null && String(chatId) !== subject) return false;
    return privacy.personaModeFor?.(subject) === 'scoped'
      && privacy.settings(subject)?.personaEnabled === true;
  } catch { return false; }
}
