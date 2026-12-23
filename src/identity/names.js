// Person 别名/称呼（只读解析 + Owner 记录）。
//
// 边界：
// - 这里只处理“已确认的称呼线索”，不把群名片/昵称当身份事实。解析只接受
//   `alias` / `remark` 两种由 Owner 明确写入的 kind；card / nickname 只作显示。
// - 作用域优先：当前群 → Owner 全局；不跨群、不把私聊别名带到群。
// - 唯一才 resolved；同名多个 Person 返回 ambiguous，不猜。
// - 不写 person_account_links，不改变账号归属，也不参与 ACL/可见性。

import { parseChatKey } from './chat-key.js';
import { resolveQQId } from './qq.js';

export const PERSON_NAME_KINDS = Object.freeze(['alias', 'remark', 'card', 'nickname']);
export const RESOLVABLE_NAME_KINDS = Object.freeze(['alias', 'remark']);
export const PERSON_NAME_VISIBILITIES = Object.freeze(['owner', 'group']);

function invalid(code, message, detail = {}) {
  return Object.assign(new Error(message), { code, status: 400, detail });
}

export function normalizePersonName(value) {
  const text = String(value ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) throw invalid('PERSON_NAME_INVALID', '称呼不能为空', { field: 'name' });
  if (text.length > 60) throw invalid('PERSON_NAME_INVALID', '称呼最多 60 字', { field: 'name' });
  if (/[\u0000-\u001f\u007f]/u.test(text)) throw invalid('PERSON_NAME_INVALID', '称呼不能包含控制字符', { field: 'name' });
  return text;
}

/**
 * 跨域共用的称呼规范化入口。任何要拿称呼做比较/去重的模块都应调用这一个，
 * 不要各自写 trim/NFKC，否则同一称呼在不同库里会变成两个键。
 */
export function normalizeDisplayName(value) {
  return normalizePersonName(value);
}

/** Owner 写入一个已确认称呼；账号必须已经 confirmed 到该 Person。 */
export function recordPersonName(service, input = {}) {
  const name = normalizePersonName(input.name);
  const kind = String(input.kind ?? 'alias');
  if (!PERSON_NAME_KINDS.includes(kind)) throw invalid('PERSON_NAME_INVALID', `未知称呼类型：${kind}`, { field: 'kind' });
  const visibility = String(input.visibility ?? 'group');
  if (!PERSON_NAME_VISIBILITIES.includes(visibility)) {
    throw invalid('PERSON_NAME_INVALID', `未知可见范围：${visibility}`, { field: 'visibility' });
  }
  // 首选称呼只对可解析的称呼有意义；群名片/昵称永远不能当"叫他什么"。
  const primary = input.primary === true;
  if (primary && !RESOLVABLE_NAME_KINDS.includes(kind)) {
    throw invalid('PERSON_NAME_INVALID', '只有 alias/remark 可以作为首选称呼', { field: 'primary' });
  }
  const rawChatKey = input.chatKey === undefined || input.chatKey === null || input.chatKey === ''
    ? null : input.chatKey;
  if (rawChatKey !== null) {
    const parsedChat = parseChatKey(rawChatKey);
    if (!parsedChat.ok || parsedChat.shape !== 'qq') {
      throw invalid('PERSON_NAME_INVALID', 'chatKey 形状不合法', { field: 'chatKey' });
    }
  }
  const chatKey = rawChatKey;
  if (kind === 'card' && !chatKey) throw invalid('PERSON_NAME_INVALID', '群名片必须带 chatKey', { field: 'chatKey' });
  const platformUid = resolveQQId(input.platformUid);
  if (!platformUid) throw invalid('PERSON_NAME_INVALID', '账号必须是 5–20 位数字', { field: 'platformUid' });
  const written = service.recordName({
    personId: String(input.personId ?? ''),
    platform: String(input.platform ?? 'example'),
    platformUid,
    chatKey,
    name,
    kind,
    visibility,
    viewerAccount: input.viewerAccount == null ? null : String(input.viewerAccount),
    primary,
    // 同名是现实：显式 allowShared 才允许第二个 Person 在同一作用域认领同一称呼，
    // 解析侧会返回 ambiguous + 候选，不会替调用方挑人。
    allowShared: input.allowShared === true,
  });
  return { status: 'OK', name: written };
}

/**
 * 解析一个称呼指向哪个 Person。只做精确匹配、按作用域优先、唯一才返回。
 * 返回 status: resolved | ambiguous | none | unavailable。
 */
export function resolvePersonName(service, { name, chatKey = null, allScopes = false } = {}) {
  let normalized;
  try { normalized = normalizePersonName(name); } catch { return { status: 'none', reasonCode: 'NAME_INVALID' }; }
  if (!service || typeof service.findNamesByName !== 'function') {
    return { status: 'unavailable', reasonCode: 'PERSON_UNAVAILABLE' };
  }
  let rows;
  try {
    rows = service.findNamesByName({ name: normalized, chatKey, kinds: [...RESOLVABLE_NAME_KINDS], anyScope: allScopes === true }) ?? [];
  } catch {
    return { status: 'unavailable', reasonCode: 'PERSON_LOOKUP_FAILED' };
  }
  if (!rows.length) return { status: 'none', reasonCode: 'NAME_MISS' };
  // allScopes 是 Owner 私聊视角：跨群取全部候选。仍然「唯一才 resolved」，
  // 同一个名字出现在多个群但指向同一个人时合并为一个候选，不制造假歧义。
  const scoped = allScopes === true ? rows : rows.filter(row => row.chatKey && String(row.chatKey) === String(chatKey ?? ''));
  const global = allScopes === true ? [] : rows.filter(row => !row.chatKey);
  const picked = allScopes === true ? rows : (scoped.length ? scoped : global);
  if (!picked.length) return { status: 'none', reasonCode: 'NAME_SCOPE_MISS' };

  const byPerson = new Map();
  for (const row of picked) {
    let account;
    try {
      account = service.resolveAccount({ platform: row.platform, namespace: 'platform', id: row.platformUid });
    } catch { account = null; }
    if (!account?.personId) continue;
    const personId = String(account.personId);
    if (!byPerson.has(personId)) byPerson.set(personId, { personId, accounts: new Set(), names: new Set(), rows: [] });
    const entry = byPerson.get(personId);
    entry.accounts.add(String(row.platformUid));
    entry.names.add(row.name);
    entry.rows.push(row);
  }
  const candidates = [...byPerson.values()].map(entry => ({
    personId: entry.personId,
    accounts: [...entry.accounts].sort(),
    names: [...entry.names],
  }));
  if (candidates.length === 1) {
    return {
      status: 'resolved',
      personId: candidates[0].personId,
      accounts: candidates[0].accounts,
      names: candidates[0].names,
      scope: allScopes === true ? 'all' : (scoped.length ? 'chat' : 'owner'),
      via: 'alias',
    };
  }
  if (candidates.length > 1) return { status: 'ambiguous', candidates, reasonCode: 'NAME_AMBIGUOUS' };
  return { status: 'none', reasonCode: 'NAME_UNBOUND' };
}

/** 显示用：某个 Person 的全部称呼（含群名片/昵称，但调用方不得拿它做身份判定）。 */
export function personNamesForDisplay(service, personId, { chatKey = null } = {}) {
  try {
    const view = service.listNamesForPerson(personId);
    const scoped = (view ?? []).filter(row => !chatKey || !row.chatKey || String(row.chatKey) === String(chatKey));
    return [...new Set(scoped.map(row => String(row.name ?? '')).filter(Boolean))];
  } catch { return []; }
}
