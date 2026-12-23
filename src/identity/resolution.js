// 身份解析服务（P1）：对外只读三入口 —— 账号、称呼、person。
//
// 边界（改这里之前先读）：
// - 只回答「是谁」与「怎么叫」。**不回答「能做什么」**：授权必须由调用方按真实
//   请求者、会话上下文和当前 ACL 重算；本模块的返回值不得作为放行依据。
// - 只读：不写库、不缓存、不合并 Person。
// - 可解析的称呼只有 alias / remark；card / nickname 只用于显示，永不参与身份判定。
//   判定函数在 names.js（RESOLVABLE_NAME_KINDS），这里不重复实现规则。
// - 唯一才 resolved；多个候选一律 ambiguous 且返回 candidates，不按最近活跃度挑选。
// - 模块之间传 accountRef / personId，不传名字；名字只出现在入口与出口。
// - 不跨库：不读订阅库，因此 relatedSubjects 只给主体 id 与关系，资料名由调用方解析。

import { resolvePersonName } from './names.js';
import { isAccountRef } from './references.js';

const RESOLVABLE_KINDS = new Set(['alias', 'remark']);

function field(row, camel, snake) {
  if (!row || typeof row !== 'object') return undefined;
  const value = row[camel];
  return value === undefined ? row[snake] : value;
}

function accountRefOf(row) {
  const platform = field(row, 'platform');
  const id = field(row, 'platformUid', 'platform_uid');
  if (!platform || !id) return null;
  return { platform: String(platform), namespace: 'platform', id: String(id) };
}

function isPrimaryRow(row) {
  if (!row || typeof row !== 'object') return false;
  return row.isPrimary === true || row.primary === true || row.is_primary === 1 || row.primary === 1;
}

function addressOf(row) {
  const kind = String(field(row, 'kind') ?? '');
  return {
    text: String(field(row, 'name') ?? ''),
    kind,
    source: String(field(row, 'source') ?? 'owner'),
    scope: field(row, 'chatKey', 'chat_key') ? `chat:${field(row, 'chatKey', 'chat_key')}` : 'global',
    primary: isPrimaryRow(row),
    resolvable: RESOLVABLE_KINDS.has(kind),
    lastSeenAt: Number(field(row, 'lastSeenAt', 'last_seen_at') ?? 0) || null,
  };
}

/**
 * 首选称呼：只有 Owner 明确指定 primary 时才给，否则 null。
 * 不按 last_seen_at 或使用频率挑——使用频率不代表 Owner 的称呼偏好。
 */
function preferredOf(addresses) {
  const primary = addresses.find(address => address.primary && address.resolvable && address.text);
  return primary ? primary.text : null;
}

function unavailable(reasonCode) {
  return { status: 'unavailable', reasonCode, person: null };
}

function unbound(reasonCode) {
  return { status: 'unbound', reasonCode, person: null, accounts: [], names: [], preferredName: null };
}

/**
 * @param {object} args
 * @param {object} args.person       PersonService（必需）
 */
export function createIdentityService({ person = null } = {}) {
  if (!person || typeof person.resolveAccount !== 'function' || typeof person.listView !== 'function') {
    throw Object.assign(new Error('身份解析服务需要 PersonService'), { code: 'IDENTITY_SERVICE_UNAVAILABLE' });
  }

  function profile(personId) {
    const view = person.listView(personId);
    const accountRows = Array.isArray(view?.accounts) ? view.accounts : [];
    const nameRows = Array.isArray(view?.names) ? view.names : [];
    const subjectRows = Array.isArray(view?.subjects) ? view.subjects : [];
    const accounts = accountRows
      .map(row => ({ accountRef: accountRefOf(row), evidence: field(row, 'evidenceType', 'evidence_type') ?? null }))
      .filter(entry => entry.accountRef);
    const names = nameRows.map(addressOf).filter(address => address.text);
    const subjects = subjectRows
      .filter(row => String(field(row, 'state') ?? 'confirmed') !== 'revoked')
      .map(row => ({
        subjectId: String(field(row, 'subjectId', 'subject_id') ?? ''),
        relation: String(field(row, 'relation') ?? ''),
      }))
      .filter(item => item.subjectId);
    return {
      personId: String(view?.person?.personId ?? personId),
      canonicalPersonId: String(view?.person?.personId ?? personId),
      note: view?.person?.note ?? null,
      accounts,
      names,
      preferredName: preferredOf(names),
      relatedSubjects: { count: subjects.length, items: subjects },
    };
  }

  return {
    /** 账号 → 身份。消息发送者、历史消息、@ 和本地工具调用者都走这条。 */
    resolveAccount(accountRef) {
      if (!isAccountRef(accountRef)) return unavailable('ACCOUNT_REF_INVALID');
      let account;
      try { account = person.resolveAccount(accountRef); } catch { return unavailable('PERSON_LOOKUP_FAILED'); }
      if (!account) return unbound('ACCOUNT_UNBOUND');
      const personId = field(account, 'personId', 'person_id');
      if (!personId) return unbound('ACCOUNT_UNBOUND');
      let resolved;
      try { resolved = profile(personId); } catch { return unavailable('PERSON_LOOKUP_FAILED'); }
      return {
        status: 'resolved',
        reasonCode: 'ACCOUNT_CONFIRMED',
        ...resolved,
        explain: { via: 'account', matched: accountRef, scopeUsed: 'account' },
      };
    },

    /** 称呼 → 身份。只走 names.js 的唯一性与作用域规则；群名片/昵称不参与。 */
    resolveName(name, { scope = null, allScopes = false } = {}) {
      const text = String(name ?? '').trim();
      if (!text) return unbound('NAME_EMPTY');
      let result;
      try { result = resolvePersonName(person, { name: text, chatKey: scope, allScopes }); } catch { return unavailable('PERSON_LOOKUP_FAILED'); }
      if (result.status === 'unavailable') return unavailable(result.reasonCode ?? 'PERSON_UNAVAILABLE');
      if (result.status === 'ambiguous') {
        return {
          status: 'ambiguous',
          reasonCode: result.reasonCode ?? 'NAME_AMBIGUOUS',
          person: null,
          candidates: (result.candidates ?? []).map(candidate => ({
            personId: String(candidate.personId),
            accounts: candidate.accounts ?? [],
            names: candidate.names ?? [],
          })),
          explain: { via: 'name', matched: text, scopeUsed: scope ? `chat:${scope}` : 'global' },
        };
      }
      if (result.status !== 'resolved') return unbound(result.reasonCode ?? 'NAME_MISS');
      let resolved;
      try { resolved = profile(result.personId); } catch { return unavailable('PERSON_LOOKUP_FAILED'); }
      return {
        status: 'resolved',
        reasonCode: 'NAME_UNIQUE',
        ...resolved,
        explain: { via: 'name', matched: text, scopeUsed: allScopes ? 'all' : (result.scope === 'chat' ? `chat:${scope}` : 'global') },
      };
    },

    /** personId → 身份视图。已合并的 Person 一律返回 canonical。 */
    resolvePerson(personId) {
      const id = String(personId ?? '').trim();
      if (!id) return unbound('PERSON_ID_EMPTY');
      let resolved;
      try { resolved = profile(id); } catch { return unbound('PERSON_NOT_FOUND'); }
      return { status: 'resolved', reasonCode: 'PERSON_VIEW', ...resolved, explain: { via: 'person', matched: id } };
    },
  };
}
