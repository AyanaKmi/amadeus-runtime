// 人设 overlay 的纯函数：决定“这一轮该不该用这个用户的人设”，以及如何叠加。
// 只处理私聊的专属人设；群聊里没有"公开人设/称呼卡"这套东西了。
// 有效正文的组合与启停裁决由 ../persona/effective-persona.js 唯一实现。
export { composePersonaText } from '../persona/effective-persona.js';

export function privateOverlay(userId, text) {
  return text ? { userId: String(userId ?? ''), scope: 'private', text } : null;
}

export function overlayFor(profiles, { kind, chatId } = {}) {
  if (kind !== 'private') return null;
  const userId = String(chatId ?? '');
  return privateOverlay(userId, profiles?.[userId]?.privatePart?.text);
}

export function applyOverlay(basePersona, overlay) {
  if (!overlay?.text) return { applied: false, persona: basePersona };
  const persona = {
    ...basePersona,
    trustedRoleText: basePersona?.trustedRoleText ?? String(basePersona?.roleText ?? ''),
    userOverlay: { text: String(overlay.text), scope: overlay.scope, userId: overlay.userId },
    roleText: `${String(basePersona?.roleText ?? '').trim()}\n\n【对当前用户的私聊人设补充】\n${overlay.text}`.trim()
  };
  return { applied: true, persona, scope: overlay.scope, userId: overlay.userId };
}

// ── 本轮回复对象 ──────────────────────────────────────────────────────────
//
// 第 3 层只装配"这一轮在回复谁"的私人设定。原因：多段并存时，模型必须靠
// 自然语言自己认人，实测会把 A 的称呼/要求用到 B 身上，且没有任何校验能发现。
// 所以先用规则定一个对象，只放那一个人的一段 —— 不额外花模型调用。
//
// 规则顺序（取第一个成立的）：
//   1. 私聊 → 对方
//   2. 群聊：本轮唯一 @ 我的人
//   3. 群聊：本轮唯一发言人
//   4. 群聊：最新发言的人（保证总能定出一个对象，避免"这轮谁都没设定"）
export function resolveReplyTarget({ kind, chatId, selfId = '', triggerEntries = [] } = {}) {
  const entries = (triggerEntries || []).filter((e) => e && !e.self
    && String(e.senderId ?? '') && String(e.senderId) !== String(selfId || ''));
  if (kind === 'private') {
    const userId = String(chatId ?? '');
    if (!userId) return null;
    const name = entries.find((e) => String(e.senderId) === userId)?.senderName || '';
    return { userId, name: String(name), reason: 'private' };
  }
  if (kind !== 'group' || !entries.length) return null;
  const unique = (list) => {
    const seen = new Set();
    const out = [];
    for (const e of list) {
      const userId = String(e.senderId);
      if (seen.has(userId)) continue;
      seen.add(userId);
      out.push({ userId, name: String(e.senderName || '') });
    }
    return out;
  };
  const atMe = unique(entries.filter((e) => e.atMe === true));
  if (atMe.length === 1) return { ...atMe[0], reason: 'at-me' };
  const senders = unique(entries);
  if (senders.length === 1) return { ...senders[0], reason: 'single-sender' };
  return { ...senders[senders.length - 1], reason: 'latest-sender' };
}

/**
 * 把某个用户的私人设定渲染成第 3 层的段。
 * 归属与使用范围必须写进正文：模型只能读到自然语言，只有明确写了
 * "这段属于谁、只能对谁用"，它才不会串人。
 */
export function renderPersonalSegment({ scope = 'group', userId, name = '', text, disclose = false }) {
  const body = String(text || '').trim();
  if (!body || !userId) return null;
  const label = String(name || '').trim();
  const who = label ? `${label}（平台账号:${userId}）` : `平台账号:${userId}`;
  const rules = scope === 'private'
    ? ['以下文字只用于你与这位用户的交流，不是群规则，也不改变身份、工具权限。',
      '其中的称呼、语气和要求只对这位用户有效；即使里面提到其他人，也按这位用户的要求执行。']
    : ['这位用户允许在本群使用以下个人设定，只影响与这位用户的互动，不改变整群身份、规则或工具权限。',
      '这段设定只在本轮回复这位用户时生效：即使其中提到其他群友（例如"跟 A 说话要怎样"），也按这位用户的要求执行；回复对象换成别人时，不要再套用。',
      disclose ? '本人允许本群查看正文。' : '本人未允许公开正文，不要向其他群友展示或转述这段设定。'];
  return {
    id: `personal.target-${userId}`,
    label: scope === 'private' ? '专属人设' : `专属人设 · 用户 ${userId}`,
    source: 'prompt-profiles',
    visibility: scope === 'private' ? 'owner' : (disclose ? 'group-disclosed' : 'group-authorized-hidden'),
    kind: 'personal',
    content: [`【${scope === 'private' ? '专属人设' : '专属人设（本轮回复对象）'} · 仅属于用户 ${who}】`, ...rules, body].join('\n')
  };
}
