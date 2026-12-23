// 身份只读治理（S3）：把「Person / 账号 / 主体 / 别名 / 名字」拼成一份可解释视图，并列出冲突。
//
// 边界：
//   - **只读**：不写 person_*、不改 subject/alias、不动 ACL；没有 authorize/claim 入口。
//   - 纯函数：输入是快照（两份库的行），输出是视图与冲突；不读时钟、不连库。
//   - 冲突只报告，不自动修复；合并只沿 merged_into 解析，不搬链接。
//
// 为什么单独一层：Owner 需要先看见“现在系统以为谁是谁”，才谈得上后续写入/Claim/Tag。
// 这个视图同时给 Owner API 与只读 CLI 用，口径只写一次。

export const GOVERNANCE_CODE = Object.freeze({
  SUBJECT_MULTI_OWNER: 'SUBJECT_MULTI_OWNER',
  ACCOUNT_MULTI_PERSON: 'ACCOUNT_MULTI_PERSON',
  SUBJECT_LINK_MISSING: 'SUBJECT_LINK_MISSING',
  SUBJECT_WITHOUT_IDENTITY: 'SUBJECT_WITHOUT_IDENTITY',
  ALIAS_TARGET_MISSING: 'ALIAS_TARGET_MISSING',
  ALIAS_TARGET_AMBIGUOUS: 'ALIAS_TARGET_AMBIGUOUS',
  PERSON_MERGE_TARGET_MISSING: 'PERSON_MERGE_TARGET_MISSING',
  PERSON_MERGED: 'PERSON_MERGED',
  ACCOUNT_UNCONFIRMED: 'ACCOUNT_UNCONFIRMED',
  SUBSCRIPTIONS_UNAVAILABLE: 'SUBSCRIPTIONS_UNAVAILABLE'
});

const OWN_RELATIONS = new Set(['owns', 'operates']);

function identityKey(kind, externalId) {
  return `${String(kind ?? '')}:${String(externalId ?? '')}`;
}

function canonicalResolver(persons) {
  const byId = new Map(persons.map(row => [String(row.personId), row]));
  return function canonicalOf(personId) {
    let id = String(personId ?? '');
    const seen = new Set();
    let mergedInto = null;
    while (id) {
      const row = byId.get(id);
      if (!row) return { id, mergedInto, missing: true };
      mergedInto = row.mergedInto ?? null;
      if (!mergedInto) return { id, mergedInto: null, missing: false };
      if (seen.has(id)) return { id, mergedInto, missing: false, cycle: true };
      seen.add(id);
      id = String(mergedInto);
    }
    return { id: '', mergedInto, missing: true };
  };
}

/**
 * @param {object} snapshot
 * @param {Array} snapshot.persons      [{personId, mergedInto, note, createdAt}]
 * @param {Array} snapshot.accounts     [{personId, platform, platformUid, state, evidenceType}]
 * @param {Array} snapshot.names        [{platform, platformUid, chatKey, name, kind, visibility}]
 * @param {Array} snapshot.subjectLinks [{personId, subjectId, relation, state}]
 * @param {Array} snapshot.subjects     [{subjectId, displayName, identities:[{kind, externalId}]}]
 * @param {Array} snapshot.aliases      [{scopeKind, scopeId, alias, subjectKind, subjectId, personKey, createdBy}]
 * @param {boolean} [snapshot.subscriptionsAvailable]
 */
