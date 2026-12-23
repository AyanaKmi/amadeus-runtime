// Trace 记录的落盘层：按本地日期分文件的 JSONL，追加写、异步、有界。
//
// 边界：
//   · 只接受 trace.js 生成的元数据记录；写入前再做一次"短标量"校验，任何
//     长字符串、对象或数组都会被丢弃（防止上游改动把正文/参数带进来）。
//   · 单行最大字节数、每日最大条数、目录总量与保留天数都有上限；到上限时
//     丢弃新增诊断并计数，不阻塞、不改变聊天流程。
//   · 目录里只有 trace-YYYY-MM-DD.jsonl；过期与超量清理只删除 trace 自己的文件。
import fs from 'node:fs';
import path from 'node:path';

const FILE_RE = /^trace-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DEFAULT_LINE_BYTES = 16 * 1024;

export function localDayKey(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function scalarOnly(value) {
  if (typeof value === 'boolean') return true;
  // 1e13 覆盖 epoch 毫秒（约 1.8e12）与常见计数；再大就视为异常数据。
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 && value <= 1e13;
  if (typeof value === 'string') return value.length <= 64 && /^[\w./:-]*$/.test(value);
  return false;
}

/**
 * 写入前的二次校验：只保留已知顶层字段与短标量 span 字段。
 * 返回 null 表示这条记录不可写（直接丢弃，不抛错）。
 */
export function sanitizeRunRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const out = {};
  for (const key of ['v', 'type', 'runId', 'sessionId', 'executionRunId', 'chat', 'kind', 'startedAt', 'endedAt', 'durationMs',
    'status', 'model', 'tier', 'historyLimit', 'firstToken', 'firstSendMs']) {
    if (Object.hasOwn(record, key) && scalarOnly(record[key])) out[key] = record[key];
  }
  if (out.type !== 'run' || typeof out.runId !== 'string' || !out.runId) return null;
  const usage = record.usage && typeof record.usage === 'object' ? record.usage : {};
  out.usage = {};
  for (const key of ['in', 'cached', 'out', 'reasoning', 'calls']) {
    if (Object.hasOwn(usage, key) && scalarOnly(usage[key])) out.usage[key] = usage[key];
  }
  const counts = record.counts && typeof record.counts === 'object' ? record.counts : {};
  out.counts = {};
  for (const key of ['calls', 'tools', 'toolLoads', 'sends', 'spans', 'dropped']) {
    if (Object.hasOwn(counts, key) && scalarOnly(counts[key])) out.counts[key] = counts[key];
  }
  const spans = [];
  for (const span of Array.isArray(record.spans) ? record.spans : []) {
    if (!span || typeof span.stage !== 'string' || !/^[A-Za-z]{1,16}$/.test(span.stage)) continue;
    const row = {};
    for (const [key, value] of Object.entries(span)) {
      if (!/^[A-Za-z]{1,24}$/.test(key)) continue;
      if (!['at', 'ms'].includes(key) && !scalarOnly(value)) continue;
      if ((key === 'at' || key === 'ms') && !Number.isFinite(value)) continue;
      row[key] = value;
    }
    spans.push(row);
  }
  out.spans = spans;
  return out;
}

export class TraceStore {
  constructor({ directory, getLimits = () => ({}), now = () => Date.now() } = {}) {
    this.directory = directory;
    this.getLimits = getLimits;
    this.now = now;
    this.queue = Promise.resolve();
    this.pending = 0;
    this.dayCounts = new Map();
    this.skipped = 0;
    this.writeFailures = 0;
    this._lastCleanupAt = 0;
    this._lastCleanup = null;
  }

