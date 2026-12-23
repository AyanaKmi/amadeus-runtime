// 用户印象记忆仓储（S4）。
//
// 同步语义：MemoryStore 的读写都在请求链路的同步段完成（append → 立即被
// formatForPrompt / 管理端读到），所以这里全部用 txSync，不引入 await 窗口。

import { StorageError } from '../errors.js';
import { auditInTx, currentDataContext } from '../lineage/runtime.js';
import { normalizedReadSetIds } from '../../bot/context-scope/core/provenance.js';
import {
  contentDigest,
  decodeProvenance,
  encodeProvenance,
  normalizeEntryProvenance,
  normalizeImpressions,
  memberKeyFor,
  legacyMemberKeyFor,
} from '../../bot/memory/model.js';

function legacyMemberAmbiguousError(chatKey, memberKey, row, reason = 'legacy-member-ambiguous') {
  return Object.assign(new Error(`Legacy memory member key is ambiguous: ${chatKey}/${memberKey}`), {
    code: 'MEMORY_LEGACY_MEMBER_AMBIGUOUS',
    chatKey: String(chatKey),
    memberKey: String(memberKey),
    storedUserId: row?.user_id == null ? null : String(row.user_id),
    reason,
  });
}

const SAFE_SCOPE_IDS_JSON = `CASE WHEN scope_ids_json IS NOT NULL AND json_valid(scope_ids_json) = 1
  THEN CASE WHEN json_type(scope_ids_json) = 'array' THEN scope_ids_json ELSE '[]' END
  ELSE '[]' END`;
const VALID_SCOPE_IDS_ARRAY = `CASE WHEN scope_ids_json IS NOT NULL AND json_valid(scope_ids_json) = 1
  THEN CASE WHEN json_type(scope_ids_json) = 'array' AND json_array_length(scope_ids_json) > 0 THEN 1 ELSE 0 END
  ELSE 0 END = 1`;

/** 本地 SQL 过滤（与 JS derivedVisible 同一口径）：跨会话查询必须在裁剪前过滤。 */
function readSetClause(readSet, hasScopeColumns = true) {
  const ids = normalizedReadSetIds(readSet);
  if (ids === null) return { sql: '', args: [] };
  if (!ids.length) return { sql: '1 = 0', args: [] };
  if (!hasScopeColumns) {
    // 旧快照没有域列：私有行全是 legacy；群行仍按群聊规则可见。
    return { sql: `chat_key like 'group:%'`, args: [] };
  }
  const placeholders = ids.map(() => '?').join(',');
  return {
    // 群聊没有生效域，已授权的群印象不因私聊域收窄而消失。
    // 非群行：仅完整合法单来源/多来源且读取集合覆盖全部来源时可见；
    // 坏 JSON/非数组/空数组/混合字段/cross/legacy 全部保留在 set 之外，
    // 且不会让正常记录查询报错。过滤在 ORDER/LIMIT 之前完成。
    sql: `(chat_key like 'group:%' or (cross_scope = 0 and (
      (scope_id is not null and scope_ids_json is null and scope_id in (${placeholders}))
      or (
        scope_id is null and ${VALID_SCOPE_IDS_ARRAY}
        and not exists (
          select 1 from json_each(${SAFE_SCOPE_IDS_JSON}) as j
          where j.type <> 'text' or j.value is null or j.value not in (${placeholders})
        )
      )
    )))`,
    args: [...ids, ...ids],
  };
}

