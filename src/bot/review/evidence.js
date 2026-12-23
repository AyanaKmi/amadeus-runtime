// ADR-0003：共享证据内核。review / observation / roles 只读消费同一份证据 manifest；
// 投影选中不是采纳证据，采纳以 roleUsages 的 present-in-request 为准。
// 新增消费者前先确认撤回语义与端口，不要把它当作跨域事实源。
import { fingerprint, fail } from './policy.js';

const rowStamp = (type, row) => fingerprint(dto(type, row));
const tableFor = { material: 'materials', episode: 'episodes', insight: 'insights', case: 'behaviorCases', usage: 'usages', job: 'jobs', source: 'personalitySources', report: 'reports' };
// 出处类条目在写 manifest 时把展示字段一起快照，之后不再回表。
// 运营记录会按保留期被裁剪（growth jobs 24h/50 条），而 manifest 是不可变证据；
// 内容类（material/episode/insight/case）仍必须回表核验 stamp，避免报告脱离事实。
const PROVENANCE_TYPES = new Set(['job']);
const REPORT_SECTIONS = [['observations', '观察'], ['hypotheses', '假设'], ['alternatives', '其他解释'], ['nextSteps', '下一步']];
// 报告正文只在内存里作为模型输入；manifest 只登记身份与 stamp，Lineage 不复制正文。
function reportText(row) {
  if (!row?.body) return '报告正文已撤回。';
  const lines = [];
  for (const [key, title] of REPORT_SECTIONS) for (const item of row.body[key] || []) lines.push(`${title}：${item.text}`);
  return lines.join('\n').slice(0, 4000);
}
function dto(type, row) {
  const time = row.updatedAt || row.createdAt || row.startedAt || 0;
  if (type === 'source') return { type, time, text: row.text, sourceKind: row.kind, revision: row.revision ?? null };
  if (type === 'report') return { type, time: row.createdAt, status: row.status, version: row.version, kind: row.kind, text: reportText(row) };
  if (type === 'material') return { type, time, subjectId: row.subjectId, text: row.text, redacted: row.redacted };
  if (type === 'episode') return { type, time, subjectId: row.subjectId, text: row.summary, quotes: row.evidence.map(e => e.quote), inputRefs: row.evidence.map(e => `material:${e.materialId}`) };
  if (type === 'insight') return { type, time, subjectId: row.subjectId, text: row.claim, version: row.version, epistemic: row.epistemic, access: row.access, contexts: row.contexts,
    evidenceRefs: row.evidenceIds.map(id => `episode:${id}`), counterEvidenceRefs: row.counterEvidenceIds.map(id => `episode:${id}`) };
  if (type === 'case') return { type, time, text: row.outputText, inputRefs: row.materialIds.map(id => `material:${id}`),
    runId: row.runId, model: row.model, tools: row.tools, truncated: row.truncated, context: 'trigger-materials-only', delivery: 'transport-accepted', outcome: 'unknown',
    ...(row.setId ? { setId: row.setId } : {}),
    ...(row.setVersion ? { setVersion: row.setVersion } : {}),
    ...(row.roleVersion ? { roleVersion: row.roleVersion, sessionId: row.sessionId, roleSelection: 'selected-at-projection-not-proof-of-adoption' } : {}) };
  if (type === 'usage') return { type, time, insightId: row.insightId, version: row.version, outcome: row.outcome, attemptId: row.attemptId };
  return { type, time, status: row.status, reason: row.reason, result: row.result, model: row.model };
}
export function buildEvidence(state, { chatKey, chatKeys, kind, from, to, materialAllowed = () => true, setId = '' }) {
  const entries = [], items = [], materialIds = new Set();
  const chats = new Set((Array.isArray(chatKeys) && chatKeys.length ? chatKeys : [chatKey]).filter(k => typeof k === 'string' && k));
  const cleanSetId = typeof setId === 'string' ? setId.slice(0, 64) : '';
  const add = (type, row, id = row.id) => {
    const detail = dto(type, row);
    const ref = `${type}:${id}`, item = { ref, chatKey: row.chatKey || chatKey, ...detail };
    entries.push({
      type, id, ref, chatKey: row.chatKey || chatKey, stamp: rowStamp(type, row), time: detail.time,
      ...(cleanSetId ? { setId: cleanSetId } : {}),
      ...(row.subjectId ? { subjectId: String(row.subjectId) } : {}),
      ...(type === 'insight' ? { epistemic: row.epistemic } : {}),
      ...(type === 'report' ? { reportVersion: row.version } : {}),
      // 出处自包含：job 被裁剪后，报告仍能显示“哪次分析、什么时候、什么状态”。
      ...(PROVENANCE_TYPES.has(type) ? { snapshot: { ...detail } } : {}),
    });
    items.push(item); if (type === 'material') materialIds.add(id);
  };
  const inWindow = row => chats.has(row.chatKey) && (row.updatedAt || row.createdAt || 0) >= from && (row.updatedAt || row.createdAt || 0) <= to;
  const allowedMaterial = row => { try { return materialAllowed(row) !== false; } catch { return true; } };
  for (const m of state.materials.filter(inWindow).filter(allowedMaterial).slice(-40)) add('material', m);
  for (const e of state.episodes.filter(inWindow).filter(e => e.evidence.every(x => materialIds.has(x.materialId))).slice(-10)) add('episode', e);
  const episodes = new Set(items.filter(i => i.type === 'episode').map(i => i.ref.slice(8)));
  for (const i of state.insights.filter(inWindow).filter(i => [...i.evidenceIds, ...i.counterEvidenceIds].every(id => episodes.has(id))).slice(-15)) add('insight', i);
  for (const c of (state.behaviorCases || []).filter(inWindow).filter(c => c.materialIds.every(id => materialIds.has(id))).slice(-15)) add('case', c);
  const insights = new Set(items.filter(i => i.type === 'insight').map(i => i.ref.slice(8)));
  for (const u of state.usages.filter(u => u.createdAt >= from && u.createdAt <= to && insights.has(u.insightId)).slice(-15)) add('usage', u, fingerprint(u));
  // 只纳入已结束的任务元数据：排队/运行中的状态会在几十秒内变化，
  // 把在途任务写进指纹会让刚入队的复盘被自己的“证据变化”作废。
  for (const j of state.jobs.filter(j => inWindow(j) && ['done', 'failed', 'cancelled'].includes(j.status)).slice(-5)) add('job', j);
  // 只有被 Owner 显式选择、且仍为 accepted 的报告才进入人格研究；不按状态自动扫描。
  if (kind === 'personality') for (const r of (state.reports || []).filter(r => r.status === 'accepted' && r.research && chats.has(r.chatKey)).slice(-4)) add('report', r);
  if (kind === 'personality') for (const row of (state.personalitySources || []).filter(inWindow).slice(-11)) add('source', row);
  const manifest = { chatKey, chatKeys: [...chats], kind, from, to, ...(cleanSetId ? { setId: cleanSetId } : {}), entries };
  const distinctRuns = new Set(items.filter(i => i.type === 'case').map(i => i.runId)).size;
  const quality = { materials: materialIds.size, cases: items.filter(i => i.type === 'case').length, distinctRuns,
    behaviorOutcomeKnown: false, sourceLimit: 'bounded-window', contextAvailable: 'selected-metadata-only' };
  return { chatKey, chatKeys: [...chats], kind, from, to, ...(cleanSetId ? { setId: cleanSetId } : {}), manifest, items, quality, fingerprint: fingerprint({ kind, chatKey, chatKeys: [...chats].sort(), ...(cleanSetId ? { setId: cleanSetId } : {}), entries: entries.map(e => [e.ref, e.chatKey, e.stamp]) }) };
}
/** 提交/发布前按主体复核本人授权；只读 manifest，不改变来源版本校验。 */
export function subjectsAllowed(state, manifest, materialAllowed = () => true) {
  for (const e of manifest?.entries || []) {
    const rows = state[tableFor[e.type]] || [];
    const row = rows.find(r => e.type === 'usage' ? fingerprint(r) === e.id : r.id === e.id);
    const subject = row?.subjectId ? String(row.subjectId) : '';
    if (!subject) continue;
    try { if (materialAllowed({ subjectId: subject, chatKey: e.chatKey || manifest.chatKey }) === false) return false; }
    catch { return false; }
  }
  return true;
}
export function resolveEvidence(state, manifest) {  const items = [];
  for (const e of manifest.entries) {
    // 出处类条目自带快照：运营记录被裁剪后仍然可解析，不再回表。
    if (e.snapshot) { items.push({ ref: e.ref, ...e.snapshot }); continue; }
    const rows = state[tableFor[e.type]] || [];
    const row = rows.find(r => e.type === 'usage' ? fingerprint(r) === e.id : r.id === e.id);
    const expectedChat = e.chatKey || manifest.chatKey;
    if (!row || rowStamp(e.type, row) !== e.stamp || (row.chatKey && row.chatKey !== expectedChat)) throw fail('evidence-changed', 409);
    items.push({ ref: e.ref, ...dto(e.type, row) });
  }
  return items;
}
export function validateReport(value, snapshot) {
  if (!value || typeof value !== 'object') throw fail('invalid-report');
  const known = new Map(snapshot.items.map(i => [i.ref, i])), body = {};
  for (const section of ['observations', 'hypotheses', 'alternatives', 'nextSteps']) {
    if (!Array.isArray(value[section]) || value[section].length > 6) throw fail('invalid-report');
    body[section] = value[section].map(item => {
      if (typeof item.text !== 'string' || !item.text.trim() || item.text.length > 500 || !Array.isArray(item.evidenceRefs)
        || !item.evidenceRefs.length || item.evidenceRefs.length > 8 || item.evidenceRefs.some(r => !known.has(r))) throw fail('invalid-report-evidence');
      if (snapshot.kind === 'reflection' && ['observations', 'hypotheses'].includes(section)
        && !item.evidenceRefs.some(r => known.get(r).type === 'case')) throw fail('behavior-evidence-required');
      return { text: item.text.trim(), evidenceRefs: [...new Set(item.evidenceRefs)] };
    });
  }
  if (!body.observations.length) throw fail('empty-observations');
  return body;
}
export function insufficientReflection(snapshot) {
  return { observations: [{ text: `本窗口仅有 ${snapshot.quality.distinctRuns} 个独立运行的实际发送案例，不能据此形成可靠的自我行为判断。`, evidenceRefs: snapshot.items.slice(0, 1).map(i => i.ref) }],
    hypotheses: [], alternatives: [], nextSteps: [{ text: '在明确授权范围内继续收集实际行为及反例；暂不提出人格改变结论。', evidenceRefs: snapshot.items.slice(0, 1).map(i => i.ref) }] };
}
