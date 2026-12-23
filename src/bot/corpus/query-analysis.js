// 查询分析与检索分词：与展示/建议路径共用的基础规范化保持兼容，
// 检索专用分词在此叠加可消融的标识符/子词扩展与查询特征提取。

const CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

/** 与既有 search.js 完全一致的规范化（NFKC、小写、标点/符号转空格）。 */
export function normalizeQuery(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 既有基础分词：CJK 重叠二元组、单字；拉丁/数字连续词；标点不产生词项。 */
export function tokenize(text) {
  const normalized = normalizeQuery(text);
  const terms = [];
  let run = '';
  let type = null;
  const flush = () => {
    if (!run) return;
    if (type === 'cjk') {
      if (run.length === 1) terms.push(run);
      else for (let i = 0; i < run.length - 1; i += 1) terms.push(run.slice(i, i + 2));
    } else {
      terms.push(run);
    }
    run = '';
    type = null;
  };
  for (const ch of normalized) {
    const next = CJK.test(ch) ? 'cjk' : /[a-z0-9]/.test(ch) ? 'word' : null;
    if (!next) { flush(); continue; }
    if (type && type !== next) flush();
    type = next;
    run += ch;
  }
  flush();
  return terms;
}

export const DEFAULT_SCORING = Object.freeze({
  identifierTerms: true,
  cjkUnigrams: false,
  k1: 1.2,
  b: 0.75,
  coverageWeight: 0,
  titleWeight: 0,
  identifierWeight: 0
});

const CAMEL_ID = /\b[a-z]+(?:[A-Z][a-z0-9]*)+\b/g;

function isAsciiAlnumCode(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isIdSeparatorCode(code) {
  return code === 46 || code === 95 || code === 58 || code === 47 || code === 45;
}

function* iterMultipartIds(raw) {
  const length = raw.length;
  let index = 0;
  while (index < length) {
    if (!isAsciiAlnumCode(raw.charCodeAt(index))) { index += 1; continue; }
    const start = index;
    while (index < length && isAsciiAlnumCode(raw.charCodeAt(index))) index += 1;
    let segments = 1;
    while (index + 1 < length
      && isIdSeparatorCode(raw.charCodeAt(index))
      && isAsciiAlnumCode(raw.charCodeAt(index + 1))) {
      index += 1;
      while (index < length && isAsciiAlnumCode(raw.charCodeAt(index))) index += 1;
      segments += 1;
    }
    if (segments >= 2) yield raw.slice(start, index);
  }
}

function* iterAlnumDigitWords(raw) {
  const length = raw.length;
  let index = 0;
  const isWordCode = (code) => code === 95 || isAsciiAlnumCode(code);
  while (index < length) {
    if (!isAsciiAlnumCode(raw.charCodeAt(index))) { index += 1; continue; }
    const start = index;
    let hasDigit = false;
    while (index < length && isAsciiAlnumCode(raw.charCodeAt(index))) {
      if (raw.charCodeAt(index) >= 48 && raw.charCodeAt(index) <= 57) hasDigit = true;
      index += 1;
    }
    if (!hasDigit) continue;
    const prev = start > 0 ? raw.charCodeAt(start - 1) : -1;
    const next = index < length ? raw.charCodeAt(index) : -1;
    if (!isWordCode(prev) && !isWordCode(next)) yield raw.slice(start, index);
  }
}

function splitCamel(part) {
  return part
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * 提取查询中的精确技术标识符/版本号/camelCase 名称，用于精确匹配与置信度。
 * 只依赖通用字符形态（分隔符、驼峰、字母数字混合），不维护业务专名表。
 */
export function extractIdentifiers(text) {
  const raw = String(text ?? '');
  const found = new Map(); // normalized -> { raw, normalized, kind }
  const add = (value, kind) => {
    const normalized = value.normalize('NFKC').toLowerCase();
    if (normalized.length < 2) return;
    if (!found.has(normalized)) found.set(normalized, { raw: value, normalized, kind });
  };
  for (const value of iterMultipartIds(raw)) {
    if (!/[A-Za-z]/.test(value) && !/\d/.test(value)) continue;
    add(value, /\d/.test(value) && /^\d+(?:\.\d+)+$/.test(value) ? 'version' : 'identifier');
  }
  for (const match of raw.matchAll(CAMEL_ID)) add(match[0], 'camel');
  for (const value of iterAlnumDigitWords(raw)) {
    // 纯短数字（例如单个数字）不当作必须精确匹配的标识符。
    if (/^\d+$/.test(value) && value.length < 2) continue;
    add(value, /^\d+$/.test(value) ? 'number' : 'alnum');
  }
  return [...found.values()];
}

function extractQuotedPhrases(text) {
  const raw = String(text ?? '');
  const phrases = [];
  for (const match of raw.matchAll(/["“”'‘’「」『』]([^"“”'‘’「」『』]{2,80})["“”'‘’「」『』]/gu)) {
    const normalized = normalizeQuery(match[1]);
    if (normalized) phrases.push({ raw: match[1], normalized });
  }
  return phrases;
}

/**
 * 检索专用分词：基础分词保持不变；按开关追加标识符/子词或 CJK 单字。
 * 可选开关关闭时输出必须与 tokenize(text) 完全一致。
 */
export function tokenizeSearch(text, options = {}) {
  const { identifierTerms = DEFAULT_SCORING.identifierTerms, cjkUnigrams = DEFAULT_SCORING.cjkUnigrams } = options;
  const base = tokenize(text);
  if (!identifierTerms && !cjkUnigrams) return base;
  const baseSet = new Set(base);
  const aux = new Set();

  if (cjkUnigrams) {
    const normalized = normalizeQuery(text);
    let run = '';
    const flush = () => {
      if (run.length >= 2) for (const ch of run) aux.add(ch);
      run = '';
    };
    for (const ch of normalized) {
      if (CJK.test(ch)) run += ch;
      else flush();
    }
    flush();
  }

  if (identifierTerms) {
    const raw = String(text ?? '');
    const addParts = (value, fullTerm = null) => {
      const normalizedValue = value.normalize('NFKC');
      const normalizedFull = normalizedValue.toLowerCase();
      if (fullTerm && !baseSet.has(normalizedFull)) aux.add(normalizedFull);
      const pieces = normalizedValue.split(/[._:/-]+/).filter(Boolean);
      for (const piece of pieces) {
        for (const part of splitCamel(piece)) {
          if (part.length < 2 && !/\d/.test(part)) continue;
          if (!baseSet.has(part)) aux.add(part);
        }
      }
    };
    for (const value of iterMultipartIds(raw)) addParts(value, value);
    for (const match of raw.matchAll(CAMEL_ID)) addParts(match[0], match[0]);
  }

  return aux.size ? base.concat([...aux]) : base;
}

/** 查询特征：基础词项、可选增强词项、标识符、引号短语与拉丁/数字词。 */
export function analyzeQuery(query, options = {}) {
  const raw = String(query ?? '');
  const normalized = normalizeQuery(raw);
  const terms = tokenizeSearch(raw, options);
  const queryTerms = [...new Set(terms)];
  const baseTerms = [...new Set(tokenize(raw))];
  const latinTerms = baseTerms.filter((term) => /^[a-z0-9]+$/.test(term));
  const identifiers = extractIdentifiers(raw);
  const phrases = extractQuotedPhrases(raw);
  return {
    raw,
    normalized,
    terms,
    queryTerms,
    baseTerms,
    latinTerms,
    identifiers,
    phrases
  };
}

/** 标识符是否出现在给定原文里（大小写不敏感，必要时比较规范化文本）。 */
export function textContainsIdentifier(text, identifier, normalizedText = null) {
  const raw = String(text ?? '').toLowerCase();
  if (raw.includes(identifier.normalized)) return true;
  if (identifier.normalized.includes('.') || identifier.normalized.includes(':') || identifier.normalized.includes('_') || identifier.normalized.includes('-') || identifier.normalized.includes('/')) {
    const normalized = normalizedText ?? normalizeQuery(text);
    return normalized.includes(normalizeQuery(identifier.raw));
  }
  return false;
}

export function textContainsPhrase(text, phrase, normalizedText = null) {
  const normalized = normalizedText ?? normalizeQuery(text);
  return normalized.includes(phrase.normalized);
}

/** 词项频次映射；调用方按需附加 length/uniqueTerms。 */
export function termFrequency(terms) {
  const tf = new Map();
  for (const term of terms) tf.set(term, (tf.get(term) ?? 0) + 1);
  return tf;
}

/** 检索/标题共用的分词后统计构造；仅共享统计字段，不拥有缓存。 */
export function tokenStats(text, terms) {
  const tf = termFrequency(terms);
  return { text, length: terms.length, uniqueTerms: [...tf.keys()], tf };
}

/** BM25 IDF 单一权威。 */
export function bm25Idf(documentCount, documentFrequency) {
  return Math.log(1 + (documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5));
}

/** 单次查询内按词项缓存 IDF；缓存作用域由调用方持有。 */
export function createIdfLookup(documentCount, df) {
  const cache = new Map();
  return (term) => {
    let value = cache.get(term);
    if (value === undefined) {
      value = bm25Idf(documentCount, df.get(term) ?? 0);
      cache.set(term, value);
    }
    return value;
  };
}

/** 原始 BM25 词项评分单一权威。 */
export function rawBm25Score(row, queryWeights, { k1, b, avgdl, idfOf }) {
  let rawScore = 0;
  for (const [term, weight] of queryWeights) {
    const tf = row.tf.get(term);
    if (!tf) continue;
    rawScore += weight * idfOf(term)
      * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * row.length) / (avgdl || 1))));
  }
  return rawScore;
}