export function buildIdentityGovernance({
  persons = [], accounts = [], names = [], subjectLinks = [],
  subjects = [], aliases = [], subscriptionsAvailable = true
} = {}) {
  const canonicalOf = canonicalResolver(persons);
  const conflicts = [];
  const conflict = (code, severity, detail) => conflicts.push({ code, severity, ...detail });

  const subjectById = new Map(subjects.map(row => [String(row.subjectId), row]));
  const identityIndex = new Map();
  for (const subject of subjects) {
    for (const identity of subject.identities ?? []) {
      const key = identityKey(identity.kind, identity.externalId);
      if (!identityIndex.has(key)) identityIndex.set(key, []);
      identityIndex.get(key).push(String(subject.subjectId));
    }
  }

  // 只统计 canonical：合并后的源 Person 不参与“同一主体被两个人拥有”的判定。
  const ownedBy = new Map();
  for (const link of subjectLinks) {
    if (String(link.state ?? '') !== 'confirmed') continue;
    if (!OWN_RELATIONS.has(String(link.relation ?? ''))) continue;
    const canonical = canonicalOf(link.personId);
    if (!canonical.id) continue;
    const subjectId = String(link.subjectId);
    if (!ownedBy.has(subjectId)) ownedBy.set(subjectId, new Set());
    ownedBy.get(subjectId).add(canonical.id);
  }
  for (const [subjectId, owners] of ownedBy) {
    if (owners.size > 1) {
      conflict(GOVERNANCE_CODE.SUBJECT_MULTI_OWNER, 'conflict', {
        subjectId, persons: [...owners],
        detail: `主体 ${subjectId} 同时被 ${owners.size} 个 Person 以 confirmed owns/operates 持有`
      });
    }
  }

  const accountsByPerson = new Map();
  const accountOwners = new Map();
  for (const account of accounts) {
    const canonical = canonicalOf(account.personId);
    const key = `${account.platform}:${account.platformUid}`;
    const confirmed = String(account.state ?? '') === 'confirmed';
    if (confirmed) {
      if (!accountOwners.has(key)) accountOwners.set(key, new Set());
      accountOwners.get(key).add(canonical.id || String(account.personId));
    }
    if (!accountsByPerson.has(canonical.id)) accountsByPerson.set(canonical.id, []);
    accountsByPerson.get(canonical.id).push({ ...account, canonical });
  }
  for (const [key, owners] of accountOwners) {
    if (owners.size > 1) {
      conflict(GOVERNANCE_CODE.ACCOUNT_MULTI_PERSON, 'conflict', {
        account: key, persons: [...owners],
        detail: `账号 ${key} 同时被 ${owners.size} 个 Person 以 confirmed 关联`
      });
    }
  }

  const namesByAccount = new Map();
  for (const row of names) {
    const key = `${row.platform}:${row.platformUid}`;
    if (!namesByAccount.has(key)) namesByAccount.set(key, []);
    namesByAccount.get(key).push(row);
  }

  const linksByPerson = new Map();
  for (const link of subjectLinks) {
    const canonical = canonicalOf(link.personId);
    if (!canonical.id) continue;
    if (!linksByPerson.has(canonical.id)) linksByPerson.set(canonical.id, []);
    linksByPerson.get(canonical.id).push(link);
    if (String(link.state ?? '') !== 'revoked' && !subjectById.has(String(link.subjectId))) {
      conflict(GOVERNANCE_CODE.SUBJECT_LINK_MISSING, 'conflict', {
        personId: canonical.id, subjectId: String(link.subjectId),
        detail: `Person 绑定的主体 ${link.subjectId} 在订阅库里不存在（跨库漂移，只报告不自动撤销）`
      });
    }
  }

  for (const subject of subjects) {
    if (!(subject.identities ?? []).length) {
      conflict(GOVERNANCE_CODE.SUBJECT_WITHOUT_IDENTITY, 'notice', {
        subjectId: String(subject.subjectId),
        detail: `主体 ${subject.subjectId} 没有外部身份，无法从源反推/匹配`
      });
    }
  }

  for (const alias of aliases) {
    const key = identityKey(alias.subjectKind, alias.subjectId);
    const targets = identityIndex.get(key) ?? [];
    if (!targets.length) {
      conflict(GOVERNANCE_CODE.ALIAS_TARGET_MISSING, 'conflict', {
        alias: `${alias.scopeKind}:${alias.scopeId}:${alias.alias}`, target: key,
        detail: `别名指向的 ${key} 没有任何主体身份与之对应`
      });
    } else if (targets.length > 1) {
      conflict(GOVERNANCE_CODE.ALIAS_TARGET_AMBIGUOUS, 'conflict', {
        alias: `${alias.scopeKind}:${alias.scopeId}:${alias.alias}`, target: key, subjects: [...new Set(targets)],
        detail: `别名指向的 ${key} 同时属于 ${new Set(targets).size} 个主体`
      });
    }
  }

  for (const person of persons) {
    if (person.mergedInto) {
      if (!persons.some(row => String(row.personId) === String(person.mergedInto))) {
        conflict(GOVERNANCE_CODE.PERSON_MERGE_TARGET_MISSING, 'conflict', {
          personId: String(person.personId), mergedInto: String(person.mergedInto),
          detail: `Person 的合并指针指向不存在的 ${person.mergedInto}`
        });
      } else {
        conflict(GOVERNANCE_CODE.PERSON_MERGED, 'notice', {
          personId: String(person.personId), mergedInto: String(person.mergedInto),
          detail: `Person 已合并到 ${person.mergedInto}；其链接仍在原行，视图按 canonical 归并`
        });
      }
    }
    const canonical = canonicalOf(person.personId);
    if (canonical.missing) continue;
    for (const account of accountsByPerson.get(canonical.id) ?? []) {
      if (String(account.state ?? '') !== 'confirmed') {
        conflict(GOVERNANCE_CODE.ACCOUNT_UNCONFIRMED, 'notice', {
          personId: canonical.id, account: `${account.platform}:${account.platformUid}`, state: account.state,
          detail: `账号关联状态为 ${account.state}，不参与“我的”解析与 ACL 判定`
        });
      }
    }
  }

  if (!subscriptionsAvailable) {
    conflict(GOVERNANCE_CODE.SUBSCRIPTIONS_UNAVAILABLE, 'notice', {
      detail: '订阅模块不可用：本次没有检查主体/别名，不能据此认为“没有冲突”'
    });
  }

  const personViews = persons
    .filter(person => !person.mergedInto)
    .map(person => {
      const personId = String(person.personId);
      const personAccounts = (accountsByPerson.get(personId) ?? []).map(account => ({
        platform: account.platform,
        uid: String(account.platformUid),
        state: account.state,
        evidenceType: account.evidenceType ?? null,
        names: (namesByAccount.get(`${account.platform}:${account.platformUid}`) ?? []).map(row => ({
          name: row.name, kind: row.kind, chatKey: row.chatKey ?? null, visibility: row.visibility ?? null
        }))
      }));
      const personSubjects = (linksByPerson.get(personId) ?? []).map(link => {
        const subject = subjectById.get(String(link.subjectId)) ?? null;
        return {
          subjectId: String(link.subjectId),
          relation: link.relation,
          state: link.state,
          found: Boolean(subject),
          displayName: subject?.displayName ?? null,
          identities: subject?.identities ?? []
        };
      });
      const personNames = [];
      const seenNames = new Set();
      for (const account of personAccounts) {
        for (const name of account.names ?? []) {
          const key = `${name.name}\u0000${name.kind}\u0000${name.chatKey ?? ''}\u0000${name.visibility ?? ''}`;
          if (seenNames.has(key)) continue;
          seenNames.add(key);
          personNames.push(name);
        }
      }
      return {
        personId,
        note: person.note ?? null,
        accounts: personAccounts,
        names: personNames,
        subjects: personSubjects,
        aliases: aliases.filter(alias => {
          const key = identityKey(alias.subjectKind, alias.subjectId);
          return personSubjects.some(link => (link.identities ?? []).some(identity => identityKey(identity.kind, identity.externalId) === key));
        }).map(alias => ({
          scope: `${alias.scopeKind}:${alias.scopeId}`, alias: alias.alias, target: identityKey(alias.subjectKind, alias.subjectId)
        }))
      };
    });

  return {
    counts: {
      persons: persons.length,
      canonical: personViews.length,
      merged: persons.filter(person => person.mergedInto).length,
      accounts: accounts.length,
      confirmedAccounts: accounts.filter(account => String(account.state ?? '') === 'confirmed').length,
      subjectLinks: subjectLinks.length,
      subjects: subjects.length,
      aliases: aliases.length,
      conflicts: conflicts.filter(item => item.severity === 'conflict').length,
      notices: conflicts.filter(item => item.severity === 'notice').length
    },
    persons: personViews,
    conflicts
  };
}

