// 展示文本归一化（纯函数、无 IO、无依赖）：
// 把日期/时钟/相对时间等“展示口径”前缀与语义正文分开。
// detect.js 与适配器共用这一份契约，避免各自复制正则后行为漂移。

const RELATIVE_PREFIX_SOURCE = String.raw`(?:\d+\s*(?:秒|分钟|分|小时|天|周|月|年)\s*前|\d+\s*(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\s+ago|刚刚|just now)`;

/** 相对时间前缀（不含后续空白/分隔符），与历史 detect/web-html 覆盖范围一致。 */
export const RELATIVE_TIME_PREFIX = new RegExp(`^${RELATIVE_PREFIX_SOURCE}`, 'i');
// 历史 stripDisplayTime 的口径：仅当前缀后面紧跟空白时才剥离。
const RELATIVE_TIME_PREFIX_SPACED = new RegExp(`^${RELATIVE_PREFIX_SOURCE}\\s+`, 'i');

// 列表页常见的展示前缀：日期 / 时钟 / 相对时间。它们属于展示口径，不是正文。
// 只有“前缀 + 分隔符 + 仍有正文”才剥离；整块只有日期、或中文里紧贴正文的词不动。
const FULL_DATE_PREFIX = /^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?/;
const CLOCK_PREFIX = /^(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?/;
const DISPLAY_SEPARATOR = /^[\s\]）)·|,，、—–-]+/;

/**
 * 把块文本拆成展示前缀与语义正文。
 * 语义与 web-html 原 splitDisplayText 完全一致：按日期 → 相对时间 → 时钟顺序循环剥离，
 * 每一段都必须“前缀 + 分隔符 + 仍有非空正文”。
 */
export function splitDisplayTimePrefix(text) {
  const value = String(text ?? '');
  let rest = value;
  let display = '';
  for (;;) {
    const token = FULL_DATE_PREFIX.exec(rest) ?? RELATIVE_TIME_PREFIX.exec(rest) ?? CLOCK_PREFIX.exec(rest);
    if (!token) break;
    const afterToken = rest.slice(token[0].length);
    const separator = DISPLAY_SEPARATOR.exec(afterToken);
    if (!separator) break;
    const next = afterToken.slice(separator[0].length);
    if (!next.trim()) break;
    display += token[0] + separator[0];
    rest = next;
  }
  return { displayText: display.trim(), contentText: rest.trim() };
}

/**
 * 去掉展示时间前缀。
 *
 * 兼容历史 detect.js 语义：
 * - `displayTime === undefined`：回退剥离文本开头的相对时间（要求后随空白）；
 * - 显式传入 displayTime（包括空串/纯空白）：只剥 `${displayTime} `，
 *   空串/纯空白不回退相对时间正则，避免把正文里的“3 小时前…”误当展示前缀。
 */
export function stripDisplayTime(text, displayTime) {
  const value = String(text ?? '');
  if (displayTime === undefined) return value.replace(RELATIVE_TIME_PREFIX_SPACED, '');
  const explicit = String(displayTime ?? '');
  const prefix = explicit.trim() ? `${explicit} ` : '';
  return prefix && value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

/**
 * 块的语义正文：
 * 1. 适配器已给出 contentText 时直接采用；
 * 2. 否则有显式 displayTime 时只按 displayTime 剥离（保留“不回退”语义）；
 * 3. 否则按完整展示前缀规则拆分，未拆出展示前缀时保留原文。
 */
export function semanticTextOf(block) {
  if (block === null || block === undefined) return '';
  if (typeof block !== 'object') return String(block);
  if (block.contentText !== undefined && block.contentText !== null) return String(block.contentText);
  const text = String(block.text ?? '');
  if (block.displayTime !== undefined) return stripDisplayTime(text, block.displayTime);
  const split = splitDisplayTimePrefix(text);
  return split.displayText ? split.contentText : text;
}
