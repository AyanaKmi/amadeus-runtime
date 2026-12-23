import type {
  CreateRunInput,
  Run,
  RunErrorInfo,
  RunSource,
  RunStatus,
  RunTokens,
  TimelineNode,
  TimelineNodeStatus,
} from './types';
import { truncate } from '../shared/format';

export type DemoScenarioKey = 'success' | 'failed' | 'cancelled' | 'partial' | 'policy_denied';

/**
 * Deterministic synthetic scenarios for Demo Mode.
 * Everything here is fabricated: fixed demo clock, neutral tool names and
 * placeholder text. Nothing is read from a real runtime, model or chat.
 */

/** 2026-12-01 10:42:08 +08:00 — the fixed anchor of the demo clock. */
export const DEMO_BASE_MS = Date.UTC(2026, 11, 1, 2, 42, 8);

export const DEMO_MODEL = 'demo-chat-model';

/** Offsets (ms) of the preset runs relative to the demo base clock. */
export const PRESET_START_OFFSETS: Record<DemoScenarioKey, number> = {
  success: 0,
  failed: -11 * 60_000,
  cancelled: -24 * 60_000,
  partial: -37 * 60_000,
  policy_denied: -50 * 60_000,
};

export const PRESET_RUN_IDS: Record<DemoScenarioKey, string> = {
  success: 'run-demo-success',
  failed: 'run-demo-failed',
  cancelled: 'run-demo-cancelled',
  partial: 'run-demo-partial',
  policy_denied: 'run-demo-policy-denied',
};

export const PRESET_CONVERSATION_IDS: Record<DemoScenarioKey, string> = {
  success: 'conversation-demo-a',
  failed: 'conversation-demo-b',
  cancelled: 'conversation-demo-e',
  partial: 'conversation-demo-c',
  policy_denied: 'conversation-demo-d',
};

export const PRESET_TITLES: Record<DemoScenarioKey, string> = {
  success: '整理示例笔记摘要',
  failed: '检索演示资料并汇总（模型超时）',
  cancelled: '生成周报草稿（用户取消）',
  partial: '汇总三条演示条目（部分完成）',
  policy_denied: '发送示例汇总（策略拒绝）',
};

export const PRESET_USER_MESSAGES: Record<DemoScenarioKey, string> = {
  success: '整理本周示例笔记摘要，列出进展与待办。',
  failed: '检索示例资料并汇总要点。',
  cancelled: '生成一份示例周报草稿。',
  partial: '汇总三条演示条目并给出要点。',
  policy_denied: '把示例汇总发送到会话示例 A。',
};

export interface RunPlanContext {
  id: string;
  startedAt: number;
  source: RunSource;
  title?: string;
}

interface NodeSpec {
  kind: TimelineNode['kind'];
  label: string;
  status: TimelineNodeStatus;
  durationMs: number;
  summary: string;
  tool?: string;
  detail?: TimelineNode['detail'];
}

const GAP_MS = 90;

class PlanBuilder {
  private cursor: number;
  readonly nodes: TimelineNode[] = [];
  constructor(startedAt: number) {
    this.cursor = startedAt;
  }
  add(spec: NodeSpec): TimelineNode {
    const at = this.cursor;
    this.cursor += spec.durationMs + GAP_MS;
    const node: TimelineNode = {
      id: `n${this.nodes.length + 1}`,
      seq: this.nodes.length + 1,
      kind: spec.kind,
      label: spec.label,
      status: spec.status,
      at,
      durationMs: spec.durationMs,
      summary: spec.summary,
      ...(spec.tool ? { tool: spec.tool } : {}),
      ...(spec.detail ? { detail: spec.detail } : {}),
    };
    this.nodes.push(node);
    return node;
  }
  get endedAt(): number {
    return this.nodes.length ? this.cursor - GAP_MS : this.cursor;
  }
  get lastAt(): number {
    return this.nodes.length ? this.nodes[this.nodes.length - 1].at : this.cursor;
  }
}

function modelNode(builder: PlanBuilder, label: string, durationMs: number, summary: string, inputTokens: number, outputTokens: number): TimelineNode {
  return builder.add({
    kind: 'model',
    label,
    status: 'ok',
    durationMs,
    summary,
    detail: { model: { name: DEMO_MODEL, inputTokens, outputTokens } },
  });
}

