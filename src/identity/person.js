// Person 应用服务（阶段 4.2）：把「账号 → Person → 外部主体」的读写集中到一处。
//
// 边界（评审已拍板，勿改）：
// - 本模块只 import src/identity/references.js，不 import storage / bot / channels /
//   subscriptions / tasks。仓储由调用方注入；身份层不认识 SQLite。
// - 只接受 namespace='platform' 的稳定账号；连接级/会话级账号保持 provisional，
//   这里显式拒绝，不猜、不折叠范围。
// - 直接读库，不做内存缓存；每次 resolve 都反映当前 confirmed 链接。
// - 不做权限判断：Owner / 群 / 作用域校验属于业务入口（4.3 API）。这里只负责调用
//   仓储并原样返回结果（含 revision）。
// - 写操作的审计由仓储在同一事务内完成；服务层注入的 audit 是给后续 API 层记录
//   操作回执用的，本阶段不重复写业务审计。

import { isAccountRef } from './references.js';

export function personServiceError(code, message, detail = {}) {
  return Object.assign(new Error(message), { code, detail });
}

function requireText(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw personServiceError('PERSON_INVALID', `${field} 不能为空`, { field });
  }
  return value;
}

export class PersonService {
  /**
   * @param {object} deps
   * @param {object} deps.repository PersonRepository（阶段 4.1）；必须已打开。
   * @param {Function|null} [deps.audit] 预留的操作回执审计钩子；本阶段不写业务审计。
   * @param {Function} [deps.now] 时钟注入，便于测试；写操作统一传给仓储。
   */
  constructor({ repository = null, audit = null, now = Date.now } = {}) {
    if (!repository || typeof repository.resolveAccount !== 'function') {
      throw personServiceError('PERSON_SERVICE_UNAVAILABLE', 'Person 服务未启用或缺少仓储（person.enabled=false 时不应构造）');
    }
    if (typeof now !== 'function') throw personServiceError('PERSON_INVALID', 'now 必须是函数', { field: 'now' });
    this.repository = repository;
    this.audit = typeof audit === 'function' ? audit : null;
    this.now = now;
    this.onAccountSplit = null;
  }

  /** 账号拆分/改绑/撤销后的观察钩子（应用侧用来把旧链接下的印象引用标为 pending_review）。 */
  setAccountSplitListener(fn) {
    this.onAccountSplit = typeof fn === 'function' ? fn : null;
  }

