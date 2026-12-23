// Neutral public sticker strategy text bundle. Shared assembly algorithm
// lives in sticker-strategy-core.js; no private platform/persona prose.
import { createStickerStrategyHintBuilder } from './sticker-strategy-core.js';

export const buildStickerStrategyHint = createStickerStrategyHintBuilder({
  frequencies: [
    '可选：纯文字回应同样可以。',
    '可选：普通对话不必每条都配。',
    '可选：需要时少量使用。',
    '可选：合适时使用，不过量。'
  ],
  header: '【表情包策略】',
  applicable: '- 合适时机：按上下文少量使用。',
  selection: '- 选择：优先用能对上语境的；不确定时先查看再使用。',
  speechAvailable: '- 发送：一条消息只发一张表情，文字与表情分开。',
  speechUnavailable: '- 发送：一条消息只发一张表情，文字与表情分开。',
  footer: '- 不要：在严肃话题使用；不要连续刷同一张。'
});