/** Sum model/tool calls and tokens from the nodes actually present in a run. */
export function tallyTimeline(nodes: TimelineNode[]): { modelCalls: number; toolCalls: number; tokens: RunTokens | null } {
  let modelCalls = 0;
  let toolCalls = 0;
  let input = 0;
  let output = 0;
  for (const node of nodes) {
    if (node.kind === 'model') {
      modelCalls += 1;
      input += node.detail?.model?.inputTokens ?? 0;
      output += node.detail?.model?.outputTokens ?? 0;
    }
    if (node.kind === 'tool') toolCalls += 1;
  }
  return {
    modelCalls,
    toolCalls,
    tokens: modelCalls > 0 ? { input, output, total: input + output } : null,
  };
}

/** Elapsed demo time for a run that is still being revealed. */
export function elapsedForNodes(startedAt: number, nodes: TimelineNode[]): number {
  if (nodes.length === 0) return 0;
  const last = nodes[nodes.length - 1];
  return Math.max(0, last.at + last.durationMs - startedAt);
}

function successPlan(builder: PlanBuilder, message: string): { status: RunStatus; finalResponse: string | null; error: RunErrorInfo | null } {
  modelNode(builder, '模型调用 · 规划', 620, 'demo-chat-model 解析请求，决定先检索合成资料再读取笔记。', 412, 64);
  builder.add({
    kind: 'tool',
    tool: 'web_search',
    label: 'web_search',
    status: 'ok',
    durationMs: 480,
    summary: '检索合成资料库，命中 3 条示例资料。',
    detail: {
      args: { query: '示例项目 A 进展与待办', limit: 3 },
      result: {
        hits: [
          { title: '示例笔记 A-01', kind: 'note' },
          { title: '示例笔记 A-02', kind: 'note' },
          { title: '示例清单 A-03', kind: 'checklist' },
        ],
      },
    },
  });
  builder.add({
    kind: 'tool',
    tool: 'read_note',
    label: 'read_note',
    status: 'ok',
    durationMs: 310,
    summary: '读取合成笔记 note-demo-a01（286 字符）。',
    detail: {
      args: { noteId: 'note-demo-a01' },
      result: { noteId: 'note-demo-a01', title: '示例笔记 A-01', chars: 286 },
    },
  });
  builder.add({
    kind: 'tool',
    tool: 'summarize',
    label: 'summarize',
    status: 'ok',
    durationMs: 520,
    summary: '按要点整理出 3 条摘要。',
    detail: {
      args: { style: 'bullet', maxPoints: 3 },
      result: {
        points: [
          '示例项目 A 完成 3 项计划内任务。',
          '待办：补充验收记录，更新演示清单。',
          '风险：暂无；资料仅来自合成笔记。',
        ],
      },
    },
  });
  modelNode(builder, '模型调用 · 汇总回答', 780, '整合工具结果，生成最终回答。', 902, 186);
  builder.add({
    kind: 'result',
    label: '运行完成',
    status: 'ok',
    durationMs: 60,
    summary: '成功完成 3 次工具调用与 2 次模型调用。',
  });
  const finalResponse =
    `已完成合成请求「${truncate(message, 30)}」（Demo Mode · 确定性 Mock 输出）：\n` +
    '1. 进展：示例项目 A 完成 3 项计划内任务（示例条目 A-01 / A-02 / A-03）。\n' +
    '2. 待办：补充验收记录，更新演示清单。\n' +
    '3. 风险：暂无；资料仅来自合成笔记。';
  return { status: 'success', finalResponse, error: null };
}

function failedPlan(builder: PlanBuilder): { status: RunStatus; finalResponse: string | null; error: RunErrorInfo | null } {
  modelNode(builder, '模型调用 · 规划', 580, 'demo-chat-model 解析请求，决定先检索示例资料。', 398, 58);
  builder.add({
    kind: 'tool',
    tool: 'web_search',
    label: 'web_search',
    status: 'ok',
    durationMs: 450,
    summary: '检索合成资料库，命中 1 条示例资料。',
    detail: {
      args: { query: '示例资料检索', limit: 2 },
      result: { hits: [{ title: '示例资料 B-01', kind: 'note' }] },
    },
  });
  builder.add({
    kind: 'tool',
    tool: 'read_note',
    label: 'read_note',
    status: 'failed',
    durationMs: 300,
    summary: '读取合成笔记失败：示例数据源返回限流（DEMO_RATE_LIMIT）。',
    detail: {
      args: { noteId: 'note-demo-b01' },
      error: {
        code: 'DEMO_RATE_LIMIT',
        message: '示例数据源返回 429：演示限流，本次读取未完成。',
        retryable: true,
      },
    },
  });
  builder.add({
    kind: 'tool',
    tool: 'read_note',
    label: 'read_note · 重试',
    status: 'ok',
    durationMs: 340,
    summary: '重试成功，读取合成笔记 note-demo-b01。',
    detail: {
      args: { noteId: 'note-demo-b01', retry: 1 },
      result: { noteId: 'note-demo-b01', title: '示例笔记 B-01', chars: 204 },
    },
  });
  const timeout = {
    code: 'DEMO_MODEL_TIMEOUT',
    message: '示例模型服务在 30 秒内未返回（合成错误），未生成最终回答。',
    retryable: true,
  };
  builder.add({
    kind: 'model',
    label: '模型调用 · 汇总回答',
    status: 'failed',
    durationMs: 3000,
    summary: '模型调用失败：示例服务超时（DEMO_MODEL_TIMEOUT）。',
    detail: {
      model: { name: DEMO_MODEL, inputTokens: 764, outputTokens: 0 },
      error: timeout,
    },
  });
  const errorNode = builder.add({
    kind: 'error',
    label: '运行失败',
    status: 'failed',
    durationMs: 40,
    summary: '运行以 FAILED 结束：模型调用超时，未生成最终回答。',
    detail: { error: timeout },
  });
  return {
    status: 'failed',
    finalResponse: null,
    error: { ...timeout, nodeId: errorNode.id },
  };
}

