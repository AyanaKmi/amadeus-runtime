// Pure human-readable citation label shared by formal Corpus citations and
// temporary/multi-source RAG citations. Kept under capabilities so lower-level
// RAG modules do not import product-corpus state.
const clean = (text, max) => String(text ?? '').replace(/[\r\n\t[\]【】<>\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);

export function citationLabel({ title, org, importedAt } = {}) {
  const time = typeof importedAt === 'string' ? Date.parse(importedAt) : NaN;
  const date = Number.isFinite(time)
    ? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(time)
    : '未知';
  return `【来源：${clean(title, 80) || clean(org, 60) || '资料库'}｜信息录入时间：${date}】`;
}
