// 旧印象的读时 Person 投影（W2-A，2026-11-29）。
//
// 只回答一个只读问题：「这个账号**当前**是否唯一 confirmed 到某个 Person」。
// - 不写 memory_impression_refs，不伪造历史身份；
// - 不按群昵称/别名猜账号；只认 PersonService 的 confirmed 账号链接；
// - Person 未启用、解析失败、无绑定都返回 null，由 MemoryStore 回退账号视图。
import { getPersonService } from '../../identity/person-handle.js';
import { resolveQQId } from '../../identity/qq.js';

/**
 * @param {object|null} [service] 便于测试注入；默认取进程内 PersonService。
 * @returns {((account: string) => (string|null))|null}
 */
export function createMemoryIdentityLookup(service = undefined) {
  const person = service === undefined ? getPersonService() : service;
  if (!person || typeof person.resolveAccount !== 'function') return null;
  return account => {
    const id = resolveQQId(account);
    // 只把 canonical 平台级数字 QQ 账号交给 Person；无 QQ 的旧条目保持账号视图。
    if (!id) return null;
    try {
      const resolved = person.resolveAccount({ platform: 'example', namespace: 'platform', id });
      return resolved?.personId ? String(resolved.personId) : null;
    } catch {
      return null;
    }
  };
}
