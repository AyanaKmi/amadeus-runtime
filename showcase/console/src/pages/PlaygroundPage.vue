<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type ComponentPublicInstance } from 'vue';
import AmButton from '../components/AmButton.vue';
import AmCompactHead from '../components/AmCompactHead.vue';
import AmField from '../components/AmField.vue';
import AmState from '../components/AmState.vue';
import EvidenceHits from '../components/EvidenceHits.vue';
import RunTimeline from '../components/RunTimeline.vue';
import StatusPill from '../components/StatusPill.vue';
import { assistantTextForRun } from '../data';
import type { DemoPlayback, Run, RunDelivery, RunErrorInfo, ScenarioKey, TimelineNode } from '../data';
import { buildScenarioCards } from '../data/scenarioCatalog';
import type { ScenarioCard } from '../data/scenarioCatalog';
import {
  DEMO_SCENARIO_ORDER,
  SCENARIO_META,
  errorText,
  formatClock,
  formatDuration,
  truncate,
} from '../shared/format';
import {
  consoleLoading,
  consoleMode,
  conversations,
  getDataSource,
  getDemoSource,
  initConsole,
  isLocalRuntime,
  loadConversations,
  loadRuns,
  runs,
  upsertRun,
} from '../stores/consoleStore';
import { navigate, useRoute } from '../router';
import '../styles/playground.css';

/** Deterministic playback pace for Demo Mode (ms per revealed step). */
const STEP_MS = 200;
/** Local Runtime polling pace (ms) while a run is executing. */
const LIVE_POLL_MS = 150;

const SCENARIOS = DEMO_SCENARIO_ORDER.map((key) => ({
  key,
  label: `${SCENARIO_META[key].label} — ${SCENARIO_META[key].description}`,
}));

interface PresetItem {
  key: string;
  label: string;
  prompt: string;
}

const PRESETS: PresetItem[] = [
  { key: 'tool_execution', label: '计算表达式', prompt: '请计算 (128 + 46) * 3 / 9，并给出结果。' },
  { key: 'knowledge_evidence', label: '通票退款期限', prompt: '工作坊通票的退款期限是多久？' },
  { key: 'failure_governance', label: '调用不存在的工具', prompt: '请调用不存在的工具查询库存。' },
  { key: 'cancel_demo', label: '慢任务取消演示', prompt: '慢任务取消演示：请等待后回答。' },
];

const route = useRoute();
const activeId = ref<string | null>(route.value.conversationId || conversations.value[0]?.id || null);
const draft = ref('');
const scenario = ref<ScenarioKey>('success');
const generatingRunId = ref<string | null>(null);
const sending = ref(false);
const stepError = ref<string | null>(null);
const messageList = ref<HTMLElement | null>(null);
const convsList = ref<HTMLElement | null>(null);
/** Conversation sidebar starts expanded; optional localStorage remembers an explicit collapse. */
const convsCollapsed = ref(false);
const collapseButton = ref<ComponentPublicInstance | null>(null);
const restoreButton = ref<ComponentPublicInstance | null>(null);
const CONV_COLLAPSED_KEY = 'am-pg-conversations-collapsed';

