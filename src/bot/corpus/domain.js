// 领域配置：把“分类 + 范围维度 + 默认导入参数”从代码枚举变成一张表。
//
// 设计约束：
//   - 本文件无依赖（不 import schema/service），避免循环；
//   - 旧分类 game/cert/concept/other 全部保留，老数据不迁移；
//   - 维度只做“允许键”校验，具体值仍是字符串。

const BASE = ['version', 'platform', 'region', 'year', 'batch', 'product', 'brand', 'model', 'season', 'audience'];

export const DOMAINS = Object.freeze({
  game: {
    key: 'game',
    name: '游戏',
    description: '一款游戏一个主题；按版本/平台/地区区分',
    dimensions: ['version', 'platform', 'region', 'year'],
    defaultItemType: 'versioned',
    defaultStaleAfterHours: 2160,
    authorityHints: ['official', 'first_party', 'media'],
    keywords: ['版本', '技能', '赛季', '匹配', '副本', '皮肤', '更新', '职业', '装备'],
    weights: { w1: 0.62, w2: 0.18, w3: 0.15, w4: 0.05 }
  },
  tech: {
    key: 'tech',
    name: '科技',
    description: '一条产品线一个主题；按产品/版本/地区区分',
    dimensions: ['product', 'version', 'region', 'year'],
    defaultItemType: 'versioned',
    defaultStaleAfterHours: 1440,
    authorityHints: ['official', 'first_party', 'media'],
    keywords: ['手机', '芯片', '系统', '固件', '电脑', '处理器', '显卡', '产品', '科技', '参数'],
    weights: { w1: 0.58, w2: 0.22, w3: 0.15, w4: 0.05 }
  },
  life: {
    key: 'life',
    name: '生活知识',
    description: '健康/烹饪/旅行/家居分开建主题；按地区/季节/人群区分',
    dimensions: ['region', 'season', 'audience', 'year'],
    defaultItemType: 'concept',
    defaultStaleAfterHours: 4320,
    authorityHints: ['official', 'first_party', 'media', 'community'],
    keywords: ['健康', '饮食', '烹饪', '旅行', '家居', '睡眠', '运动', '养生', '生活'],
    weights: { w1: 0.55, w2: 0.15, w3: 0.25, w4: 0.05 }
  },
  auto: {
    key: 'auto',
    name: '汽车',
    description: '品牌+车型一个主题；按年款/地区区分',
    dimensions: ['brand', 'model', 'year', 'region'],
    defaultItemType: 'versioned',
    defaultStaleAfterHours: 2160,
    authorityHints: ['official', 'first_party', 'media'],
    keywords: ['汽车', '车型', '年款', '保养', '油耗', '发动机', '电池', '品牌', '试驾'],
    weights: { w1: 0.55, w2: 0.25, w3: 0.15, w4: 0.05 }
  },
  cert: {
    key: 'cert',
    name: '考试/认证',
    description: '一项考试一个主题；按地区/年度区分',
    dimensions: ['region', 'year'],
    defaultItemType: 'policy',
    defaultStaleAfterHours: 720,
    authorityHints: ['official', 'first_party'],
    keywords: ['考试', '报名', '大纲', '证书', '认证', '成绩', '补考', '截止', '费用'],
    weights: { w1: 0.55, w2: 0.25, w3: 0.15, w4: 0.05 }
  },
  concept: {
    key: 'concept',
    name: '概念/机制',
    description: '跨版本的机制、参数、术语',
    dimensions: ['version', 'platform', 'region', 'year', 'batch'],
    defaultItemType: 'concept',
    defaultStaleAfterHours: 4320,
    authorityHints: ['official', 'first_party', 'media'],
    keywords: ['冷却', '射程', '机制', '公式', '数值'],
    weights: { w1: 0.6, w2: 0.2, w3: 0.15, w4: 0.05 }
  },
  other: {
    key: 'other',
    name: '其它',
    description: '未分类；允许全部范围维度',
    dimensions: [...BASE],
    defaultItemType: 'concept',
    defaultStaleAfterHours: 4320,
    authorityHints: ['official', 'first_party', 'media', 'community'],
    keywords: [],
    weights: { w1: 0.6, w2: 0.2, w3: 0.15, w4: 0.05 }
  }
});

export const DOMAIN_KEYS = Object.freeze(Object.keys(DOMAINS));
export const ALL_SCOPE_DIMENSIONS = Object.freeze([...new Set(Object.values(DOMAINS).flatMap((domain) => domain.dimensions))]);

export function getDomain(key) {
  return DOMAINS[key] ?? DOMAINS.other;
}

export function listDomains() {
  return DOMAIN_KEYS.map((key) => {
    const domain = DOMAINS[key];
    return {
      ...domain,
      dimensions: [...domain.dimensions],
      keywords: [...(domain.keywords ?? [])],
      weights: { ...domain.weights }
    };
  });
}

export function dimensionsFor(key) {
  return [...getDomain(key).dimensions];
}

/**
 * 按领域校验 scope：键必须属于该领域；空值丢弃。
 * 返回 {ok, invalid, scope}；不抛错，由调用方决定错误形状。
 */
export function scopeForDomain(scope, key) {
  const allowed = new Set(getDomain(key).dimensions);
  const invalid = [];
  const clean = {};
  for (const [dim, value] of Object.entries(scope ?? {})) {
    if (!ALL_SCOPE_DIMENSIONS.includes(dim) || !allowed.has(dim)) {
      invalid.push(dim);
      continue;
    }
    if (value === undefined || value === null) continue;
    const text = String(value).trim();
    if (text) clean[dim] = text;
  }
  return { ok: invalid.length === 0, invalid, scope: Object.keys(clean).length ? clean : undefined };
}

/** 领域中未显式指定 itemType 时的默认值。 */
export function defaultItemTypeFor(key) {
  return getDomain(key).defaultItemType;
}

/** 领域中未显式指定 staleAfterHours 时的默认值。 */
export function defaultStaleHoursFor(key) {
  return getDomain(key).defaultStaleAfterHours;
}

/** 领域权重；调用方仍应按四项和是否为 1 做兜底校验。 */
export function weightsFor(key) {
  return { ...getDomain(key).weights };
}

/** 领域关键词，用于“先路由再检索”。 */
export function keywordsFor(key) {
  return [...(getDomain(key).keywords ?? [])];
}
