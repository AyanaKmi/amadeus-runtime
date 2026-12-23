// Person ↔ 订阅库 subject 的只读对账（阶段 4.4）。
//
// person_subject_links.subject_id 是跨库文本引用，没有外键。这里只检查订阅库里还能不能
// 找到对应 subject：缺失的进报告，不自动 revoke、不自动改链接、不写任何一边的库。
// Person 或订阅模块不可用时返回显式状态，不把“没检查”当成“已一致”。

export function reconcilePersonSubjects({ person = null, handle = null } = {}) {
  if (!person || typeof person.listPersons !== 'function' || typeof person.listView !== 'function') {
    return { ok: false, code: 'PERSON_UNAVAILABLE', scannedPersons: 0, missing: [], missingCount: 0 };
  }
  if (!handle || !handle.ready || typeof handle.subject !== 'function') {
    return { ok: false, code: 'SUBSCRIPTIONS_UNAVAILABLE', scannedPersons: 0, missing: [], missingCount: 0 };
  }
  let persons;
  try {
    persons = person.listPersons({ includeMerged: false, limit: 1000 });
  } catch (error) {
    return { ok: false, code: error?.code ?? 'PERSON_QUERY_FAILED', scannedPersons: 0, missing: [], missingCount: 0 };
  }
  const missing = [];
  let scannedSubjects = 0;
  for (const row of persons) {
    let view;
    try { view = person.listView(row.personId); } catch { continue; }
    for (const link of view?.subjects ?? []) {
      if (link?.state === 'revoked') continue;
      scannedSubjects += 1;
      let subject = null;
      try { subject = handle.subject(String(link.subjectId)); } catch { subject = null; }
      if (!subject) {
        missing.push({
          personId: row.personId,
          subjectId: String(link.subjectId),
          relation: String(link.relation ?? ''),
          state: String(link.state ?? ''),
        });
      }
    }
  }
  return { ok: true, scannedPersons: persons.length, scannedSubjects, missing, missingCount: missing.length };
}
