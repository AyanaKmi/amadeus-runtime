<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AmButton from '../components/AmButton.vue';
import AmCompactHead from '../components/AmCompactHead.vue';
import AmDialog from '../components/AmDialog.vue';
import AmState from '../components/AmState.vue';
import EvidenceHits from '../components/EvidenceHits.vue';
import RunTimeline from '../components/RunTimeline.vue';
import StatusPill from '../components/StatusPill.vue';
import JsonReader from '../shared/JsonReader.vue';
import type { Run, RunFilterStatus, TimelineNode, ToolFactInfo } from '../data';
import {
  NODE_KIND_LABEL,
  RUN_STATUS_META,
  SCENARIO_META,
  argsInline,
  formatClock,
  formatDuration,
  formatShort,
  formatStamp,
  jsonInline,
  jsonPretty,
} from '../shared/format';
import {
  consoleError,
  consoleLoading,
  consoleMode,
  initConsole,
  isLocalRuntime,
  loadRuns,
  runs,
} from '../stores/consoleStore';
import { navigate } from '../router';
import '../styles/runs.css';

const props = defineProps<{ runId?: string | null }>();

interface FilterItem {
  value: RunFilterStatus;
  label: string;
}

const FILTERS: FilterItem[] = [
  { value: 'all', label: '全部' },
  { value: 'running', label: '运行中' },
  { value: 'success', label: '成功' },
  { value: 'failed', label: '失败' },
  { value: 'cancelled', label: '已取消' },
  { value: 'partial', label: '部分完成' },
  { value: 'policy_denied', label: '策略拒绝' },
];

const POLL_MS = 500;

const statusFilter = ref<RunFilterStatus>('all');
const selectedId = ref<string | null>(props.runId ?? null);
const selectedNodeId = ref<string | null>(null);
const promptSection = ref<HTMLElement | null>(null);
const detailPanel = ref<HTMLElement | null>(null);
const detailHead = ref<HTMLElement | null>(null);
const inspector = ref<HTMLElement | null>(null);
let detailObserver: ResizeObserver | null = null;
let observedHead: HTMLElement | null = null;
let observedWorkbench: HTMLElement | null = null;
let activeMain: HTMLElement | null = null;
let inspectorLayoutFrame: number | null = null;
let nodeSelectionTouched = false;
const rawOpen = ref(false);
const refreshing = ref(false);
const copyState = ref<'idle' | 'copied' | 'failed'>('idle');

let pollTimer: ReturnType<typeof setInterval> | null = null;

const isLive = computed(() => consoleMode.value === 'local-runtime');
const isDemo = computed(() => consoleMode.value === 'demo');

const filteredRuns = computed(() =>
  runs.value.filter((run) => statusFilter.value === 'all' || run.status === statusFilter.value),
);
const selectedRun = computed<Run | null>(() => runs.value.find((run) => run.id === selectedId.value) ?? null);

const selectedNode = computed<TimelineNode | null>(() => {
  const run = selectedRun.value;
  if (!run || !selectedNodeId.value) return null;
  return run.timeline.find((node) => node.id === selectedNodeId.value) ?? null;
});

const PREFERRED_NODE_KINDS: ReadonlySet<TimelineNode['kind']> = new Set([
  'tool',
  'retrieval',
  'error',
  'policy',
  'cancel',
]);

function defaultNodeId(run: Run | null): string | null {
  if (!run?.timeline.length) return null;
  const preferred = run.timeline.find((node) => PREFERRED_NODE_KINDS.has(node.kind));
  return (preferred ?? run.timeline[0]).id;
}

function selectNode(nodeId: string): void {
  nodeSelectionTouched = true;
  selectedNodeId.value = nodeId;
}

/** Clicking a node body (not only its header button) also selects it; inner interactive controls keep their own behavior. */
function onTimelineClick(event: MouseEvent): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest('button, a, summary, input, select, textarea, label, details')) return;
  const node = target.closest<HTMLElement>('.am-tl-node[data-node-id]');
  const nodeId = node?.dataset.nodeId;
  if (nodeId) selectNode(nodeId);
}

function goTools(): void {
  navigate('/tools');
}

function goKnowledge(): void {
  navigate('/knowledge');
}

/** Jump to the in-page Prompt preview section without changing the hash route. */
function jumpToPrompt(): void {
  const el = promptSection.value;
  if (!el) return;
  el.scrollIntoView?.({ block: 'start' });
  el.focus?.({ preventScroll: true });
}

function modelSourceLabel(name: string): string {
  if (name === 'demo-chat-model') return 'Demo 合成值（非真实用量）';
  if (name === 'mock-deterministic-v1') return 'Mock 估算（非 Provider 实际用量）';
  return 'Token 估算值（非真实用量）';
}

function toolFactLines(fact: ToolFactInfo): string[] {
  const lines: string[] = [`status ${fact.status} · effect ${fact.effect} · ok ${fact.ok ? 'true' : 'false'}`];
  const flags: string[] = [];
  if (fact.started) flags.push('started');
  if (fact.deduped) flags.push('deduped');
  if (fact.cancelled) flags.push('cancelled');
  if (fact.timedOut) flags.push('timedOut');
  if (fact.notStarted) flags.push('notStarted');
  if (fact.truncated) flags.push('truncated');
  if (flags.length) lines.push(`shared ToolFact · ${flags.join(' / ')}`);
  if (typeof fact.execMs === 'number' && fact.execMs > 0) lines.push(`execMs ${formatDuration(fact.execMs)}`);
  if (fact.reason) lines.push(`reason ${fact.reason}`);
  return lines;
}

