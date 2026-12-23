import type { Run, RunStatus, ScenarioKey } from './types';
import { PRESET_RUN_IDS, PRESET_USER_MESSAGES } from './demoScenarios';
import type { DemoScenarioKey } from './demoScenarios';

/**
 * Shared presentation catalog for the Playground scenario cards.
 *
 * The catalog only describes what each seeded demo is meant to show. It never
 * creates runs or fabricates execution data: Local Mock cards resolve seeded
 * runs produced by the local Runtime; Demo Mode cards resolve static fixtures.
 */
export type ScenarioCardMode = ConsoleModeForScenario;
export type ConsoleModeForScenario = 'local-runtime' | 'demo';

export interface ScenarioCardDefinition {
  id: string;
  title: string;
  keyPoint: string;
  prompt: string;
}

export interface ScenarioCard extends ScenarioCardDefinition {
  mode: ScenarioCardMode;
  modeLabel: string;
  runId: string | null;
  status: RunStatus | null;
  scenario?: ScenarioKey;
}

export const SCENARIO_MODE_LABEL: Record<ScenarioCardMode, string> = {
  'local-runtime': 'Local Mock · 实际执行',
  demo: 'Demo Mode · 静态回放',
};

const LOCAL_DEFINITIONS: Array<ScenarioCardDefinition & { match: (run: Run) => boolean }> = [
  {
    id: 'local-calc',
    title: '计算表达式',
    keyPoint: '工具调用 + 结果回填，展开完整执行时间线',
    prompt: '请计算 (128 + 46) * 3 / 9，并给出结果。',
    match: (run) => run.userMessage.includes('请计算') || run.userMessage.includes('128 + 46'),
  },
  {
    id: 'local-knowledge',
    title: '通票退款期限',
    keyPoint: '合成语料检索证据进入上下文并形成回答',
    prompt: '工作坊通票的退款期限是多久？',
    match: (run) => run.userMessage.includes('工作坊通票') || run.userMessage.includes('退款期限'),
  },
  {
    id: 'local-missing-doc',
    title: '缺失文档',
    keyPoint: '请求不存在的文档仍按边界返回，不伪造内容',
    prompt: '请读取不存在的文档 DOC-404。',
    match: (run) => run.userMessage.includes('DOC-404') || run.userMessage.includes('不存在的文档'),
  },
  {
    id: 'local-unknown-tool',
    title: '未知工具',
    keyPoint: '工具必须显式注册；未知工具不执行',
    prompt: '请调用不存在的工具查询库存。',
    match: (run) => run.userMessage.includes('不存在的工具') || run.userMessage.includes('库存'),
  },
  {
    id: 'local-cancel',
    title: '用户取消',
    keyPoint: '取消后保留已完成步骤，不生成最终回答',
    prompt: '慢任务取消演示：请等待后回答。',
    match: (run) => run.userMessage.includes('慢任务取消') || run.userMessage.includes('取消演示'),
  },
];

const DEMO_DEFINITIONS: Array<ScenarioCardDefinition & { key: DemoScenarioKey }> = [
  {
    id: 'demo-success',
    key: 'success',
    title: '正常完成',
    keyPoint: 'web_search → read_note → summarize 全部成功',
    prompt: PRESET_USER_MESSAGES.success,
  },
  {
    id: 'demo-failed',
    key: 'failed',
    title: '模型超时失败',
    keyPoint: '工具重试后模型调用超时，保留失败节点与原因',
    prompt: PRESET_USER_MESSAGES.failed,
  },
  {
    id: 'demo-cancelled',
    key: 'cancelled',
    title: '用户取消',
    keyPoint: '用户停止生成，保留已完成步骤，不生成最终回答',
    prompt: PRESET_USER_MESSAGES.cancelled,
  },
  {
    id: 'demo-partial',
    key: 'partial',
    title: '部分完成',
    keyPoint: 'summarize 失败，仍输出部分结果并说明缺失步骤',
    prompt: PRESET_USER_MESSAGES.partial,
  },
  {
    id: 'demo-policy-denied',
    key: 'policy_denied',
    title: '策略拒绝',
    keyPoint: 'send_summary 被演示策略拒绝，不发起发送',
    prompt: PRESET_USER_MESSAGES.policy_denied,
  },
];

/**
 * Build ordered scenario cards for the active console mode. Each card is
 * linked to an actual seeded run only when that run is loaded from the active
 * data source; otherwise it remains a prompt-only entry point.
 */
export function buildScenarioCards(
  mode: ScenarioCardMode,
  runs: Run[],
): ScenarioCard[] {
  if (mode === 'demo') {
    return DEMO_DEFINITIONS.map((definition) => {
      const run = runs.find(
        (item) => item.id === PRESET_RUN_IDS[definition.key as keyof typeof PRESET_RUN_IDS],
      ) ?? runs.find(
        (item) => item.scenario === definition.key && item.source === 'preset',
      );
      return {
        id: definition.id,
        title: definition.title,
        keyPoint: definition.keyPoint,
        prompt: definition.prompt,
        mode,
        modeLabel: SCENARIO_MODE_LABEL[mode],
        runId: run?.id ?? null,
        status: run?.status ?? null,
        scenario: definition.key,
      };
    });
  }

  return LOCAL_DEFINITIONS.map((definition) => {
    const run = runs.find((item) => definition.match(item));
    return {
      id: definition.id,
      title: definition.title,
      keyPoint: definition.keyPoint,
      prompt: definition.prompt,
      mode,
      modeLabel: SCENARIO_MODE_LABEL[mode],
      runId: run?.id ?? null,
      status: run?.status ?? null,
    };
  });
}
