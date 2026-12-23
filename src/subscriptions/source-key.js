// 源的"同一份东西"标识：用来判断两条订阅是不是在抓同一个目标。
//
// 两处用到：
//   1. 建订阅时的重复合并（同一作用域里同源只留一条）；
//   2. 抓取复用（同一个 key 在有效期内只真正发一次网络请求，其余订阅复用别人的快照）。
//
// 为什么不用 url 单独做 key：bf6 的源没有 url（只有 playerId），直播源是 platform+roomId，
// Steam 是 appId。adapter 必须进 key —— 同一个 URL 用 rss 和 web-html 解析结果不同。
// network 也进 key：走代理和直连能拿到不同内容（地区/风控），不能互相复用。

// 影响"抓到什么块"的字段：页面、选择器、字段映射不同，结果就不同。
// 它们必须进抓取身份，否则两条不同页面的订阅会共用同一份快照/同一次请求，
// 也会被建订阅时的去重误判成"同一份内容"。
// intervalSec / notify / 名称等只影响调度与展示，不进身份。
const CONTENT_SHAPING_FIELDS = Object.freeze([
  'page', 'section', 'selectors', 'itemsPath', 'idField', 'titleFields',
  'publishedAtField', 'fields', 'limit', 'maxItems'
]);

function canonicalIdentityValue(value) {
  if (Array.isArray(value)) return value.map(canonicalIdentityValue);
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = canonicalIdentityValue(value[key]);
    return sorted;
  }
  return value;
}

function identitySuffix(source) {
  const extra = {};
  for (const key of CONTENT_SHAPING_FIELDS) {
    const value = source?.[key];
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value) && value.length === 0) continue;
    extra[key] = canonicalIdentityValue(value);
  }
  return Object.keys(extra).length ? `~${JSON.stringify(extra)}` : '';
}

export function sourceKeyOf(source = {}) {
  const adapter = String(source.adapter ?? '');
  const identity = String(
    source.url
    || (source.repo ? `repo:${source.repo}` : '')
    || (source.appId !== undefined ? `app:${source.appId}` : '')
    || (source.playerId ? `player:${source.playerId}` : '')
    || (source.uid ? `uid:${source.uid}` : '')
    || (source.roomId !== undefined ? `room:${source.platform ?? ''}:${source.roomId}` : '')
    || (source.api ? `api:${source.api}` : '')
    || ''
  );
  const network = String(source.network ?? 'direct');
  return `${adapter}|${identity}${identitySuffix(source)}|${network}`;
}

/**
 * 内容身份：回答"用户是不是在订同一份内容"，比 sourceKeyOf 宽松。
 *
 * 与 sourceKeyOf 的分工（重要）：
 *   - sourceKeyOf 决定「这次抓取能不能复用」：同 adapter + 同地址 + 同出口，严格；
 *   - contentKeyOf 决定「要不要再建一条订阅」：跨 RSSHub 镜像、跨入口写法（B 站链接 vs rss URL vs
 *     动态 adapter）都算同一份内容。
 *
 * 宽松匹配**只**用于"别再建一条"与合并提示，不用于抓取复用 —— 镜像的内容不会完全同步，
 * 让它们互相冒充会把时间线搅乱。
 *
 * 不做的事：跨平台同一个人（示例值：斗鱼 10001 与 B 站 20002）无法自动判定为同一主体，
 * 那是两条不同的直播流，保留两条；要合并只能人工处理。
 */
export function contentKeyOf(source = {}) {
  const adapter = String(source.adapter ?? '');
  if (adapter === 'live-status') {
    return `live:${String(source.platform ?? 'bilibili').toLowerCase()}:${source.roomId ?? ''}`;
  }
  if (adapter === 'battlefield6-matches') return `bf6:${source.playerId ?? ''}`;
  if (adapter === 'bilibili-dynamic') return `bili-user-dynamic:${source.uid ?? ''}`;
  if (adapter === 'mediawiki') {
    try {
      const url = new URL(String(source.api ?? ''));
      return `wiki:${url.hostname}:${String(source.page ?? '').replace(/\s+/g, '_')}`;
    } catch {
      return `wiki:${String(source.page ?? '')}`;
    }
  }
  if (adapter === 'rss' || adapter === 'web-html') {
    const bili = bilibiliContentKey(source.url);
    if (bili) return bili;
    try {
      const url = new URL(String(source.url ?? ''));
      // 保留域名：不同站点共用 /index.rss 这类路径很常见，忽略域名会误合并。
      // 同一页面上的不同选择器/字段映射是不同内容，也不能判成重复订阅。
      return `${adapter}:${url.hostname}${url.pathname.replace(/\/+$/, '')}${identitySuffix(source)}`;
    } catch {
      return `${adapter}:${String(source.url ?? '')}`;
    }
  }
  return sourceKeyOf(source);
}

/** B 站内容入口归一：同一份内容可能写成网页链接、RSSHub 镜像或不同 adapter。 */
function bilibiliContentKey(url) {
  const text = String(url ?? '');
  const patterns = [
    [/bilibili\/user\/video\/(\d+)/i, 'bili-user-video'],
    [/bilibili\/user\/article\/(\d+)/i, 'bili-user-article'],
    [/bilibili\/user\/dynamic\/(\d+)/i, 'bili-user-dynamic'],
    [/space\.bilibili\.com\/(\d+)\/dynamic/i, 'bili-user-dynamic'],
    [/space\.bilibili\.com\/(\d+)\/article/i, 'bili-user-article'],
    [/space\.bilibili\.com\/(\d+)/i, 'bili-user-video'],
    [/bilibili\/live\/room\/(\d+)/i, 'bili-live'],
    [/live\.bilibili\.com\/(\d+)/i, 'bili-live'],
    [/bilibili\/dynamic\/detail\/(\d+)/i, 'bili-dynamic-detail']
  ];
  for (const [pattern, kind] of patterns) {
    const matched = pattern.exec(text);
    if (matched) return `bili:${kind}:${matched[1]}`;
  }
  return null;
}
