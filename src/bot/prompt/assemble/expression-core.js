// 表达协议段的条件装配共享核心。
//
// 只负责标题、visual 分支、scene 分支与行序；各分支文案由宿主 bundle 注入。

/**
 * @param {{scene?: 'group'|'private', visual?: boolean}} options
 * @param {{header?: string, shapeLines?: string[], noVisualLine?: string, speechPrivate?: string, speechGroup?: string, footerLine?: string}} texts
 */
export function composeExpressionProtocol({ scene = 'group', visual = true } = {}, texts = {}) {
  const lines = [String(texts.header ?? '【表达协议】')];
  if (visual) lines.push(...(Array.isArray(texts.shapeLines) ? texts.shapeLines : []));
  else lines.push(String(texts.noVisualLine ?? ''));
  lines.push(String(scene === 'private' ? texts.speechPrivate ?? '' : texts.speechGroup ?? ''));
  lines.push(String(texts.footerLine ?? ''));
  return lines.join('\n');
}