function cancelledPlan(builder: PlanBuilder): { status: RunStatus; finalResponse: string | null; error: RunErrorInfo | null } {
  modelNode(builder, '模型调用 · 规划', 560, 'demo-chat-model 解析请求，计划检索示例资料后生成草稿。', 405, 60);
  builder.add({
    kind: 'tool',
    tool: 'web_search',
    label: 'web_search',
    status: 'ok',
    durationMs: 470,
    summary: '检索合成资料库，命中 2 条示例资料。',
    detail: {
      args: { query: '示例周报素材', limit: 3 },
      result: { hits: [{ title: '示例笔记 C-01', kind: 'note' }, { title: '示例笔记 C-02', kind: 'note' }] },
    },
  });
  builder.add({
    kind: 'tool',
    tool: 'read_note',
    label: 'read_note',
    status: 'cancelled',
    durationMs: 120,
    summary: '读取被中止：用户停止生成，未取得完整笔记内容。',
    detail: { args: { noteId: 'note-demo-c01' } },
  });
  builder.add({
    kind: 'cancel',
    label: '生成已取消',
    status: 'cancelled',
    durationMs: 40,
    summary: '用户停止生成；保留已完成步骤，未生成最终回答。',
  });
  return { status: 'cancelled', finalResponse: null, error: null };
}

function partialPlan(builder: PlanBuilder, message: string): { status: RunStatus; finalResponse: string | null; error: RunErrorInfo | null } {
  modelNode(builder, '模型调用 · 规划', 600, 'demo-chat-model 解析请求，计划检索并汇总示例条目。', 420, 70);
  builder.add({
    kind: 'tool',
    tool: 'web_search',
    label: 'web_search',
    status: 'ok',
    durationMs: 430,
    summary: '检索合成资料库，命中 2 条示例条目。',
    detail: {
      args: { query: '示例条目汇总', limit: 3 },
      result: { hits: [{ title: '示例条目 D-01', kind: 'note' }, { title: '示例条目 D-02', kind: 'note' }] },
    },
  });
  builder.add({
    kind: 'tool',
    tool: 'read_note',
    label: 'read_note',
    status: 'ok',
    durationMs: 290,
    summary: '读取合成笔记 note-demo-d01（198 字符）。',
    detail: {
      args: { noteId: 'note-demo-d01' },
      result: { noteId: 'note-demo-d01', title: '示例笔记 D-01', chars: 198 },
    },
  });
  builder.add({
    kind: 'tool',
    tool: 'summarize',
    label: 'summarize',
    status: 'failed',
    durationMs: 900,
    summary: '示例工具超时，摘要生成失败（DEMO_TOOL_TIMEOUT）。',
    detail: {
      args: { style: 'bullet', maxPoints: 3 },
      error: {
        code: 'DEMO_TOOL_TIMEOUT',
        message: '示例工具在演示时限内未返回；合成结果标记为部分完成。',
        retryable: false,
      },
    },
  });
  modelNode(builder, '模型调用 · 汇总回答', 760, '基于已获得的资料输出部分结果，并说明缺失步骤。', 806, 154);
  builder.add({
    kind: 'result',
    label: '部分完成',
    status: 'partial',
    durationMs: 40,
    summary: '2 个工具成功、1 个工具失败；已输出部分结果。',
  });
  const finalResponse =
    `（部分完成 · Demo Mode）已基于 2 条合成资料整理「${truncate(message, 26)}」：\n` +
    '1. 示例项目 A 完成 3 项计划内任务。\n' +
    '2. 待办：补充验收记录。\n' +
    '注意：summarize 步骤失败（DEMO_TOOL_TIMEOUT），第 3 条要点缺失。';
  return { status: 'partial', finalResponse, error: null };
}

