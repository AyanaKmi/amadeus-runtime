// 会话内「怎么称呼这个人」的唯一优先级表（P4）。
//
// 顺序：Owner 备注（config.memberNotes）→ Owner 确认的首选称呼（person_names.is_primary）
//      → 消息自带显示名（群名片/昵称）→ 兜底。
//
// 为什么放在 runtime：chat、memory 两条域都要读同一张表，放在任一侧都会形成跨域反向依赖。
// 本模块只依赖 runtime/config 与 identity/person-handle，两边都能 import。
//
// 边界（改这里之前先读）：
// - 只影响显示，不参与身份判定；判定仍走 IdentityService。
// - 只认 is_primary：Owner 没指定首选时，绝不拿「最近用过的别名」顶替——否则
//   群友改个名片或冒出一条旧别名，就会悄悄改变历史行的渲染，破坏前缀缓存与可解释性。
// - 任何一步失败都降级到下一级，不抛；调用方不需要 try/catch。
import { getPersonService } from '../identity/person-handle.js';
import { resolveQQId } from '../identity/qq.js';

/** Owner 为该账号确认过的首选称呼；没有 / 未启用 / 解析失败都返回空串。只读。 */
export function confirmedPreferredName(accountId) {
  const id = resolveQQId(accountId);
  if (!id) return '';
  const person = getPersonService();
  if (!person || typeof person.listView !== 'function' || typeof person.resolveAccount !== 'function') return '';
  try {
    const account = person.resolveAccount({ platform: 'example', namespace: 'platform', id });
    if (!account?.personId) return '';
    const view = person.listView(account.personId);
    const primary = (view?.names ?? []).find(row => row?.isPrimary === true || row?.is_primary === 1);
    return String(primary?.name ?? '').trim();
  } catch {
    return '';
  }
}

/**
 * 全部已确认称呼（alias/remark），供 member-context 的 names() 使用。
 * Person 不可用时返回 null，让调用方回退到旧配置源（删除旧字段前的兼容路径）。
 */
export function listPersonNames({ limit = 200 } = {}) {
  const person = getPersonService();
  if (!person || typeof person.listPersons !== 'function' || typeof person.listView !== 'function') return null;
  const out = [];
  try {
    for (const row of person.listPersons({ includeMerged: false, limit }) ?? []) {
      const personId = row?.personId ?? row?.person_id;
      if (!personId) continue;
      const view = person.listView(personId);
      for (const name of view?.names ?? []) {
        if (name.kind !== 'alias' && name.kind !== 'remark') continue;
        out.push({
          memberId: String(name.platformUid ?? name.platform_uid ?? ''),
          chatKey: name.chatKey ?? null,
          name: String(name.name ?? ''),
          primary: name.isPrimary === true,
        });
      }
    }
  } catch {
    return null;
  }
  return out.filter(row => row.memberId && row.name);
}

/**
 * 历史行/文案里的显示名。**不读 config.memberNotes**：那是记忆备注，不是称呼。
 * 称呼只有两个来源：Owner 确认的 primary → 消息自带的显示名（群名片/昵称）。
 */
export function displayNameOf({ accountId, senderName = '', fallback = '' } = {}) {
  const id = String(accountId ?? '');
  if (!id || id === 'self') return String(fallback || senderName || '未知');
  const preferred = confirmedPreferredName(id);
  if (preferred) return preferred;
  return String(senderName || fallback || id || '未知');
}
