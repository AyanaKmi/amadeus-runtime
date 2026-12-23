// S6 Tag：多对多标签的规范化与状态策略。
//
// 边界：
//   - 标签只做“候选扩展”，不参与授权、不改可见性；真实权限仍看 ACL / 主体关联。
//   - 写入只经本文件 → PersonService.addTag → 仓储；同一作用域内同一标签对同一目标
//     只有一条有效行（仓储的部分唯一索引），撤销后可重新声明，历史行保留。
//   - 置信度沿用身份口径：suggested（系统/批量导入）/ claimed（本人声明）/
//     confirmed（Owner 确认）；confirmed 不会被降级。
//   - 证据只接受 owner / message / subscription / import；merge/split/transfer 是账号
//     合并的派生操作，不作为标签证据。

export const TAG_TARGET_KINDS = Object.freeze(['person', 'subject', 'account']);
export const TAG_STATES = Object.freeze(['suggested', 'claimed', 'confirmed', 'revoked']);
export const TAG_EVIDENCE = Object.freeze(['owner', 'message', 'subscription', 'import']);
export const TAG_MAX_CHARS = 32;

function tagError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, status: extra.status ?? 400, ...extra });
}

/**
 * 归一化：全角→半角、去前导 #/@、压空白、小写拉丁、限制 32 字。
 * 中文保持原样（不做简繁/同音转换——那会制造“看起来像”的错误匹配）。
 */
export function normalizeTag(text) {
  const value = String(text ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/^[#＃@]+/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
  if (!value) throw tagError('TAG_INVALID', '标签不能为空', { field: 'tag' });
  if (value.length > TAG_MAX_CHARS) {
    throw tagError('TAG_INVALID', `标签最多 ${TAG_MAX_CHARS} 字`, { field: 'tag' });
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw tagError('TAG_INVALID', '标签不能包含控制字符', { field: 'tag' });
  }
  return value;
}

function normalizeScope(scope) {
  const kind = String(scope?.kind ?? '').trim();
  if (!kind) throw tagError('TAG_INVALID', '标签必须带作用域 scope', { field: 'scope' });
  return { kind, id: scope.id == null ? '' : String(scope.id) };
}

function normalizeTarget(input = {}) {
  const targetKind = String(input.targetKind ?? 'subject');
  if (!TAG_TARGET_KINDS.includes(targetKind)) {
    throw tagError('TAG_INVALID', `目标类型必须是 ${TAG_TARGET_KINDS.join(' / ')}`, { field: 'targetKind' });
  }
  const targetId = String(input.targetId ?? '').trim();
  if (!targetId) throw tagError('TAG_INVALID', '缺少 targetId', { field: 'targetId' });
  const evidenceType = TAG_EVIDENCE.includes(String(input.evidenceType ?? ''))
    ? String(input.evidenceType) : 'message';
  const evidenceRef = input.evidenceRef == null ? null : String(input.evidenceRef).trim().slice(0, 500);
  return { targetKind, targetId, evidenceType, evidenceRef };
}

function result(row, { changed, code }) {
  return { code: changed ? code : 'TAG_UNCHANGED', changed: Boolean(changed), tag: row ?? null };
}

/** 本人/系统提交：默认 claimed；显式 `suggested: true` 进建议队列。 */
export function submitTag(service, input = {}) {
  const tag = normalizeTag(input.tag);
  const scope = normalizeScope(input.scope);
  const target = normalizeTarget(input);
  const state = input.suggested === true ? 'suggested' : 'claimed';
  const written = service.addTag({
    tag,
    ...target,
    scope,
    state,
    createdBy: String(input.createdBy ?? 'self')
  });
  return result(written.tag, { changed: written.changed, code: state === 'suggested' ? 'TAG_SUGGESTED' : 'TAG_CLAIMED' });
}

/** Owner 确认：任何有效行 → confirmed；不存在则直接建一条 confirmed（Owner 即证据）。 */
export function confirmTag(service, input = {}) {
  const tag = normalizeTag(input.tag);
  const scope = normalizeScope(input.scope);
  const target = normalizeTarget(input);
  const written = service.addTag({
    tag,
    ...target,
    scope,
    state: 'confirmed',
    evidenceType: TAG_EVIDENCE.includes(String(input.evidenceType ?? '')) ? String(input.evidenceType) : 'owner',
    createdBy: String(input.actor ?? 'owner'),
    confirmedBy: String(input.actor ?? 'owner')
  });
  return result(written.tag, { changed: written.changed, code: 'TAG_CONFIRMED' });
}

/** Owner 撤销：撤销有效行；没有有效行 → TAG_NOT_FOUND。 */
export function revokeTag(service, input = {}) {
  const tag = normalizeTag(input.tag);
  const scope = normalizeScope(input.scope);
  const target = normalizeTarget(input);
  const revoked = service.revokeTag({ tag, targetKind: target.targetKind, targetId: target.targetId, scope, actor: input.actor ?? 'owner' });
  if (!revoked.changed) throw tagError('TAG_NOT_FOUND', '没有这条有效标签', { status: 404, tag });
  return { code: 'TAG_REVOKED', changed: true, tag: revoked.tag };
}

/** 只读列表；`byTag` 便于后续按标签展开候选。 */
export function listTags(service, { tag = null, targetKind = null, targetId = null, state = null, scope = null, limit = 200 } = {}) {
  const filters = {
    tag: tag ? normalizeTag(tag) : null,
    targetKind: targetKind ? String(targetKind) : null,
    targetId: targetId ? String(targetId) : null,
    state: state ? String(state) : null,
    scope: scope ? normalizeScope(scope) : null,
    limit
  };
  const items = service.listTags(filters) ?? [];
  const byTag = {};
  for (const row of items) {
    if (!byTag[row.tag]) byTag[row.tag] = [];
    byTag[row.tag].push(row);
  }
  return { items, total: items.length, byTag, filters };
}

/**
 * 按标签展开候选（只读）：返回该标签在“当前作用域 + Owner 全局”里的 confirmed 目标。
 * 不自动合并、不写库；调用方拿到候选后仍需自己决定用不用。
 */
export function expandTag(service, { tag, scope } = {}) {
  const name = normalizeTag(tag);
  const current = scope ? normalizeScope(scope) : null;
  const scopes = current ? [current, { kind: 'owner', id: '' }] : [{ kind: 'owner', id: '' }];
  const seen = new Set();
  const targets = [];
  for (const itemScope of scopes) {
    for (const row of service.listTags({ tag: name, state: 'confirmed', scope: itemScope }) ?? []) {
      const key = `${row.targetKind}:${row.targetId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ targetKind: row.targetKind, targetId: row.targetId, scope: row.scope });
    }
  }
  return { tag: name, targets, total: targets.length };
}
