// 日报/周报的共享排版：同一份台账同时喂给文字消息与图片渲染。
//
// 为什么拆出来：图片和文字必须用同一套编号、标题与语言分流，否则
// 「图里第 ③ 条」和「原文链接第 ③ 条」会对不上。这里只做纯函数，
// 不发消息、不读配置、不调模型。

export const DIGEST_SUMMARY_CHARS = 40;

const CIRCLED = [...'①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳'];
const CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/gu;

export function localDayKey(date = new Date()) {
  const value = new Date(date);
  const pad = number => String(number).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

export function clipDigestSummary(text, max = DIGEST_SUMMARY_CHARS) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  const chars = [...value];
  return chars.length > max ? `${chars.slice(0, Math.max(1, max - 1)).join('')}…` : value;
}

export function clipText(value, max) {
  const chars = [...String(value ?? '').replace(/\s+/g, ' ').trim()];
  return chars.length > max ? `${chars.slice(0, Math.max(1, max - 1)).join('')}…` : chars.join('');
}

export function digestClock(value) {
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms)
    ? new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    : '';
}

function charsLength(value) {
  return [...String(value ?? '')].length;
}

/** CJK 判定：≥8 个 CJK 字符或 CJK 占比 ≥0.3 视为中文；否则英文。 */
export function cjkStats(text) {
  const value = String(text ?? '');
  const compact = value.replace(/\s+/g, '');
  const cjk = (value.match(CJK) ?? []).length;
  const total = [...compact].length;
  return { cjk, total, ratio: total ? cjk / total : 0 };
}

export function isChineseText(text) {
  const { cjk, ratio } = cjkStats(text);
  return cjk >= 8 || ratio >= 0.3;
}