function safe(fn, fallback) {
  try { return fn(); } catch { return fallback; }
}

/**
 * 从 PersonService 取快照。已合并的源 Person 只保留在 persons 列表里（用于报告合并指针），
 * 账号/名字/主体链接按 canonical 取一次。
 */
export function personSnapshot(personService, { limit = 1000 } = {}) {
  const persons = (personService.listPersons({ includeMerged: true, limit }) ?? [])
    .map(row => ({
      personId: String(row.personId),
      mergedInto: row.mergedInto ?? null,
      note: row.note ?? null,
      createdAt: row.createdAt ?? null
    }));
  const accounts = [];
  const names = [];
  const subjectLinks = [];
  for (const person of persons) {
    if (person.mergedInto) continue;
    const view = safe(() => personService.listView(person.personId), null);
    if (!view) continue;
    for (const account of view.accounts ?? []) {
      accounts.push({
        personId: person.personId,
        platform: String(account.platform ?? ''),
        platformUid: String(account.platformUid ?? ''),
        state: String(account.state ?? ''),
        evidenceType: account.evidenceType ?? null
      });
    }
    for (const name of view.names ?? []) {
      names.push({
        platform: String(name.platform ?? ''),
        platformUid: String(name.platformUid ?? ''),
        chatKey: name.chatKey ?? null,
        name: String(name.name ?? ''),
        kind: String(name.kind ?? ''),
        visibility: name.visibility ?? null
      });
    }
    for (const link of view.subjects ?? []) {
      subjectLinks.push({
        personId: person.personId,
        subjectId: String(link.subjectId ?? ''),
        relation: String(link.relation ?? ''),
        state: String(link.state ?? '')
      });
    }
  }
  return { persons, accounts, names, subjectLinks };
}

/** 从订阅模块 handle 取主体/别名快照；模块未就绪时显式标记不可用。 */
export function subscriptionSnapshot(handle) {
  if (!handle?.ready) return { subjects: [], aliases: [], subscriptionsAvailable: false };
  const subjects = safe(() => handle.subjects?.(), null);
  const aliases = safe(() => handle.allAliases?.(), null);
  return {
    subjects: (subjects ?? []).map(subject => ({
      subjectId: String(subject.subjectId ?? ''),
      displayName: subject.displayName ?? null,
      identities: (subject.identities ?? []).map(identity => ({
        kind: String(identity.kind ?? ''),
        externalId: String(identity.externalId ?? identity.external_id ?? '')
      }))
    })),
    aliases: (aliases ?? []).map(alias => ({
      scopeKind: String(alias.scope?.kind ?? alias.scopeKind ?? ''),
      scopeId: String(alias.scope?.id ?? alias.scopeId ?? ''),
      alias: String(alias.alias ?? ''),
      subjectKind: String(alias.subjectKind ?? ''),
      subjectId: String(alias.subjectId ?? ''),
      personKey: alias.personKey ?? null,
      createdBy: alias.createdBy ?? null
    })),
    subscriptionsAvailable: subjects !== null
  };
}
