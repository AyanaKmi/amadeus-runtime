// 记忆工具的纯业务操作：参数校验、隐私门、读取屏蔽/生效域与删除可见性。
// 不依赖 Chat 运行时、工具协议结果封装或作用域读取实现；调用方注入 memory 与已解析依赖。
import { isQqMemberId } from './model.js';

export const MEMORY_APPEND_INVALID_USER_ID = 'userId 必须是数字 平台账号';
export const MEMORY_APPEND_PRIVACY_DENIED = '该成员未授权在此聊天记录长期印象；不要写入，也不要当作事实复述。';
export const MEMORY_QUERY_SHIELD_NOTE = '本轮已登记读取屏蔽范围；印象没有逐条消息覆盖，暂不注入或查询。';
export const MEMORY_QUERY_SCOPE_NONE_NOTE = '当前生效域读取失败关闭；本轮不读印象。';

/**
 * 记一条群友长期印象。
 * provenanceOf 仅在通过参数与隐私门后调用（与旧工具调用顺序一致）。
 * @returns {{ok:true,data:{saved:true,entry:any}}|{ok:false,error:string}}
 */
export function appendMemberImpression({
  memory, chatKey, userId, target = '', content = '',
  privacy = null, profiles = null, scopeRead = null,
  provenance, provenanceOf = null,
} = {}) {
  const uid = String(userId ?? '').trim();
  if (!isQqMemberId(uid)) {
    return {
      ok: false,
      error: `${MEMORY_APPEND_INVALID_USER_ID}（收到：${JSON.stringify(userId)}）。先用 get_active_members 查准确 平台账号再记。`,
    };
  }
  const authority = privacy ?? profiles?.privacyPolicy;
  if (!authority?.canRecordMemory?.(uid, chatKey)) {
    return { ok: false, error: MEMORY_APPEND_PRIVACY_DENIED };
  }
  const resolvedProvenance = provenance !== undefined
    ? provenance
    : (typeof provenanceOf === 'function' ? provenanceOf(scopeRead) : null);
  const entry = memory.append(chatKey, 'memberImpression', String(content ?? ''), {
    userId: uid,
    target: String(target ?? '').trim(),
    provenance: resolvedProvenance,
  });
  return { ok: true, data: { saved: true, entry } };
}

/**
 * 查询当前会话群友印象；读取屏蔽/生效域失败关闭时整体暂扣。
 * @returns {{ok:true,data:{memberImpression:any[],withheld?:boolean,reasonCode?:string,note?:string}}}
 */
export function queryMemberImpressions({
  memory, chatKey, userId = '',
  baseReadPaused = false, session = null, readEligibility = null, scopeRead = null,
} = {}) {
  // `/不看` 是聊天内任意排除，印象无法证明未覆盖被排除内容；生效域则按条目来源过滤。
  const shielded = baseReadPaused === true || Boolean(session?.readScope)
    || Boolean(readEligibility
      && (readEligibility.hasIds || readEligibility.hasRanges || readEligibility.hasFloor));
  if (shielded) {
    return {
      ok: true,
      data: { memberImpression: [], withheld: true, note: MEMORY_QUERY_SHIELD_NOTE },
    };
  }
  if (scopeRead?.mode === 'none') {
    return {
      ok: true,
      data: {
        memberImpression: [], withheld: true, reasonCode: 'context-scope-failed-closed',
        note: MEMORY_QUERY_SCOPE_NONE_NOTE,
      },
    };
  }
  const mem = memory.query(chatKey, '', { readSet: scopeRead ?? null });
  const uid = String(userId ?? '').trim();
  const list = uid
    ? mem.memberImpression.filter(entry => String(entry.userId) === uid)
    : mem.memberImpression;
  return { ok: true, data: { memberImpression: list } };
}

/**
 * 删除印象；readSet 限定只删本轮可见条目，避免跨域删除。
 * @returns {{ok:true,data:{removed:any}}}
 */
export function removeMemberImpression({
  memory, chatKey, userId = '', target = '', content = '', scopeRead = null,
} = {}) {
  const removed = memory.remove(chatKey, 'memberImpression', {
    userId: String(userId ?? '').trim(),
    target: String(target ?? '').trim(),
    content: String(content ?? '').trim(),
    // 只删除本轮能看到条目，避免从 B 域删掉 A 域的印象。
    readSet: scopeRead ?? null,
  });
  return { ok: true, data: { removed } };
}