const selectedNodeView = computed(() => {
  const node = selectedNode.value;
  if (!node) return null;
  const detail = node.detail;
  const args = detail?.args;
  const result = detail?.result;
  const model = detail?.model;
  return {
    node,
    argsText: args !== undefined ? argsInline(args, 360) : null,
    resultText: result !== undefined ? jsonInline(result, 480) : null,
    factLines: detail?.toolFact ? toolFactLines(detail.toolFact) : [],
    modelName: model?.name ?? null,
    modelUsage: model ? `输入 ${model.inputTokens} / 输出 ${model.outputTokens} tokens` : null,
    modelSource: model ? modelSourceLabel(model.name) : null,
    error: detail?.error ?? null,
    policy: detail?.policy ?? null,
    retrieval: detail?.retrieval ?? null,
    detail: detail ?? null,
  };
});

const headNote = computed(() =>
  isLive.value
    ? '查看 Run 状态、执行时间线、工具事实、检索证据、终止原因与 Prompt 只读预览；运行中的 Run 会自动刷新。'
    : '查看合成 Run 的状态、执行时间线、工具事实与错误 / 取消节点。全部为 Demo Mode 合成数据。',
);

const listDesc = computed(() =>
  isLive.value ? `${runs.value.length} 条 Run · 本地回环执行记录` : `${runs.value.length} 条合成 Run`,
);

const copyLabel = computed(() => {
  if (copyState.value === 'copied') return '已复制';
  if (copyState.value === 'failed') return '复制失败';
  return '复制 JSON';
});

type TokenOrigin = 'mock-estimate' | 'demo-fixture' | 'not-collected';

interface TokenOriginMeta {
  label: string;
  note: string;
}

const TOKEN_ORIGIN_META: Record<TokenOrigin, TokenOriginMeta> = {
  'mock-estimate': {
    label: 'Mock 估算',
    note: '由共享 prompt 预算估算器（budget.js estimateTokens）对 Mock Model 请求/响应估算，经共享 Agent Runtime usage 聚合；不是 Provider 实际用量，也不是账单。',
  },
  'demo-fixture': {
    label: 'Demo 合成值',
    note: 'Demo Mode 静态合成夹具中的固定数值；不是真实运行用量。',
  },
  'not-collected': {
    label: '未采集',
    note: '当前 Run 没有 Token 数据（运行中尚未发起模型调用，或已终止且未产生用量）。',
  },
};

function tokenOriginOf(run: Run): TokenOrigin {
  if (run.dataMode === 'demo') {
    return run.tokens || run.usage ? 'demo-fixture' : 'not-collected';
  }
  if (run.usage?.origin) return run.usage.origin;
  return run.tokens ? 'mock-estimate' : 'not-collected';
}

function tokenMetaOf(run: Run): TokenOriginMeta {
  return TOKEN_ORIGIN_META[tokenOriginOf(run)];
}

function countFor(status: RunFilterStatus): number {
  return status === 'all' ? runs.value.length : runs.value.filter((run) => run.status === status).length;
}

function setFilter(value: RunFilterStatus): void {
  statusFilter.value = value;
  const list = runs.value.filter((run) => value === 'all' || run.status === value);
  if (!list.some((run) => run.id === selectedId.value)) {
    selectedId.value = list[0]?.id ?? null;
  }
}

function selectRun(id: string): void {
  selectedId.value = id;
  navigate(`/interaction/sessions/${encodeURIComponent(id)}`);
}

function outcomeNote(run: Run): string {
  switch (run.status) {
    case 'failed':
      return run.error
        ? `${run.error.code}${run.error.reasonText ? `（${run.error.reasonText}）` : ''}：${run.error.message}`
        : '运行失败，未生成最终回答。';
    case 'policy_denied':
      return run.error?.message ?? (isDemo.value ? '工具调用被演示策略拒绝，未执行操作。' : '工具调用被运行时策略拒绝，未执行操作。');
    case 'cancelled':
      return '运行已取消：保留已完成步骤，未生成最终回答。';
    case 'partial':
      return '部分完成：部分工具失败或缺失，已输出部分结果。';
    case 'running':
      return isDemo.value
        ? '运行进行中：后续步骤会逐步出现在时间线中。'
        : '运行中：共享 Agent Runtime 正在执行，时间线会随真实步骤出现。';
    case 'success':
    default:
      if (isLive.value && run.timeline.some((node) => node.kind === 'tool' && (node.status === 'denied' || node.status === 'failed'))) {
        return '运行时完成，但时间线包含被拒绝/失败的工具节点。';
      }
      return '';
  }
}

function outcomeTone(run: Run): string {
  if (run.status === 'failed' || run.status === 'policy_denied') return 'danger';
  if (run.status === 'cancelled' || run.status === 'partial') return 'warning';
  if (run.status === 'running') return 'running';
  if (run.timeline.some((node) => node.kind === 'tool' && (node.status === 'denied' || node.status === 'failed'))) {
    return 'warning';
  }
  return 'neutral';
}

function emptyResponseNote(run: Run): string {
  switch (run.status) {
    case 'failed':
      return '运行失败，未生成最终回答。';
    case 'policy_denied':
      return '策略拒绝，未执行被拒绝的操作，未生成最终回答。';
    case 'cancelled':
      return '已取消，未生成最终回答。';
    case 'running':
      return isDemo.value ? 'Demo 模型响应生成中…' : '运行中：共享 Agent Runtime 正在执行…';
    default:
      return isDemo.value ? '—' : '运行结束，但没有最终回答。';
  }
}

function detailSourceNote(run: Run): string {
  if (isLive.value) return `${SCENARIO_META[run.scenario].label} · Local Runtime`;
  return `${SCENARIO_META[run.scenario].label} · ${run.source === 'playground' ? '来自 Playground' : '预置合成场景'}`;
}

function listSourceNote(run: Run): string {
  if (isLive.value) return `${SCENARIO_META[run.scenario].label} · Local Runtime`;
  return run.source === 'playground' ? 'Playground 创建' : '预置合成场景';
}

