// 变更检测：只回答"变了什么"，不判断"意味着什么"（设计 §5.1 / 策略 2）。
//
// 纯函数，无 IO、无时间依赖：输入是"上一版块集合 + 这一版块集合"，输出是差异描述。
// 这样检测层可以脱离调度器和数据库单独测试，也不会把网络抖动带进判定逻辑。

import { createHash } from 'node:crypto';
import { semanticTextOf, stripDisplayTime } from './text-normalize.js';

// 展示时间前缀归一化与适配器共用同一契约；保留 detect.js 导出兼容旧读取方。
export { stripDisplayTime };

export const NORMALIZE_VERSION = 1;
// 块模型版本：web-html / mediawiki 从“位置锚点”切换到“稳定身份”时递增。
// 旧快照没有这个字段，service 会按 Source 做一次 rebase，避免把整页读成新增/删除。
export const BLOCK_MODEL_VERSION = 2;
// 内容 Hash 归一化版本：有展示前缀（日期/相对时间）剥离、Hash 覆盖语义正文时递增。
// 版本不一致的旧快照同样走 rebase，避免升级后把“日期前缀不再参与 Hash”读成一整轮修改。
export const CONTENT_HASH_VERSION = 2;

/** 字符二元组 Dice 相似度（0–1）。用于区分"真修改"与"源站把标题/正文换了个位置"。 */
export function textSimilarity(a, b) {
  const left = String(a ?? '').replace(/\s+/g, '');
  const right = String(b ?? '').replace(/\s+/g, '');
  if (!left && !right) return 1;
  if (!left || !right) return 0;
  const grams = new Map();
  for (let i = 0; i < left.length - 1; i++) {
    const gram = left.slice(i, i + 2);
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
  }
  let overlap = 0;
  let rightTotal = 0;
  for (let i = 0; i < right.length - 1; i++) {
    const gram = right.slice(i, i + 2);
    rightTotal += 1;
    const count = grams.get(gram) ?? 0;
    if (count > 0) { overlap += 1; grams.set(gram, count - 1); }
  }
  return (2 * overlap) / (left.length - 1 + rightTotal || 1);
}

/** 旧→新的最小差异：公共前后缀之外只留变段，供日报显示"把什么改成了什么"。 */
export function diffSpans(oldText, newText) {
  const before = [...String(oldText ?? '')];
  const after = [...String(newText ?? '')];
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix
    && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
  return {
    removed: before.slice(prefix, before.length - suffix).join(''),
    added: after.slice(prefix, after.length - suffix).join('')
  };
}

/**
 * 相对时间变化判定：去掉“N 小时前 / 刚刚”等展示时间后，旧文与新文相同。
 * 只处理明确的展示时间前缀，不碰“今天/昨天”等可能承载正文语义的词。
 */
export function isTimeOnlyChange({
  old: oldText, new: newText, oldDisplayTime, newDisplayTime, oldContentText, newContentText
} = {}) {
  return semanticTextOf({ text: oldText, displayTime: oldDisplayTime, contentText: oldContentText })
    === semanticTextOf({ text: newText, displayTime: newDisplayTime, contentText: newContentText });
}

/**
 * 源站重排判定：RSS 的正文块偶尔在"标题"和"正文"之间来回换。
 * 这种变化不是作者修改，只是源站把同一内容换了表示位置。
 * 判据：相似度低 + 一边是短标题、另一边是正文；或其中一边就是 item title。
 * 索引块（role=index）在 service 里已排除，这里不重复处理。
 */