/** 图片里不放 URL：正文中夹带的链接也去掉（链接另发一条文字）。 */
export function stripUrls(text) {
  return String(text ?? '')
    .replace(/https?:\/\/[^\s<>"'）)】。，；！？]+/gi, '')
    .replace(/\b(?:www\.)?[a-z0-9-]+\.(?:com|cn|net|org|tv|io|me|cc|jp|co)\/[^\s<>"'）)】。，；！？]*/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function escapeMd(text) {
  return String(text ?? '')
    .replace(/([\\`*_{}\[\]<>#|])/g, '\\$1')
    .replace(/^([-+>])/, '\\$1');
}

export function digestNumber(n) {
  return n >= 1 && n <= CIRCLED.length ? CIRCLED[n - 1] : `${n}.`;
}

/**
 * 语言分流后的展示正文。
 * - auto 仍沿用 40 字上限（既有语义，不放宽）；
 * - full/summary 的中文摘要与英文摘要放宽到 60 字；
 * - 中文短（≤80 字）直接给内容，中文长给摘要（无摘要回退内容截断）；
 * - 英文给中文摘要，无摘要只留标题（文字日报的链接另起一行）。
 */
export function routedBody({ detail = 'auto', title = '', content = '', summary = '' } = {}) {
  const text = String(content ?? '').replace(/\s+/g, ' ').trim();
  const short = String(summary ?? '').replace(/\s+/g, ' ').trim();
  const chinese = isChineseText(text || short || title);
  const summaryMax = detail === 'auto' ? DIGEST_SUMMARY_CHARS : 60;
  if (detail === 'summary') return clipText(short || text, summaryMax);
  if (!chinese) return clipText(short, summaryMax);
  if (charsLength(text) && charsLength(text) <= 80) {
    return clipText(text, detail === 'auto' ? DIGEST_SUMMARY_CHARS : 80);
  }
  if (short) return clipText(short, summaryMax);
  return clipText(text, detail === 'auto' ? DIGEST_SUMMARY_CHARS : 60);
}

function textOf(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** 索引块（`<id>|DYNAMIC_TYPE_AV|时间` 这类机器行）不能当摘要给用户看。 */
function looksIndexLike(text) {
  return /\|DYNAMIC_TYPE_/u.test(text) || /^\d{6,}\|/u.test(text);
}

function readableText(value) {
  const text = textOf(value);
  return text && !looksIndexLike(text) ? text : '';
}

function pickExcerpt(event, maxChars) {
  const payload = event?.payload ?? {};
  const texts = [...(payload.addedBlocks ?? []), ...(payload.modifiedBlocks ?? [])]
    .map(block => textOf(block?.new ?? block?.text))
    .filter(Boolean);
  const clean = texts.find(text => !looksIndexLike(text)) ?? texts[0] ?? '';
  if (!clean || !/[\p{L}\p{N}]/u.test(clean)) return '';
  return clipText(clean, maxChars);
}

function blockKey(block) {
  return String(block?.identity ?? block?.anchorPath ?? block?.link ?? block?.title ?? '');
}

function collectAdded(entry) {
  const added = new Map();
  for (const event of entry.events) {
    const at = digestClock(event.detectedAt);
    for (const block of event?.payload?.addedBlocks ?? []) {
      const key = blockKey(block);
      const previous = added.get(key);
      if (!previous || textOf(block.text).length > textOf(previous.text).length) {
        added.set(key, { ...block, at, url: textOf(block.link) || textOf(event.url) });
      }
    }
  }
  return added;
}

function collectModified(entry) {
  const modified = new Map();
  for (const event of entry.events) {
    const at = digestClock(event.detectedAt);
    for (const change of event?.payload?.modifiedBlocks ?? []) {
      const key = blockKey(change);
      modified.set(key, { ...change, at, url: textOf(change.link) || textOf(event.url) });
    }
  }
  return modified;
}

function changeNote(change) {
  const removed = clipText(change?.removed, 80);
  const added = clipText(change?.added, 80);
  const parts = [];
  if (removed) parts.push(`删除「${removed}」`);
  if (added) parts.push(`新增「${added}」`);
  return parts.length ? parts.join('；') : '内容调整';
}

function modifiedImageLines(change) {
  return [
    `原文：${stripUrls(clipText(change.old, 400))}`,
    `现在：${stripUrls(clipText(change.new, 400))}`,
    `变化：${stripUrls(changeNote(change?.change))}`
  ].filter(line => line.replace(/^[^：]+：/, '').trim());
}

function bodyFor({ detail, title, content, summary }) {
  return routedBody({ detail, title, content, summary });
}

function autoItem(event, detail, prefix) {
  const addedBlocks = event?.payload?.addedBlocks ?? [];
  const changes = event?.payload?.modifiedBlocks ?? [];
  // 列表页位移会把索引块排到前面；优先选可读块，选不到再用第一条。
  const added = addedBlocks.find(block => readableText(block?.text)) ?? addedBlocks[0] ?? null;
  const change = changes.find(item => readableText(item?.new)) ?? changes[0] ?? null;
  const block = added ?? change ?? null;
  const title = textOf(block?.title) || textOf(event?.title) || '订阅';
  const summary = textOf(event?.analysis?.summary);
  const content = change ? readableText(change.new) : readableText(block?.text);
  // 没有可读正文时回退到可读片段，避免整行只剩订阅名（摘要由 routedBody 自己兜底）。
  const bodyContent = content || (summary ? '' : pickExcerpt(event, 120));
  const body = bodyFor({ detail, title, content: bodyContent, summary });
  return {
    detail, title, time: digestClock(event?.detectedAt), prefix,
    url: textOf(block?.link) || textOf(event?.url),
    body, imageLines: change ? modifiedImageLines(change) : (body ? [stripUrls(body)] : [])
  };
}

function fullItems(entry, detail, name) {
  const added = collectAdded(entry);
  const modified = collectModified(entry);
  const items = [];
  for (const block of added.values()) {
    const title = textOf(block.title) || name || '订阅';
    const summary = textOf(entry.events[0]?.analysis?.summary);
    const body = bodyFor({ detail, title, content: textOf(block.text), summary });
    items.push({
      detail, title, time: block.at, url: textOf(block.url), body,
      imageLines: body ? [stripUrls(body)] : []
    });
  }
  for (const change of modified.values()) {
    const title = textOf(change.title) || name || '订阅';
    const summary = textOf(entry.events[0]?.analysis?.summary);
    items.push({
      detail, title, time: change.at, url: textOf(change.url),
      body: bodyFor({ detail, title, content: textOf(change.new), summary }),
      imageLines: modifiedImageLines(change), modified: true
    });
  }
  if (!items.length) {
    const first = entry.events[0];
    const title = textOf(first?.title) || name || '订阅';
    const summary = textOf(first?.analysis?.summary);
    const body = bodyFor({ detail, title, content: '', summary });
    items.push({ detail, title, time: digestClock(first?.detectedAt), url: textOf(first?.url),
      body, imageLines: body ? [stripUrls(body)] : [] });
  }
  return items;
}

function fullTextLines(item) {
  const prefix = item.modified ? '修改' : '新增';
  const lines = [`  ${prefix} ${item.time}：${item.title}`];
  if (item.modified) {
    const [oldLine, nowLine, noteLine] = item.imageLines;
    lines.push(`    ${oldLine}`, `    ${nowLine}`, `    ${noteLine}`);
  } else if (item.body) {
    lines.push(`    > ${item.body}`);
  }
  if (item.url) lines.push(`    链接：${item.url}`);
  return lines;
}

/**
 * 生成一份日报/周报台账。
 * 返回的 `items` 同时供图片与「原文链接」编号；`lines` 是文字版。
 */
export function buildDigestModel({
  events = [], now = new Date(), maxChars = 1500, destination = null, period = 'daily', overflowCount = 0
} = {}) {
  const weekly = period === 'weekly';
  const extra = Math.max(0, Number(overflowCount) || 0);
  const groups = new Map();
  for (const event of events) {
    const detail = event?.detail ?? 'auto';
    const linkKey = String(event?.url ?? '').trim() || String(event?.id ?? '');
    const key = detail === 'full'
      ? `full|${event?.subscriptionId ?? event?.title ?? ''}`
      : `${event?.subscriptionId ?? event?.title ?? ''}|${linkKey}`;
    const entry = groups.get(key) ?? { events: [], detail };
    entry.events.push(event);
    if (detail === 'full') entry.detail = 'full';
    groups.set(key, entry);
  }
  const total = groups.size + extra;
  const scopes = new Set([...groups.values()].map(entry => entry.events[0]?.scope?.id).filter(Boolean));
  const label = destination?.kind === 'personal'
    ? (weekly ? '个人订阅周报' : '个人订阅日报')
    : destination?.kind === 'owner'
      ? (weekly ? '私聊订阅周报' : '私聊订阅日报')
      : (weekly ? '群订阅周报' : '群订阅日报');
  const count = destination ? `${total} 条` : `${scopes.size} 个群，${total} 条`;
  const head = `📬 ${label} · ${localDayKey(now).slice(5)}（${count}）`;
  const budget = Math.max(200, Number(maxChars) || 1500);
  const lines = [head];
  const includedGroups = [];
  const items = [];
  let included = 0;
  let truncated = false;

  for (const entry of groups.values()) {
    const first = entry.events[0];
    const prefix = destination ? '' : first.scope?.kind === 'group' ? `[群 ${first.scope.id}] ` : '[Owner] ';
    const name = textOf(first?.title) || textOf(first?.subscriptionId) || '订阅';
    const group = { detail: entry.detail, name, prefix, items: [] };
    let groupLines;
    if (entry.detail === 'full') {
      group.items = fullItems(entry, entry.detail, name);
      groupLines = [`- ${prefix}${name}`];
      for (const item of group.items) groupLines.push(...fullTextLines(item));
    } else {
      group.items = [autoItem(first, entry.detail, prefix)];
      const item = group.items[0];
      groupLines = [`- ${prefix}${item.time} ${item.title}${item.body ? `：${item.body}` : ''}`];
      if (item.url) groupLines.push(`  ${item.url}`);
    }
    const pending = total - (included + 1);
    const reserve = pending > 0 ? `\n…另有 ${pending} 条未展开，可查看订阅事件` : '';
    if ([...lines, ...groupLines].join('\n').length + reserve.length > budget) {
      truncated = true;
      break;
    }
    lines.push(...groupLines);
    includedGroups.push(group);
    items.push(...group.items);
    included += 1;
  }
  if (total > included) lines.push(`…另有 ${total - included} 条未展开，可查看订阅事件`);
  const numbered = items.map((item, index) => ({ ...item, n: index + 1 }));
  const numberedGroups = [];
  let cursor = 0;
  for (const group of includedGroups) {
    numberedGroups.push({ ...group, items: numbered.slice(cursor, cursor + group.items.length) });
    cursor += group.items.length;
  }
  return {
    head, total, included, truncated, lines, label,
    period: weekly ? 'weekly' : 'daily',
    groups: numberedGroups, items: numbered,
    summary: null,
    overflow: Math.max(0, total - included)
  };
}

export function formatDigest(options = {}) {
  const model = buildDigestModel(options);
  return {
    text: model.lines.join('\n'),
    included: model.included,
    ...(model.truncated ? { truncated: true } : {}),
    model
  };
}

/**
 * 把模型生成的“标题 + 摘要”放在日报正文最前；图片/文字共用同一份 model。
 * 摘要失败时调用方不调用本函数，正文保持原样，不伪造摘要。
 */
export function applyDigestSummary(model, { headline = '', summary = '' } = {}) {
  const text = clipText(stripUrls(summary), 200);
  if (!text) return model;
  model.summary = { headline: clipText(stripUrls(headline), 30), summary: text };
  const summaryLines = [`摘要：${text}`];
  if (model.summary.headline) summaryLines.unshift(`标题：${model.summary.headline}`);
  model.lines = [model.lines[0], ...summaryLines, '', ...model.lines.slice(1)];
  return model;
}

/** 图片台账：只有编号 + 标题 + 内容/旧→新，不含任何 URL。 */
export function renderDigestMarkdown(model) {
  const blocks = [];
  if (model.summary?.summary) blocks.push(`摘要：${escapeMd(model.summary.summary)}`);
  for (const item of model.items ?? []) {
    const content = (item.imageLines ?? [])
      .map(line => stripUrls(line))
      .filter(Boolean)
      .map(line => escapeMd(line));
    blocks.push([`### ${digestNumber(item.n)} ${escapeMd(item.title)}`, ...content].join('\n\n'));
  }
  if (model.overflow > 0) blocks.push(`…另有 ${model.overflow} 条未展开`);
  return blocks.join('\n\n');
}

/** 图片后的文字：编号与图片一一对应的 URL 列表。 */
export function formatDigestLinks(model) {
  const withUrl = (model.items ?? []).filter(item => String(item.url ?? '').trim());
  const lines = ['原文链接'];
  if (!withUrl.length) return `${lines[0]}\n（本期无链接）`;
  for (const item of withUrl) lines.push(`${digestNumber(item.n)} ${item.url}`);
  return lines.join('\n');
}