function outcomeHeading(run: Run): string {
  return RUN_STATUS_META[run.status].label;
}

interface TerminationRow {
  key: string;
  label: string;
  value: string;
}

function terminationRows(run: Run): TerminationRow[] {
  const rows: TerminationRow[] = [];
  const termination = run.termination;
  const error = run.error;
  const kind = termination?.kind;
  if (kind) {
    rows.push({ key: 'kind', label: '终止类型', value: kind === 'completed' ? 'completed（正常完成）' : kind === 'cancelled' ? 'cancelled（已取消）' : kind === 'failed' ? 'failed（失败）' : kind });
  } else if (run.status === 'running') {
    rows.push({ key: 'kind', label: '终止类型', value: 'running（尚未终止）' });
  } else if (run.dataMode === 'demo') {
    rows.push({ key: 'kind', label: '终止类型', value: `${run.status}（Demo 静态夹具状态）` });
  }
  const finishReason = termination?.finishReason;
  if (finishReason) rows.push({ key: 'finishReason', label: 'finishReason', value: finishReason });
  const code = termination?.code ?? error?.code;
  if (code) rows.push({ key: 'code', label: '错误 / 终止码', value: code });
  const reasonText = termination?.reasonText ?? error?.reasonText;
  if (reasonText) rows.push({ key: 'reason', label: '原因登记说明', value: reasonText });
  const category = termination?.category ?? error?.category;
  const phase = termination?.phase ?? error?.phase;
  if (category || phase) {
    rows.push({
      key: 'category',
      label: '失败分类 / 阶段',
      value: `${category ?? '—'}${phase ? ` / ${phase}` : ''}`,
    });
  }
  if (error) {
    rows.push({ key: 'retryable', label: '可重试（正式错误声明）', value: error.retryable === true ? 'true' : 'false' });
    rows.push({ key: 'message', label: '错误消息', value: error.message });
  }
  if (termination?.note) rows.push({ key: 'note', label: '说明', value: termination.note });
  if (!rows.length && error) rows.push({ key: 'message', label: '错误消息', value: `${error.code}：${error.message}` });
  return rows;
}

function terminationBoundaryNote(run: Run): string {
  if (run.dataMode === 'demo') return 'Demo 静态合成场景：终止原因来自夹具本身，不是正式运行状态机。';
  if (!run.termination) return '当前 Run 未返回正式 termination 投影。';
  const hasRegistered = Boolean(run.termination.reasonText || run.termination.category);
  return hasRegistered
    ? '终止原因来自共享 Agent Runtime 结果 + 正式 reason-registry 登记。'
    : '终止原因来自共享 Agent Runtime 结果；错误码未在 reason-registry 登记，不推断额外分类。';
}

interface EvidenceSummary {
  modelNodes: number;
  toolNodes: number;
  toolOk: number;
  toolFailed: number;
  toolDenied: number;
  toolCancelled: number;
  toolPending: number;
  toolFactNodes: number;
  retrievalNodes: number;
  retrievalHits: number;
  promptCaptured: boolean;
  deliveryNote: string;
}

function nodeToolFactStatus(node: TimelineNode): string | null {
  return node.detail?.toolFact?.status ?? null;
}

const evidenceSummary = computed<EvidenceSummary | null>(() => {
  const run = selectedRun.value;
  if (!run) return null;
  const toolNodes = run.timeline.filter((node) => node.kind === 'tool');
  const retrievalNodes = run.timeline.filter((node) => node.kind === 'retrieval');
  const toolFactNodes = toolNodes.filter((node) => Boolean(node.detail?.toolFact));
  let toolOk = 0;
  let toolFailed = 0;
  let toolDenied = 0;
  let toolCancelled = 0;
  let toolPending = 0;
  for (const node of toolNodes) {
    const factStatus = nodeToolFactStatus(node);
    if (factStatus === 'ok' || factStatus === 'deduped') toolOk += 1;
    else if (factStatus === 'error' || factStatus === 'timeout') toolFailed += 1;
    else if (factStatus === 'rejected' || factStatus === 'not-started') toolDenied += 1;
    else if (factStatus === 'cancelled') toolCancelled += 1;
    else if (node.status === 'ok') toolOk += 1;
    else if (node.status === 'failed') toolFailed += 1;
    else if (node.status === 'denied') toolDenied += 1;
    else if (node.status === 'cancelled') toolCancelled += 1;
    else toolPending += 1;
  }
  const delivery = run.delivery;
  let deliveryNote = '未采集（当前数据源未返回本地回执投影）';
  if (delivery) {
    const external = delivery.externalConfirmed === true
      ? '外部投递已确认'
      : '非外部投递确认';
    deliveryNote = `${delivery.channel ?? (delivery.local ? 'local' : 'unknown')} · 回执 ${delivery.receipts} 条 · ${external}`;
  }
  return {
    modelNodes: run.timeline.filter((node) => node.kind === 'model').length,
    toolNodes: toolNodes.length,
    toolOk,
    toolFailed,
    toolDenied,
    toolCancelled,
    toolPending,
    toolFactNodes: toolFactNodes.length,
    retrievalNodes: retrievalNodes.length,
    retrievalHits: retrievalNodes.reduce((sum, node) => sum + (node.detail?.retrieval?.items?.length ?? 0), 0),
    promptCaptured: run.promptPreview?.captured === true,
    deliveryNote,
  };
});

function openConversation(run: Run): void {
  navigate(`/playground?conversation=${encodeURIComponent(run.conversationId)}`);
}

function openRaw(): void {
  copyState.value = 'idle';
  rawOpen.value = true;
}

function closeRaw(): void {
  rawOpen.value = false;
  copyState.value = 'idle';
}

