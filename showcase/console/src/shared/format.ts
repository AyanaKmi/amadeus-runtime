import type { RunStatus, ScenarioKey, TimelineNodeKind, TimelineNodeStatus } from '../data/types';
import { errorText, fmtBytes, fmtMs, fmtNumber, fmtTime } from './presentation';

export { errorText, fmtBytes, fmtMs, fmtNumber, fmtTime };
export { statusMeta } from './statusMeta';
export type { StatusMeta as StatusDomainMeta, StatusTone } from './statusMeta';

const pad = (value: number): string => String(value).padStart(2, '0');

/** "10:42:08" in the browser's local timezone. */
export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** "2026-12-01 10:42:08" in the browser's local timezone. */
export function formatStamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${formatClock(ms)}`;
}

/** "12-01 10:42" compact stamp for lists. */
export function formatShort(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} m ${pad(seconds)} s`;
}

export function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1))}…`;
}

export function jsonPretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? 'null';
  } catch {
    return String(value);
  }
}

export function jsonInline(value: unknown, max = 130): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? 'null';
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** One-line "key=value · key=value" summary of tool arguments. */
export function argsInline(args: Record<string, unknown>, max = 130): string {
  const parts = Object.entries(args).map(([key, value]) => {
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    return `${key}=${raw ?? 'null'}`;
  });
  const text = parts.join(' · ');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Compact token counts (1M / 1k) without a trailing .0. */
export function compactTokens(value: number): string {
  return value >= 1_000_000
    ? `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
    : value >= 1000 ? `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(value);
}

export interface StatusMeta {
  label: string;
  tone: 'success' | 'danger' | 'warning' | 'running' | 'unknown';
}

export const RUN_STATUS_META: Record<RunStatus, StatusMeta> = {
  running: { label: '运行中', tone: 'running' },
  success: { label: '成功', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'warning' },
  partial: { label: '部分完成', tone: 'warning' },
  policy_denied: { label: '策略拒绝', tone: 'danger' },
};

export const NODE_STATUS_META: Record<TimelineNodeStatus, StatusMeta> = {
  ok: { label: '成功', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  denied: { label: '已拒绝', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'warning' },
  partial: { label: '部分完成', tone: 'warning' },
  info: { label: '信息', tone: 'unknown' },
  pending: { label: '进行中', tone: 'running' },
};

export const NODE_KIND_LABEL: Record<TimelineNodeKind, string> = {
  model: '模型调用',
  tool: '工具调用',
  retrieval: '检索证据',
  result: '运行结果',
  error: '错误节点',
  cancel: '取消节点',
  policy: '策略节点',
  notice: '提示',
};

export const NODE_KIND_GLYPH: Record<TimelineNodeKind, string> = {
  model: 'M',
  tool: 'T',
  retrieval: 'E',
  result: 'R',
  error: '!',
  cancel: '×',
  policy: 'P',
  notice: 'i',
};

export const SCENARIO_META: Record<ScenarioKey, { label: string; description: string }> = {
  tool_execution: { label: '工具执行', description: '真实调用已注册本地工具并回填结果' },
  knowledge_evidence: { label: '知识证据', description: '合成语料检索证据进入上下文并引用' },
  failure_governance: { label: '失败与治理', description: '工具拒绝、执行失败、运行限制或取消' },
  plain_qa: { label: '纯文本问答', description: '不调用工具的离线 Mock 回答' },
  cancel_demo: { label: '取消演示', description: '通过 AbortSignal 中止运行' },
  success: { label: '成功（Demo）', description: 'web_search → read_note → summarize 全部完成' },
  failed: { label: '失败（Demo）', description: 'read_note 限流重试后模型调用超时' },
  cancelled: { label: '已取消（Demo）', description: '用户停止生成，保留已完成步骤' },
  partial: { label: '部分完成（Demo）', description: 'summarize 失败，仍输出部分结果' },
  policy_denied: { label: '策略拒绝（Demo）', description: 'send_summary 被演示策略拒绝' },
};

export const DEMO_SCENARIO_ORDER: ScenarioKey[] = ['success', 'failed', 'cancelled', 'partial', 'policy_denied'];