function readConvsCollapsed(): boolean {
  try {
    return localStorage.getItem(CONV_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

function buttonElement(target: ComponentPublicInstance | null): HTMLElement | null {
  const el = target?.$el;
  return typeof HTMLElement !== 'undefined' && el instanceof HTMLElement ? el : null;
}

/** Narrow layout: reveal the active conversation in the horizontal strip only.
 *  Changes only the strip's scrollLeft — never focus, main scroll or messages. */
function revealActiveConversation(): void {
  const list = convsList.value;
  if (!list || convsCollapsed.value) return;
  const active = list.querySelector<HTMLElement>('.am-pg-conv[aria-current="true"]');
  if (!active) return;
  const maxScroll = list.scrollWidth - list.clientWidth;
  if (maxScroll <= 1) return;
  const listRect = list.getBoundingClientRect();
  const itemRect = active.getBoundingClientRect();
  if (!itemRect.width || !list.clientWidth) return;
  const itemLeft = itemRect.left - listRect.left + list.scrollLeft;
  const itemRight = itemLeft + itemRect.width;
  const viewLeft = list.scrollLeft;
  const viewRight = viewLeft + list.clientWidth;
  const pad = 2;
  let next = viewLeft;
  if (itemRect.width >= list.clientWidth) {
    next = itemLeft;
  } else if (itemLeft < viewLeft + pad) {
    next = itemLeft - pad;
  } else if (itemRight > viewRight - pad) {
    next = itemRight - list.clientWidth + pad;
  }
  next = Math.max(0, Math.min(maxScroll, next));
  if (Math.abs(next - list.scrollLeft) > 0.5) list.scrollLeft = next;
}

async function toggleConvs(): Promise<void> {
  convsCollapsed.value = !convsCollapsed.value;
  try {
    localStorage.setItem(CONV_COLLAPSED_KEY, convsCollapsed.value ? '1' : '0');
  } catch {
    /* storage unavailable (private mode / quota): keep in-memory state only */
  }
  await nextTick();
  if (!convsCollapsed.value) revealActiveConversation();
  // The toggled-from button is hidden by v-show; move focus to the visible counterpart.
  const target = convsCollapsed.value
    ? buttonElement(restoreButton.value)
    : buttonElement(collapseButton.value);
  target?.focus();
}

let playback: DemoPlayback | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

const isDemoMode = computed(() => consoleMode.value === 'demo');
const isLocalMode = computed(() => isLocalRuntime.value);
const activeConversation = computed(
  () => conversations.value.find((item) => item.id === activeId.value) ?? conversations.value[0] ?? null,
);
const generating = computed(() => generatingRunId.value !== null || sending.value);
const busy = computed(() => generating.value || consoleLoading.value);

const scenarioCards = computed<ScenarioCard[]>(() => {
  const mode = isLocalMode.value ? 'local-runtime' : isDemoMode.value ? 'demo' : null;
  if (!mode) return [];
  return buildScenarioCards(mode, runs.value);
});

const headNote = computed(() => {
  if (isLocalMode.value) {
    return '提交任务，观察共享 Agent Runtime 在本地执行的步骤、工具调用、检索证据与最终结果。';
  }
  if (isDemoMode.value) {
    return '提交合成消息，按固定 Demo 时钟回放静态合成夹具（未连接本地 Runtime）。';
  }
  return '正在探测本地 Runtime；未连接或不可达时回退 Demo Mode 静态合成夹具回放。';
});

function processSummary(run: Run): string {
  const parts: string[] = [];
  const models = run.timeline.filter((node) => node.kind === 'model').length;
  const tools = run.timeline.filter((node) => node.kind === 'tool');
  const retrievals = run.timeline.filter((node) => node.kind === 'retrieval').length;
  if (models) parts.push(`模型 ${models} 次`);
  if (tools.length) {
    const names = Array.from(new Set(tools.map((node) => node.tool || node.label).filter(Boolean)));
    parts.push(`工具 ${tools.length} 次${names.length ? `（${names.slice(0, 3).join(' / ')}）` : ''}`);
  }
  if (retrievals) parts.push(`检索 ${retrievals} 次`);
  return parts.join(' · ');
}

function runFor(runId?: string): Run | null {
  if (!runId) return null;
  return runs.value.find((item) => item.id === runId) ?? null;
}

/* ── Citation / evidence helpers for the final answer ──────────────────── */

function retrievalsFor(run: Run | null): TimelineNode[] {
  if (!run) return [];
  return run.timeline.filter((node) => node.kind === 'retrieval' && node.detail?.retrieval);
}

function citationHitCount(run: Run | null): number {
  return retrievalsFor(run).reduce((sum, node) => sum + (node.detail?.retrieval?.items.length ?? 0), 0);
}

function citationLocators(run: Run | null): string[] {
  const locators: string[] = [];
  for (const node of retrievalsFor(run)) {
    for (const item of node.detail?.retrieval?.items ?? []) {
      const locator = item.locator || item.source || '';
      const label = locator && locator !== item.id ? `[${item.id}] ${locator}` : `[${item.id}]`;
      if (!locators.includes(label)) locators.push(label);
    }
  }
  return locators;
}

function citationSummary(run: Run | null): string {
  const hits = citationHitCount(run);
  const locators = citationLocators(run);
  return locators.length ? `${hits} 条命中 · ${locators.join(' · ')}` : `${hits} 条命中`;
}

/* ── Read-only provenance / boundary helpers (no invented config) ──────── */

function tokenOrigin(run: Run): string {
  if (run.usage?.origin) return run.usage.origin;
  if (!run.usage && !run.tokens) return 'not-collected';
  return 'unlabeled';
}

function tokenLabel(run: Run): string {
  const origin = run.usage?.origin;
  if (origin === 'mock-estimate') return 'Token：Mock 估算（非 Provider 实际用量）';
  if (origin === 'demo-fixture') return 'Token：Demo 合成值（非真实用量）';
  if (origin === 'not-collected') return 'Token：未采集';
  if (!run.usage && !run.tokens) return 'Token：未采集';
  if (!run.usage && run.tokens) return 'Token：未采集（仅有汇总值，来源未标注）';
  return 'Token：来源未标注（不视为真实用量）';
}

function tokenTone(run: Run): 'accent' | 'warning' | undefined {
  const origin = run.usage?.origin;
  if (origin === 'mock-estimate') return 'accent';
  if (origin === 'demo-fixture') return 'warning';
  return undefined;
}

function tokenTotal(run: Run): number | null {
  const origin = run.usage?.origin;
  if (origin === 'not-collected') return null;
  if (!run.usage && !run.tokens) return null;
  const total = run.usage?.totalTokens ?? run.tokens?.total;
  return typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : null;
}

function deliveryLabel(delivery?: RunDelivery): string {
  if (!delivery) return '本地回环回执：未提供（非外部投递确认）';
  const confirmed = delivery.externalConfirmed === true;
  const base = confirmed
    ? `本地回环回执 ${delivery.receipts} 条 · externalConfirmed=true：外部投递已确认`
    : `本地回环回执 ${delivery.receipts} 条（非外部投递确认）`;
  const note = delivery.note ? ` · ${delivery.note}` : '';
  return `${base}${note}`;
}

function errorSummary(error: RunErrorInfo | null | undefined): string {
  if (!error) return '';
  const code = error.code ? `[${error.code}] ` : '';
  const primary = error.reasonText || error.message || '未提供错误详情';
  const secondary =
    error.reasonText && error.message && error.message !== error.reasonText ? `（${error.message}）` : '';
  const extras: string[] = [];
  if (error.kind) extras.push(`kind=${error.kind}`);
  if (error.category && error.category !== error.kind) extras.push(`category=${error.category}`);
  if (error.phase) extras.push(`phase=${error.phase}`);
  if (typeof error.status === 'number') extras.push(`status=${error.status}`);
  const meta = extras.length ? ` · ${extras.join(' · ')}` : '';
  return `${code}${primary}${secondary}${meta}`;
}

function runOutcomeNote(run: Run): string {
  switch (run.status) {
    case 'running':
      return isLocalMode.value
        ? '运行中：本地共享 Agent Runtime 正在执行，页面轮询读取最新步骤与状态。'
        : '回放中：静态合成夹具正按固定时钟展开步骤。';
    case 'failed':
      return `失败原因：${errorSummary(run.error) || '未提供失败原因（不是成功）'}`;
    case 'policy_denied':
      return `策略拒绝原因：${errorSummary(run.error) || '被策略拒绝，未执行该操作'}`;
    case 'cancelled':
      return `取消原因：${errorSummary(run.error) || '运行被取消，保留已完成步骤，未生成最终回答'}`;
    case 'partial':
      return `部分完成原因：${errorSummary(run.error) || '部分步骤未完成，仅保留已完成结果'}`;
    default:
      return '';
  }
}

interface BoundaryRow {
  label: string;
  value: string;
}

function runBoundary(run: Run): BoundaryRow[] {
  const local = run.dataMode === 'local-runtime' || (run.dataMode === undefined && isLocalMode.value);
  const demo = run.dataMode === 'demo' || (run.dataMode === undefined && isDemoMode.value);
  const environment = local
    ? 'Local Mock：共享 Agent Runtime + Local Channel 本地回环执行（正式共享核心 + 确定性 Mock Model）'
    : demo
      ? 'Demo Mode：静态合成夹具按固定时钟回放（未连接本地 Runtime）'
      : '未标注（dataMode 缺失）';
  const modelNote = local
    ? '离线确定性 Mock Model；Token 为本地估算'
    : demo
      ? '合成 Mock 响应轨迹；Token 为 Demo 合成值'
      : '来源未标注';
  const delivery = run.delivery
    ? `${run.delivery.channel || '本地适配器'}：回执 ${run.delivery.receipts} 条；externalConfirmed=${
        run.delivery.externalConfirmed === true ? 'true' : 'false/未提供'
      }`
    : '未提供投递回执（不代表已外部投递）';
  return [
    { label: '执行环境', value: environment },
    { label: '来源标注', value: `source=${run.source || '未提供'} · dataMode=${run.dataMode || '未提供'}` },
    { label: '模型', value: `${run.model || '未提供'} · ${modelNote}` },
    { label: '投递回执', value: delivery },
    { label: '运行边界', value: '只读展示；本页不调用真实模型 / 外部平台 / 生产服务' },
  ];
}

/** Reflect a terminal local-runtime run on the optimistic pending assistant message
 *  immediately, before the server conversation snapshot finishes reloading. */
function settleLocalAssistantMessage(run: Run): void {
  if (run.status === 'running') return;
  const conversation = conversations.value.find((item) => item.messages.some((msg) => msg.runId === run.id));
  const message = conversation?.messages.find((msg) => msg.runId === run.id && msg.role === 'assistant');
  if (!conversation || !message) return;
  message.pending = false;
  message.outcome = run.status;
  if (!message.text) {
    if (run.finalResponse) message.text = run.finalResponse;
    else if (run.status === 'cancelled') message.text = '运行已取消，未生成最终回答。';
    else if (run.status === 'failed') message.text = `运行失败：${run.error?.message ?? '未生成最终回答。'}`;
    else if (run.status === 'policy_denied') message.text = `策略拒绝：${run.error?.message ?? '未执行被拒绝的操作。'}`;
    else if (run.status === 'partial') message.text = '运行部分完成，但没有最终回答。';
  }
  message.at = run.endedAt ?? run.startedAt;
}

function selectConversation(id: string): void {
  if (busy.value) return;
  activeId.value = id;
}

function stopTimer(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

async function scrollToBottom(): Promise<void> {
  await nextTick();
  const el = messageList.value;
  if (el) el.scrollTop = el.scrollHeight;
}

async function newConversation(): Promise<void> {
  if (busy.value) return;
  stepError.value = null;
  try {
    const created = await getDataSource().createConversation();
    await loadConversations();
    activeId.value = created.id;
    await scrollToBottom();
  } catch (error) {
    stepError.value = `新建会话失败：${errorText(error)}`;
  }
}

function applyPreset(preset: PresetItem): void {
  if (generating.value) return;
  draft.value = preset.prompt;
}

/* ── Demo Mode playback ───────────────────────────────────────────────── */

function updateAssistantMessage(run: Run): void {
  const conversation = conversations.value.find((item) => item.messages.some((msg) => msg.runId === run.id));
  const message = conversation?.messages.find((msg) => msg.runId === run.id && msg.role === 'assistant');
  if (!conversation || !message) return;
  message.pending = false;
  message.outcome = run.status;
  message.text = assistantTextForRun(run);
  message.at = run.endedAt ?? run.startedAt;
  conversation.preview = truncate(message.text, 34);
  conversation.updatedAt = message.at;
}

function scheduleDemoTick(): void {
  stopTimer();
  timer = setTimeout(() => {
    timer = null;
    void demoTick();
  }, STEP_MS);
}

async function demoTick(): Promise<void> {
  if (!playback) return;
  const pb = playback;
  pb.next();
  await loadRuns();
  await scrollToBottom();
  if (pb.done) {
    await finishPlayback(pb);
    return;
  }
  scheduleDemoTick();
}

async function finishPlayback(pb: DemoPlayback): Promise<void> {
  const finalRun = pb.complete();
  if (playback === pb) playback = null;
  if (generatingRunId.value === pb.runId) generatingRunId.value = null;
  await loadRuns();
  updateAssistantMessage(finalRun);
  await scrollToBottom();
}

async function sendDemo(text: string): Promise<void> {
  const source = getDemoSource();
  if (!source) {
    stepError.value = '当前不是 Demo Data Source：合成回放仅在 Demo Mode 下可用。';
    return;
  }
  stepError.value = null;
  try {
    let conversation = activeConversation.value;
    if (!conversation) {
      const created = await getDataSource().createConversation();
      await loadConversations();
      activeId.value = created.id;
      conversation = activeConversation.value;
    }
    if (!conversation) return;

    const pb = source.beginPlayback({
      conversationId: conversation.id,
      message: text,
      scenario: scenario.value,
    });
    playback = pb;
    generatingRunId.value = pb.runId;
    draft.value = '';

    conversation.messages.push({
      id: `${conversation.id}-u-${pb.runId}`,
      role: 'user',
      text,
      at: pb.startedAt - 1000,
    });
    conversation.messages.push({
      id: `${conversation.id}-a-${pb.runId}`,
      role: 'assistant',
      text: '',
      at: pb.startedAt,
      runId: pb.runId,
      pending: true,
      outcome: 'running',
    });
    conversation.preview = truncate(text, 34);
    conversation.updatedAt = pb.startedAt;

    await loadRuns();
    await scrollToBottom();
    scheduleDemoTick();
  } catch (error) {
    stepError.value = `发送失败：${errorText(error)}`;
  }
}

/* ── Local Runtime execution (real loopback API) ──────────────────────── */

function scheduleLivePoll(runId: string): void {
  stopTimer();
  timer = setTimeout(() => {
    timer = null;
    void pollLive(runId);
  }, LIVE_POLL_MS);
}

async function pollLive(runId: string): Promise<void> {
  if (generatingRunId.value !== runId) return;
  try {
    const latest = await getDataSource().getRun(runId);
    if (generatingRunId.value !== runId) return;
    if (latest) {
      upsertRun(latest);
      if (latest.status !== 'running') settleLocalAssistantMessage(latest);
    }
    await scrollToBottom();
    if (!latest || latest.status !== 'running') {
      stopTimer();
      generatingRunId.value = null;
      await loadConversations();
      await scrollToBottom();
      return;
    }
    scheduleLivePoll(runId);
  } catch (error) {
    stopTimer();
    if (generatingRunId.value === runId) generatingRunId.value = null;
    stepError.value = `读取运行状态失败：${errorText(error)}`;
    await loadConversations();
    await scrollToBottom();
  }
}

async function sendLive(text: string): Promise<void> {
  sending.value = true;
  stepError.value = null;
  try {
    let conversation = activeConversation.value;
    if (!conversation) {
      const created = await getDataSource().createConversation();
      await loadConversations();
      activeId.value = created.id;
      conversation = conversations.value.find((item) => item.id === created.id) ?? activeConversation.value;
    }
    if (!conversation) throw new Error('无法创建会话');

    const run = await getDataSource().createRun({ conversationId: conversation.id, message: text });
    upsertRun(run);
    draft.value = '';
    generatingRunId.value = run.id;
    sending.value = false;

    conversation.messages.push({
      id: `${conversation.id}-u-${run.id}`,
      role: 'user',
      text,
      at: run.startedAt,
    });
    conversation.messages.push({
      id: `${conversation.id}-a-${run.id}`,
      role: 'assistant',
      text: '',
      at: run.startedAt,
      runId: run.id,
      pending: true,
      outcome: 'running',
    });
    conversation.preview = truncate(text, 34);
    conversation.updatedAt = run.startedAt;

    await scrollToBottom();
    scheduleLivePoll(run.id);
  } catch (error) {
    sending.value = false;
    stepError.value = `发送失败：${errorText(error)}`;
  }
}

async function send(): Promise<void> {
  const text = draft.value.trim();
  if (!text || generating.value) return;
  if (isLocalMode.value) {
    await sendLive(text);
    return;
  }
  await sendDemo(text);
}

async function stopGeneration(): Promise<void> {
  const runId = generatingRunId.value;
  if (!runId) return;

  if (isLocalMode.value) {
    stepError.value = null;
    try {
      const latest = await getDataSource().cancelRun(runId);
      if (latest) {
        upsertRun(latest);
        if (latest.status !== 'running') settleLocalAssistantMessage(latest);
      }
      if (!latest || latest.status !== 'running') {
        stopTimer();
        generatingRunId.value = null;
        await loadConversations();
        await scrollToBottom();
      }
    } catch (error) {
      stepError.value = `取消运行失败：${errorText(error)}`;
    }
    return;
  }

  if (!playback) return;
  const pb = playback;
  playback = null;
  stopTimer();
  const finalRun = pb.cancel();
  if (generatingRunId.value === pb.runId) generatingRunId.value = null;
  await loadRuns();
  updateAssistantMessage(finalRun);
  await scrollToBottom();
}

function openRun(runId: string): void {
  navigate(`/interaction/sessions/${encodeURIComponent(runId)}`);
}

function openScenario(card: ScenarioCard): void {
  if (card.runId) {
    openRun(card.runId);
    return;
  }
  draft.value = card.prompt;
  if (card.mode === 'demo' && card.scenario) scenario.value = card.scenario;
}

function openRulesDemo(): void {
  navigate('/rules-demo');
}

function consumePromptFromRoute(): void {
  const prompt = route.value.prompt;
  if (!prompt) return;
  draft.value = prompt;
  const conversationId = activeId.value;
  navigate(
    conversationId
      ? `/playground?conversation=${encodeURIComponent(conversationId)}`
      : '/playground',
  );
}

watch(
  () => route.value.prompt,
  (prompt) => {
    if (prompt) consumePromptFromRoute();
  },
);

watch(
  () => route.value.conversationId,
  (id) => {
    if (id && conversations.value.some((item) => item.id === id) && !generating.value) activeId.value = id;
  },
);

watch(conversations, () => {
  if (!conversations.value.length) {
    activeId.value = null;
    return;
  }
  if (activeId.value && conversations.value.some((item) => item.id === activeId.value)) return;
  const wanted = route.value.conversationId;
  if (wanted && conversations.value.some((item) => item.id === wanted)) activeId.value = wanted;
  else activeId.value = conversations.value[0]?.id ?? null;
});

watch(
  () => activeConversation.value?.messages.length ?? 0,
  () => {
    void scrollToBottom();
  },
);

watch(
  () => activeConversation.value?.id ?? null,
  async (id) => {
    if (!id) return;
    await nextTick();
    revealActiveConversation();
  },
);

watch(
  () => runs.value.find((item) => item.id === generatingRunId.value)?.timeline.length ?? 0,
  () => {
    void scrollToBottom();
  },
);

onMounted(async () => {
  convsCollapsed.value = readConvsCollapsed();
  await initConsole();
  const wanted = route.value.conversationId;
  if (wanted && conversations.value.some((item) => item.id === wanted)) {
    activeId.value = wanted;
  } else if (!activeId.value || !conversations.value.some((item) => item.id === activeId.value)) {
    activeId.value = conversations.value[0]?.id ?? null;
  }
  consumePromptFromRoute();
  await nextTick();
  revealActiveConversation();
  window.addEventListener('resize', revealActiveConversation);
  await scrollToBottom();
});

onBeforeUnmount(() => {
  window.removeEventListener('resize', revealActiveConversation);
  stopTimer();
  if (playback) {
    const finalRun = playback.cancel();
    playback = null;
    generatingRunId.value = null;
    updateAssistantMessage(finalRun);
    void loadRuns();
  }
});
</script>

<template>
  <section class="am-console-page am-pg" data-page="playground">
    <AmCompactHead label="试验场" title="Playground" title-id="pg-title" :note="headNote" />

    <p class="am-scope-strip am-pg-mode-banner" :data-mode="consoleMode" role="note">
      <template v-if="isLocalMode">
        <strong class="am-scope-label">本地执行边界</strong>
        <span class="am-scope-item">本地回环（Local Channel）</span>
        <span class="am-scope-item">Mock 模型 · 离线确定性</span>
        <span class="am-scope-item">Token 本地估算（非 Provider 实际用量）</span>
        <span class="am-scope-item">本地回执（非外部投递确认）</span>
        <span class="am-scope-item">只读边界：不调用真实模型 / 外部平台 / 生产数据</span>
      </template>
      <template v-else-if="isDemoMode">
        <strong class="am-scope-label">静态合成回放</strong>
        <span class="am-scope-item">Demo Mode 固定时钟回放合成夹具</span>
        <span class="am-scope-item">未连接本地 Runtime</span>
        <span class="am-scope-item">Token 为 Demo 合成值（非真实用量）</span>
        <span class="am-scope-item">无外部投递</span>
        <span class="am-scope-item">不调用真实模型 / 外部平台 / 外部服务</span>
      </template>
      <template v-else>
        <strong class="am-scope-label">检测中</strong>
        <span class="am-scope-item">正在探测本地 Runtime</span>
        <span class="am-scope-item">未连接或不可达时回退 Demo Mode 静态合成夹具回放</span>
        <span class="am-scope-item">不调用真实模型 / 外部平台 / 外部服务</span>
      </template>
    </p>

    <p v-if="stepError" class="am-pg-step-error" role="alert">{{ stepError }}</p>

    <section v-if="scenarioCards.length" class="am-panel am-pg-scenarios" aria-label="演示场景目录">
      <div class="am-pg-scenarios-head">
        <div>
          <h2 class="am-panel-title">演示场景 · 先看什么</h2>
          <p class="am-panel-desc">
            <template v-if="isLocalMode">本地回环实际执行的预置任务：点击卡片查看运行详情，观察成功、检索证据、拒绝与取消。</template>
            <template v-else-if="isDemoMode">静态合成夹具回放：点击卡片查看固定 Demo 中的成功、失败、取消、部分完成与策略拒绝。</template>
            <template v-else>正在加载演示场景；连接本地 Runtime 后展示真实本地执行结果。</template>
          </p>
        </div>
        <a class="am-pg-rules-link" href="#/rules-demo" @click.prevent="openRulesDemo">公开规则示例 →</a>
      </div>
      <div class="am-pg-scenarios-grid">
        <button
          v-for="card in scenarioCards"
          :key="card.id"
          type="button"
          class="am-pg-scenario-card"
          :data-scenario="card.id"
          :data-mode="card.mode"
          :title="card.runId ? `打开运行详情：${card.title}` : `填入示例任务：${card.prompt}`"
          @click="openScenario(card)"
        >
          <span class="am-pg-scenario-top">
            <strong>{{ card.title }}</strong>
            <StatusPill v-if="card.status" :status="card.status" />
          </span>
          <span class="am-pg-scenario-point">{{ card.keyPoint }}</span>
          <span class="am-pg-scenario-meta">
            {{ card.modeLabel }}<template v-if="!card.runId"> · 点击填入示例任务</template>
          </span>
        </button>
      </div>
    </section>

    <div class="am-pg-layout" :class="{ 'is-convs-collapsed': convsCollapsed }">
      <aside v-show="!convsCollapsed" id="pg-convs-panel" class="am-panel am-pg-side" aria-label="会话列表">
        <div class="am-panel-header am-pg-side-head">
          <div>
            <h2 class="am-panel-title">会话列表</h2>
            <p class="am-panel-desc">{{ conversations.length }} 个{{ isDemoMode ? '合成会话' : '会话' }}</p>
          </div>
          <div class="am-pg-side-actions">
            <AmButton variant="quiet" :disabled="busy" @click="newConversation">新建会话</AmButton>
            <AmButton
              ref="collapseButton"
              class="am-pg-conv-collapse"
              variant="quiet"
              aria-controls="pg-convs-panel"
              :aria-expanded="!convsCollapsed"
              @click="toggleConvs"
            >
              收起会话
            </AmButton>
          </div>
        </div>
        <ul ref="convsList" class="am-pg-convs">
          <li v-for="item in conversations" :key="item.id">
            <button
              type="button"
              class="am-pg-conv"
              :class="{ 'is-active': item.id === activeConversation?.id }"
              :aria-current="item.id === activeConversation?.id ? 'true' : undefined"
              :disabled="busy"
              :data-conversation="item.id"
              @click="selectConversation(item.id)"
            >
              <span class="am-pg-conv-title">{{ item.title }}</span>
              <span class="am-pg-conv-preview">{{ item.preview }}</span>
              <span class="am-pg-conv-meta">
                <template v-if="isDemoMode">Demo 时钟 {{ formatClock(item.updatedAt) }}</template>
                <template v-else>本地时间 {{ formatClock(item.updatedAt) }}</template>
                · {{ item.messages.length }} 条消息
              </span>
            </button>
          </li>
        </ul>
      </aside>

      <div class="am-pg-main">
        <div v-if="convsCollapsed" class="am-pg-conv-restore-bar">
          <AmButton
            ref="restoreButton"
            class="am-pg-conv-restore"
            variant="quiet"
            aria-controls="pg-convs-panel"
            :aria-expanded="!convsCollapsed"
            @click="toggleConvs"
          >
            展开会话
          </AmButton>
          <span class="am-tiny">会话列表已收起，可随时恢复。</span>
        </div>
        <AmState
          v-if="!activeConversation"
          state="empty"
          title="暂无会话"
          :message="isDemoMode ? '点击“新建会话”开始一个本地演示对话。' : '点击“新建会话”开始一个本地会话。'"
        />
        <section v-else class="am-panel am-pg-chat" aria-label="对话">
          <div class="am-panel-header">
            <div class="am-pg-chat-head">
              <h2 class="am-panel-title">{{ activeConversation.title }}</h2>
              <p class="am-panel-desc">
                <template v-if="isDemoMode">合成会话 · </template>
                {{ activeConversation.id }} · {{ activeConversation.messages.length }} 条消息
              </p>
            </div>
          </div>

          <div ref="messageList" class="am-pg-messages" aria-live="polite">
            <p v-if="activeConversation.messages.length === 0" class="am-pg-empty">
              <template v-if="isLocalMode">
                这个会话还没有消息。在下方输入任务并发送，由本地共享 Agent Runtime + Local Channel 执行（Mock Model 离线确定性）。
              </template>
              <template v-else>
                这个合成会话还没有消息。在下方输入一条合成用户消息，选择模拟场景后由 Demo 夹具回放。
              </template>
            </p>
            <article
              v-for="message in activeConversation.messages"
              :key="message.id"
              class="am-pg-msg"
              :class="`am-pg-msg--${message.role}`"
              :data-role="message.role"
              :data-run-id="message.runId"
            >
              <header class="am-pg-msg-head">
                <span class="am-pg-role">
                  <span v-if="message.role === 'assistant'" class="am-pg-role-mark" aria-hidden="true">✦</span>
                  <template v-if="message.role === 'user'">
                    {{ isDemoMode ? '合成用户 · 成员 001' : '本地用户 · Local Channel' }}
                  </template>
                  <template v-else>
                    {{ isDemoMode ? 'Amadeus Runtime · Mock 响应（合成）' : 'Amadeus Runtime · Local Mock Model' }}
                  </template>
                </span>
                <span class="am-tiny">
                  {{ isDemoMode ? 'Demo 时钟' : '本地时间' }} {{ formatClock(message.at) }}
                </span>
                <span class="am-pg-tag">
                  {{ isDemoMode ? 'Demo Mode' : message.role === 'user' ? 'Local Channel' : 'Local Runtime' }}
                </span>
              </header>

              <p v-if="message.text" class="am-pg-msg-text">{{ message.text }}</p>
              <p v-if="message.pending && !runFor(message.runId)?.timeline.length" class="am-pg-pending">
                {{ isDemoMode ? 'Demo 夹具回放中，等待合成响应…' : '运行中：共享 Agent Runtime 正在本地执行…' }}
              </p>

              <template v-if="message.role === 'assistant' && runFor(message.runId)">
                <details
                  v-if="retrievalsFor(runFor(message.runId)).length"
                  class="am-pg-citations"
                >
                  <summary class="am-pg-citations-summary">
                    <span class="am-pg-citations-title">引用与证据</span>
                    <span class="am-tiny">{{ citationSummary(runFor(message.runId)) }}</span>
                  </summary>
                  <div class="am-pg-citations-body">
                    <div
                      v-for="node in retrievalsFor(runFor(message.runId))"
                      :key="node.id"
                      class="am-pg-citation-group"
                    >
                      <p class="am-tiny am-pg-citation-meta">
                        <span>检索节点 #{{ node.seq }} · {{ node.label }}</span>
                        <span v-if="node.detail?.retrieval?.corpusId">语料 {{ node.detail.retrieval.corpusId }}</span>
                        <span v-if="node.detail?.retrieval?.strategy">{{ node.detail.retrieval.strategy }}</span>
                      </p>
                      <EvidenceHits
                        :items="node.detail?.retrieval?.items ?? []"
                        :query="node.detail?.retrieval?.query"
                        :provider="node.detail?.retrieval?.provider"
                      />
                    </div>
                  </div>
                </details>
                <details
                  v-if="runFor(message.runId)!.timeline.length"
                  class="am-pg-process"
                  :open="message.pending === true"
                >
                  <summary class="am-pg-process-summary">
                    <span>执行过程 · {{ runFor(message.runId)!.timeline.length }} 个节点</span>
                    <span class="am-tiny am-pg-process-meta">{{ processSummary(runFor(message.runId)!) }}</span>
                  </summary>
                  <RunTimeline :nodes="runFor(message.runId)!.timeline" compact />
                </details>
                <div class="am-pg-run-strip" :data-run-status="runFor(message.runId)!.status">
                  <StatusPill :status="runFor(message.runId)!.status" />
                  <span class="am-tiny am-pg-run-meta">
                    模型 {{ runFor(message.runId)!.modelCalls }} 次 · 工具 {{ runFor(message.runId)!.toolCalls }} 次 ·
                    耗时 {{ formatDuration(runFor(message.runId)!.durationMs) }}
                  </span>
                  <a
                    v-if="!message.pending"
                    class="am-pg-run-link"
                    :href="'#/interaction/sessions/' + runFor(message.runId)!.id"
                    @click.prevent="openRun(runFor(message.runId)!.id)"
                  >
                    查看运行详情 →
                  </a>
                </div>
                <p
                  v-if="runOutcomeNote(runFor(message.runId)!)"
                  class="am-pg-run-reason"
                  :data-status="runFor(message.runId)!.status"
                >
                  {{ runOutcomeNote(runFor(message.runId)!) }}
                </p>
                <div class="am-pg-provenance">
                  <span
                    class="am-chip am-pg-token-tag"
                    :data-tone="tokenTone(runFor(message.runId)!)"
                    :data-token-origin="tokenOrigin(runFor(message.runId)!)"
                  >
                    {{ tokenLabel(runFor(message.runId)!) }}
                  </span>
                  <span v-if="tokenTotal(runFor(message.runId)!) !== null" class="am-tiny am-mono">
                    合计 {{ tokenTotal(runFor(message.runId)!)!.toLocaleString('zh-CN') }}
                  </span>
                  <span
                    v-if="isLocalMode"
                    class="am-pg-delivery-tag"
                    :data-external-confirmed="runFor(message.runId)!.delivery?.externalConfirmed === true ? 'true' : 'false'"
                  >
                    {{ deliveryLabel(runFor(message.runId)!.delivery) }}
                  </span>
                </div>
                <details class="am-pg-boundary">
                  <summary>本次运行边界（只读）</summary>
                  <dl class="am-pg-boundary-list">
                    <template v-for="row in runBoundary(runFor(message.runId)!)" :key="row.label">
                      <dt>{{ row.label }}</dt>
                      <dd>{{ row.value }}</dd>
                    </template>
                  </dl>
                </details>
              </template>
            </article>
          </div>

          <form class="am-pg-composer" @submit.prevent="send">
            <div class="am-pg-presets" role="group" aria-label="快捷示例任务">
              <span class="am-pg-presets-label">示例任务</span>
              <button
                v-for="preset in PRESETS"
                :key="preset.key"
                type="button"
                class="am-pg-preset"
                :data-preset="preset.key"
                :title="preset.prompt"
                :disabled="generating"
                @click="applyPreset(preset)"
              >
                {{ preset.label }}
              </button>
            </div>
            <AmField
              :label="isDemoMode ? '合成用户消息' : isLocalMode ? '任务消息（本地执行）' : '任务消息'"
              :hint="isDemoMode
                ? '仅本地静态夹具回放；不会发送到真实模型、外部平台或外部服务。'
                : '由本地共享 Agent Runtime + Local Channel 执行（Mock Model 离线确定性，Token 为本地估算）；不调用真实模型或外部服务。'"
            >
              <template #default="{ id }">
                <textarea
                  :id="id"
                  v-model="draft"
                  class="am-pg-input"
                  rows="2"
                  :placeholder="isDemoMode ? '例如：整理本周示例笔记摘要' : '例如：请计算 (128 + 46) * 3 / 9，并给出结果。'"
                  :disabled="busy"
                  @keydown.ctrl.enter.prevent="send"
                ></textarea>
              </template>
            </AmField>
            <div class="am-pg-controls">
              <label v-if="isDemoMode" class="am-pg-scenario-wrap">
                <span>模拟场景</span>
                <select v-model="scenario" class="am-pg-scenario" aria-label="模拟场景" :disabled="generating">
                  <option v-for="item in SCENARIOS" :key="item.key" :value="item.key">{{ item.label }}</option>
                </select>
              </label>
              <p v-else-if="isLocalMode" class="am-pg-live-hint am-tiny">
                行为由真实消息内容决定：共享 Agent Runtime 会选择工具、检索合成语料或纯文本 Mock 回答；Token 为本地估算（非 Provider 实际用量）。
              </p>
              <p v-else class="am-pg-live-hint am-tiny">
                正在检测本地 Runtime；连接后由共享 Agent Runtime + Local Channel 执行，未连接则回退 Demo Mode 静态合成夹具回放。
              </p>
              <div class="am-pg-actions">
                <AmButton
                  class="am-pg-send"
                  type="submit"
                  variant="primary"
                  :disabled="!draft.trim() || busy"
                >
                  {{ isDemoMode ? '发送（Mock）' : '发送任务' }}
                </AmButton>
                <AmButton
                  class="am-pg-stop"
                  variant="danger"
                  :disabled="generatingRunId === null"
                  @click="stopGeneration"
                >
                  {{ isDemoMode ? '停止生成' : '取消运行' }}
                </AmButton>
              </div>
            </div>
          </form>
        </section>
      </div>
    </div>
  </section>
</template>
