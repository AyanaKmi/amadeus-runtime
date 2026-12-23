import type {
  ChatMessage,
  ConsoleDataSource,
  Conversation,
  CreateRunInput,
  KnowledgeDoc,
  Run,
  RunFilter,
  RuntimeInfo,
  ScenarioKey,
  TimelineNode,
  ToolInfo,
} from './types';
import {
  DEMO_BASE_MS,
  DEMO_MODEL,
  PRESET_CONVERSATION_IDS,
  PRESET_RUN_IDS,
  PRESET_START_OFFSETS,
  PRESET_TITLES,
  PRESET_USER_MESSAGES,
  buildDemoRun,
  elapsedForNodes,
  tallyTimeline,
} from './demoScenarios';
import type { DemoScenarioKey } from './demoScenarios';
import { truncate } from '../shared/format';

const SCENARIO_ORDER: DemoScenarioKey[] = ['success', 'failed', 'cancelled', 'partial', 'policy_denied'];

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Deterministic assistant text for a finished demo run (never a real model reply). */
export function assistantTextForRun(run: Run): string {
  switch (run.status) {
    case 'success':
    case 'partial':
      return run.finalResponse ?? '（Demo Mode）运行结束，但没有最终回答。';
    case 'failed':
      return `模拟响应失败：${run.error?.message ?? '演示运行失败，未生成最终回答。'}`;
    case 'policy_denied':
      return `模拟响应被策略拒绝：${run.error?.message ?? '示例工具调用被演示策略拒绝。'}`;
    case 'cancelled':
      return '已停止生成（Demo Mode，未产生最终回复）。';
    case 'running':
    default:
      return '';
  }
}

/** Playback handle used by the Playground to reveal a deterministic run step by step. */
export interface DemoPlayback {
  readonly runId: string;
  readonly startedAt: number;
  /** True once every planned node has been revealed (or the run was cancelled). */
  readonly done: boolean;
  /** Reveal the next planned timeline node. Returns null when nothing remains. */
  next(): TimelineNode | null;
  /** Apply the planned final outcome (status, response, error) and finalize. */
  complete(): Run;
  /** Stop generation: append a cancel node, keep revealed steps, finalize as cancelled. */
  cancel(): Run;
}

interface PlaybackRecord {
  plan: Run;
  cursor: number;
  finished: boolean;
}

/**
 * Demo Data Source: in-memory deterministic fixtures, synthetic clock, local
 * playback. No network, no real model, no real tool execution, no persistence.
 * Used only when no local Runtime API is reachable.
 */
export class DemoConsoleDataSource implements ConsoleDataSource {
  readonly kind = 'demo' as const;
  readonly dataMode = 'demo' as const;
  readonly label = 'Demo Mode（静态合成数据 · 未连接本地 Runtime）';

  private runs: Run[] = [];
  private conversations: Conversation[] = [];
  private createdCount = 0;
  private conversationCount = 0;
  private readonly playbacks = new Map<string, PlaybackRecord>();

  constructor() {
    this.seed();
  }

  /** Restore the seeded demo state (used by tests and "reset demo"). */
  resetDemo(): void {
    this.seed();
  }

