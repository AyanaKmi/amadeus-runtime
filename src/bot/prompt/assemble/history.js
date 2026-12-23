const IMAGE_PLACEHOLDERS = /\[图片\](?:[ \t]*\[图片\])+/g;

/** Compact historical presentation while retaining the original message identifiers. */
export function compactHistoryText(text, replyId) {
  const value = String(text ?? '').replace(IMAGE_PLACEHOLDERS, images =>
    `[图片 ×${images.match(/\[图片\]/g).length}]`);
  if (!/^-?\d+$/.test(String(replyId ?? '')) || !/^\[引用(?: |消息\])/.test(value)) return value;
  let depth = 0;
  for (let index = 0; index < value.length; index++) {
    if (value[index] === '[') depth++;
    if (value[index] === ']' && --depth === 0) {
      const quote = Array.from(value.slice(0, index + 1));
      if (quote.length <= 120) return value;
      return `[引用 #${replyId}]「${quote.slice(4, 117).join('')}…」 ${value.slice(index + 1)}`;
    }
  }
  return value;
}

export function renderHistoryRows(rows, { compact = true } = {}) {
  let previousMinute = null;
  return rows.map(({ minute, line }) => {
    const showTime = !compact || minute !== previousMinute;
    previousMinute = minute;
    return showTime ? `[${minute}] ${line}` : `  ${line}`;
  }).join('\n');
}

/** Find the smallest oldest-prefix removal that fits, preserving the recent floor. */
export function fitHistoryRows(rows, { minRecentMessages, render, fits }) {
  const maxDropped = Math.max(0, rows.length - minRecentMessages);
  if (!maxDropped) return null;
  let low = 1;
  let high = maxDropped;
  let best = null;
  while (low <= high) {
    const dropped = Math.floor((low + high) / 2);
    const retained = rows.slice(dropped);
    const rendered = render(retained, dropped);
    if (fits(rendered)) {
      best = { retained, rendered, dropped };
      high = dropped - 1;
    } else {
      low = dropped + 1;
    }
  }
  // The send guard handles a remaining overflow once only the protected suffix is left.
  if (best) return best;
  const retained = rows.slice(maxDropped);
  return { retained, rendered: render(retained, maxDropped), dropped: maxDropped };
}