export class MemoryRepository {
  #db;
  #now;
  #identityResolver = null;
  #hasScopeColumns = false;
  constructor(db, { now = () => Date.now() } = {}) {
    this.#db = db;
    this.#now = now;
    this.#hasScopeColumns = (() => {
      try {
        const names = new Set(db.prepare('select name from pragma_table_info(?)').all('memory_impressions').map(row => row.name));
        return names.has('scope_id') && names.has('scope_ids_json') && names.has('cross_scope');
      } catch { return false; }
    })();
  }

  /**
   * S8：注入账号 → Person 解析器。返回 null 表示没有 confirmed 归属；抛错按“没有”处理，
   * 记忆写入不因身份侧不可用而失败。解析器只在写入事务内被调用。
   */
  setIdentityResolver(fn) {
    this.#identityResolver = typeof fn === 'function' ? fn : null;
  }

  get db() { return this.#db; }
  get dbFile() { return this.#db.file; }
  get backend() { return 'sqlite'; }

  listChats() {
    return this.#db.prepare('select distinct chat_key from memory_members order by chat_key').all().map(row => row.chat_key);
  }

  listMembers(chatKey) {
    return this.#db.prepare('select chat_key, member_key, user_id, name, revision, updated_at, last_consolidated_at, member_json from memory_members where chat_key = ? order by updated_at desc')
      .all(String(chatKey))
      .filter(row => this.#legacyRowStatus(row).kind !== 'legacy-ambiguous')
      .map(row => this.#decode(row));
  }

  #memberRow(chatKey, memberKey) {
    return this.#db.prepare('select chat_key, member_key, user_id, name, revision, updated_at, last_consolidated_at, member_json from memory_members where chat_key = ? and member_key = ?')
      .get(String(chatKey), String(memberKey)) ?? null;
  }

  #identityMatches(row, uid, nm) {
    if (!row) return false;
    const storedUid = String(row.user_id ?? '').trim();
    if (uid) return storedUid === uid;
    if (nm) return storedUid === '' && String(row.name ?? '').trim() === nm;
    return true;
  }

  /**
   * Classify a stored member row against the new canonical key generator.
   * Legacy generated keys (`u_*` / `_n_*`) are only accepted when the row is
   * still a single-owner projection consistent with active impressions; an
   * overwritten/mixed legacy row is ambiguous and must not be merged or written.
   */
  #legacyRowStatus(row) {
    const uid = String(row?.user_id ?? '').trim();
    const nm = String(row?.name ?? '').trim();
    const canonical = memberKeyFor(uid, nm);
    const storedKey = String(row?.member_key ?? '');
    if (storedKey === canonical) return { kind: 'canonical' };
    if (storedKey !== legacyMemberKeyFor(uid, nm)) return { kind: 'custom' };
    const active = this.#db.prepare(
      'select user_id, digest from memory_impressions where chat_key = ? and member_key = ? and active = 1',
    ).all(row.chat_key, storedKey);
    if (active.some(item => String(item.user_id ?? '').trim() !== uid)) {
      return { kind: 'legacy-ambiguous', reason: 'legacy-member-mixed-users' };
    }
    let parsed = null;
    try { parsed = JSON.parse(row.member_json); } catch {
      return { kind: 'legacy-ambiguous', reason: 'legacy-member-json-invalid' };
    }
    const impressions = Array.isArray(parsed?.impressions) ? parsed.impressions : [];
    const expected = impressions
      .map(entry => contentDigest(String(entry?.content ?? '').trim()))
      .sort();
    const actual = active.map(item => String(item.digest)).sort();
    if (expected.length !== actual.length || expected.some((digest, index) => digest !== actual[index])) {
      return { kind: 'legacy-ambiguous', reason: 'legacy-member-projection-mismatch' };
    }
    return { kind: 'legacy-consistent' };
  }

  #findLegacyIdentityRow(chatKey, uid, nm) {
    const canonical = memberKeyFor(uid, nm);
    const legacyKey = legacyMemberKeyFor(uid, nm);
    if (!legacyKey || legacyKey === canonical) return null;
    const row = this.#memberRow(chatKey, legacyKey);
    if (!row || !this.#identityMatches(row, uid, nm)) return null;
    return { row, status: this.#legacyRowStatus(row) };
  }

  #isAmbiguousLegacyMemberKey(chatKey, memberKey) {
    const row = this.#memberRow(chatKey, memberKey);
    return Boolean(row && this.#legacyRowStatus(row).kind === 'legacy-ambiguous');
  }

  /** 单成员；不存在时返回带默认值的空成员（与旧 loadMember 行为一致）。 */
  getMember(chatKey, userId = '', name = '', memberKey = '') {
    const chat = String(chatKey);
    const uid = String(userId ?? '').trim();
    const nm = String(name ?? '').trim();
    const explicit = String(memberKey ?? '').trim();
    const key = explicit || memberKeyFor(uid, nm);
    let row = this.#memberRow(chat, key);
    if (row && !this.#identityMatches(row, uid, nm)) row = null;
    if (row && this.#legacyRowStatus(row).kind === 'legacy-ambiguous') row = null;
    if (!row && !explicit) {
      const legacy = this.#findLegacyIdentityRow(chat, uid, nm);
      if (legacy?.status.kind === 'legacy-consistent') row = legacy.row;
    }
    if (row) return this.#decode(row);
    return {
      memberKey: key, userId: String(userId ?? ''), name: String(name ?? ''),
      impressions: [], updatedAt: 0, lastConsolidatedAt: 0, revision: 0,
    };
  }

  memberCount(chatKey) {
    return this.listMembers(chatKey).length;
  }

  /**
   * 写入成员（单事务）：更新成员记录 + 同步印象投影与历史。
   * @returns {{memberKey:string, revision:number, added:number, ended:number, revived:number}}
   */
  putMember(member, { reason = 'write' } = {}) {
    const chatKey = String(member?.chatKey ?? member?.chat_key ?? '');
    if (!chatKey) throw StorageError('INVALID', { detail: { field: 'chatKey' } });
    const userId = String(member?.userId ?? '').trim();
    const name = String(member?.name ?? '').trim();
    const explicitMemberKey = String(member?.memberKey ?? '').trim();
    const canonicalKey = memberKeyFor(userId, name);
    let key = explicitMemberKey || canonicalKey;
    const existingAtKey = this.#memberRow(chatKey, key);
    if (existingAtKey) {
      const status = this.#legacyRowStatus(existingAtKey);
      if (status.kind === 'legacy-ambiguous') {
        throw legacyMemberAmbiguousError(chatKey, key, existingAtKey, status.reason);
      }
    } else if (!explicitMemberKey || explicitMemberKey === canonicalKey) {
      const legacy = this.#findLegacyIdentityRow(chatKey, userId, name);
      if (legacy) {
        if (legacy.status.kind === 'legacy-ambiguous') {
          throw legacyMemberAmbiguousError(chatKey, legacy.row.member_key, legacy.row, legacy.status.reason);
        }
        if (legacy.status.kind === 'legacy-consistent') key = legacy.row.member_key;
      }
    }
    if (existingAtKey && key === canonicalKey) {
      const legacy = this.#findLegacyIdentityRow(chatKey, userId, name);
      if (legacy?.status.kind === 'legacy-ambiguous') {
        throw legacyMemberAmbiguousError(chatKey, legacy.row.member_key, legacy.row, legacy.status.reason);
      }
      if (legacy?.status.kind === 'legacy-consistent') {
        throw legacyMemberAmbiguousError(chatKey, key, existingAtKey, 'legacy-duplicate-member');
      }
    }
    const impressions = normalizeImpressions(member?.impressions);
    const now = this.#now();
    const document = {
      userId, name,
      impressions: impressions.map(entry => ({
        content: entry.content,
        createdAt: entry.createdAt || now,
        ...normalizeEntryProvenance(entry),
      })),
      updatedAt: Number(member?.updatedAt) || now,
      lastConsolidatedAt: Number(member?.lastConsolidatedAt) || 0,
    };
    const text = JSON.stringify(document);
    return this.#db.txSync(() => {
      const current = this.#db.prepare('select revision, member_json from memory_members where chat_key = ? and member_key = ?')
        .get(chatKey, key);
      if (current && current.member_json === text) {
        return { memberKey: key, revision: Number(current.revision), added: 0, ended: 0, revived: 0, unchanged: true };
      }
      const revision = current ? Number(current.revision) + 1 : 1;
      this.#db.prepare(`
        insert into memory_members(chat_key, member_key, user_id, name, revision, updated_at, last_consolidated_at, member_json)
        values(?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(chat_key, member_key) do update set
          user_id = excluded.user_id, name = excluded.name, revision = excluded.revision,
          updated_at = excluded.updated_at, last_consolidated_at = excluded.last_consolidated_at,
          member_json = excluded.member_json
      `).run(chatKey, key, userId, name, revision, document.updatedAt, document.lastConsolidatedAt, text);

      // 印象投影：新增 → active=1；消失 → active=0 + ended_at；复活 → active=1 + 新 seq。
      const existing = this.#db.prepare('select digest, seq, active, created_at, scope_id, scope_ids_json, cross_scope from memory_impressions where chat_key = ? and member_key = ?')
        .all(chatKey, key);
      const existingByDigest = new Map(existing.map(row => [row.digest, row]));
      const wanted = new Set(document.impressions.map(entry => contentDigest(entry.content)));
      let added = 0, ended = 0, revived = 0;
      let nextSeq = existing.reduce((max, row) => Math.max(max, Number(row.seq) || 0), 0) + 1;
      for (const entry of document.impressions) {
        const digest = contentDigest(entry.content);
        const prior = existingByDigest.get(digest);
        if (!prior) {
          const scope = encodeProvenance(entry);
          this.#db.prepare(`
            insert into memory_impressions(chat_key, member_key, user_id, digest, seq, content, created_at, first_seen_at, ended_at, active,
              scope_id, scope_ids_json, cross_scope)
            values(?, ?, ?, ?, ?, ?, ?, ?, null, 1, ?, ?, ?)
          `).run(chatKey, key, userId, digest, nextSeq++, entry.content, entry.createdAt || now, now,
            scope.scopeId, scope.scopeIdsJson, scope.crossScope);
          added += 1;
          continue;
        }
        if (Number(prior.active) === 1) {
          const createdAt = entry.createdAt || now;
          const scope = encodeProvenance(entry);
          if (Number(prior.created_at) !== Number(createdAt)
            || (prior.scope_id ?? null) !== scope.scopeId
            || (prior.scope_ids_json ?? null) !== scope.scopeIdsJson
            || Number(prior.cross_scope ?? 0) !== scope.crossScope) {
            // 同内容条目重写来源域时必须同步 SQL 投影列，避免旧域仍可见/新域不可见。
            this.#db.prepare(`update memory_impressions set created_at = ?, scope_id = ?, scope_ids_json = ?, cross_scope = ?
              where chat_key = ? and member_key = ? and digest = ?`)
              .run(createdAt, scope.scopeId, scope.scopeIdsJson, scope.crossScope, chatKey, key, digest);
          }
          continue;
        }
        const scope = encodeProvenance(entry);
        this.#db.prepare(`update memory_impressions set active = 1, ended_at = null, seq = ?, created_at = ?, user_id = ?,
            scope_id = ?, scope_ids_json = ?, cross_scope = ?
          where chat_key = ? and member_key = ? and digest = ?`)
          .run(nextSeq++, entry.createdAt || now, userId,
            scope.scopeId, scope.scopeIdsJson, scope.crossScope,
            chatKey, key, digest);
        revived += 1;
      }
      for (const [digest] of existingByDigest) {
        if (wanted.has(digest)) continue;
        this.#db.prepare('update memory_impressions set active = 0, ended_at = ? where chat_key = ? and member_key = ? and digest = ?')
          .run(now, chatKey, key, digest);
        ended += 1;
      }
      if (ended) {
        // 成员记录里的印象数下降时，把 user_id 变更同步到已结束的行（改名不影响历史）。
        this.#db.prepare('update memory_impressions set user_id = ? where chat_key = ? and member_key = ? and active = 0 and user_id <> ?')
          .run(userId, chatKey, key, userId);
      }
      // S8：同一事务内补身份引用；解析失败/无 Person 只跳过，不影响印象写入。
      this.#syncImpressionRefs({ chatKey, key, userId, impressions: document.impressions, now });
      // S6-B：成员版本 + 印象投影的派生证据（与成员/印象写入同一事务）。
      const scope = currentDataContext();
      const sourceUid = scope.sourceUid
        ?? (scope.sessionId ? `session:session:${scope.sessionId}` : null);
      const memberUid = `memory:member:${chatKey}:${key}`;
      const revisionUid = `${memberUid}#${revision}`;
      const memberHash = contentDigest(text);
      const sources = sourceUid ? [{ uid: sourceUid, role: 'source' }] : [];
      auditInTx(this.#db, {
        operation: 'UPDATE', domain: 'memory', objectType: 'member', objectId: `${chatKey}:${key}`,
        revision: String(revision), objectUid: revisionUid, contentHash: memberHash,
        objects: [...sources, { uid: revisionUid, role: 'target' }],
        purpose: 'memory-member-revision', target: 'sqlite:memory_members', result: sourceUid ? 'ok' : 'unknown',
        errorCode: sourceUid ? null : 'SOURCE_IDENTITY_UNRESOLVED',
        evidence: `sqlite:memory_members/${chatKey}/${key}`,
        detail: {
          revision, added, ended, revived, impressions: document.impressions.length, reason,
          source: sourceUid ? 'consolidation-job' : 'unresolved', sourceUid,
        },
        dedupeKey: `memory:member:${chatKey}:${key}:${revision}`, at: now,
      });
      for (const entry of document.impressions) {
        const digest = contentDigest(entry.content);
        const prior = existingByDigest.get(digest);
        if (prior && Number(prior.active) === 1) continue;
        const row = this.#db.prepare('select seq from memory_impressions where chat_key = ? and member_key = ? and digest = ?')
          .get(chatKey, key, digest);
        auditInTx(this.#db, {
          operation: 'DERIVE', domain: 'memory', objectType: 'impression', objectId: `${chatKey}:${key}:${digest}`,
          revision: row ? String(row.seq) : null,
          objectUid: `memory:impression:${chatKey}:${key}:${digest}${row ? `#${row.seq}` : ''}`,
          objects: [...sources, { uid: `memory:impression:${chatKey}:${key}:${digest}${row ? `#${row.seq}` : ''}`, role: 'target' }],
          purpose: prior ? 'memory-impression-revived' : 'memory-impression-derived', target: 'sqlite:memory_impressions',
          result: sourceUid ? 'ok' : 'unknown',
          errorCode: sourceUid ? null : 'SOURCE_IDENTITY_UNRESOLVED',
          evidence: `sqlite:memory_impressions/${chatKey}/${key}`,
          detail: { digest, seq: row?.seq ?? null, chars: entry.content.length, source: sourceUid ? 'consolidation-job' : 'unresolved', sourceUid },
          dedupeKey: `memory:impression:${chatKey}:${key}:${digest}:${row?.seq ?? 'na'}`, at: now,
        });
      }
      for (const [digest, prior] of existingByDigest) {
        if (wanted.has(digest)) continue;
        auditInTx(this.#db, {
          operation: 'UPDATE', domain: 'memory', objectType: 'impression', objectId: `${chatKey}:${key}:${digest}`,
          revision: String(prior.seq), objectUid: `memory:impression:${chatKey}:${key}:${digest}#${prior.seq}`,
          purpose: 'memory-impression-ended', target: 'sqlite:memory_impressions', result: 'ok',
          detail: { digest, endedAt: now }, dedupeKey: `memory:impression-end:${chatKey}:${key}:${digest}:${now}`, at: now,
        });
      }
      return { memberKey: key, revision, added, ended, revived, unchanged: false, reason, sourceUid };
    });
  }

  deleteMember(chatKey, userId = '', name = '') {
    const chat = String(chatKey);
    const uid = String(userId ?? '').trim();
    const nm = String(name ?? '').trim();
    const canonicalKey = memberKeyFor(uid, nm);
    const canonicalRow = this.#memberRow(chat, canonicalKey);
    if (canonicalRow && !this.#identityMatches(canonicalRow, uid, nm)) {
      return { deleted: false, memberKey: canonicalKey };
    }
    let key = canonicalKey;
    const legacy = this.#findLegacyIdentityRow(chat, uid, nm);
    if (canonicalRow) {
      if (legacy?.status.kind === 'legacy-consistent') {
        throw legacyMemberAmbiguousError(chat, key, canonicalRow, 'legacy-duplicate-member');
      }
      if (legacy?.status.kind === 'legacy-ambiguous') {
        throw legacyMemberAmbiguousError(chat, legacy.row.member_key, legacy.row, legacy.status.reason);
      }
    } else if (legacy) {
      if (legacy.status.kind === 'legacy-ambiguous') {
        throw legacyMemberAmbiguousError(chat, legacy.row.member_key, legacy.row, legacy.status.reason);
      }
      key = legacy.row.member_key;
    }
    return this.#db.txSync(() => {
      const changed = this.#db.prepare('delete from memory_members where chat_key = ? and member_key = ?').run(chat, key).changes;
      // 派生 profile 读模型随成员删除一并清除，禁止 deleted 内容从旧 profile 再注入 Prompt。
      this.#db.prepare('delete from memory_impression_profile where chat_key = ? and member_key = ?').run(String(chatKey), key);
      const now = this.#now();
      this.#db.prepare('update memory_impressions set active = 0, ended_at = ? where chat_key = ? and member_key = ? and active = 1')
        .run(now, String(chatKey), key);
      if (Number(changed) > 0) {
        auditInTx(this.#db, {
          operation: 'DELETE', domain: 'memory', objectType: 'member', objectId: `${String(chatKey)}:${key}`,
          objects: [{ uid: `memory:member:${String(chatKey)}:${key}`, role: 'target' }],
          purpose: 'memory-member-delete', target: 'sqlite:memory_members', result: 'ok',
          detail: { chatKey: String(chatKey), memberKey: key, impressionsEnded: true },
          dedupeKey: `memory:delete:${String(chatKey)}:${key}:${now}`, at: now,
        });
      }
      return { deleted: Number(changed) > 0, memberKey: key };
    });
  }

  /** 删除整个会话：成员与投影都结束（历史保留，物理清理交给 S5）。 */
  deleteChat(chatKey) {
    const key = String(chatKey);
    return this.#db.txSync(() => {
      const members = this.#db.prepare('delete from memory_members where chat_key = ?').run(key).changes;
      this.#db.prepare('delete from memory_chat_meta where chat_key = ?').run(key);
      this.#db.prepare('delete from memory_impression_profile where chat_key = ?').run(key);
      this.#db.prepare('update memory_impressions set active = 0, ended_at = ? where chat_key = ? and active = 1').run(this.#now(), key);
      if (Number(members) > 0) {
        auditInTx(this.#db, {
          operation: 'DELETE', domain: 'memory', objectType: 'chat', objectId: key,
          objects: [{ uid: `memory:chat:${key}`, role: 'target' }],
          purpose: 'memory-chat-delete', target: 'sqlite:memory_members', result: 'ok',
          detail: { chatKey: key, deletedMembers: Number(members), impressionsEnded: true },
          dedupeKey: `memory:chat-delete:${key}:${this.#now()}`, at: this.#now(),
        });
      }
      return { deletedMembers: Number(members) };
    });
  }

  /** 删档：物理删除本会话的成员、印象投影与身份引用，不留历史。 */
  purgeChat(chatKey) {
    const key = String(chatKey);
    return this.#db.txSync(() => {
      const members = this.#db.prepare('delete from memory_members where chat_key = ?').run(key).changes;
      this.#db.prepare('delete from memory_chat_meta where chat_key = ?').run(key);
      this.#db.prepare('delete from memory_impression_profile where chat_key = ?').run(key);
      const refs = this.#db.prepare('delete from memory_impression_refs where chat_key = ?').run(key).changes;
      const impressions = this.#db.prepare('delete from memory_impressions where chat_key = ?').run(key).changes;
      auditInTx(this.#db, {
        operation: 'DELETE', domain: 'memory', objectType: 'chat', objectId: key,
        objects: [{ uid: `memory:chat:${key}`, role: 'target' }],
        purpose: 'memory-chat-purge', target: 'sqlite:memory_impressions', result: 'ok',
        detail: { chatKey: key, deletedMembers: Number(members), deletedImpressions: Number(impressions), deletedRefs: Number(refs) },
        dedupeKey: `memory:chat-purge:${key}:${this.#now()}`, at: this.#now(),
      });
      return { deletedMembers: Number(members), deletedImpressions: Number(impressions), deletedRefs: Number(refs) };
    });
  }

  getMeta(chatKey) {
    const row = this.#db.prepare('select last_consolidated_at from memory_chat_meta where chat_key = ?').get(String(chatKey));
    return { lastConsolidatedAt: Number(row?.last_consolidated_at ?? 0) };
  }

  putMeta(chatKey, { lastConsolidatedAt } = {}) {
    const now = this.#now();
    this.#db.prepare(`
      insert into memory_chat_meta(chat_key, last_consolidated_at, updated_at) values(?, ?, ?)
      on conflict(chat_key) do update set last_consolidated_at = excluded.last_consolidated_at, updated_at = excluded.updated_at
    `).run(String(chatKey), Number(lastConsolidatedAt) || 0, now);
    return { lastConsolidatedAt: Number(lastConsolidatedAt) || 0 };
  }

  /** 跨会话按用户取最近印象（用户授权互通）。readSet 在 SQL 层先过滤再裁剪。 */
  userImpressions(userId, { excludeChatKey = '', limit = 6, readSet = null } = {}) {
    const id = String(userId ?? '').trim();
    if (!id) return [];
    const scope = readSetClause(readSet, this.#hasScopeColumns);
    const scopeSelect = this.#hasScopeColumns ? ', scope_id, scope_ids_json, cross_scope' : '';
    return this.#db.prepare(`
      select chat_key, member_key, digest, content, created_at${scopeSelect} from memory_impressions
      where user_id = ? and active = 1 and chat_key <> ?${scope.sql ? ` and ${scope.sql}` : ''}
      order by created_at desc, chat_key asc, member_key asc, digest asc limit ?
    `).all(id, String(excludeChatKey ?? ''), ...scope.args, Math.max(1, Math.min(200, Number(limit) || 6)))
      .map(row => ({
        chatKey: row.chat_key,
        memberKey: row.member_key,
        digest: row.digest,
        impressionId: `${row.chat_key}:${row.member_key}:${row.digest}`,
        content: row.content,
        createdAt: Number(row.created_at),
        ...decodeProvenance(row),
      }));
  }

  /** 本会话是否存在带来源域的印象（后台更新器据此停止整批重写）。 */
  hasScopedImpressions(chatKey) {
    if (!this.#hasScopeColumns) return false;
    const row = this.#db.prepare(`
      select 1 as hit from memory_impressions
      where chat_key = ? and (scope_id is not null or scope_ids_json is not null or cross_scope = 1)
      limit 1
    `).get(String(chatKey));
    return Boolean(row);
  }

  /**
   * S8：身份引用只读查询。默认按账号；可选 personId / chatKey / state 收窄。
   * 跨账号读取不在本方法内自动展开——调用方必须显式按 personId 查询并自行授权。
   */
  impressionRefs({ platformUid = null, platform = 'example', personId = null, chatKey = null, state = null, limit = 200 } = {}) {
    const where = [];
    const args = [];
    if (personId) { where.push('person_id = ?'); args.push(String(personId)); }
    if (platformUid) { where.push('platform = ? and platform_uid = ?'); args.push(String(platform), String(platformUid)); }
    if (chatKey) { where.push('chat_key = ?'); args.push(String(chatKey)); }
    if (state) { where.push('state = ?'); args.push(String(state)); }
    const sql = `select * from memory_impression_refs ${where.length ? `where ${where.join(' and ')}` : ''}
      order by created_at desc, impression_id asc limit ?`;
    return this.#db.prepare(sql).all(...args, Math.max(1, Math.min(1000, Number(limit) || 200))).map(row => ({
      impressionId: row.impression_id,
      personId: row.person_id,
      platform: row.platform,
      platformUid: row.platform_uid,
      chatKey: row.chat_key,
      scope: { kind: row.scope_kind, id: row.scope_id ?? '' },
      evidenceRef: row.evidence_ref ?? null,
      linkRevision: row.link_revision === null ? null : Number(row.link_revision),
      state: row.state,
      createdAt: Number(row.created_at),
    }));
  }

  /**
   * 账号被拆分/改绑后，把旧链接写下的引用标为 pending_review（只标记，不重新分配）。
   * linkRevision 为空时不猜，返回 0。
   */
  markImpressionRefsPendingReview({ platform = 'example', platformUid = '', linkRevision = null } = {}) {
    if (!platformUid || linkRevision === null || linkRevision === undefined) return 0;
    return Number(this.#db.prepare(`update memory_impression_refs set state = 'pending_review'
      where platform = ? and platform_uid = ? and link_revision = ? and state = 'active'`)
      .run(String(platform), String(platformUid), Number(linkRevision)).changes);
  }

  /** 印象历史（含已结束的）——追溯与 S5 清理判定用。 */
  impressionHistory({ chatKey = null, userId = null, limit = 200 } = {}) {
    const clauses = [];
    const params = [];
    if (chatKey) { clauses.push('chat_key = ?'); params.push(String(chatKey)); }
    if (userId) { clauses.push('user_id = ?'); params.push(String(userId)); }
    const where = clauses.length ? `where ${clauses.join(' and ')}` : '';
    return this.#db.prepare(`select chat_key, member_key, user_id, seq, content, created_at, first_seen_at, ended_at, active from memory_impressions ${where} order by seq desc limit ?`)
      .all(...params, Math.max(1, Math.min(5000, Number(limit) || 200)))
      .map(row => ({
        chatKey: row.chat_key, memberKey: row.member_key, userId: row.user_id, seq: Number(row.seq),
        content: row.content, createdAt: Number(row.created_at), firstSeenAt: Number(row.first_seen_at),
        endedAt: row.ended_at === null ? null : Number(row.ended_at), active: Number(row.active) === 1,
      }));
  }

  /** 计数视图（状态页/CLI）。 */
  counts() {
    const member = this.#db.prepare('select count(*) as c from memory_members').get();
    const chats = this.#db.prepare('select count(distinct chat_key) as c from memory_members').get();
    const active = this.#db.prepare('select count(*) as c from memory_impressions where active = 1').get();
    const all = this.#db.prepare('select count(*) as c from memory_impressions').get();
    let refs = 0, pending = 0;
    try {
      refs = Number(this.#db.prepare('select count(*) as c from memory_impression_refs').get().c);
      pending = Number(this.#db.prepare("select count(*) as c from memory_impression_refs where state = 'pending_review'").get().c);
    } catch { /* older read-only snapshot without the S8 sidecar */ }
    return {
      chats: Number(chats.c), members: Number(member.c), activeImpressions: Number(active.c),
      impressionRows: Number(all.c), impressionRefs: refs, pendingImpressionRefs: pending,
    };
  }

  /**
   * v3：印象读模型（stable / recent / candidates）。prompt 只读这张表；
   * memory_impressions 仍是 append-only 历史。缺失时由 MemoryStore 派生 fallback。
   */
  deleteProfile(chatKey, memberKey) {
    const key = String(memberKey ?? '').trim();
    if (!key) return { deleted: false, memberKey: '' };
    const changed = this.#db.prepare('delete from memory_impression_profile where chat_key = ? and member_key = ?')
      .run(String(chatKey), key).changes;
    return { deleted: Number(changed) > 0, memberKey: key };
  }

  getProfile(chatKey, memberKey) {
    if (this.#isAmbiguousLegacyMemberKey(String(chatKey), String(memberKey))) return null;
    const row = this.#db.prepare('select * from memory_impression_profile where chat_key = ? and member_key = ?')
      .get(String(chatKey), String(memberKey));
    return row ? this.#decodeProfile(row) : null;
  }

  listProfiles(chatKey) {
    return this.#db.prepare('select * from memory_impression_profile where chat_key = ? order by updated_at desc')
      .all(String(chatKey))
      .filter(row => !this.#isAmbiguousLegacyMemberKey(row.chat_key, row.member_key))
      .map(row => this.#decodeProfile(row));
  }

  putProfile({ chatKey, memberKey, stable = [], recent = [], candidates = [], source = 'derived', now = this.#now() } = {}) {
    const key = String(chatKey);
    const member = String(memberKey);
    if (this.#isAmbiguousLegacyMemberKey(key, member)) {
      const row = this.#memberRow(key, member);
      const status = this.#legacyRowStatus(row);
      throw legacyMemberAmbiguousError(key, member, row, status.reason);
    }
    const stableJson = JSON.stringify(Array.isArray(stable) ? stable : []);
    const recentJson = JSON.stringify(Array.isArray(recent) ? recent : []);
    const candidatesJson = JSON.stringify(Array.isArray(candidates) ? candidates : []);
    return this.#db.txSync(() => {
      const current = this.#db.prepare('select revision from memory_impression_profile where chat_key = ? and member_key = ?')
        .get(key, member);
      const revision = current ? Number(current.revision) + 1 : 1;
      this.#db.prepare(`
        insert into memory_impression_profile
          (chat_key, member_key, revision, stable_json, recent_json, candidates_json, updated_at, last_confirmed_at, source)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(chat_key, member_key) do update set
          revision = excluded.revision, stable_json = excluded.stable_json, recent_json = excluded.recent_json,
          candidates_json = excluded.candidates_json, updated_at = excluded.updated_at,
          last_confirmed_at = excluded.last_confirmed_at, source = excluded.source
      `).run(key, member, revision, stableJson, recentJson, candidatesJson, Number(now) || this.#now(), Number(now) || this.#now(), String(source || 'derived'));
      return { revision, memberKey: member };
    });
  }

  getUpdateState(chatKey) {
    const row = this.#db.prepare('select * from memory_update_state where chat_key = ?').get(String(chatKey));
    if (!row) {
      return {
        chatKey: String(chatKey), lastMessageAt: 0, lastUpdateAt: 0, lastStableAt: 0,
        lastStatus: 'idle', lastError: null, watermarks: {}, dailyDate: '', dailyCount: 0,
        nextEligibleAt: 0, runningSince: null, updatedAt: 0,
      };
    }
    return this.#decodeUpdateState(row);
  }

  putUpdateState(chatKey, patch = {}) {
    const key = String(chatKey);
    const current = this.getUpdateState(key);
    const next = { ...current, ...patch, chatKey: key, updatedAt: Number(patch.updatedAt ?? this.#now()) };
    const watermarks = next.watermarks && typeof next.watermarks === 'object' ? next.watermarks : {};
    this.#db.prepare(`
      insert into memory_update_state
        (chat_key, last_message_at, last_update_at, last_stable_at, last_status, last_error,
         last_watermark_json, daily_date, daily_count, next_eligible_at, running_since, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(chat_key) do update set
        last_message_at = excluded.last_message_at, last_update_at = excluded.last_update_at,
        last_stable_at = excluded.last_stable_at, last_status = excluded.last_status,
        last_error = excluded.last_error, last_watermark_json = excluded.last_watermark_json,
        daily_date = excluded.daily_date, daily_count = excluded.daily_count,
        next_eligible_at = excluded.next_eligible_at, running_since = excluded.running_since,
        updated_at = excluded.updated_at
    `).run(key, Number(next.lastMessageAt) || 0, Number(next.lastUpdateAt) || 0, Number(next.lastStableAt) || 0,
      String(next.lastStatus || 'idle'), next.lastError == null ? null : String(next.lastError),
      JSON.stringify(watermarks), String(next.dailyDate || ''), Number(next.dailyCount) || 0,
      Number(next.nextEligibleAt) || 0, next.runningSince == null ? null : Number(next.runningSince),
      Number(next.updatedAt) || this.#now());
    return this.getUpdateState(key);
  }

  listUpdateStates() {
    return this.#db.prepare('select * from memory_update_state order by updated_at desc').all().map(row => this.#decodeUpdateState(row));
  }

  #decodeProfile(row) {
    const parse = (text, fallback) => {
      try { const value = JSON.parse(text); return Array.isArray(value) ? value : fallback; } catch { return fallback; }
    };
    return {
      chatKey: row.chat_key,
      memberKey: row.member_key,
      revision: Number(row.revision) || 0,
      stable: parse(row.stable_json, []),
      recent: parse(row.recent_json, []),
      candidates: parse(row.candidates_json, []),
      updatedAt: Number(row.updated_at) || 0,
      lastConfirmedAt: Number(row.last_confirmed_at) || 0,
      source: row.source || 'derived',
    };
  }

  #decodeUpdateState(row) {
    let watermarks = {};
    try {
      const value = JSON.parse(row.last_watermark_json);
      if (value && typeof value === 'object' && !Array.isArray(value)) watermarks = value;
    } catch { /* 旧行/坏 JSON 按空水位处理 */ }
    return {
      chatKey: row.chat_key,
      lastMessageAt: Number(row.last_message_at) || 0,
      lastUpdateAt: Number(row.last_update_at) || 0,
      lastStableAt: Number(row.last_stable_at) || 0,
      lastStatus: row.last_status || 'idle',
      lastError: row.last_error ?? null,
      watermarks,
      dailyDate: row.daily_date || '',
      dailyCount: Number(row.daily_count) || 0,
      nextEligibleAt: Number(row.next_eligible_at) || 0,
      runningSince: row.running_since == null ? null : Number(row.running_since),
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  /**
   * 当前群的有效印象内容，按 impressionId 过滤（S8 Person 投影用）。
   * 只读；不改变 active 状态，不跨群。
   */
  impressionContents({ chatKey = null, impressionIds = null, limit = 2000, readSet = null } = {}) {
    const ids = impressionIds ? new Set([...impressionIds].map(String)) : null;
    const scope = readSetClause(readSet, this.#hasScopeColumns);
    const scopeSelect = this.#hasScopeColumns ? ', scope_id, scope_ids_json, cross_scope' : '';
    const where = ['active = 1', chatKey ? 'chat_key = ?' : null, scope.sql || null].filter(Boolean).join(' and ');
    const rows = this.#db.prepare(`
      select chat_key, member_key, digest, user_id, content, created_at${scopeSelect} from memory_impressions
      where ${where}
      order by created_at desc, chat_key asc, member_key asc, digest asc limit ?
    `).all(...(chatKey ? [String(chatKey)] : []), ...scope.args, Math.max(1, Math.min(5000, Number(limit) || 2000)));
    return rows
      .map(row => ({
        impressionId: `${row.chat_key}:${row.member_key}:${row.digest}`,
        chatKey: row.chat_key,
        memberKey: row.member_key,
        userId: row.user_id,
        digest: row.digest,
        content: row.content,
        createdAt: Number(row.created_at),
        ...decodeProvenance(row),
      }))
      .filter(row => !ids || ids.has(row.impressionId));
  }

  /** 一致性：成员 JSON 里的印象数应等于 active 投影数。 */
  verify() {
    const rows = this.#db.prepare('select chat_key, member_key, user_id, name, member_json from memory_members').all();
    const problems = [];
    for (const row of rows) {
      let impressions = [];
      try { impressions = JSON.parse(row.member_json)?.impressions ?? []; } catch { problems.push({ ...row, reason: 'member-json-invalid' }); continue; }
      const active = Number(this.#db.prepare('select count(*) as c from memory_impressions where chat_key = ? and member_key = ? and active = 1').get(row.chat_key, row.member_key).c);
      if (active !== impressions.length) problems.push({ chatKey: row.chat_key, memberKey: row.member_key, expected: impressions.length, actual: active, reason: 'projection-mismatch' });
      const status = this.#legacyRowStatus(row);
      if (status.kind === 'legacy-ambiguous') {
        problems.push({
          chatKey: row.chat_key, memberKey: row.member_key, userId: row.user_id,
          reason: status.reason, legacyAmbiguous: true,
        });
      }
    }
    return { ok: problems.length === 0, members: rows.length, problems: problems.slice(0, 20) };
  }

  /**
   * 为当前成员的有效印象补身份引用。只写 sidecar；没有 Person、解析器缺失或
   * sidecar 不可用时静默跳过。旧 Person 的同一 impression 引用会被标为 pending_review。
   */
  #syncImpressionRefs({ chatKey, key, userId, impressions, now }) {
    if (!this.#identityResolver || !String(userId ?? '').trim()) return;
    let ref = null;
    try { ref = this.#identityResolver({ chatKey, userId: String(userId) }); } catch { ref = null; }
    if (!ref?.personId) return;
    const personId = String(ref.personId);
    const platform = String(ref.platform || 'example');
    const platformUid = String(ref.platformUid || userId);
    const [scopeKind, ...scopeRest] = String(chatKey).split(':');
    const scopeId = scopeRest.join(':');
    const linkRevision = ref.linkRevision === null || ref.linkRevision === undefined
      ? null : (Number.isSafeInteger(Number(ref.linkRevision)) ? Number(ref.linkRevision) : null);
    for (const entry of impressions) {
      const digest = contentDigest(entry.content);
      const impressionId = `${chatKey}:${key}:${digest}`;
      this.#db.prepare(`
        insert into memory_impression_refs
          (impression_id, person_id, platform, platform_uid, chat_key, scope_kind, scope_id, evidence_ref, link_revision, state, created_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
        on conflict(impression_id, person_id) do update set
          platform = excluded.platform, platform_uid = excluded.platform_uid, chat_key = excluded.chat_key,
          scope_kind = excluded.scope_kind, scope_id = excluded.scope_id, evidence_ref = excluded.evidence_ref,
          link_revision = excluded.link_revision,
          state = case when memory_impression_refs.state = 'pending_review' then 'pending_review' else excluded.state end
      `).run(impressionId, personId, platform, platformUid, String(chatKey), scopeKind || 'chat', scopeId,
        `memory:${chatKey}:${key}:${digest}`, linkRevision, now);
      // 同一印象出现了新的 current Person：旧 Person 的引用不能再当 active 读。
      this.#db.prepare("update memory_impression_refs set state = 'pending_review' where impression_id = ? and person_id <> ? and state = 'active'")
        .run(impressionId, personId);
    }
  }

  #decode(row) {
    let parsed = null;
    try { parsed = JSON.parse(row.member_json); } catch { parsed = null; }
    return {
      memberKey: row.member_key,
      userId: row.user_id || String(parsed?.userId ?? ''),
      name: row.name || String(parsed?.name ?? ''),
      impressions: Array.isArray(parsed?.impressions) ? parsed.impressions : [],
      updatedAt: Number(row.updated_at) || 0,
      lastConsolidatedAt: Number(row.last_consolidated_at) || 0,
      revision: Number(row.revision) || 0,
    };
  }
}
