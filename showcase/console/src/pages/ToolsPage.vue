<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import AmButton from '../components/AmButton.vue';
import AmCompactHead from '../components/AmCompactHead.vue';
import AmState from '../components/AmState.vue';
import SchemaView from '../components/SchemaView.vue';
import StatusPill from '../components/StatusPill.vue';
import JsonReader from '../shared/JsonReader.vue';
import type { TimelineNode, ToolFactInfo, ToolInfo } from '../data';
import { argsInline, formatDuration, formatShort, jsonInline, truncate } from '../shared/format';
import {
  consoleError,
  consoleMode,
  initConsole,
  loadTools,
  runs,
  tools,
} from '../stores/consoleStore';
import { navigate } from '../router';
import '../styles/tools.css';

const EXEC_KEYS = ['effect', 'parallel', 'dedupe', 'runCache', 'retryEffect'] as const;

const isDemoMode = computed(() => consoleMode.value === 'demo');
const isLiveMode = computed(() => consoleMode.value === 'local-runtime');

const headNote = computed(() =>
  isLiveMode.value
    ? 'shared Agent Runtime 实际注册的工具目录、执行策略与参数 JSON Schema；调用记录来自本地共享运行时间线，本页只读不执行工具。'
    : 'Demo Mode 不加载真实工具目录；启动本地控制台服务器后显示 shared Agent Runtime 实际注册的工具，不展示伪造工具。',
);

const loadError = ref<string | null>(null);
const selectedName = ref<string | null>(null);
const selectedTool = computed<ToolInfo | null>(
  () => tools.value.find((tool) => tool.name === selectedName.value) ?? null,
);

const executionRows = computed(() => {
  const tool = selectedTool.value;
  if (!tool) return [];
  const execution = tool.execution ?? {};
  return EXEC_KEYS.map((key) => {
    const raw = key === 'effect' ? execution.effect ?? tool.effect : execution[key];
    return { key, value: formatExecValue(raw) };
  });
});

const availability = computed(() => selectedTool.value?.availability ?? null);

interface FactRow {
  label: string;
  value: string;
}

interface RecentToolCall {
  key: string;
  runId: string;
  runTitle: string;
  node: TimelineNode;
  toolName: string;
  argsText: string | null;
  resultText: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  policyRule: string | null;
  policyReason: string | null;
  fact: ToolFactInfo | null;
  factRows: FactRow[];
  hasDetail: boolean;
}

function nodeToolName(node: TimelineNode): string {
  return node.detail?.toolFact?.name || node.tool || node.label || '未命名工具';
}