  #limits() {
    const raw = this.getLimits() || {};
    const int = (value, fallback, min, max) => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
    };
    return {
      retentionDays: int(raw.retentionDays, 7, 0, 365),
      maxBytes: int(raw.maxBytes, 32 * 1024 * 1024, 0, 1024 * 1024 * 1024),
      maxRunsPerDay: int(raw.maxRunsPerDay, 2000, 0, 100000),
      maxLineBytes: int(raw.maxLineBytes, DEFAULT_LINE_BYTES, 1024, 256 * 1024)
    };
  }

  /** 追加一条 run 记录；返回 false 表示被上限拒绝（不抛错）。 */
  append(record) {
    const clean = sanitizeRunRecord(record);
    if (!clean) { this.skipped++; return false; }
    const limits = this.#limits();
    const day = localDayKey(Number(clean.startedAt) || this.now());
    this.pending++;
    this.queue = this.queue
      .then(() => this.#write(day, clean, limits))
      .catch(() => { this.writeFailures++; })
      .finally(() => { this.pending--; });
    return true;
  }

  async #write(day, record, limits) {
    const count = await this.#dayCount(day);
    if (limits.maxRunsPerDay > 0 && count >= limits.maxRunsPerDay) { this.skipped++; return; }
    let line = JSON.stringify(record);
    let trimmed = 0;
    // 超长行：从尾部丢非 Total 的 span（保留结束标记），直到装得下；仍超长则整条丢弃。
    while (line.length > limits.maxLineBytes) {
      let dropAt = -1;
      for (let i = record.spans.length - 1; i >= 0; i--) {
        if (record.spans[i].stage !== 'Total') { dropAt = i; break; }
      }
      if (dropAt < 0) break;
      record.spans.splice(dropAt, 1);
      trimmed++;
      line = JSON.stringify(record);
    }
    if (line.length > limits.maxLineBytes) { this.skipped++; return; }
    if (trimmed) record.truncated = true;
    fs.mkdirSync(this.directory, { recursive: true });
    await fs.promises.appendFile(path.join(this.directory, `trace-${day}.jsonl`), `${line}\n`, 'utf8');
    this.dayCounts.set(day, count + 1);
    if (this.now() - this._lastCleanupAt > 3600000) {
      this._lastCleanupAt = this.now();
      this.cleanup().catch(() => {});
    }
  }

  async #dayCount(day) {
    if (this.dayCounts.has(day)) return this.dayCounts.get(day);
    let count = 0;
    try {
      const text = await fs.promises.readFile(path.join(this.directory, `trace-${day}.jsonl`), 'utf8');
      count = text.split('\n').filter(Boolean).length;
    } catch { count = 0; }
    this.dayCounts.set(day, count);
    return count;
  }

  /** 读取 run 记录（新的在前）。from/to 是 epoch ms，闭区间按运行开始时间过滤。 */
  async readRuns({ from = 0, to = Number.MAX_SAFE_INTEGER, chat = null, runId = null, limit = 200 } = {}) {
    const files = this.#listFiles();
    const out = [];
    for (const file of files.slice().reverse()) {
      if (out.length >= limit) break;
      let text;
      try { text = await fs.promises.readFile(path.join(this.directory, file), 'utf8'); } catch { continue; }
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        if (!record || record.type !== 'run') continue;
        if (runId && record.runId !== runId && record.executionRunId !== runId &&
            !record.spans?.some?.(span => span?.executionRunId === runId)) continue;
        if (chat && record.chat !== chat) continue;
        if (Number(record.startedAt) < from || Number(record.startedAt) > to) continue;
        out.push(record);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  #listFiles() {
    let names = [];
    try { names = fs.readdirSync(this.directory); } catch { return []; }
    return names.filter((name) => FILE_RE.test(name)).sort();
  }

  /** 过期与总量清理：只删 trace 自己的 day 文件，不动当天文件。 */
  async cleanup({ now = this.now() } = {}) {
    const limits = this.#limits();
    const files = this.#listFiles();
    const today = localDayKey(now);
    const stats = [];
    let total = 0;
    for (const name of files) {
      let size = 0;
      try { size = fs.statSync(path.join(this.directory, name)).size; } catch { size = 0; }
      stats.push({ name, size, day: name.match(FILE_RE)[1] });
      total += size;
    }
    const removed = [];
    if (limits.retentionDays > 0) {
      const cutoff = localDayKey(now - limits.retentionDays * 86400000);
      for (const item of stats) {
        if (item.day >= cutoff || item.day === today) continue;
        try { fs.rmSync(path.join(this.directory, item.name), { force: true }); removed.push(item.name); total -= item.size; }
        catch { /* 单个文件失败不影响其它 */ }
      }
    }
    if (limits.maxBytes > 0 && total > limits.maxBytes) {
      for (const item of stats) {
        if (total <= limits.maxBytes) break;
        if (item.day === today || removed.includes(item.name)) continue;
        try { fs.rmSync(path.join(this.directory, item.name), { force: true }); removed.push(item.name); total -= item.size; }
        catch { /* ignore */ }
      }
    }
    const result = { removed, bytes: Math.max(0, total), files: this.#listFiles().length, skipped: this.skipped, writeFailures: this.writeFailures };
    this._lastCleanup = result;
    return result;
  }

  /** 写队列排空（测试与正常退出用）。 */
  async close() {
    let queueError = null;
    try { await this.queue; } catch (error) { queueError = error; }
    if (queueError) throw queueError;
    return { pending: this.pending, skipped: this.skipped, writeFailures: this.writeFailures };
  }

  async stats() {
    const files = this.#listFiles();
    let bytes = 0;
    for (const name of files) {
      try { bytes += fs.statSync(path.join(this.directory, name)).size; } catch { /* ignore */ }
    }
    return { files: files.length, bytes, pending: this.pending, skipped: this.skipped, writeFailures: this.writeFailures, lastCleanup: this._lastCleanup };
  }
}

