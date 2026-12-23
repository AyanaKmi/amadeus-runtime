// 唤醒延迟分类（纯函数，无定时器 / 存储 / 网络）。
//
// 只回答"这批消息等多久再唤醒"，不改变档位判定（resolveContextTier）：
// 判定仍然只在 onIncoming 做一次，窗口只是聚批，不是判定窗口。
//
// 规则见 docs/design/wake-delay-policy.md §2：
//   普通消息                 1000ms（走配置 / adaptive 策略）
//   群聊 @（含纯 @）          500ms
//   私聊同条消息 原始文本+图片  0ms
//   私聊仅图片               5000ms，窗口内新图片可刷新
export const WAKE_DELAY_DEFAULTS = Object.freeze({
  normal: null,              // null = 沿用 wakeDelayMs / adaptive 策略
  groupMention: 500,
  privateTextImage: 0,
  privateImageOnly: 5000,
  imageBatchNoticeEvery: 10,
});

export const MENTION_COOLDOWN_TEXT = '你连续 @ 我 3 次了，先冷却 60 秒；有具体需求直接发文字。';

/** 本条消息自带的图片（不含引用 / 转发里的图片）。 */
export function hasOriginalImage(entry) {
  const media = Array.isArray(entry?.media) ? entry.media : [];
  return media.some((item) => item && item.origin !== 'forward' && (item.kind === 'image' || item.kind === 'mface'));
}

/** 本条消息自带的原始文本（directText 只保留 text/at 段，引用与转发为空）。 */
export function hasOriginalText(entry) {
  return String(entry?.directText ?? '').trim().length > 0;
}

/**
 * @param {{ kind?: string, entry?: object|null, atMe?: boolean|null }} input
 * @returns {{ delayClass: 'normal'|'group-mention'|'private-text-image'|'private-image-only',
 *             delayMs: number|null, refreshable: boolean }}
 */
export function resolveWakeDelay({ kind = '', entry = null, atMe = null } = {}) {
  const image = hasOriginalImage(entry);
  const text = hasOriginalText(entry);
  if (kind === 'private') {
    if (text && image) return { delayClass: 'private-text-image', delayMs: WAKE_DELAY_DEFAULTS.privateTextImage, refreshable: false };
    if (image && !text) return { delayClass: 'private-image-only', delayMs: WAKE_DELAY_DEFAULTS.privateImageOnly, refreshable: true };
    return { delayClass: 'normal', delayMs: WAKE_DELAY_DEFAULTS.normal, refreshable: false };
  }
  const mentioned = typeof atMe === 'boolean' ? atMe : entry?.atMe === true;
  if (kind === 'group' && mentioned) {
    return { delayClass: 'group-mention', delayMs: WAKE_DELAY_DEFAULTS.groupMention, refreshable: false };
  }
  return { delayClass: 'normal', delayMs: WAKE_DELAY_DEFAULTS.normal, refreshable: false };
}