async function copyRaw(): Promise<void> {
  const run = selectedRun.value;
  if (!run) return;
  try {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error('clipboard unavailable');
    await clipboard.writeText(jsonPretty(run));
    copyState.value = 'copied';
  } catch {
    copyState.value = 'failed';
  }
}

function needsPolling(): boolean {
  return isLocalRuntime.value && (runs.value.length === 0 || runs.value.some((run) => run.status === 'running'));
}

function stopPolling(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function syncPolling(): void {
  if (!needsPolling()) {
    stopPolling();
    return;
  }
  if (pollTimer !== null) return;
  pollTimer = setInterval(() => {
    void loadRuns().then(() => {
      if (!needsPolling()) stopPolling();
    });
  }, POLL_MS);
}

async function refreshRuns(): Promise<void> {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    await loadRuns();
  } finally {
    refreshing.value = false;
    syncPolling();
  }
}

watch(
  () => props.runId,
  (id) => {
    if (id) selectedId.value = id;
  },
  { immediate: true },
);

watch(
  runs,
  () => {
    if (selectedId.value) {
      const run = runs.value.find((item) => item.id === selectedId.value);
      if (!run) {
        // Preserve a deep-linked run id while the shared store is still loading.
        if (runs.value.length > 0) selectedId.value = filteredRuns.value[0]?.id ?? null;
      } else if (statusFilter.value !== 'all' && run.status !== statusFilter.value) {
        statusFilter.value = 'all';
      }
    } else if (filteredRuns.value.length) {
      selectedId.value = filteredRuns.value[0].id;
    }
    syncPolling();
  },
  { immediate: true },
);

watch(selectedId, () => {
  copyState.value = 'idle';
  nodeSelectionTouched = false;
  selectedNodeId.value = defaultNodeId(selectedRun.value);
});

watch(
  () => selectedRun.value?.timeline.map((node) => node.id).join('|') ?? '',
  () => {
    const run = selectedRun.value;
    if (!run) {
      selectedNodeId.value = null;
      return;
    }
    if (!nodeSelectionTouched || !run.timeline.some((node) => node.id === selectedNodeId.value)) {
      selectedNodeId.value = defaultNodeId(run);
    }
  },
  { immediate: true },
);

function syncDetailHeadHeight(): void {
  const panel = detailPanel.value;
  const head = detailHead.value;
  if (!panel || !head) return;
  panel.style.setProperty('--am-rx-detail-head-h', `${Math.ceil(head.getBoundingClientRect().height)}px`);
}

/** Keep the sticky inspector no taller than the space left above the
 *  workbench bottom, so the sticky containing block never pushes it under
 *  the sticky detail header (very tall details / last timeline node). */
function updateInspectorMaxHeight(): void {
  const panel = detailPanel.value;
  const main = activeMain ?? document.getElementById('main');
  if (!panel || !main) return;
  if (window.matchMedia('(max-width: 1200px)').matches) {
    panel.style.removeProperty('--am-rx-inspector-max-h');
    return;
  }
  const head = detailHead.value;
  const headHeight = head ? head.getBoundingClientRect().height : 88;
  const stickyTop = headHeight + 10;
  const workbench = panel.querySelector<HTMLElement>('.am-rx-workbench');
  if (!workbench) {
    panel.style.removeProperty('--am-rx-inspector-max-h');
    return;
  }
  const mainRect = main.getBoundingClientRect();
  const workbenchRect = workbench.getBoundingClientRect();
  const viewportLimit = mainRect.bottom - (mainRect.top + stickyTop) - 12;
  const containerLimit = workbenchRect.bottom - (mainRect.top + stickyTop) - 4;
  const maxHeight = Math.max(0, Math.floor(Math.min(viewportLimit, containerLimit)));
  panel.style.setProperty('--am-rx-inspector-max-h', `${maxHeight}px`);
}

function scheduleInspectorLayout(): void {
  if (inspectorLayoutFrame !== null) return;
  inspectorLayoutFrame = window.requestAnimationFrame(() => {
    inspectorLayoutFrame = null;
    updateInspectorMaxHeight();
  });
}

function observeDetailLayout(): void {
  const panel = detailPanel.value;
  const head = detailHead.value;
  const workbench = panel?.querySelector<HTMLElement>('.am-rx-workbench') ?? null;
  if (!panel) return;
  if (
    detailObserver
    && observedHead === head
    && observedWorkbench === workbench
  ) {
    syncDetailHeadHeight();
    updateInspectorMaxHeight();
    return;
  }
  detailObserver?.disconnect();
  observedHead = head;
  observedWorkbench = workbench;
  if (typeof ResizeObserver !== 'undefined') {
    detailObserver = new ResizeObserver(() => {
      syncDetailHeadHeight();
      updateInspectorMaxHeight();
    });
    if (head) detailObserver.observe(head);
    if (workbench) detailObserver.observe(workbench);
  }
  syncDetailHeadHeight();
  updateInspectorMaxHeight();
}

watch(
  () => selectedRun.value?.id ?? null,
  async () => {
    await nextTick();
    observeDetailLayout();
  },
  { immediate: true },
);

watch(
  () => selectedNodeId.value,
  async () => {
    await nextTick();
    if (inspector.value) inspector.value.scrollTop = 0;
    updateInspectorMaxHeight();
  },
);

onMounted(async () => {
  await initConsole();
  await refreshRuns();
  activeMain = document.getElementById('main');
  activeMain?.addEventListener('scroll', scheduleInspectorLayout, { passive: true });
  window.addEventListener('resize', scheduleInspectorLayout);
  await nextTick();
  observeDetailLayout();
  updateInspectorMaxHeight();
});

