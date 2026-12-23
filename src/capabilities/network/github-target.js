const REPO = /^[\w-]+\/[\w.-]+$/u;
const SHA = /^[a-f0-9]{40}$/iu;
const GITHUB = 'https://github.com';
const RAW = 'https://raw.githubusercontent.com';
// 链接尾部标点不算路径：QQ/微信里复制来的链接常带反引号、句号或全角括号。
const TRAILING = /[\s`'"“”‘’()（）[\]【】<>《》，。、；：！？!?,.;:]+$/u;

export const isCommitSha = value => typeof value === 'string' && SHA.test(value);
export const encodePath = path => path.split('/').map(encodeURIComponent).join('/');

/** 仓库名规范化：去掉 clone 地址常见的 `.git` 后缀，并统一小写（GitHub 不区分大小写）。 */
function repositoryOf(owner, repo) {
  const name = String(repo ?? '').replace(/\.git$/iu, '');
  const full = owner + '/' + name;
  if (!REPO.test(full) || /\/\.{1,2}$/u.test(full)) return null;
  return full.toLowerCase();
}

function cleanLink(link) {
  let text = String(link ?? '');
  for (let previous = ''; previous !== text;) {
    previous = text;
    text = text.replace(TRAILING, '');
  }
  return text;
}

/**
 * 单个目标 → { repository, kind, ... }，无法识别返回 null。
 * 支持：仓库、README/文件/目录（带 #L 行锚点）、Issue（含评论锚点）、
 * Release（标签/latest）、提交、PR（含 /files），以及 raw.githubusercontent.com
 * 的直链。只接受 https，且拒绝伪造域名与 userinfo。
 */
export function githubTarget(input) {
  if (typeof input !== 'string' || input.length > 1500) return null;
  const text = cleanLink(input);
  if (!text) return null;
  if (REPO.test(text)) {
    const repository = repositoryOf(...text.split('/'));
    return repository ? { repository, kind: 'repo' } : null;
  }
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.username || url.password) return null;

  // raw 直链就是文件原文地址：owner/repo/ref/path，ref 取第一段，其余全部算路径。
  if (url.origin === RAW) {
    const [owner, repo, ref, ...rest] = url.pathname.replace(/\/$/u, '').slice(1).split('/').map(decodeURIComponent);
    const repository = repositoryOf(owner, repo);
    if (!repository || !ref) return null;
    if (!rest.length) return { repository, kind: 'repo' };
    return { repository, kind: 'file', ref, path: rest.join('/') };
  }
  if (url.origin !== GITHUB) return null;

  const [owner, repo, route, ...tail] = url.pathname.replace(/\/$/u, '').slice(1).split('/').map(decodeURIComponent);
  const repository = repositoryOf(owner, repo);
  if (!repository) return null;
  const target = { repository, kind: 'repo' };
  if (!route) return target;
  if (route === 'issues' && tail.length === 1 && /^[1-9]\d*$/u.test(tail[0])) {
    const comment = url.hash.match(/^#issuecomment-([1-9]\d*)$/u)?.[1];
    return { ...target, kind: 'issue', number: Number(tail[0]), ...(comment ? { commentId: Number(comment) } : {}) };
  }
  if (route === 'pull' && tail[0] && /^[1-9]\d*$/u.test(tail[0]) && (!tail[1] || tail[1] === 'files')) {
    return { ...target, kind: 'pull', number: Number(tail[0]), ...(tail[1] === 'files' ? { files: true } : {}) };
  }
  if (route === 'releases' && tail[0] === 'tag' && tail[1]) return { ...target, kind: 'release', ref: tail.slice(1).join('/') };
  if (route === 'releases' && tail.join('/') === 'latest') return { ...target, kind: 'release' };
  if (route === 'commit' && tail.length === 1 && /^[a-f0-9]{7,40}$/iu.test(tail[0])) {
    return { ...target, kind: 'commit', ref: tail[0] };
  }
  if (['blob', 'tree'].includes(route) && tail[0]) {
    const lines = url.hash.match(/^#L([1-9]\d*)(?:-L([1-9]\d*))?$/u);
    return { ...target, kind: route === 'blob' ? 'file' : 'tree', ref: tail[0], path: tail.slice(1).join('/'),
      ...(lines ? { startLine: Number(lines[1]), endLine: Number(lines[2] ?? lines[1]) } : {}) };
  }
  return null;
}

const targetKey = target => [target.repository, target.kind, target.number ?? '', target.ref ?? '', target.path ?? '',
  target.files ? 'files' : ''].join('|');

/** 消息里全部可识别的 GitHub 目标（同一目标只保留一次），按出现顺序。 */
export function githubTargetsInText(text) {
  const source = typeof text === 'string' ? text : '';
  const links = source.match(/https:\/\/(?:github\.com|raw\.githubusercontent\.com)\/[^\s<>"'`，。？！；、）)\]】》]+/giu) ?? [];
  const targets = [];
  const seen = new Set();
  for (const link of links) {
    const target = githubTarget(link);
    const key = target && targetKey(target);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    targets.push({ ...target, link: cleanLink(link) });
  }
  if (targets.length) return targets;
  if (REPO.test(source.trim())) {
    const target = githubTarget(source.trim());
    return target ? [{ ...target, link: target.repository }] : [];
  }
  if (!/github|仓库|源码|看看|看一下|查一下|readme|\bissue\b|\bpr\b|\brelease\b|\bcommit\b/iu.test(source)) return [];
  const repo = source.match(/(?:^|[\s：:（(`])([\w-]+\/[\w.-]+)(?![/\w.-])/u)?.[1];
  const target = repo ? githubTarget(repo) : null;
  return target ? [{ ...target, link: target.repository }] : [];
}

export function githubTargetInText(text) {
  return githubTargetsInText(text)[0] ?? null;
}

/**
 * 只有"提到 GitHub + 带检索动词"才当成关键词检索意图，抽出残留关键词。
 * 刻意保守：抽不出 2 字以上关键词、或只是给了链接，一律返回 null，交给链接识别。
 */
export function githubSearchInText(text) {
  const source = typeof text === 'string' ? text : '';
  if (!source || source.length > 500) return null;
  if (!/(?:git\s?hub|github)/iu.test(source)) return null;
  if (!/(?:搜|搜索|检索|查找|找一?找?|有没有|search)/iu.test(source)) return null;
  const query = source
    .replace(/https?:\/\/\S+/gu, ' ')
    .replace(/(?:在)?git\s?hub(?:\s*(?:上|里|中))?/giu, ' ')
    .replace(/帮我|请|麻烦|给我|有没有|搜索一下|搜索|搜一下|搜搜|搜|检索|查找|找一下|找找|找|search|一下|相关的|相关|的?仓库|的?项目|的?代码/giu, ' ')
    .replace(/[，。！？、；：（）()【】《》"'`!?.,:;]/gu, ' ')
    .replace(/[的了在得]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const STOP = new Set(['上', '里', '中', '去', '看', '这个', '那个', '这', '那', '一些', '关于', '都', '也']);
  const words = query.split(/\s+/u).filter(word => word && !STOP.has(word));
  const keyword = words.join(' ');
  if (keyword.length < 2 || keyword.length > 64) return null;
  if (!/[\p{L}\p{N}]/u.test(keyword)) return null;
  return { query: keyword };
}
