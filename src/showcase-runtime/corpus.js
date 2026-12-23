// 公开演示版合成语料：全部为虚构示例，不包含真实个人或机构数据。
// 检索算法直接消费正式 src/bot/corpus/lexical-core.js#LexicalCoreIndex 与
// query-analysis.js（NFKC 规范化、CJK bigram/拉丁串分词、BM25/标识符特征）。

import { LexicalCoreIndex } from '../bot/corpus/lexical-core.js';
import {
  tokenize as formalTokenize,
  tokenizeSearch,
  analyzeQuery
} from '../bot/corpus/query-analysis.js';

const CORPUS_ITEMS = [
  {
    id: 'doc-refund',
    title: '工作坊通票退款与改期说明',
    source: 'handbook/refunds',
    tags: ['退款', '通票', '改期'],
    text: '本文件为虚构演示资料，仅用于展示合成语料检索，不代表任何真实机构的政策。合成工作坊通票的退款期限为购买后 14 天内，在此期间可申请全额退款；超过 14 天后不可退款，但仍可在开课前 48 小时申请改期一次。改期仅限同一系列工作坊，逾期或已使用通票的申请不予受理。'
  },
  {
    id: 'doc-shipping',
    title: '标准物料包配送说明',
    source: 'handbook/shipping',
    tags: ['配送', '物料包'],
    text: '本文件为虚构演示资料。标准物料包在确认订单后 3 个工作日内发出；合成偏远地区因配送路线不同，需额外增加 2 个工作日。发出后可在演示订单页查看合成物流单号，本资料不包含任何真实地址、快递公司或个人信息。'
  },
  {
    id: 'doc-schedule',
    title: '2026 春季工作坊日程与场地',
    source: 'handbook/schedule',
    tags: ['日程', '场地', '工作坊'],
    text: '本文件为虚构演示资料，所述日期与场地均为合成示例。2026 春季工作坊分为 A 期与 B 期：A 期于 3 月 14 日至 15 日举行，B 期于 4 月 11 日至 12 日举行。两期活动均在合成会场 Hall-2 举办，具体签到时间以演示通知为准。'
  },
  {
    id: 'doc-access',
    title: '入场签到与通行证规则',
    source: 'handbook/access',
    tags: ['签到', '通行证', '入场'],
    text: '本文件为虚构演示资料。参与者凭注册邮箱收到的合成二维码在 Hall-2 入口签到，每张通行证可携带 1 名同行者入场。通行证仅限本人使用且不可转让，请勿向他人转发二维码；如二维码无法识别，可在入口旁的合成服务台登记处理。'
  },
  {
    id: 'doc-billing',
    title: '发票开具与报销凭证说明',
    source: 'handbook/billing',
    tags: ['发票', '报销', '凭证'],
    text: '本文件为虚构演示资料，不构成真实财务或税务凭证说明。合成活动结束后 5 个工作日内，系统会按订单开具电子发票；报销凭证包含订单号与发票编号两项信息，可在演示账户中下载。若需修改发票抬头，请在开票前通过合成表单提交申请。'
  },
  {
    id: 'doc-equipment',
    title: '现场设备与网络提示',
    source: 'handbook/equipment',
    tags: ['设备', '网络', '现场'],
    text: '本文件为虚构演示资料。工作坊现场提供合成 Wi-Fi，网络名称（SSID）为 AMADEUS-DEMO，仅供当天演示使用。请自备笔记本电脑与电源适配器，并提前为设备充电；现场不提供外接显示器、充电宝或备用电脑，也不保证合成网络能访问外部互联网。'
  }
];

export const SYNTHETIC_CORPUS = Object.freeze(
  CORPUS_ITEMS.map(doc => Object.freeze({
    ...doc,
    tags: Object.freeze([...doc.tags])
  }))
);

/**
 * 文本分词：复用正式 query-analysis.js#tokenize
 * （NFKC 规范化、小写、CJK 重叠二元组/单字、拉丁/数字连续串）。
 */
export function tokenize(text) {
  if (typeof text !== 'string' || !text) return [];
  return formalTokenize(text);
}

const MAX_SEARCH_LIMIT = 50;