onBeforeUnmount(() => {
  detailObserver?.disconnect();
  if (inspectorLayoutFrame !== null) {
    window.cancelAnimationFrame(inspectorLayoutFrame);
    inspectorLayoutFrame = null;
  }
  activeMain?.removeEventListener('scroll', scheduleInspectorLayout);
  window.removeEventListener('resize', scheduleInspectorLayout);
  stopPolling();
});
</script>

<template>
  <section class="am-console-page am-rx" data-page="run-explorer">
    <AmCompactHead label="运行" title="Run Explorer" title-id="rx-title" :note="headNote">
      <template #actions>
        <AmButton class="am-rx-refresh" variant="quiet" :loading="refreshing" @click="refreshRuns">刷新</AmButton>
      </template>
    </AmCompactHead>

    <p class="am-scope-strip am-rx-note" :data-mode="consoleMode" role="note">
      <template v-if="isLive">
        <strong class="am-scope-label">本地执行边界</strong>
        <span class="am-scope-item">Local Runtime 本地回环（共享 Agent Runtime + Local Channel）</span>
        <span class="am-scope-item">Mock 模型 · Token 本地估算（非 Provider 实际用量）</span>
        <span class="am-scope-item">本地回执（非外部投递确认）</span>
        <span class="am-scope-item">只读查看 · 运行中自动轮询 · 不调用真实模型 / 外部平台 / 生产服务</span>
      </template>
      <template v-else-if="isDemo">
        <strong class="am-scope-label">静态合成回放</strong>
        <span class="am-scope-item">Demo Mode 固定时钟回放合成夹具</span>
        <span class="am-scope-item">Token 为 Demo 合成值（非真实用量）</span>
        <span class="am-scope-item">无外部投递</span>
        <span class="am-scope-item">只读查看 · 全部为合成数据 · 不读取真实运行记录</span>
      </template>
      <template v-else>
        <strong class="am-scope-label">检测中</strong>
        <span class="am-scope-item">正在探测本地 Runtime</span>
        <span class="am-scope-item">未连接或不可达时回退 Demo Mode 静态合成夹具回放</span>
        <span class="am-scope-item">只读查看 · 不调用真实模型 / 外部平台 / 生产服务</span>
      </template>
    </p>

    <AmState
      v-if="consoleError && runs.length === 0"
      state="error"
      title="Run 数据读取失败"
      :message="consoleError"
    />

    <div v-else class="am-rx-layout">
      <aside class="am-panel am-rx-list" aria-label="Run 列表">
        <div class="am-rx-list-head">
          <div>
            <h2 class="am-panel-title">Run 列表</h2>
            <p class="am-panel-desc">{{ listDesc }}</p>
          </div>
        </div>
        <div class="am-rx-filter" role="group" aria-label="按状态筛选 Run">
          <button
            v-for="item in FILTERS"
            :key="item.value"
            type="button"
            class="am-filter-btn"
            :aria-pressed="statusFilter === item.value"
            :data-filter="item.value"
            @click="setFilter(item.value)"
          >
            {{ item.label }}<span class="am-rx-count">{{ countFor(item.value) }}</span>
          </button>
        </div>
        <ul class="am-rx-items">
          <li v-for="run in filteredRuns" :key="run.id">
            <button
              type="button"
              class="am-rx-item"
              :aria-current="run.id === selectedId ? 'true' : undefined"
              :data-run-id="run.id"
              :data-status="run.status"
              @click="selectRun(run.id)"
            >
              <span class="am-rx-item-top">
                <span class="am-rx-item-title">{{ run.title }}</span>
                <StatusPill :status="run.status" />
              </span>
              <span class="am-rx-item-meta">
                {{ formatShort(run.startedAt) }} · {{ run.status === 'running' ? '运行中' : formatDuration(run.durationMs) }} · 模型
                {{ run.modelCalls }} 次 · 工具 {{ run.toolCalls }} 次
              </span>
              <span class="am-rx-item-src">{{ listSourceNote(run) }} · {{ run.id }}</span>
            </button>
          </li>
          <li v-if="filteredRuns.length === 0" class="am-rx-item-empty">
            {{ isDemo ? '该筛选条件下暂无合成 Run。' : consoleLoading ? '正在读取 Run…' : '该筛选条件下暂无 Run。' }}
          </li>
        </ul>
      </aside>

      <div v-if="selectedRun" class="am-rx-detail">
        <section
          ref="detailPanel"
          class="am-panel am-rx-panel"
          :data-run-id="selectedRun.id"
          :data-status="selectedRun.status"
          aria-label="Run 详情"
        >
          <div ref="detailHead" class="am-rx-detail-head">
            <div class="am-rx-detail-title">
              <p class="am-tiny">Run · {{ selectedRun.id }}</p>
              <h2>{{ selectedRun.title }}</h2>
              <p class="am-tiny">
                {{ SCENARIO_META[selectedRun.scenario].description }} · {{ detailSourceNote(selectedRun) }} · 会话
                {{ selectedRun.conversationId }}
              </p>
            </div>
            <div class="am-rx-detail-actions">
              <StatusPill :status="selectedRun.status" />
              <AmButton variant="quiet" @click="openRaw">查看原始 Run JSON</AmButton>
            </div>
          </div>

          <dl class="am-rx-meta">
            <div>
              <dt>{{ isDemo ? '开始时间（演示时钟）' : '开始时间' }}</dt>
              <dd>{{ formatStamp(selectedRun.startedAt) }}</dd>
            </div>
            <div>
              <dt>结束时间</dt>
              <dd>{{ selectedRun.endedAt !== null ? formatStamp(selectedRun.endedAt) : '—' }}</dd>
            </div>
            <div>
              <dt>耗时</dt>
              <dd>{{ selectedRun.status === 'running' ? '进行中' : formatDuration(selectedRun.durationMs) }}</dd>
            </div>
            <div>
              <dt>模型调用次数</dt>
              <dd>{{ selectedRun.modelCalls }}</dd>
            </div>
            <div>
              <dt>工具调用次数</dt>
              <dd>{{ selectedRun.toolCalls }}</dd>
            </div>
            <div>
              <dt>
                模型 · Token（{{ tokenMetaOf(selectedRun).label }}）
                <span class="am-rx-token-origin" :data-token-origin="tokenOriginOf(selectedRun)">{{ tokenMetaOf(selectedRun).label }}</span>
              </dt>
              <dd>
                <span class="am-mono">{{ selectedRun.model }}</span>
                <template v-if="selectedRun.tokens">
                  ·
                  {{ selectedRun.tokens.total.toLocaleString('zh-CN') }} tokens（输入 {{ selectedRun.tokens.input }} / 输出
                  {{ selectedRun.tokens.output }}）
                </template>
                <template v-else> · UNKNOWN（{{ tokenMetaOf(selectedRun).label }}）</template>
              </dd>
            </div>
          </dl>

          <p class="am-tiny am-rx-token-note" role="note">{{ tokenMetaOf(selectedRun).note }}</p>

          <dl v-if="selectedRun.stats || selectedRun.delivery || selectedRun.usage" class="am-rx-stats">
            <div v-if="selectedRun.stats">
              <dt>轮次</dt>
              <dd>{{ selectedRun.stats.rounds }} 轮 · 工具轮次 {{ selectedRun.stats.toolRounds }}</dd>
            </div>
            <div v-if="selectedRun.stats">
              <dt>工具执行</dt>
              <dd>{{ selectedRun.stats.toolExecutions }} 次（调用 {{ selectedRun.toolCalls }} 次 · 丢弃历史 {{ selectedRun.stats.historyDropped }}）</dd>
            </div>
            <div v-if="selectedRun.delivery">
              <dt>本地回执</dt>
              <dd>
                {{ selectedRun.delivery.local ? '本地回环' : '非本地' }} · {{ selectedRun.delivery.receipts }} 条 ·
                {{ selectedRun.delivery.externalConfirmed === true ? '外部投递已确认' : '非外部投递确认' }}
              </dd>
            </div>
            <div v-if="selectedRun.usage">
              <dt>Token 用量（{{ tokenMetaOf(selectedRun).label }}）</dt>
              <dd>
                {{ selectedRun.usage.calls }} 次调用 · 总 {{ selectedRun.usage.totalTokens }} tokens · 缓存 {{ selectedRun.usage.cachedTokens }}
                · 来源 {{ tokenOriginOf(selectedRun) }}
              </dd>
            </div>
          </dl>

          <p
            v-if="outcomeNote(selectedRun)"
            class="am-rx-outcome"
            :data-tone="outcomeTone(selectedRun)"
            role="status"
          >
            <strong>{{ outcomeHeading(selectedRun) }}</strong>
            <span>{{ outcomeNote(selectedRun) }}</span>
          </p>

          <div v-if="selectedRun.warnings?.length" class="am-rx-warnings" role="note">
            <strong>运行警告</strong>
            <ul>
              <li v-for="(warning, index) in selectedRun.warnings" :key="index">{{ warning }}</li>
            </ul>
          </div>

          <div class="am-rx-blocks">
            <section class="am-rx-block">
              <h3>{{ isDemo ? '合成用户消息' : '用户消息' }}</h3>
              <p class="am-rx-text">{{ selectedRun.userMessage }}</p>
            </section>
            <section class="am-rx-block">
              <h3>{{ isDemo ? '最终回答（Demo Mock）' : '最终回答' }}</h3>
              <p v-if="selectedRun.finalResponse" class="am-rx-text">{{ selectedRun.finalResponse }}</p>
              <p v-else class="am-rx-text am-rx-muted">{{ emptyResponseNote(selectedRun) }}</p>
            </section>
          </div>

          <div class="am-rx-timeline-head">
            <h3 class="am-rx-subhead">
              执行时间线 <span class="am-tiny">{{ selectedRun.timeline.length }} 个节点</span>
            </h3>
            <p class="am-tiny am-rx-timeline-hint">选择节点查看参数、结果、证据与错误</p>
          </div>
          <div class="am-rx-workbench">
            <div class="am-rx-timeline-pane" @click="onTimelineClick">
              <RunTimeline
                v-if="selectedRun.timeline.length"
                :nodes="selectedRun.timeline"
                selectable
                :selected-node-id="selectedNodeId"
                @select="selectNode"
              />
              <AmState
                v-else-if="selectedRun.status === 'running'"
                state="loading"
                :message="isDemo ? 'Demo 步骤生成中，时间线会逐步出现。' : '运行中，时间线会随真实步骤出现。'"
              />
              <AmState v-else state="empty" message="该运行没有时间线节点。" />
            </div>

            <aside
              v-if="selectedRun.timeline.length"
              ref="inspector"
              class="am-rx-inspector"
              aria-label="选中节点检查器"
            >
              <template v-if="selectedNodeView">
                <header class="am-rx-inspector-head">
                  <div class="am-rx-inspector-title">
                    <p class="am-section-label">选中节点</p>
                    <h3>{{ NODE_KIND_LABEL[selectedNodeView.node.kind] }} · {{ selectedNodeView.node.label }}</h3>
                  </div>
                  <StatusPill :status="selectedNodeView.node.status" />
                </header>
                <p class="am-tiny am-rx-inspector-meta">
                  #{{ selectedNodeView.node.seq }} · {{ formatClock(selectedNodeView.node.at) }} ·
                  {{ formatDuration(selectedNodeView.node.durationMs) }}
                  <template v-if="selectedNodeView.node.tool">
                    · 工具 <code class="am-mono">{{ selectedNodeView.node.tool }}</code>
                  </template>
                </p>
                <p class="am-rx-inspector-summary">{{ selectedNodeView.node.summary }}</p>

                <div class="am-rx-inspector-actions">
                  <a
                    v-if="selectedNodeView.node.kind === 'tool'"
                    class="am-rx-link"
                    href="#/tools"
                    @click.prevent="goTools"
                  >
                    查看工具定义
                  </a>
                  <a
                    v-if="selectedNodeView.node.kind === 'retrieval'"
                    class="am-rx-link"
                    href="#/knowledge"
                    @click.prevent="goKnowledge"
                  >
                    查看知识/证据
                  </a>
                  <button type="button" class="am-rx-textlink" @click="jumpToPrompt">定位 Prompt 预览</button>
                  <button type="button" class="am-rx-textlink" @click="openRaw">打开原始 Run JSON</button>
                </div>

                <p v-if="selectedNodeView.error" class="am-rx-inspector-alert" role="note">
                  <strong>{{ selectedNodeView.error.code }}</strong>
                  <span v-if="selectedNodeView.error.reasonText"> · {{ selectedNodeView.error.reasonText }}</span>
                  <span> — {{ selectedNodeView.error.message }}</span>
                  <span v-if="selectedNodeView.error.category" class="am-rx-inspector-alert-meta">
                    （{{ selectedNodeView.error.category }}<template v-if="selectedNodeView.error.phase"> /
                      {{ selectedNodeView.error.phase }}</template>）
                  </span>
                  <span class="am-rx-inspector-alert-meta">
                    · retryable={{ selectedNodeView.error.retryable === true ? 'true' : 'false' }}
                  </span>
                </p>
                <p v-if="selectedNodeView.policy" class="am-rx-inspector-alert" role="note">
                  <strong>策略拒绝 · {{ selectedNodeView.policy.rule }}</strong>
                  <span> — {{ selectedNodeView.policy.reason }}</span>
                  <span class="am-rx-inspector-alert-meta"> · decision={{ selectedNodeView.policy.decision }}</span>
                </p>

                <section v-if="selectedNodeView.argsText" class="am-rx-inspector-block">
                  <h4 class="am-rx-inspector-label">参数</h4>
                  <p class="am-rx-inspector-value">
                    <code class="am-mono">{{ selectedNodeView.argsText }}</code>
                  </p>
                </section>
                <section v-if="selectedNodeView.resultText" class="am-rx-inspector-block">
                  <h4 class="am-rx-inspector-label">执行结果</h4>
                  <p class="am-rx-inspector-value">
                    <code class="am-mono">{{ selectedNodeView.resultText }}</code>
                  </p>
                </section>
                <section v-if="selectedNodeView.factLines.length" class="am-rx-inspector-block">
                  <h4 class="am-rx-inspector-label">共享 ToolFact</h4>
                  <p class="am-rx-inspector-value">
                    <span
                      v-for="(line, index) in selectedNodeView.factLines"
                      :key="index"
                      class="am-rx-inspector-fact-line"
                    >
                      {{ line }}
                    </span>
                  </p>
                </section>
                <section v-if="selectedNodeView.modelName" class="am-rx-inspector-block">
                  <h4 class="am-rx-inspector-label">模型用量</h4>
                  <p class="am-rx-inspector-value">
                    <code class="am-mono">{{ selectedNodeView.modelName }}</code> · {{ selectedNodeView.modelUsage }} ·
                    {{ selectedNodeView.modelSource }}
                  </p>
                  <p class="am-tiny am-rx-inspector-note">
                    Mock / Demo Token 为估算或合成值，不代表 Provider 实际用量或账单。
                  </p>
                </section>
                <section v-if="selectedNodeView.retrieval" class="am-rx-inspector-block">
                  <h4 class="am-rx-inspector-label">检索证据</h4>
                  <p
                    v-if="selectedNodeView.retrieval.corpusId || selectedNodeView.retrieval.strategy"
                    class="am-tiny am-rx-inspector-note"
                  >
                    <template v-if="selectedNodeView.retrieval.corpusId">
                      语料 <code class="am-mono">{{ selectedNodeView.retrieval.corpusId }}</code>
                    </template>
                    <template v-if="selectedNodeView.retrieval.corpusId && selectedNodeView.retrieval.strategy">
                      ·
                    </template>
                    <template v-if="selectedNodeView.retrieval.strategy">{{ selectedNodeView.retrieval.strategy }}</template>
                  </p>
                  <EvidenceHits
                    :items="selectedNodeView.retrieval.items"
                    :query="selectedNodeView.retrieval.query"
                    :provider="selectedNodeView.retrieval.provider"
                  />
                </section>
                <div v-if="selectedNodeView.detail" class="am-rx-inspector-raw">
                  <JsonReader :value="selectedNodeView.detail" title="原始 Detail（只读 JSON）" />
                </div>
              </template>
              <AmState
                v-else
                state="unselected"
                message="在时间线中选择一个节点查看参数、结果、证据与错误。"
              />
            </aside>
          </div>

          <section v-if="evidenceSummary" class="am-rx-block am-rx-evidence" aria-label="执行证据摘要">
            <h3>执行证据摘要</h3>
            <dl class="am-rx-fact-grid">
              <div>
                <dt>时间线节点</dt>
                <dd>模型 {{ evidenceSummary.modelNodes }} · 工具 {{ evidenceSummary.toolNodes }} · 检索 {{ evidenceSummary.retrievalNodes }}（命中 {{ evidenceSummary.retrievalHits }}）</dd>
              </div>
              <div>
                <dt>工具调用事实</dt>
                <dd>
                  成功/去重 {{ evidenceSummary.toolOk }} · 失败/超时 {{ evidenceSummary.toolFailed }} · 拒绝/未开始 {{ evidenceSummary.toolDenied }} ·
                  取消 {{ evidenceSummary.toolCancelled }}<template v-if="evidenceSummary.toolPending"> · 进行中 {{ evidenceSummary.toolPending }}</template>
                  （含共享 ToolFact {{ evidenceSummary.toolFactNodes }} / {{ evidenceSummary.toolNodes }}）
                </dd>
              </div>
              <div>
                <dt>本地回执边界</dt>
                <dd>{{ evidenceSummary.deliveryNote }}</dd>
              </div>
              <div>
                <dt>Prompt 预览</dt>
                <dd>{{ evidenceSummary.promptCaptured ? '已采集（本次 Run 请求，只读）' : '未采集' }}</dd>
              </div>
            </dl>
          </section>

          <section class="am-rx-block am-rx-termination" aria-label="终止原因">
            <h3>终止原因与错误</h3>
            <dl class="am-rx-termination-rows">
              <div v-for="row in terminationRows(selectedRun)" :key="row.key">
                <dt>{{ row.label }}</dt>
                <dd class="am-mono">{{ row.value }}</dd>
              </div>
              <div v-if="terminationRows(selectedRun).length === 0">
                <dt>说明</dt>
                <dd>未采集到终止原因投影。</dd>
              </div>
            </dl>
            <p class="am-tiny am-rx-token-note">{{ terminationBoundaryNote(selectedRun) }}</p>
          </section>

          <section
            id="am-rx-prompt"
            ref="promptSection"
            tabindex="-1"
            class="am-rx-block am-rx-prompt"
            aria-label="Prompt 安全只读预览"
          >
            <h3>
              Prompt 安全只读预览
              <span class="am-tiny">
                {{ selectedRun.promptPreview?.captured ? '本次 Run 实际请求 · 只读' : '未采集' }}
              </span>
            </h3>
            <template v-if="selectedRun.promptPreview?.captured">
              <p class="am-rx-prompt-note">
                {{ selectedRun.promptPreview.note }}
                来源 <span class="am-mono">{{ selectedRun.promptPreview.source }}</span> ·
                {{ selectedRun.promptPreview.messageCount }} 条 messages ·
                暴露工具 {{ selectedRun.promptPreview.tools.length }} 个
              </p>
              <details
                v-for="layer in selectedRun.promptPreview.layers"
                :key="layer.id"
                class="am-details am-rx-prompt-layer"
                :data-layer-id="layer.id"
                :open="layer.id === 'run-system'"
              >
                <summary class="am-rx-prompt-layer-summary">
                  <span class="am-rx-prompt-layer-index">#{{ layer.index }}</span>
                  <span class="am-rx-prompt-layer-title">{{ layer.title }}</span>
                  <span class="am-pill">{{ layer.kind }}</span>
                  <span class="am-tiny">{{ layer.source }} · {{ layer.chars }} 字符</span>
                </summary>
                <pre class="am-rx-prompt-text">{{ layer.content || '（该层没有可读正文，仅保留字符数）' }}</pre>
              </details>
              <details v-if="selectedRun.promptPreview.tools.length" class="am-details">
                <summary>本次请求暴露的工具（{{ selectedRun.promptPreview.tools.length }}）</summary>
                <ul class="am-rx-prompt-tools">
                  <li v-for="tool in selectedRun.promptPreview.tools" :key="tool" class="am-mono">{{ tool }}</li>
                </ul>
              </details>
              <p v-if="!selectedRun.promptPreview.layers.length" class="am-tiny am-rx-muted">
                本次 Run 仅记录了消息/工具元数据，没有可读 Prompt 正文；不代表本次运行没有提示词。
              </p>
            </template>
            <p v-else class="am-rx-prompt-note">
              <template v-if="isDemo">Demo Mode 静态合成夹具不包含 Prompt 装配，未采集本次 Run 的 Prompt 快照。</template>
              <template v-else-if="selectedRun.status === 'running'">运行中：尚未捕获到发往模型的 Prompt 请求（可能在模型调用前被取消）。</template>
              <template v-else>本次 Run 未捕获到 Prompt 请求（在调用模型前已终止或未发送），不代表本次运行没有提示词。</template>
            </p>
          </section>

          <p v-if="selectedRun.source === 'playground' || selectedRun.source === 'local-runtime'" class="am-rx-back">
            <a
              class="am-rx-link"
              :href="'#/playground?conversation=' + encodeURIComponent(selectedRun.conversationId)"
              @click.prevent="openConversation(selectedRun)"
            >
              回到 Playground 会话 →
            </a>
          </p>
        </section>
      </div>
      <AmState
        v-else
        state="unselected"
        title="尚未选择 Run"
        message="从左侧列表选择一条 Run 查看详情与执行时间线。"
      />
    </div>

    <AmDialog
      v-if="rawOpen && selectedRun"
      :title="isDemo ? 'Run 原始数据（合成）' : 'Run 原始 JSON（Local Runtime）'"
      @close="closeRaw"
    >
      <div class="am-rx-raw-actions">
        <p class="am-tiny">
          <template v-if="isDemo">以下为 Demo Mode 的合成 Run JSON，不包含真实运行数据；仅用于演示数据结构。</template>
          <template v-else>以下为本地共享 Agent Runtime 返回的原始 Run JSON（本地回环 Mock 执行记录）。</template>
        </p>
        <AmButton class="am-rx-copy" :variant="copyState === 'copied' ? 'primary' : 'quiet'" @click="copyRaw">
          {{ copyLabel }}
        </AmButton>
      </div>
      <JsonReader
        :value="selectedRun"
        :title="isDemo ? '合成 Run 原始 JSON（只读）' : 'Run 原始 JSON（只读）'"
        :open="true"
      />
    </AmDialog>
  </section>
</template>
