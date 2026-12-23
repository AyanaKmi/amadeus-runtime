import { reviewSettings, KINDS, fail } from './policy.js';
import { insufficientReflection, validateReport } from './evidence.js';
import { waitForJobDrain } from '../job-drain.js';
import { describeReason, failureReasonOf } from '../../diagnostics/reason-registry.js';

// Read-only projection: failed rows carry registry metadata; stored schema keeps only `reason`.
const withFailure = row => row.status === 'failed' ? { ...row, failure: describeReason(row.reason) } : row;

// Scheduling and use cases depend on ports, never on HTTP, a model SDK or the chat runtime.
export class GrowthReviewService {
  constructor({ repository, generate, getSettings, getChats, getGlobalBudget, maintainSources = async () => {}, onChange = () => {}, observeJob = (_id, fn) => fn() }) {
    this.observeJob = observeJob;
    Object.assign(this, { repository, generate, getSettings, getChats, getGlobalBudget, maintainSources, onChange });
    this.health = { failures: 0, captureFailures: 0, lastError: null }; this.closed = false;
  }
  config() { return reviewSettings(this.getSettings()); }
  notify(chatKey) { try { this.onChange(chatKey); } catch { /* UI is optional */ } }
  async start() {
    await this.repository.recover();
    this.timer = setInterval(() => this.tick().catch(() => { this.health.lastError = 'review-scheduler-unavailable'; }), 60000);
    this.timer.unref?.(); this.kick();
  }
  async tick() {
    if (this.closed) return;
    await this.maintainSources(); await this.repository.maintain(this.config());
    if (this.config().enabled && this.config().autoGenerate) {
      const plans = [];
      for (const chatKey of this.getChats()) {
        const { reports } = await this.repository.list(chatKey);
        for (const kind of [...KINDS].reverse()) plans.push({ chatKey, kind,
          latest: Math.max(0, ...reports.filter(r => r.kind === kind && r.status !== 'withdrawn').map(r => r.createdAt)) });
      }
      // Oldest successful category gets the next opportunity under a shared budget.
      plans.sort((a, b) => a.latest - b.latest);
      for (const { chatKey, kind } of plans) await this.enqueue(chatKey, kind, true);
    }
    this.kick();
  }
  async enqueue(chatKey, kind, automatic = false, { commitGuard } = {}) {
    if (this.closed) throw fail('review-closed', 409);
    await this.maintainSources(); await this.repository.maintain(this.config());
    const result = await this.repository.enqueue({ chatKey, kind, automatic, config: this.config(), globalBudget: this.getGlobalBudget() }, { commitGuard });
    this.notify(chatKey); this.kick(); return result;
  }
  // 控制台复核走这里：写成功后通知一次，工作台/任务页才能收到 growth-review-update，
  // 而不是只有当前成长页自己重读。
  async review(id, input, { commitGuard } = {}) {
    const report = await this.repository.review(id, input, { commitGuard });
    this.notify(report?.chatKey);
    return report;
  }
  // 显式选择/取消“用于人格研究”；不改变复核状态，只改变证据可得性。
  async selectResearch(id, input, { commitGuard } = {}) {
    const report = await this.repository.selectResearch(id, input, { commitGuard });
    this.notify(report?.chatKey);
    return report;
  }
  kick() {
    if (this.closed) return;
    if (this.worker) { this.again = true; return; }
    this.again = false;
    this.worker = this.process().catch(() => { this.health.lastError = 'review-worker-unavailable'; })
      .finally(() => { this.worker = null; if (this.again) this.kick(); });
  }
  async process() {
    while (!this.closed) {
      const claimed = await this.repository.claim(this.config(), this.getGlobalBudget());
      if (!claimed) return;
      if (claimed.skipped) continue;
      const { job, snapshot } = claimed;
      this.controller = new AbortController();
      const timeout = setTimeout(() => this.controller?.abort(), 120000); timeout.unref?.();
      try {
        let output = {}, body;
        if (job.requiresModel) {
          output = await this.observeJob(job.id, () => this.generate({ chatKey: job.chatKey, snapshot, signal: this.controller.signal }), 'review');
          body = validateReport(output, snapshot);
        } else body = insufficientReflection(snapshot);
        if (this.closed) throw fail('review-interrupted');
        await this.repository.complete(job.id, body, output, this.config());
      } catch (error) {
        const reason = failureReasonOf(error, 'review-generation-failed');
        this.health.failures++; this.health.lastError = reason;
        await this.repository.failed(job.id, reason);
      } finally { clearTimeout(timeout); this.controller = null; this.notify(job.chatKey); }
    }
  }
  async capture(input) {
    if (this.closed || !this.config().enabled || !this.config().captureBehavior) return;
    try { await this.repository.captureCase(input, this.config()); this.notify(input.chatKey); }
    catch { this.health.captureFailures++; this.health.lastError = 'review-capture-failed'; }
  }
  async view(chatKey) {
    await this.maintainSources(); await this.repository.maintain(this.config());
    // HTTP 读取与 detail/remove 使用同一控制台范围；后台 tick 不经过此入口。
    this.repository.assertConsoleScope(chatKey);
    const view = await this.repository.list(chatKey);
    return { ...view, jobs: view.jobs.map(withFailure), settings: this.config(), health: this.health };
  }
  async detail(id) { await this.maintainSources(); await this.repository.maintain(this.config()); return this.repository.detail(id); }
  async replayCandidates(chatKey, options = {}) { await this.maintainSources(); await this.repository.maintain(this.config()); return this.repository.replayCandidates({ chatKey, ...options }); }
  async replaySnapshot(input = {}) { await this.maintainSources(); await this.repository.maintain(this.config()); return this.repository.replaySnapshot(input); }
  async drain() { do { await this.worker; await this.repository.idle(); } while (this.worker); }
  async close() {
    this.closed = true; clearInterval(this.timer); this.controller?.abort();
    await waitForJobDrain(() => this.drain());
  }
}