/**
 * 共享词法完整评分：调用方传入各自标题统计、查询权重/特征、候选 DF/IDF
 * 与评分配置；rawScore 已计算时直接复用，不再重跑原始 BM25 循环。
 */
export function scoreLexicalRow({
  row, queryWeights, queryAnalysis, totals, scoring, k1, b, avgdl, idfOf, titleStats, rawScore = null,
}) {
  const resolvedK1 = k1 ?? scoring?.k1 ?? DEFAULT_SCORING.k1;
  const resolvedB = b ?? scoring?.b ?? DEFAULT_SCORING.b;
  const resolvedRaw = rawScore ?? rawBm25Score(row, queryWeights, {
    k1: resolvedK1, b: resolvedB, avgdl, idfOf,
  });
  if (resolvedRaw <= 0) return null;
  const {
    queryTerms = [...queryWeights.keys()], latinTerms = [], identifiers = [], phrases = [], normalized = '',
  } = queryAnalysis ?? {};
  const { latinSet = new Set(latinTerms), totalIdf = 0, totalLatinIdf = 0 } = totals ?? {};
  let chunkMatchedIdf = 0;
  let unionMatchedIdf = 0;
  let titleMatchedIdf = 0;
  let latinUnionIdf = 0;
  let matchedTermCount = 0;
  for (const term of queryTerms) {
    const inChunk = row.tf.has(term);
    const inTitle = titleStats.tf.has(term);
    if (inChunk) chunkMatchedIdf += idfOf(term);
    if (inTitle) titleMatchedIdf += idfOf(term);
    if (inChunk || inTitle) {
      unionMatchedIdf += idfOf(term);
      matchedTermCount += 1;
      if (latinSet.has(term)) latinUnionIdf += idfOf(term);
    }
  }
  let matchedIdentifiers = 0;
  for (const identifier of identifiers) {
    if (textContainsIdentifier(row.chunk.text, identifier)
      || (titleStats.text && textContainsIdentifier(titleStats.text, identifier, titleStats.normalized))) {
      matchedIdentifiers += 1;
    }
  }
  let phraseMatched = false;
  for (const phrase of phrases) {
    if (textContainsPhrase(row.chunk.text, phrase)
      || (titleStats.text && textContainsPhrase(titleStats.text, phrase, titleStats.normalized))) {
      phraseMatched = true;
      break;
    }
  }
  if (!phraseMatched && normalized.length >= 2 && titleStats.normalized.includes(normalized)) {
    phraseMatched = true;
  }
  const evidenceCoverage = totalIdf > 0 ? unionMatchedIdf / totalIdf : 0;
  const chunkCoverage = totalIdf > 0 ? chunkMatchedIdf / totalIdf : 0;
  const titleCoverage = totalIdf > 0 ? titleMatchedIdf / totalIdf : 0;
  const identifierCoverage = identifiers.length ? matchedIdentifiers / identifiers.length : 0;
  const latinCoverage = totalLatinIdf > 0 ? latinUnionIdf / totalLatinIdf : 0;
  const rawBm25Normalized = totalIdf > 0 ? resolvedRaw / (totalIdf * (resolvedK1 + 1)) : 0;
  let score = resolvedRaw;
  if (scoring?.coverageWeight > 0) score *= 1 + scoring.coverageWeight * evidenceCoverage;
  if (scoring?.titleWeight > 0) score *= 1 + scoring.titleWeight * titleCoverage;
  if (scoring?.identifierWeight > 0 && identifiers.length) {
    score *= 1 + scoring.identifierWeight * identifierCoverage;
  }
  return {
    score,
    rawScore: resolvedRaw,
    features: {
      evidenceCoverage,
      chunkCoverage,
      titleCoverage,
      queryTermCount: queryTerms.length,
      matchedTermCount,
      identifierCount: identifiers.length,
      identifierCoverage,
      latinTermCount: latinTerms.length,
      latinCoverage,
      phraseMatched,
      rawBm25Normalized,
    },
  };
}