  private seed(): void {
    this.runs = [];
    this.conversations = [];
    this.createdCount = 0;
    this.conversationCount = 0;
    this.playbacks.clear();

    this.runs = SCENARIO_ORDER.map((scenario) => {
      const startedAt = DEMO_BASE_MS + PRESET_START_OFFSETS[scenario];
      return buildDemoRun(
        {
          conversationId: PRESET_CONVERSATION_IDS[scenario],
          message: PRESET_USER_MESSAGES[scenario],
          scenario,
        },
        {
          id: PRESET_RUN_IDS[scenario],
          startedAt,
          source: 'preset',
          title: PRESET_TITLES[scenario],
        },
      );
    }).sort((a, b) => b.startedAt - a.startedAt);

    const conversations: Conversation[] = this.runs.map((run) => {
      const userAt = run.startedAt - 5000;
      const assistantAt = run.endedAt ?? run.startedAt;
      const assistant: ChatMessage = {
        id: `${run.conversationId}-m2`,
        role: 'assistant',
        text: assistantTextForRun(run),
        at: assistantAt,
        runId: run.id,
        outcome: run.status,
      };
      return {
        id: run.conversationId,
        title: PRESET_TITLES[run.scenario as DemoScenarioKey],
        preview: truncate(assistant.text, 34),
        updatedAt: assistantAt,
        messages: [
          { id: `${run.conversationId}-m1`, role: 'user', text: run.userMessage, at: userAt },
          assistant,
        ],
      };
    });
    this.conversations = conversations.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async listRuns(filter?: RunFilter): Promise<Run[]> {
    const status = filter?.status ?? 'all';
    return this.runs
      .filter((run) => status === 'all' || run.status === status)
      .slice()
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((run) => clone(run));
  }

  async getRun(id: string): Promise<Run | null> {
    const run = this.runs.find((item) => item.id === id);
    return run ? clone(run) : null;
  }

  async listConversations(): Promise<Conversation[]> {
    return this.conversations
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((item) => clone(item));
  }

  async createConversation(title?: string): Promise<Conversation> {
    this.conversationCount += 1;
    const id = `conversation-demo-new-${this.conversationCount}`;
    const conversation: Conversation = {
      id,
      title: title?.trim() || `新会话 · 合成 ${this.conversationCount}`,
      preview: '尚未发送消息',
      updatedAt: DEMO_BASE_MS + (20 + this.conversationCount) * 60_000,
      messages: [],
    };
    this.conversations.unshift(conversation);
    return clone(conversation);
  }

  /** Build a full synthetic run and commit it immediately (no progressive reveal). */
  async createRun(input: CreateRunInput): Promise<Run> {
    const plan = this.allocateRun(input);
    this.runs.unshift(plan);
    return clone(plan);
  }

  /** Stop a running demo playback if one exists; terminal runs are returned unchanged. */
  async cancelRun(id: string): Promise<Run | null> {
    const playback = this.playbacks.get(id);
    if (playback) {
      const live = this.runs.find((item) => item.id === id);
      if (!live) return null;
      if (!playback.finished) {
        const plan = playback.plan;
        live.status = 'cancelled';
        live.endedAt = plan.startedAt + elapsedForNodes(plan.startedAt, live.timeline);
        live.finalResponse = null;
        live.error = null;
        live.timeline.push({
          id: `n${live.timeline.length + 1}`,
          seq: live.timeline.length + 1,
          kind: 'cancel',
          label: '生成已取消',
          status: 'cancelled',
          at: live.endedAt,
          durationMs: 40,
          summary: '用户停止生成；保留已完成步骤，未生成最终回复。',
        });
        playback.finished = true;
        this.playbacks.delete(id);
        this.recount(live);
      }
      return clone(live);
    }
    return this.getRun(id);
  }

  async listTools(): Promise<ToolInfo[]> {
    return [];
  }

  async listKnowledge(): Promise<KnowledgeDoc[]> {
    return [];
  }

  async getRuntimeInfo(): Promise<RuntimeInfo> {
    return {
      name: 'Amadeus Runtime — Agent Hub',
      version: 'demo-mode',
      mode: 'demo',
      modeLabel: 'Demo Mode（静态合成数据 · 未连接本地 Runtime）',
      dataMode: 'demo',
      model: {
        id: DEMO_MODEL,
        provider: 'static-fixture',
        online: false,
        deterministic: true,
        note: '静态 Demo Mode 固定合成场景；未连接本地 Agent Runtime。启动本地控制台服务器可切换为真实本地运行。',
      },
      core: {
        agentRuntime: '未连接（Demo Mode 静态合成数据）',
        toolRuntime: '未连接（Demo Mode 静态合成数据）',
        promptCore: '未连接（Demo Mode 静态合成数据）',
        retrieval: '未连接（Demo Mode 静态合成数据）',
        localChannel: '未连接（Demo Mode 静态合成数据）',
        storage: '浏览器内固定夹具',
        network: '无请求',
      },
      limits: {},
      modules: [
        { id: 'local-runtime', label: '本地 Runtime API', kind: 'shared-core', status: 'not-included', note: '当前页面未检测到本地控制台服务器，回退到静态 Demo Mode。' },
        { id: 'demo-fixtures', label: 'Demo Mode 静态夹具', kind: 'mock', status: 'enabled', note: '固定合成场景与 Demo 时钟；仅用于静态预览。' },
      ],
      promptLayers: [],
      knowledge: {
        docs: 0,
        retrievalStrategy: 'Demo Mode 不含真实检索；启动本地控制台服务器后显示合成语料与检索证据。',
        corpusId: null,
        corpusLabel: '未加载（Demo Mode 静态夹具）',
        synthetic: true,
      },
      note: '当前页面未检测到本地 Runtime API（/api/console/health），因此只显示静态合成数据。请在仓库根目录构建并启动本地控制台服务器。',
    };
  }

  /** Start a progressive demo run for the Playground. Demo Mode only. */
  beginPlayback(input: CreateRunInput): DemoPlayback {
    const plan = this.allocateRun(input);
    const running: Run = {
      ...plan,
      status: 'running',
      endedAt: null,
      durationMs: 0,
      modelCalls: 0,
      toolCalls: 0,
      tokens: null,
      timeline: [],
      finalResponse: null,
      error: null,
    };
    this.runs.unshift(running);
    const record: PlaybackRecord = { plan, cursor: 0, finished: false };
    this.playbacks.set(plan.id, record);
    return this.createHandle(plan.id, record);
  }

  private allocateRun(input: CreateRunInput): Run {
    const index = this.createdCount;
    this.createdCount += 1;
    const startedAt = DEMO_BASE_MS + (10 + index * 3) * 60_000;
    const id = `run-pg-${String(index + 1).padStart(3, '0')}`;
    const scenario = (input.scenario as DemoScenarioKey | undefined) ?? 'success';
    return buildDemoRun({ ...input, scenario: scenario as ScenarioKey }, { id, startedAt, source: 'playground' });
  }

  private liveRun(runId: string): Run {
    const run = this.runs.find((item) => item.id === runId);
    if (!run) throw new Error(`Demo run not found: ${runId}`);
    return run;
  }

  private recount(run: Run): void {
    const tally = tallyTimeline(run.timeline);
    run.modelCalls = tally.modelCalls;
    run.toolCalls = tally.toolCalls;
    run.tokens = tally.tokens;
    run.usage = tally.tokens
      ? {
          promptTokens: tally.tokens.input,
          completionTokens: tally.tokens.output,
          totalTokens: tally.tokens.total,
          cachedTokens: 0,
          calls: tally.modelCalls,
          origin: 'demo-fixture',
        }
      : undefined;
    run.durationMs = run.endedAt !== null ? Math.max(0, run.endedAt - run.startedAt) : elapsedForNodes(run.startedAt, run.timeline);
  }

  private createHandle(runId: string, record: PlaybackRecord): DemoPlayback {
    const source = this;
    return {
      runId,
      get startedAt() {
        return record.plan.startedAt;
      },
      get done() {
        return record.finished || record.cursor >= record.plan.timeline.length;
      },
      next() {
        if (record.finished) return null;
        const node = record.plan.timeline[record.cursor];
        if (!node) return null;
        record.cursor += 1;
        const live = source.liveRun(runId);
        live.timeline.push(clone(node));
        source.recount(live);
        return clone(node);
      },
      complete() {
        const live = source.liveRun(runId);
        if (record.finished) return clone(live);
        live.status = record.plan.status;
        live.endedAt = record.plan.endedAt;
        live.finalResponse = record.plan.finalResponse;
        live.error = clone(record.plan.error);
        source.recount(live);
        record.finished = true;
        source.playbacks.delete(runId);
        return clone(live);
      },
      cancel() {
        const live = source.liveRun(runId);
        if (record.finished) return clone(live);
        const lastEnd = live.timeline.length
          ? live.timeline.reduce((max, node) => Math.max(max, node.at + node.durationMs), live.startedAt)
          : live.startedAt;
        const at = lastEnd + 120;
        const cancelNode: TimelineNode = {
          id: `n${live.timeline.length + 1}`,
          seq: live.timeline.length + 1,
          kind: 'cancel',
          label: '生成已取消',
          status: 'cancelled',
          at,
          durationMs: 40,
          summary: '用户停止生成；保留已完成步骤，未生成最终回复。',
        };
        live.timeline.push(cancelNode);
        live.status = 'cancelled';
        live.endedAt = at + 40;
        live.finalResponse = null;
        live.error = null;
        source.recount(live);
        record.finished = true;
        source.playbacks.delete(runId);
        return clone(live);
      },
    };
  }
}

export { DEMO_BASE_MS, DEMO_MODEL };