export function isChurnChange({ old: oldText, new: newText, title = '' } = {}) {
  const oldValue = String(oldText ?? '');
  const newValue = String(newText ?? '');
  if (textSimilarity(oldValue, newValue) >= 0.35) return false;
  const normalize = text => String(text ?? '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
  const titleKey = normalize(title);
  if (titleKey && titleKey.length >= 4
    && (normalize(oldValue) === titleKey || normalize(newValue) === titleKey)) return true;
  const oldLen = [...oldValue].length;
  const newLen = [...newValue].length;
  // 标题通常很短、正文明显更长；相似度已经确认两者不是同一段文字的微调。
  return (Math.min(oldLen, newLen) <= 20 && Math.max(oldLen, newLen) >= 30)
    || (Math.min(oldLen, newLen) <= 10 && Math.max(oldLen, newLen) >= 12);
}

/** 块级集合差：优先按稳定 `identity` 对齐，旧块没有 identity 时才回退 anchorPath。
 *
 *  为什么不能只用 anchorPath：web-html / mediawiki 的旧 anchor 是“文档顺序下标”，
 *  列表顶部插入一条会让后面所有块整体位移，一次检查读成 N 条修改。identity 由
 *  适配器从链接/原生 ID/稳定属性给出，位置只用于展示和诊断。
 *
 *  差异里带上 `title`（条目标题）—— 关键词规则必须能匹配标题，
 *  否则"SUMMER SALE"这类只出现在标题里的内容会绕过 exclude。
 */
export function diffBlocks(previous, current) {
  const prev = previous ?? [];
  const next = current ?? [];
  const matchedPrev = new Set();
  const matchedNext = new Set();
  const pairs = [];

  // 第一轮：稳定身份精确匹配。双方都有 identity 时只认 identity；
  // 不拿位置兜底，避免“换了链接/身份”被误判成同一条内容修改。
  const prevByIdentity = new Map();
  for (const block of prev) {
    const identity = String(block?.identity ?? '');
    if (!identity) continue;
    if (!prevByIdentity.has(identity)) prevByIdentity.set(identity, []);
    prevByIdentity.get(identity).push(block);
  }
  for (const block of next) {
    const identity = String(block?.identity ?? '');
    if (!identity) continue;
    const candidates = prevByIdentity.get(identity);
    if (!candidates?.length) continue;
    const before = candidates.find(item => !matchedPrev.has(item));
    if (!before) continue;
    matchedPrev.add(before);
    matchedNext.add(block);
    pairs.push([before, block]);
  }

  // 第二轮：旧快照没有 identity，或适配器没有稳定身份时，按 anchorPath 对齐。
  // 双方都有 identity 但不同，则不能按位置兜底。
  const prevByAnchor = new Map();
  for (const block of prev) {
    if (matchedPrev.has(block)) continue;
    const anchor = String(block?.anchorPath ?? '');
    if (!anchor || prevByAnchor.has(anchor)) continue;
    prevByAnchor.set(anchor, block);
  }
  for (const block of next) {
    if (matchedNext.has(block)) continue;
    const anchor = String(block?.anchorPath ?? '');
    if (!anchor) continue;
    const before = prevByAnchor.get(anchor);
    if (!before || matchedPrev.has(before)) continue;
    // 两边都有身份但身份不同：位置相同也不代表同一条内容。
    if (block?.identity && before?.identity && String(block.identity) !== String(before.identity)) continue;
    matchedPrev.add(before);
    matchedNext.add(block);
    pairs.push([before, block]);
  }

  const added = next.filter(block => !matchedNext.has(block));
  const removed = prev.filter(block => !matchedPrev.has(block));
  // `missing` = “本次未观察到”，不等于来源删除；默认只做诊断，不产删除事件。
  // `removed` 保留原名作为读别名（历史消费者仍在用）。
  const missing = removed.map(block => ({
    ...(block?.identity ? { identity: String(block.identity) } : {}),
    ...(block?.title ? { title: String(block.title) } : {}),
    ...(block?.link ? { link: String(block.link) } : {}),
    ...(block?.lastSeenAt ? { lastSeenAt: String(block.lastSeenAt) } : {}),
    reason: 'not-observed'
  }));
  const modified = [];
  const suppressed = [];
  // 展示字段（日期/相对时间前缀）不进入内容比较：
  // contentText > 显式 displayTime > 文本展示前缀拆分（与适配器同一契约）。
  for (const [before, block] of pairs) {
    const beforeHash = String(before?.contentHash ?? before?.hash ?? '');
    const afterHash = String(block?.contentHash ?? block?.hash ?? '');
    if (beforeHash === afterHash) continue;
    const anchor = String(block?.anchorPath ?? before?.anchorPath ?? '');
    const beforeSemantic = semanticTextOf(before);
    const afterSemantic = semanticTextOf(block);
    // 只改展示时间（相对时间、日期、时钟前缀）的块按“无变化”处理：
    // 不依赖某个适配器的 anchorPath，任何非索引块都不能因展示口径产假事件。
    if (block.role !== 'index' && before.role !== 'index' && beforeSemantic === afterSemantic) {
      suppressed.push({
        anchorPath: anchor,
        identity: block.identity ?? '',
        old: before.text,
        new: block.text,
        reason: 'display-time-only'
      });
      continue;
    }
    modified.push({
      anchorPath: anchor,
      identity: block.identity ?? '',
      contentHash: String(block?.contentHash ?? block?.hash ?? ''),
      old: before.text,
      new: block.text,
      title: block.title ?? '',
      role: block.role ?? '',
      // 类型跟着变更走：事件过滤（filter.kinds）要能判断"这条改动是什么类型"。
      kind: block.kind ?? '',
      // 最小差异：日报用它显示"把什么改成了什么"；日期/展示前缀不参与比较。
      spans: diffSpans(beforeSemantic, afterSemantic),
      // 条目网址随块走：投递时优先用它，源地址只作回退。
      ...(block.link ? { link: block.link } : {})
    });
  }
  const diff = {
    added, modified, removed, missing,
    unchanged: added.length === 0 && modified.length === 0 && removed.length === 0
  };
  // 诊断字段不进入可枚举输出，保持既有 diff 形状 / 序列化兼容。
  Object.defineProperty(diff, 'suppressed', { value: suppressed, enumerable: false });
  return diff;
}

/**
 * 决定这些差异要不要成为事件。
 * 阈值来自 detect.minAddedBlocks / minModifiedBlocks：只记录不推送由 policy 层再判一次。
 */
export function classify({ diff, firstRun = false, detect = {} }) {
  if (firstRun) return { type: null, reason: 'baseline', detail: '首次抓取只建基线，不产生事件' };
  if (diff.unchanged) return { type: null, reason: 'no-change' };
  const minAdded = Number.isInteger(detect.minAddedBlocks) ? detect.minAddedBlocks : 1;
  const minModified = Number.isInteger(detect.minModifiedBlocks) ? detect.minModifiedBlocks : 1;
  if (diff.added.length < minAdded && diff.modified.length < minModified) {
    return { type: null, reason: 'below-threshold', detail: `added=${diff.added.length} modified=${diff.modified.length}` };
  }
  if (diff.modified.length >= minModified && diff.added.length < minAdded) return { type: 'CONTENT_BLOCK_MODIFIED' };
  if (diff.added.length >= minAdded) return { type: 'CONTENT_BLOCK_ADDED' };
  return { type: 'CONTENT_BLOCK_MODIFIED' };
}

/**
 * 独立纯入口：旧块集合 + 新块集合 + 规则 → 差异与判定。
 * 不依赖 store/service/IO，调用方自行决定基线 rebase 等业务策略。
 */
export function evaluateChange({ previousBlocks = [], currentBlocks = [], firstRun = false, detect = {} } = {}) {
  const diff = diffBlocks(previousBlocks, currentBlocks);
  const verdict = classify({ diff, firstRun, detect });
  return { diff, verdict };
}

/** 去重键：同一次变化只应产生一条事件。 */
export function dedupeKey({ subscriptionId, sourceId, type, anchorHint = '', snapshotId = '' }) {
  return createHash('sha1')
    .update([subscriptionId, sourceId, type, anchorHint, snapshotId].join('\u0000'))
    .digest('hex');
}

/**
 * 关键词打分（policy 层）：黑名单命中是**否决**（excluded=true，与 minPriority 无关），
 * 白名单命中按权重加成。返回 0–100 的整数，不含 deliver.priority（那一条在服务层最后合并）。
 *
 * 为什么黑名单要独立成 excluded：若只把它压成 score=0，那么 minPriority=0
 * （"什么都想知道"这种合理设置）会让排除规则完全失效。
 */
export function scoreEvent({ text = '', policy = {} }) {
  const keywords = policy.keywords ?? {};
  const haystack = String(text).toLowerCase();
  const weight = Number.isInteger(keywords.weight) ? keywords.weight : 20;

  for (const pattern of keywords.exclude ?? []) {
    if (safeTest(pattern, haystack)) return { score: 0, excluded: true, reason: `excluded:${pattern}` };
  }
  let score = 0;
  const matched = [];
  for (const pattern of keywords.include ?? []) {
    if (safeTest(pattern, haystack)) { score += weight; matched.push(pattern); }
  }
  return { score: Math.min(score, 100), excluded: false, matched };
}

function safeTest(pattern, haystack) {
  try { return new RegExp(pattern, 'i').test(haystack); } catch { return false; }
}