function formatExecValue(value: unknown): string {
  if (value === undefined || value === null) return '未提供';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

function formatFactFlag(value: boolean | undefined): string {
  if (typeof value !== 'boolean') return '未提供';
  return value ? 'true' : 'false';
}

function prepareFactRows(fact: ToolFactInfo): FactRow[] {
  return [
    { label: 'callId', value: fact.callId || '未提供' },
    { label: 'name', value: fact.name || '未提供' },
    { label: 'status', value: fact.status || '未提供' },
    { label: 'effect', value: fact.effect || '未提供' },
    { label: 'ok', value: typeof fact.ok === 'boolean' ? String(fact.ok) : '未提供' },
    { label: 'started', value: formatFactFlag(fact.started) },
    { label: 'deduped', value: formatFactFlag(fact.deduped) },
    { label: 'cancelled', value: formatFactFlag(fact.cancelled) },
    { label: 'timedOut', value: formatFactFlag(fact.timedOut) },
    { label: 'notStarted', value: formatFactFlag(fact.notStarted) },
    {
      label: 'execMs',
      value:
        typeof fact.execMs === 'number' && Number.isFinite(fact.execMs)
          ? `${fact.execMs} ms`
          : '未提供',
    },
    { label: 'reason', value: fact.reason || '未提供' },
    { label: 'truncated', value: formatFactFlag(fact.truncated) },
  ];
}

function prepareCall(runId: string, runTitle: string, node: TimelineNode): RecentToolCall {
  const detail = node.detail;
  const fact = detail?.toolFact ?? null;
  const args = detail?.args;
  const argsText = args && Object.keys(args).length ? argsInline(args) || '（空参数）' : null;
  const resultText = detail?.result !== undefined ? jsonInline(detail.result, 160) : null;
  return {
    key: `${runId}-${node.id}`,
    runId,
    runTitle,
    node,
    toolName: nodeToolName(node),
    argsText,
    resultText,
    errorCode: detail?.error?.code ?? null,
    errorMessage: detail?.error?.message ?? null,
    policyRule: detail?.policy?.rule ?? null,
    policyReason: detail?.policy?.reason ?? null,
    fact,
    factRows: fact ? prepareFactRows(fact) : [],
    hasDetail: Boolean(detail && Object.keys(detail).length > 0),
  };
}

const recentToolCalls = computed<RecentToolCall[]>(() => {
  const rows: RecentToolCall[] = [];
  for (const run of runs.value) {
    for (const node of run.timeline) {
      if (node.kind !== 'tool') continue;
      rows.push(prepareCall(run.id, run.title, node));
    }
  }
  return rows.sort((a, b) => b.node.at - a.node.at).slice(0, 12);
});

const selectedToolLatestCall = computed<RecentToolCall | null>(() => {
  const tool = selectedTool.value;
  if (!tool) return null;
  const rows: RecentToolCall[] = [];
  for (const run of runs.value) {
    for (const node of run.timeline) {
      if (node.kind !== 'tool') continue;
      if (nodeToolName(node) !== tool.name) continue;
      rows.push(prepareCall(run.id, run.title, node));
    }
  }
  rows.sort((a, b) => b.node.at - a.node.at);
  return rows[0] ?? null;
});

function promptForTool(tool: ToolInfo): string {
  switch (tool.name) {
    case 'calculator':
      return '请计算 (128 + 46) * 3 / 9，并给出结果。';
    case 'read_document':
      return '请读取文档 doc-refund。';
    case 'search_knowledge':
      return '工作坊通票的退款期限是多久？';
    case 'save_note':
      return '请记录笔记：周五前整理合成演示材料。';
    default:
      return `请使用工具 ${tool.name} 完成任务：${tool.description}`;
  }
}

function tryInPlayground(tool: ToolInfo): void {
  navigate(`/playground?prompt=${encodeURIComponent(promptForTool(tool))}`);
}

function openRun(runId: string): void {
  navigate(`/interaction/sessions/${encodeURIComponent(runId)}`);
}

watch(
  tools,
  (list) => {
    if (!list.length) {
      selectedName.value = null;
      return;
    }
    if (!selectedName.value || !list.some((tool) => tool.name === selectedName.value)) {
      selectedName.value = list[0].name;
    }
  },
  { immediate: true },
);

onMounted(async () => {
  await initConsole();
  const initError = consoleError.value;
  await loadTools();
  loadError.value = consoleError.value ?? initError;
});
</script>

<template>
  <section class="am-console-page tools" data-page="tools">
    <AmCompactHead label="能力" title="Tools" title-id="tools-title" :note="headNote" />

    <div
      class="am-scope-strip tools-scope"
      :data-mode="isDemoMode ? 'demo' : 'local-runtime'"
      role="note"
      aria-label="数据来源与执行边界"
    >
      <span class="am-scope-label">{{ isDemoMode ? 'Demo Mode' : '共享工具运行时' }}</span>
      <template v-if="isDemoMode">
        <span class="am-scope-item">未加载真实工具目录，不展示伪造工具</span>
        <span class="am-scope-item">启动本地控制台服务器后显示 shared Agent Runtime 实际注册的工具</span>
      </template>
      <template v-else>
        <span class="am-scope-item">
          <strong>{{ tools.length }} 个已注册工具</strong> · 来自共享 Agent Runtime
        </span>
        <span class="am-scope-item">只读展示定义、参数与时间线事实，不在本页执行工具</span>
        <span class="am-scope-item">参数校验、权限与拒绝由共享工具运行时在调用时判定</span>
      </template>
    </div>

    <AmState
      v-if="loadError"
      state="error"
      title="工具目录读取失败"
      :message="loadError"
    />

    <template v-else>
      <AmState
        v-if="isDemoMode || tools.length === 0"
        state="empty"
        :title="isDemoMode ? 'Demo Mode 未加载真实工具' : '未加载到已注册工具'"
        :message="isDemoMode
          ? 'Demo Mode 未加载真实工具：启动本地控制台服务器后显示 shared Agent Runtime 实际注册工具，不展示伪造工具目录。'
          : '启动本地控制台服务器后显示 shared Agent Runtime 实际注册工具，不展示伪造工具目录。'"
      />

      <template v-else>
        <div class="tools-layout">
          <aside class="am-panel tools-list" aria-label="工具列表">
            <div class="am-panel-header">
              <div>
                <h2 class="am-panel-title">已注册工具</h2>
                <p class="am-panel-desc">共 {{ tools.length }} 个 · 来自共享 Agent Runtime</p>
              </div>
            </div>
            <ul class="tools-items">
              <li v-for="tool in tools" :key="tool.name">
                <button
                  type="button"
                  class="tools-item"
                  :class="{ 'is-active': tool.name === selectedTool?.name }"
                  :aria-current="tool.name === selectedTool?.name ? 'true' : undefined"
                  :data-tool="tool.name"
                  @click="selectedName = tool.name"
                >
                  <span class="tools-item-top">
                    <span class="tools-item-name">{{ tool.name }}</span>
                    <span class="tools-effect" :data-effect="tool.effect">{{ tool.effect }}</span>
                  </span>
                  <span class="tools-item-desc">{{ truncate(tool.description, 84) }}</span>
                </button>
              </li>
            </ul>
          </aside>

          <section
            v-if="selectedTool"
            class="am-panel tools-detail"
            :data-tool="selectedTool.name"
            aria-label="工具详情"
          >
            <header class="tools-detail-head">
              <div class="tools-detail-main">
                <p class="am-tiny">
                  <span class="am-section-label">Tool</span>
                  · {{ selectedTool.source || '来源未提供' }}
                </p>
                <h2>{{ selectedTool.name }}</h2>
                <p class="tools-desc">{{ selectedTool.description || '未提供工具描述。' }}</p>
              </div>
              <div class="tools-detail-actions">
                <span class="tools-effect" :data-effect="selectedTool.effect">{{ selectedTool.effect }}</span>
                <AmButton class="tools-try" variant="primary" @click="tryInPlayground(selectedTool)">
                  在 Playground 试用
                </AmButton>
              </div>
            </header>

            <div class="tools-detail-grid">
              <section class="tools-block tools-def-block">
                <div class="tools-block-head">
                  <span class="am-section-label">定义</span>
                  <h3>来源与执行策略</h3>
                </div>
                <dl class="am-kv tools-exec">
                  <dt>name</dt>
                  <dd class="am-mono">{{ selectedTool.name }}</dd>
                  <dt>source</dt>
                  <dd class="am-mono">{{ selectedTool.source || '未提供' }}</dd>
                  <template v-for="row in executionRows" :key="row.key">
                    <dt class="am-mono">{{ row.key }}</dt>
                    <dd class="am-mono">{{ row.value }}</dd>
                  </template>
                </dl>
              </section>

              <section class="tools-block tools-availability" aria-label="可用性与资格">
                <div class="tools-block-head">
                  <span class="am-section-label">资格</span>
                  <h3>可用性与注册状态</h3>
                </div>
                <div v-if="availability" class="tools-avail">
                  <div class="tools-avail-head">
                    <StatusPill :status="availability.status" />
                    <strong class="tools-avail-label">{{ availability.label || availability.status }}</strong>
                  </div>
                  <dl class="am-kv tools-exec">
                    <dt>status</dt>
                    <dd class="am-mono">{{ availability.status || '未提供' }}</dd>
                    <dt>label</dt>
                    <dd>{{ availability.label || '未提供' }}</dd>
                    <dt>note</dt>
                    <dd>{{ availability.note || '未提供' }}</dd>
                    <dt>source</dt>
                    <dd class="am-mono">{{ availability.source || '未提供' }}</dd>
                  </dl>
                </div>
                <p v-if="selectedTool.registered === true" class="tools-registered" data-registered="true">
                  已显式注册于当前运行实例
                </p>
                <p
                  v-else-if="selectedTool.registered === false"
                  class="tools-registered"
                  data-registered="false"
                >
                  当前运行实例未标记为显式注册（registered=false）
                </p>
                <p v-if="!availability" class="tools-fallback-note">
                  当前展示列出显式注册于本地运行实例的工具；参数校验、权限与拒绝由共享工具运行时在调用时判定。
                </p>
              </section>

              <section class="tools-block tools-schema-block">
                <div class="tools-block-head">
                  <span class="am-section-label">参数</span>
                  <h3>参数 Schema（JSON Schema）</h3>
                </div>
                <SchemaView :schema="selectedTool.parameters" title="参数声明（只读）" :open="false" />
              </section>

              <section class="tools-block tools-call-block" aria-label="调用结果">
                <div class="tools-block-head">
                  <span class="am-section-label">调用</span>
                  <h3>最近一次调用结果</h3>
                </div>
                <p v-if="!selectedToolLatestCall" class="tools-muted">
                  当前运行时间线中没有该工具的调用记录。调用结果来自共享 Agent Runtime 时间线，不在本页执行工具。
                </p>
                <div v-else class="tools-call-result">
                  <div class="tools-call-main">
                    <StatusPill :status="selectedToolLatestCall.node.status" />
                    <span class="am-tiny">
                      {{ selectedToolLatestCall.runTitle }} ·
                      <span class="am-mono">{{ selectedToolLatestCall.runId }}</span> ·
                      {{ formatShort(selectedToolLatestCall.node.at) }} ·
                      {{ formatDuration(selectedToolLatestCall.node.durationMs) }}
                    </span>
                  </div>
                  <p v-if="selectedToolLatestCall.node.summary" class="tools-call-summary">
                    {{ selectedToolLatestCall.node.summary }}
                  </p>
                  <p v-if="selectedToolLatestCall.argsText" class="tools-line">
                    <span class="am-tl-key">参数</span>
                    <code class="am-mono">{{ selectedToolLatestCall.argsText }}</code>
                  </p>
                  <p v-if="selectedToolLatestCall.resultText" class="tools-line">
                    <span class="am-tl-key">结果</span>
                    <code class="am-mono">{{ selectedToolLatestCall.resultText }}</code>
                  </p>
                  <p v-if="selectedToolLatestCall.errorMessage" class="tools-call-error">
                    <strong>{{ selectedToolLatestCall.errorCode || 'ERROR' }}</strong>
                    {{ selectedToolLatestCall.errorMessage }}
                  </p>
                  <p v-if="selectedToolLatestCall.policyReason" class="tools-call-policy">
                    <strong>策略拒绝 · {{ selectedToolLatestCall.policyRule || 'policy' }}</strong>
                    {{ selectedToolLatestCall.policyReason }}
                  </p>
                  <details v-if="selectedToolLatestCall.fact" class="tools-call-fact-fold">
                    <summary>
                      共享工具运行时事实 · callId {{ selectedToolLatestCall.fact.callId || '未提供' }}
                    </summary>
                    <dl class="am-kv tools-fact-kv">
                      <template v-for="row in selectedToolLatestCall.factRows" :key="row.label">
                        <dt class="am-mono">{{ row.label }}</dt>
                        <dd class="am-mono">{{ row.value }}</dd>
                      </template>
                    </dl>
                  </details>
                  <p v-else class="am-tiny tools-fact-missing">
                    共享工具运行时事实（toolFact）：未提供（当前运行未返回该字段）。
                  </p>
                  <a
                    class="tools-link"
                    :href="'#/interaction/sessions/' + encodeURIComponent(selectedToolLatestCall.runId)"
                    @click.prevent="openRun(selectedToolLatestCall.runId)"
                  >
                    查看运行详情 →
                  </a>
                </div>
              </section>

              <section class="tools-block tools-safety-block" aria-label="安全与只读说明">
                <div class="tools-block-head">
                  <span class="am-section-label">边界</span>
                  <h3>安全与只读说明</h3>
                </div>
                <p class="tools-safety-note">
                  本页只读展示共享 Agent Runtime 公开的工具定义、执行策略与时间线事实，
                  <strong>不会在页面内执行工具或修改策略</strong>。参数校验、权限与拒绝由共享工具运行时在调用时判定；
                  并发、去重与结果截断同样由运行时在调用时决定。当前演示仅使用本地合成数据，不访问外部网络或真实服务。
                </p>
              </section>
            </div>
          </section>

          <AmState
            v-else
            state="unselected"
            title="尚未选择工具"
            message="从左侧列表选择一个工具查看描述、执行策略与参数 Schema。"
          />
        </div>

        <section class="am-panel tools-recent" aria-label="最近工具调用">
          <div class="am-panel-header">
            <div>
              <h2 class="am-panel-title">最近工具调用</h2>
              <p class="am-panel-desc">来自共享运行时间线 · 按时间倒序最多 12 条 · 展开查看完整 ToolFact 与节点 detail</p>
            </div>
          </div>
          <ul v-if="recentToolCalls.length" class="tools-recent-list">
            <li v-for="item in recentToolCalls" :key="item.key">
              <article
                class="tools-call"
                :data-run-id="item.runId"
                :data-tool="item.toolName"
                :data-node-id="item.node.id"
              >
                <header class="tools-call-head">
                  <span class="tools-call-main">
                    <code class="am-mono">{{ item.toolName }}</code>
                    <StatusPill :status="item.node.status" />
                  </span>
                  <a
                    class="tools-call-run"
                    :href="'#/interaction/sessions/' + encodeURIComponent(item.runId)"
                    @click.prevent="openRun(item.runId)"
                  >
                    {{ item.runTitle }} · <span class="am-mono">{{ item.runId }}</span>
                  </a>
                  <span class="tools-call-meta">
                    {{ formatShort(item.node.at) }} · {{ formatDuration(item.node.durationMs) }}
                  </span>
                </header>

                <p v-if="item.node.summary" class="tools-call-summary">{{ item.node.summary }}</p>
                <p v-if="item.argsText" class="tools-line">
                  <span class="am-tl-key">参数摘要</span>
                  <code class="am-mono">{{ item.argsText }}</code>
                </p>
                <p v-if="item.resultText" class="tools-line">
                  <span class="am-tl-key">结果摘要</span>
                  <code class="am-mono">{{ item.resultText }}</code>
                </p>
                <p v-if="item.errorMessage" class="tools-call-error">
                  <strong>{{ item.errorCode || 'ERROR' }}</strong> {{ item.errorMessage }}
                </p>
                <p v-if="item.policyReason" class="tools-call-policy">
                  <strong>策略拒绝 · {{ item.policyRule || 'policy' }}</strong> {{ item.policyReason }}
                </p>

                <div v-if="item.fact" class="tools-fact">
                  <div class="tools-fact-head">
                    <span class="tools-fact-badge">共享工具运行时事实</span>
                    <span v-if="item.fact.callId" class="am-tiny am-mono">callId {{ item.fact.callId }}</span>
                    <span class="tools-fact-brief">
                      status {{ item.fact.status || '未提供' }} · effect {{ item.fact.effect || '未提供' }} ·
                      ok {{ formatFactFlag(item.fact.ok) }}
                    </span>
                  </div>
                  <details class="tools-fact-fold">
                    <summary>展开完整 ToolFact（{{ item.factRows.length }} 项）</summary>
                    <dl class="am-kv tools-fact-kv">
                      <template v-for="row in item.factRows" :key="row.label">
                        <dt class="am-mono">{{ row.label }}</dt>
                        <dd class="am-mono">{{ row.value }}</dd>
                      </template>
                    </dl>
                  </details>
                </div>
                <p v-else class="am-tiny tools-fact-missing">
                  共享工具运行时事实（toolFact）：未提供（当前运行未返回该字段）。
                </p>

                <JsonReader
                  v-if="item.hasDetail"
                  class="tools-call-raw"
                  :value="item.node.detail"
                  title="查看节点 detail（只读 JSON）"
                />
              </article>
            </li>
          </ul>
          <p v-else class="tools-recent-empty">
            暂无工具调用记录。运行本地 Playground 工具任务后，共享 Agent Runtime 时间线中的工具节点会显示在这里；不展示伪造调用。
          </p>
        </section>
      </template>
    </template>
  </section>
</template>