  #notifyAccountLinkRevoked(result, input) {
    if (!result?.changed || result.previousLinkId === null || result.previousLinkId === undefined) return;
    try { this.onAccountSplit?.(result, input); } catch { /* observation only; never blocks account link writes */ }
  }

  /**
   * 按账号引用解析当前 Person。非 platform 命名空间不进入 Person：
   * 抛 PERSON_UNSTABLE_ACCOUNT_REF，而不是返回 null 让调用方误以为「未绑定」。
   * 没有 confirmed 链接时返回 null。
   */
  resolveAccount(accountRef) {
    if (!isAccountRef(accountRef)) {
      throw personServiceError('PERSON_INVALID_ACCOUNT_REF', '需要合法的账号引用', { accountRef });
    }
    if (accountRef.namespace !== 'platform') {
      throw personServiceError(
        'PERSON_UNSTABLE_ACCOUNT_REF',
        '只有平台级稳定账号可以进入 Person；连接级/会话级账号保持 provisional',
        { platform: accountRef.platform, namespace: accountRef.namespace },
      );
    }
    return this.repository.resolveAccount({
      platform: accountRef.platform,
      platformUid: accountRef.id,
    }) ?? null;
  }

  /** 按 person_id 解析当前 canonical；merged 时保留 sourcePersonId 供解释历史。 */
  resolveById(personId) {
    const id = requireText(personId, 'personId');
    const source = this.repository.requirePerson(id);
    const canonical = this.repository.canonicalOf(id);
    return {
      person: canonical,
      sourcePersonId: source.personId,
      mergedInto: canonical.personId === source.personId ? null : canonical.personId,
    };
  }

  /** Owner 查询视图：账号、名字、Subject 链接与 revision；失败原样抛出。 */
  listView(personId) {
    return this.repository.personView(requireText(personId, 'personId'));
  }

  /** 新建 Person；创建不是链接变更，因此没有 revision，只写创建审计。 */
  createPerson({ personId = null, note = null } = {}) {
    return this.repository.createPerson({ personId, note, now: this.now() });
  }

  /** Owner 列表：默认包含已合并的源 Person；分页上限由仓储限制。 */
  listPersons({ includeMerged = true, limit = 200 } = {}) {
    return this.repository.listPersons({ includeMerged: includeMerged !== false, limit });
  }

  /**
   * Owner 记录一个已确认的称呼/别名。只接受已 confirmed 到该 Person 的账号；
   * 名字本身是身份线索，不是账号归属的替代品。实际写库前由仓储做幂等。
   */
  recordName({ personId, platform, platformUid, chatKey = null, name, kind = 'alias', visibility = 'group', viewerAccount = null, primary = false, allowShared = false } = {}) {
    const target = this.resolveById(requireText(personId, 'personId')).person.personId;
    const type = requireText(platform, 'platform');
    const uid = requireText(platformUid, 'platformUid');
    const account = this.resolveAccount({ platform: type, namespace: 'platform', id: uid });
    if (!account || account.personId !== target) {
      throw personServiceError('PERSON_NOT_FOUND', '账号未 confirmed 到目标 Person', { personId: target, platform: type, platformUid: uid });
    }
    return this.repository.recordName({
      platform: type, platformUid: uid, chatKey, name, kind, visibility, viewerAccount, primary, allowShared, now: this.now(),
    });
  }

  /** Owner 查询某个 Person 的全部名字/别名。 */
  listNamesForPerson(personId) { return this.listView(personId).names; }

  /** 按名字找候选；只读，由 identity/names.js 决定作用域与唯一性。 */
  findNamesByName(input = {}) { return this.repository.findNamesByName(input); }

  /** 本会话可见的可解析称呼（alias/remark），供 Prompt 提到即注入口径使用。 */
  listResolvableNames(input = {}) { return this.repository.listResolvableNames(input); }

  counts() { return this.repository.counts(); }

  confirmAccount(input = {}) { return this.#write('confirmAccount', input); }

  transferAccount(input = {}) {
    const result = this.#write('transferAccount', input);
    this.#notifyAccountLinkRevoked(result, input);
    return result;
  }

  revokeAccount(input = {}) {
    const result = this.#write('revokeAccount', input);
    this.#notifyAccountLinkRevoked(result, input);
    return result;
  }

  mergePersons(input = {}) { return this.#write('mergePersons', input); }

  unmergePerson(input = {}) { return this.#write('unmergePerson', input); }

  splitAccount(input = {}) {
    const result = this.#write('splitAccount', input);
    this.#notifyAccountLinkRevoked(result, input);
    return result;
  }

  linkSubject(input = {}) { return this.#write('linkSubject', input); }

  revokeSubject(input = {}) { return this.#write('revokeSubject', input); }

  /** S6：声明队列与主体持有者（只读，供 claims.js 做冲突预检与 Owner 复核）。 */
  listSubjectClaims(input = {}) { return this.repository.listSubjectClaims(input); }

  subjectOwners(input = {}) { return this.repository.confirmedSubjectOwners(input); }

  /** S6 Tag：多对多标签的读写（规范化与状态策略在 identity/tags.js）。 */
  listTags(input = {}) { return this.repository.listTags(input); }

  addTag(input = {}) { return this.repository.addTag(input); }

  revokeTag(input = {}) { return this.repository.revokeTag(input); }

  /** 写操作统一入口：只补 now，不做授权判断；仓储错误不吞。 */
  #write(method, input) {
    return this.repository[method]({ ...(input ?? {}), now: this.now() });
  }
}