function policyDeniedPlan(builder: PlanBuilder): { status: RunStatus; finalResponse: string | null; error: RunErrorInfo | null } {
  modelNode(builder, '模型调用 · 规划', 590, 'demo-chat-model 解析请求，计划整理后调用 send_summary。', 436, 82);
  builder.add({
    kind: 'tool',
    tool: 'web_search',
    label: 'web_search',
    status: 'ok',
    durationMs: 420,
    summary: '检索合成资料库，命中 1 条示例资料。',
    detail: {
      args: { query: '示例会话 A 摘要素材', limit: 2 },
      result: { hits: [{ title: '示例笔记 E-01', kind: 'note' }] },
    },
  });
  builder.add({
    kind: 'tool',
    tool: 'summarize',
    label: 'summarize',
    status: 'ok',
    durationMs: 460,
    summary: '整理出 2 条示例要点。',
    detail: {
      args: { style: 'bullet', maxPoints: 2 },
      result: { points: ['示例项目 A 完成 3 项计划内任务。', '待办：补充验收记录。'] },
    },
  });
  const policy = {
    rule: 'demo-policy/tools.send_summary:no-owner-approval',
    decision: 'denied' as const,
    reason: '演示策略：向会话示例 A 发送汇总需要 Owner 审批；Demo 环境不发起真实发送。',
  };
  builder.add({
    kind: 'tool',
    tool: 'send_summary',
    label: 'send_summary',
    status: 'denied',
    durationMs: 60,
    summary: '策略拒绝：该工具需要 Owner 审批，Demo 策略直接拒绝，不执行发送。',
    detail: {
      args: { target: '会话示例 A（conversation-demo-a）', contentPreview: '示例项目 A 完成 3 项计划内任务…' },
      policy,
    },
  });
  const policyNode = builder.add({
    kind: 'policy',
    label: '工具执行策略拒绝',
    status: 'denied',
    durationMs: 40,
    summary: '运行以 POLICY_DENIED 结束：send_summary 被策略拒绝，未执行发送。',
    detail: { policy },
  });
  return {
    status: 'policy_denied',
    finalResponse: null,
    error: {
      code: 'DEMO_POLICY_DENIED',
      message: `工具 send_summary 被演示策略拒绝（规则 ${policy.rule}）。`,
      nodeId: policyNode.id,
      retryable: false,
    },
  };
}

export function buildDemoRun(input: CreateRunInput, context: RunPlanContext): Run {
  const builder = new PlanBuilder(context.startedAt);
  const scenario: DemoScenarioKey = (input.scenario as DemoScenarioKey | undefined) ?? 'success';
  let outcome: { status: RunStatus; finalResponse: string | null; error: RunErrorInfo | null };
  switch (scenario) {
    case 'failed':
      outcome = failedPlan(builder);
      break;
    case 'cancelled':
      outcome = cancelledPlan(builder);
      break;
    case 'partial':
      outcome = partialPlan(builder, input.message);
      break;
    case 'policy_denied':
      outcome = policyDeniedPlan(builder);
      break;
    case 'success':
    default:
      outcome = successPlan(builder, input.message);
      break;
  }
  const tally = tallyTimeline(builder.nodes);
  const endedAt = builder.endedAt;
  return {
    id: context.id,
    title: context.title ?? `合成请求：${truncate(input.message, 16)}`,
    scenario,
    status: outcome.status,
    source: context.source,
    dataMode: 'demo',
    provenance: 'demo-fixture',
    conversationId: input.conversationId,
    model: DEMO_MODEL,
    userMessage: input.message,
    startedAt: context.startedAt,
    endedAt,
    durationMs: Math.max(0, endedAt - context.startedAt),
    modelCalls: tally.modelCalls,
    toolCalls: tally.toolCalls,
    tokens: tally.tokens,
    ...(tally.tokens
      ? {
          usage: {
            promptTokens: tally.tokens.input,
            completionTokens: tally.tokens.output,
            totalTokens: tally.tokens.total,
            cachedTokens: 0,
            calls: tally.modelCalls,
            origin: 'demo-fixture' as const,
          },
        }
      : {}),
    timeline: builder.nodes,
    finalResponse: outcome.finalResponse,
    error: outcome.error,
  };
}
