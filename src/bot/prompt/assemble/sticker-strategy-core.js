// 表情包策略提示共享装配核心。
//
// 只负责按活跃度档位做索引 clamp、sendMessageAvailable 分支与行序；
// 频率与各段文案由宿主 bundle 注入。共享核心不含平台/生产提示正文。

/**
 * @param {{frequencies: string[], header: string, selection: string, speechAvailable: string, speechUnavailable: string, footer: string}} texts
 */
export function createStickerStrategyHintBuilder(texts = {}) {
  const frequencies = Array.isArray(texts.frequencies) ? texts.frequencies : [];
  return function buildStickerStrategyHint(level = 1, { sendMessageAvailable = true } = {}) {
    const freq = frequencies[Math.min(3, Math.max(0, Number(level) || 0))] ?? '';
    const speechLine = sendMessageAvailable === false ? texts.speechUnavailable : texts.speechAvailable;
    return [
      texts.header,
      texts.applicable,
      ...(freq ? [`- ${freq}`] : ['- 频率：正常使用']),
      texts.selection,
      speechLine,
      texts.footer
    ].join('\n');
  };
}
