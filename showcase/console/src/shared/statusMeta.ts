// 工作区摘要里的 status 是领域枚举（awaiting_owner / provisional / running…），
// 不是 UI 状态。这里把它翻成「中文标签 + 语义色」，行、预览与抽屉共用同一份口径：
// - 绿色只表示已验证的成功（done / applied / approved）；
// - 未收录状态一律中性，并把原文带出去——不知道 ≠ 成功；
// - 等待 Owner 的审批是 warning，进行中是 running，失败才是 danger。

export type StatusTone = 'neutral' | 'running' | 'warning' | 'danger' | 'success';

const STATUS: Record<string, { label: string; tone: StatusTone }> = {
  // 失败与阻断
  failed: { label: '失败', tone: 'danger' },
  error: { label: '失败', tone: 'danger' },
  isolation_blocked: { label: '隔离阻断', tone: 'danger' },
  delivery_blocked: { label: '投递阻断', tone: 'danger' },
  delivery_unknown: { label: '投递结果未知', tone: 'danger' },
  outcome_unknown: { label: '结果未知', tone: 'danger' },
  // 等待 Owner / 待处理
  awaiting_owner: { label: '待你确认', tone: 'warning' },
  awaiting_artifact_owner: { label: '待你确认产物', tone: 'warning' },
  needs_review: { label: '待复核', tone: 'warning' },
  provisional: { label: '待复核', tone: 'warning' },
  pending: { label: '待处理', tone: 'warning' },
  suggested: { label: '待确认', tone: 'warning' },
  // 进行中
  running: { label: '进行中', tone: 'running' },
  reviewing: { label: '复核中', tone: 'running' },
  inspecting: { label: '检查中', tone: 'running' },
  delivering: { label: '投递中', tone: 'running' },
  delivery_queued: { label: '待投递', tone: 'running' },
  // 排队与收尾：还没开始或已经结束，都不是「成功」
  queued: { label: '排队中', tone: 'neutral' },
  proposed: { label: '已提出', tone: 'neutral' },
  cancelled: { label: '已取消', tone: 'neutral' },
  rejected: { label: '已拒绝', tone: 'neutral' },
  skipped: { label: '已跳过', tone: 'neutral' },
  // 已验证的成功
  done: { label: '已完成', tone: 'success' },
  applied: { label: '已应用', tone: 'success' },
  approved: { label: '已批准', tone: 'success' }
};

export interface StatusMeta { label: string; tone: StatusTone; raw: string }

export function statusMeta(raw: unknown): StatusMeta {
  const key = String(raw ?? '').trim();
  if (!key) return { label: 'UNKNOWN', tone: 'neutral', raw: '' };
  const hit = STATUS[key.toLowerCase()];
  return hit ? { label: hit.label, tone: hit.tone, raw: key } : { label: key, tone: 'neutral', raw: key };
}
