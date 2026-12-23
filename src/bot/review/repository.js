// Adapter between report use cases and the existing atomic evidence store.
import { randomUUID } from 'node:crypto';
import { CHAT, ID, cleanText } from '../growth/schema.js';
import { combineProvenance, provenanceFields } from '../growth/provenance.js';
import { reservedInDay, startedInDay } from '../growth/model-budget.js';
import { buildEvidence, resolveEvidence, subjectsAllowed } from './evidence.js';
import { replayCandidates as buildReplayCandidates, replaySnapshot as buildReplaySnapshot, replayWindow } from './replay-evidence.js';
import { fail, KINDS, generationDecision } from './policy.js';
import { retryDecisionFromTimes } from '../job-retry.js';
import { registerReport, registerReportResearchDecision, cognitionLineageEnabled } from '../../storage/lineage/cognition-adapter.js';

const ended = j => ['done', 'failed', 'cancelled'].includes(j.status);
const REPORT_SOURCE_TABLES = { material: 'materials', episode: 'episodes', insight: 'insights', case: 'behaviorCases', report: 'reports' };
// 报告的来源域取自 manifest 中的内容类条目；job/usage/source 是出处元数据，不参与域归属。
function reportProvenance(state, manifest) {
  const sources = [];
  for (const entry of manifest?.entries ?? []) {
    if (entry.type === 'case') {
      const row = (state.behaviorCases ?? []).find(item => item.id === entry.id);
      for (const id of row?.materialIds ?? []) {
        const material = state.materials.find(item => item.id === id);
        if (material) sources.push(material);
      }
      continue;
    }
    const table = REPORT_SOURCE_TABLES[entry.type];
    if (!table) continue;
    const row = (state[table] ?? []).find(item => item.id === entry.id);
    if (row) sources.push(row);
  }
  return combineProvenance(sources);
}
function withdraw(report) {
  report.status = 'withdrawn'; report.body = null; report.manifest = null; report.history = []; report.notes = [];
  report.research = null; report.fingerprint = null; report.version++;
}
export function revokeReviewEvidence(state, { materialIds = [], insightIds = [], jobIds = [], caseIds = [] }) {
  const materials = new Set(materialIds);
  const cases = new Set(caseIds);
  for (const c of state.behaviorCases || []) if (c.materialIds.some(id => materials.has(id))) cases.add(c.id);
  state.behaviorCases = (state.behaviorCases || []).filter(c => !cases.has(c.id));
  const refs = new Set([...materialIds.map(id => `material:${id}`), ...insightIds.map(id => `insight:${id}`),
    ...jobIds.map(id => `job:${id}`), ...[...cases].map(id => `case:${id}`)]);
  const affected = m => m?.entries?.some(e => refs.has(e.ref));
  for (const r of state.reports || []) if (affected(r.manifest)) withdraw(r);
  for (const j of state.reviewJobs || []) if (affected(j.manifest)) {
    if (!ended(j)) { j.status = 'cancelled'; j.reason = 'evidence-revoked'; }
    j.manifest = null; j.evidenceRevoked = true;
  }
}
// manifest 条目 → 谱系来源：只有 material/episode/insight 有稳定认知身份；
// case/source/job/usage 属于运营/外部记录，跳过而不是伪造 UID。
function lineageSources(state, manifest) {
  const sources = [];
  for (const entry of manifest?.entries || []) {
    if (entry.type === 'material') {
      const material = state.materials.find(m => m.id === entry.id);
      if (material) sources.push({ type: 'material', material });
    } else if (entry.type === 'episode') sources.push({ type: 'episode', id: entry.id });
    else if (entry.type === 'insight') {
      const insight = state.insights.find(i => i.id === entry.id);
      if (insight) sources.push({ type: 'insight', id: insight.id, revision: insight.version });
    }
  }
  return sources;
}
export class GrowthReviewRepository {
  constructor({ store, allowed, canCapture = allowed, onCasesRevoked = () => {}, now = Date.now, materialAllowed = () => true,
    consoleScope = chatKey => /^group:[1-9]\d{0,19}$/.test(String(chatKey || '')), lineage = null, promptSets = null }) {
    this.store = store; this.allowed = allowed; this.canCapture = canCapture; this.onCasesRevoked = onCasesRevoked; this.now = now; this.materialAllowed = materialAllowed; this.lineage = lineage; this.promptSets = promptSets;
    // Console writes to a private scope belong to the current Owner only.
    this.consoleScope = consoleScope;
  }
  assertConsoleScope(chatKey) { if (!this.consoleScope(chatKey)) throw fail('scope-forbidden', 403); }
  async recover() {
    return this.store.transact(s => {
      const jobs = s.reviewJobs.filter(j => j.status === 'running');
      if (!jobs.length) return { unchanged: true };
      for (const j of jobs) { j.status = 'failed'; j.reason = 'interrupted-outcome-unknown'; }
    });
  }
  async maintain(config) {
    return this.store.transact(s => {
      const cutoff = this.now() - config.retentionDays * 86400000;
      const expiredCases = s.behaviorCases.filter(c => c.createdAt < cutoff).map(c => c.id);
      const expiredReports = s.reports.filter(r => r.createdAt < cutoff).map(r => r.id);
      const oldJobs = s.reviewJobs.filter(j => ended(j) && j.createdAt < cutoff);
      if (!expiredCases.length && !expiredReports.length && !oldJobs.length) return { unchanged: true };
      this.onCasesRevoked(s, expiredCases); revokeReviewEvidence(s, { caseIds: expiredCases });
      s.reports = s.reports.filter(r => !expiredReports.includes(r.id));
      s.reviewJobs = s.reviewJobs.filter(j => !oldJobs.includes(j));
    });
  }
  async enqueue({ chatKey, kind, config, automatic, globalBudget }, { commitGuard } = {}) {
    if (!CHAT.test(chatKey || '') || !KINDS.includes(kind)) throw fail('invalid-report-scope');
    return this.store.transact(s => {
      this.assertConsoleScope(chatKey);
      if (!this.allowed(chatKey)) throw fail('review-not-enabled', 409);
      const to = this.now(), from = to - config[`${kind}Hours`] * 3600000;
      let setId = '';
      try { setId = this.promptSets?.setTargetOf?.(chatKey)?.setId || ''; } catch { setId = ''; }
      const snapshot = buildEvidence(s, { chatKey, kind, from, to, materialAllowed: this.materialAllowed, setId });
      const existing = s.reviewJobs.find(j => j.chatKey === chatKey && j.kind === kind && !ended(j));
      if (existing) {
        if (!automatic && existing.automatic) { existing.automatic = false; return { job: existing }; }
        return { unchanged: true, value: { job: existing, duplicate: true } };
      }
      const last = [...s.reports].reverse().find(r => r.chatKey === chatKey && r.kind === kind && r.status !== 'withdrawn');
      const decision = generationDecision(snapshot, last, config, to, automatic);
      if (!decision.ready) return { unchanged: true, value: { skipped: decision.reason, reportId: last?.id } };
      // 同指纹失败按 1h/4h/12h/24h 退避重试，4 次后停止自动重试（证据变化会换指纹）。
      if (automatic) {
        const failures = s.reviewJobs.filter(j => j.chatKey === chatKey && j.kind === kind && j.fingerprint === snapshot.fingerprint
          && j.status === 'failed' && Number.isFinite(j.endedAt)).map(j => j.endedAt);
        if (retryDecisionFromTimes(failures, to).held) return { unchanged: true, value: { skipped: 'failed-window-held' } };
      }
      const requiresModel = kind !== 'reflection' || snapshot.quality.distinctRuns >= config.minCases;
      const ownReserved = s.reviewJobs.filter(j => j.requiresModel && j.createdAt > to - 86400000 && (j.status !== 'cancelled' || Number.isFinite(j.startedAt))).length;
      if (requiresModel && (ownReserved >= config.maxJobsPerDay || reservedInDay(s, to) >= globalBudget)) {
        if (automatic) return { unchanged: true, value: { skipped: 'budget' } };
        throw fail('review-budget', 409);
      }
      const job = { id: randomUUID(), chatKey, kind, status: 'queued', automatic, createdAt: to, reason: decision.reason,
        ...(snapshot.manifest?.setId ? { setId: snapshot.manifest.setId } : {}),
        requiresModel, manifest: snapshot.manifest, quality: snapshot.quality, fingerprint: snapshot.fingerprint };
      s.reviewJobs.push(job); return { job };
    }, { commitGuard });
  }
  async claim(config, globalBudget) {
    return this.store.transact(s => {
      const job = s.reviewJobs.find(j => j.status === 'queued' && this.allowed(j.chatKey) && (!j.automatic || config.autoGenerate));
      if (!job) return { unchanged: true };
      if (job.requiresModel && (startedInDay(s, this.now()) >= globalBudget
        || s.reviewJobs.filter(j => j.requiresModel && Number.isFinite(j.startedAt) && j.startedAt > this.now() - 86400000).length >= config.maxJobsPerDay)) {
        return { unchanged: true };
      }
      let items;
      try { items = resolveEvidence(s, job.manifest); }
      catch { job.status = 'failed'; job.reason = 'evidence-changed'; return { skipped: true }; }
      if (!subjectsAllowed(s, job.manifest, this.materialAllowed)) { job.status = 'cancelled'; job.reason = 'consent-revoked'; job.endedAt = this.now(); return { skipped: true }; }
      job.status = 'running'; job.startedAt = this.now();
      return { job: structuredClone(job), snapshot: { ...job.manifest, items, manifest: job.manifest, quality: job.quality, fingerprint: job.fingerprint } };
    });
  }
  async complete(id, body, metadata, config, { commitGuard } = {}) {
    let lineageContext = null;
    return this.store.transact(s => {
      const j = s.reviewJobs.find(j => j.id === id);
      if (!j || j.status !== 'running') return { unchanged: true };
      if (!this.allowed(j.chatKey) || (j.automatic && !config.autoGenerate)) { j.status = 'cancelled'; j.reason = 'scope-revoked'; return; }
      const items = resolveEvidence(s, j.manifest);
      if (!subjectsAllowed(s, j.manifest, this.materialAllowed)) { j.status = 'cancelled'; j.reason = 'consent-revoked'; j.endedAt = this.now(); return; }
      const model = !j.requiresModel ? 'not-called' : /^[\w./:-]{1,120}$/.test(metadata.model || '') ? metadata.model : 'unknown';
      const usage = j.requiresModel ? {} : null;
      if (usage) for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) usage[key] = Number.isSafeInteger(metadata.usage?.[key]) && metadata.usage[key] >= 0 ? metadata.usage[key] : null;
      const report = { id: randomUUID(), version: 1, kind: j.kind, chatKey: j.chatKey, createdAt: this.now(),
        ...(j.manifest?.setId ? { setId: j.manifest.setId } : {}),
        from: j.manifest.from, to: j.manifest.to, fingerprint: j.fingerprint, manifest: j.manifest,
        quality: j.quality, status: j.requiresModel ? 'provisional' : 'insufficient', body,
        notes: [], history: [], research: null, model, usage,
        ...provenanceFields(reportProvenance(s, j.manifest)) };
      s.reports.push(report); j.status = 'done'; j.reportId = report.id; j.endedAt = this.now(); j.model = report.model; j.usage = report.usage;
      if (this.lineage) {
        if (!cognitionLineageEnabled()) j.lineageWarning = 'lineage-unavailable';
        lineageContext = { report, sources: lineageSources(s, j.manifest), documentRevision: s.revision + 1 };
      }
      return report;
    }, { commitGuard: (commit, tx) => {
      if (tx && this.lineage && lineageContext) {
        registerReport(tx, lineageContext.report, lineageContext.sources, { documentRevision: lineageContext.documentRevision });
      }
      return commitGuard ? commitGuard(commit, tx) : commit();
    } });
  }
  async failed(id, reason) {
    return this.store.transact(s => {
      const j = s.reviewJobs.find(j => j.id === id);
      if (!j || j.status !== 'running') return { unchanged: true };
      j.status = 'failed'; j.reason = reason; j.endedAt = this.now();
    });
  }
  async captureCase({ chatKey, text, context }, config) {
    if (!config.captureBehavior || !this.allowed(chatKey) || !this.canCapture(chatKey) || context?.chatKey !== chatKey || typeof text !== 'string'
      || !ID.test(context.runId || '') || !ID.test(context.deliveryId || '') || !Array.isArray(context.localIds)) return;
    return this.store.transact(s => {
      if (!this.allowed(chatKey) || !this.canCapture(chatKey)) return { unchanged: true };
      const materials = s.materials.filter(m => m.chatKey === chatKey && (m.localIds || [m.localId]).some(id => context.localIds.includes(id)));
      if (!materials.length || s.behaviorCases.some(c => c.deliveryId === context.deliveryId)
        || s.behaviorCases.filter(c => c.runId === context.runId).length >= 3) return { unchanged: true };
      s.behaviorCases.push({ id: randomUUID(), chatKey, createdAt: this.now(), sessionId: context.sessionId,
        runId: context.runId, deliveryId: context.deliveryId, materialIds: materials.map(m => m.id),
        outputText: cleanText(text.slice(0, 1000), 1000), truncated: text.length > 1000,
        model: /^[\w./:-]{1,120}$/.test(context.model || '') ? context.model : 'unknown',
        tools: Array.isArray(context.tools) ? context.tools.filter(t => typeof t === 'string' && /^[\w.-]{1,80}$/.test(t)).slice(0, 20) : null,
        ...(context.setVersion && typeof context.setVersion.setId === 'string' && context.setVersion.setId
          && typeof context.setVersion.setVersionId === 'string' && context.setVersion.setVersionId
          ? { setId: context.setVersion.setId, setVersion: {
            setId: context.setVersion.setId,
            setScope: ['shared', 'user', 'owner'].includes(context.setVersion.setScope) ? context.setVersion.setScope : 'shared',
            setSubject: typeof context.setVersion.setSubject === 'string' ? context.setVersion.setSubject : '',
            versionId: context.setVersion.setVersionId,
            name: typeof context.setVersion.setName === 'string' ? context.setVersion.setName.slice(0, 80) : '',
            ...(typeof context.setVersion.changeId === 'string' && context.setVersion.changeId ? { changeId: context.setVersion.changeId.slice(0, 100) } : {}),
            ...(Number.isSafeInteger(context.setVersion.version) ? { version: context.setVersion.version } : {})
          } } : {}),
        ...(ID.test(context.roleVersion?.profileId || '') && ID.test(context.roleVersion?.versionId || '') && Number.isSafeInteger(context.roleVersion?.version)
          ? { roleVersion: { profileId: context.roleVersion.profileId, versionId: context.roleVersion.versionId, version: context.roleVersion.version,
            trialId: ID.test(context.roleVersion.trialId || '') ? context.roleVersion.trialId : null,
            ...(ID.test(context.roleVersion.changeId || '') ? { changeId: context.roleVersion.changeId } : {}) } } : {}) });
    });
  }
  async setRunId(id, runId) {
    return this.store.transact(s => {
      const j = s.reviewJobs.find(j => j.id === id);
      if (!j || !runId || j.runId === runId) return { unchanged: true };
      j.runId = runId;
      return { value: true };
    });
  }
  async list(chatKey) {
    if (!CHAT.test(chatKey || '')) throw fail('invalid-chat');
    const s = await this.store.read();
    return { reports: s.reports.filter(r => r.chatKey === chatKey).slice(-30).reverse().map(({ body, manifest, notes, history, ...r }) => r),
      jobs: s.reviewJobs.filter(j => j.chatKey === chatKey).slice(-10).reverse().map(({ manifest, ...j }) => j),
      cases: s.behaviorCases.filter(c => c.chatKey === chatKey).length };
  }
  async replayCandidates({ chatKey, hours } = {}) {
    if (!CHAT.test(chatKey || '')) throw fail('invalid-chat');
    this.assertConsoleScope(chatKey);
    if (!this.allowed(chatKey)) throw fail('review-not-enabled', 409);
    const s = await this.store.read(), { from, to } = replayWindow({ hours, now: this.now() });
    return buildReplayCandidates(s, { chatKey, kind: 'review', from, to, materialAllowed: this.materialAllowed });
  }
  async replaySnapshot(input = {}) {
    if (!CHAT.test(input.chatKey || '')) throw fail('invalid-chat');
    this.assertConsoleScope(input.chatKey);
    if (!this.allowed(input.chatKey)) throw fail('review-not-enabled', 409);
    const s = await this.store.read(), { from, to } = replayWindow(input);
    return buildReplaySnapshot(s, { ...input, kind: 'review', from, to, materialAllowed: this.materialAllowed });
  }
  async detail(id) {
    if (!ID.test(id || '')) throw fail('invalid-report-id');
    const s = await this.store.read(), report = s.reports.find(r => r.id === id);
    if (!report) throw fail('report-not-found', 404);
    // 与 review/remove 一致：控制台只能读群聊或 Owner 自己的私聊报告。
    this.assertConsoleScope(report.chatKey);
    const evidence = [];
    for (const entry of report.manifest?.entries || []) {
      // Historical reports stay historical on normal revisions; never substitute a new claim silently.
      try { evidence.push(...resolveEvidence(s, { ...report.manifest, entries: [entry] })); }
      catch { evidence.push({ ref: entry.ref, type: entry.type, unavailable: true }); }
    }
    return { report, evidence };
  }
  async review(id, { expectedVersion, status, note }, { commitGuard } = {}) {
    if (!ID.test(id || '') || !['accepted', 'disputed', 'rejected'].includes(status)) throw fail('invalid-review');
    const text = cleanText(note, 500);
    return this.store.transact(s => {
      const r = s.reports.find(r => r.id === id); if (!r) throw fail('report-not-found', 404);
      this.assertConsoleScope(r.chatKey);
      if (r.version !== expectedVersion || r.status === 'withdrawn' || r.history.length >= 10) throw fail('report-version-conflict', 409);
      r.history.push({ version: r.version, status: r.status, notes: r.notes });
      r.notes = [...r.notes, { actor: 'local-console', text, time: this.now() }]; r.status = status; r.version++;
      // 研究选择只对仍被接受的报告有意义；改判立即失效，依赖它的研究由 manifest 复核回滚。
      if (status !== 'accepted') r.research = null;
      return r;
    }, { commitGuard });
  }
  // 报告作为人格研究证据只由显式选择开启；disputed/rejected/withdrawn 永不允许。
  async selectResearch(id, { expectedVersion, selected, note }, { commitGuard } = {}) {
    if (!ID.test(id || '') || typeof selected !== 'boolean') throw fail('invalid-research-selection');
    const text = typeof note === 'string' && note.trim() ? cleanText(note, 300) : '';
    let decision = null;
    return this.store.transact(s => {
      const r = s.reports.find(r => r.id === id); if (!r) throw fail('report-not-found', 404);
      this.assertConsoleScope(r.chatKey);
      if (r.version !== expectedVersion) throw fail('report-version-conflict', 409);
      if (selected === Boolean(r.research)) return { unchanged: true, value: r };
      if (selected && r.status !== 'accepted') throw fail('report-not-accepted', 409);
      r.research = selected ? { selectedAt: this.now(), selectedBy: 'local-console', note: text } : null;
      r.version++;
      decision = { reportId: r.id, revision: r.version, selected, at: this.now() };
      return r;
    }, { commitGuard: (commit, tx) => {
      if (tx && this.lineage && decision) registerReportResearchDecision(tx, decision);
      return commitGuard ? commitGuard(commit) : commit();
    } });
  }
  async remove(id, { commitGuard } = {}) {
    if (!ID.test(id || '')) throw fail('invalid-report-id');
    return this.store.transact(s => {
      const r = s.reports.find(r => r.id === id); if (!r) throw fail('report-not-found', 404);
      this.assertConsoleScope(r.chatKey);
      // 软撤回：报告可能已被显式选作研究证据，物理删除会让依赖研究无法区分“来源撤回”与“被篡改”。
      if (r.status !== 'withdrawn') withdraw(r);
      for (const j of s.reviewJobs) if (j.reportId === id) j.manifest = null;
      return { removed: true };
    }, { commitGuard });
  }
  async clearCases(chatKey, { commitGuard } = {}) {
    if (!CHAT.test(chatKey || '')) throw fail('invalid-chat');
    return this.store.transact(s => {
      this.assertConsoleScope(chatKey);
      const ids = s.behaviorCases.filter(c => c.chatKey === chatKey).map(c => c.id); this.onCasesRevoked(s, ids); revokeReviewEvidence(s, { caseIds: ids });
    }, { commitGuard });
  }
  async idle() { await this.store.tail; }
}