function documentText(doc) {
  const tags = Array.isArray(doc?.tags) ? doc.tags.join(' ') : '';
  return [doc?.title, tags, doc?.text, doc?.source]
    .filter(part => typeof part === 'string' && part)
    .join(' ');
}

/**
 * 将合成文档映射为正式 LexicalCoreIndex 的 items/chunks。
 * 每份合成文档视为一个 administered/official 条目与单个 chunk；
 * 条目文本包含 title/tags/text/source，保持既有合成语料可检索字段。
 */
function buildSyntheticLexicalIndex(corpus) {
  const docsByItemId = new Map();
  const items = [];
  const chunks = [];
  for (const doc of corpus) {
    const itemId = String(doc?.id ?? '');
    docsByItemId.set(itemId, doc ?? {});
    const text = documentText(doc);
    items.push({
      itemId,
      docId: itemId,
      title: doc?.title,
      text,
      identity: 'administered',
      authority: 'official',
      status: 'active',
      effectiveUntil: null
    });
    chunks.push({
      chunkId: `${itemId}#chunk0`,
      itemId,
      ordinal: 0,
      charStart: 0,
      charEnd: text.length,
      text
    });
  }
  const index = new LexicalCoreIndex({ items, chunks });
  return { index, docsByItemId };
}

/**
 * 正式词法核心检索：实际调用 LexicalCoreIndex#rankItems（BM25 + 查询分析）。
 * 返回 score > 0 的结果，按 score 降序、id 升序稳定排序（由正式排序契约保证）。
 */
export function searchCorpus(query, { limit = 5, corpus = SYNTHETIC_CORPUS } = {}) {
  if (typeof query !== 'string' || !query.trim()) return [];
  if (!Array.isArray(corpus) || corpus.length === 0) return [];

  const numericLimit = Number.isFinite(limit) ? Math.floor(limit) : 5;
  if (numericLimit <= 0) return [];
  const maxResults = Math.min(numericLimit, MAX_SEARCH_LIMIT, corpus.length);

  const { index, docsByItemId } = buildSyntheticLexicalIndex(corpus);
  const queryTerms = analyzeQuery(query, index.scoring).queryTerms;
  if (queryTerms.length === 0) return [];

  const ranking = index.rankItems(query, { topK: maxResults });
  const results = [];
  for (const row of ranking) {
    if (!(row.score > 0)) continue;
    const doc = docsByItemId.get(String(row.itemId)) ?? {};
    const rowTokens = new Set(tokenizeSearch(String(row.chunk?.text ?? documentText(doc)), index.scoring));
    const matchedTerms = queryTerms.filter(term => rowTokens.has(term));
    results.push({
      id: doc.id,
      title: doc.title,
      source: doc.source,
      text: doc.text,
      score: row.score,
      matchedTerms
    });
  }
  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const left = String(a.id ?? '');
    const right = String(b.id ?? '');
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  });
  return results.slice(0, maxResults);
}

function createAbortError() {
  const error = new Error('合成语料检索已取消');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason && typeof reason === 'object') throw reason;
  throw createAbortError();
}

function clampMaxItems(maxItems) {
  if (!Number.isInteger(maxItems)) return 5;
  return Math.max(1, Math.min(20, maxItems));
}

function toProviderItems(results) {
  return results.map(({ id, title, source, text, score }) => ({ id, title, source, text, score }));
}

/**
 * 创建可直接交给 shared agent-runtime 的检索提供器。
 * onSearch 在搜索完成后收到结果副本；回调异常原样抛出，取消时改为抛出取消原因。
 */
export function createCorpusRetrievalProvider({ corpus = SYNTHETIC_CORPUS, onSearch = null } = {}) {
  return {
    search: async ({ query = '', messages = [], signal = null, maxItems = 5 } = {}) => {
      throwIfAborted(signal);
      const limit = clampMaxItems(maxItems);
      const results = searchCorpus(query, { limit, corpus });
      throwIfAborted(signal);

      const items = toProviderItems(results);
      if (typeof onSearch === 'function') {
        const copyForCallback = items.map(item => ({ ...item }));
        try {
          await onSearch({ query, items: copyForCallback, signal });
        } catch (error) {
          throwIfAborted(signal);
          throw error;
        }
        throwIfAborted(signal);
      }
      return items;
    }
  };
}
