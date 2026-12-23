<script setup lang="ts">
import { computed } from 'vue';
import type { TimelineNode, ToolFactInfo } from '../data/types';
import StatusPill from './StatusPill.vue';
import EvidenceHits from './EvidenceHits.vue';
import JsonReader from '../shared/JsonReader.vue';
import {
  NODE_KIND_GLYPH,
  NODE_KIND_LABEL,
  argsInline,
  formatClock,
  formatDuration,
  jsonInline,
} from '../shared/format';

const props = defineProps<{
  nodes: TimelineNode[];
  compact?: boolean;
  selectable?: boolean;
  selectedNodeId?: string | null;
}>();

const emit = defineEmits<{ select: [nodeId: string] }>();

/** Token figures from the Mock Model / Demo fixtures are never real provider usage. */
function tokenSourceLabel(modelName?: string): string {
  if (modelName === 'demo-chat-model') return 'Demo 合成值（非真实用量）';
  if (modelName === 'mock-deterministic-v1') return 'Mock 估算（非 Provider 实际用量）';
  return 'Token 估算值（非真实用量）';
}

function factSummary(fact: ToolFactInfo): string[] {
  const lines: string[] = [];
  lines.push(`status ${fact.status} · effect ${fact.effect} · ok ${fact.ok ? 'true' : 'false'}`);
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

const prepared = computed(() =>
  props.nodes.map((node) => {
    const detail = node.detail;
    const retrieval = detail?.retrieval
      ? {
          query: detail.retrieval.query,
          provider: detail.retrieval.provider,
          corpusId: detail.retrieval.corpusId,
          strategy: detail.retrieval.strategy,
          items: detail.retrieval.items.map((evidence) => ({
            ...evidence,
            scoreText: typeof evidence.score === 'number' ? evidence.score.toFixed(2) : null,
          })),
        }
      : null;
    const model = detail?.model;
    const error = detail?.error;
    const policy = detail?.policy;
    const fact = detail?.toolFact;
    return {
      node,
      args: detail?.args ? argsInline(detail.args) : null,
      resultExcerpt: detail?.result !== undefined ? jsonInline(detail.result, 120) : null,
      modelLine: model
        ? `${model.name} · 输入 ${model.inputTokens} / 输出 ${model.outputTokens} tokens（${tokenSourceLabel(model.name)}）`
        : null,
      error,
      policy,
      fact,
      factLines: fact ? factSummary(fact) : [],
      retrieval,
      hasJsonDetail: Boolean(detail && (
        detail.args !== undefined
        || detail.result !== undefined
        || detail.error
        || detail.policy
        || detail.model
        || detail.retrieval
        || detail.toolFact
      )),
      openByDefault: node.kind === 'error' || node.kind === 'policy' || node.kind === 'cancel',
    };
  }),
);
</script>

<template>
  <ol class="am-tl" :class="{ 'am-tl--compact': compact }" aria-label="执行时间线">
    <li
      v-for="item in prepared"
      :key="item.node.id"
      class="am-tl-node"
      :class="{ 'is-selected': selectable === true && selectedNodeId === item.node.id }"
      :data-kind="item.node.kind"
      :data-status="item.node.status"
      :data-tool="item.node.tool"
      :data-node-id="item.node.id"
      :data-selected="selectable === true && selectedNodeId === item.node.id ? 'true' : undefined"
    >
      <div class="am-tl-head">
        <button
          v-if="selectable"
          type="button"
          class="am-tl-select"
          :aria-pressed="selectedNodeId === item.node.id"
          :aria-label="`查看节点 #${item.node.seq} ${NODE_KIND_LABEL[item.node.kind]} ${item.node.label}`"
          @click="emit('select', item.node.id)"
        >
          <span class="am-tl-glyph" aria-hidden="true">{{ NODE_KIND_GLYPH[item.node.kind] }}</span>
          <span class="am-tl-seq">#{{ item.node.seq }}</span>
          <span class="am-tl-kind">{{ NODE_KIND_LABEL[item.node.kind] }}</span>
          <span class="am-tl-label">{{ item.node.label }}</span>
        </button>
        <template v-else>
          <span class="am-tl-glyph" aria-hidden="true">{{ NODE_KIND_GLYPH[item.node.kind] }}</span>
          <span class="am-tl-seq">#{{ item.node.seq }}</span>
          <span class="am-tl-kind">{{ NODE_KIND_LABEL[item.node.kind] }}</span>
          <span class="am-tl-label">{{ item.node.label }}</span>
        </template>
        <StatusPill :status="item.node.status" />
        <span class="am-tl-time">{{ formatClock(item.node.at) }} · {{ formatDuration(item.node.durationMs) }}</span>
      </div>
      <p class="am-tl-summary">{{ item.node.summary }}</p>
      <p v-if="item.args" class="am-tl-line">
        <span class="am-tl-key">参数摘要</span><code class="am-mono">{{ item.args }}</code>
      </p>
      <p v-if="item.resultExcerpt" class="am-tl-line">
        <span class="am-tl-key">执行结果</span><code class="am-mono">{{ item.resultExcerpt }}</code>
      </p>
      <p v-if="item.modelLine" class="am-tl-line">
        <span class="am-tl-key">模型用量</span><span>{{ item.modelLine }}</span>
      </p>
      <p v-if="item.factLines.length" class="am-tl-line am-tl-fact">
        <span class="am-tl-key">工具事实</span>
        <span>
          <span v-for="(line, index) in item.factLines" :key="index" class="am-tl-fact-line">{{ line }}</span>
        </span>
      </p>
      <p v-if="item.error" class="am-tl-error">
        <strong>{{ item.error.code }}</strong>
        <span v-if="item.error.reasonText"> · {{ item.error.reasonText }}</span>
        <span v-if="item.error.category">（{{ item.error.category }}<template v-if="item.error.phase"> / {{ item.error.phase }}</template>）</span>
        <span> — {{ item.error.message }}</span>
      </p>
      <p v-if="item.policy" class="am-tl-policy">
        <strong>策略拒绝 · {{ item.policy.rule }}</strong> {{ item.policy.reason }}
      </p>

      <div v-if="item.retrieval" class="am-tl-evidence">
        <p v-if="item.retrieval.corpusId || item.retrieval.strategy" class="am-tl-evidence-meta">
          <span class="am-tl-key">语料来源</span>
          <span v-if="item.retrieval.corpusId" class="am-chip">{{ item.retrieval.corpusId }}</span>
          <span v-if="item.retrieval.strategy" class="am-tiny">{{ item.retrieval.strategy }}</span>
        </p>
        <EvidenceHits
          :items="item.retrieval.items"
          :query="item.retrieval.query"
          compact
        />
      </div>

      <details v-if="item.hasJsonDetail" class="am-details am-tl-detail" :open="item.openByDefault">
        <summary>展开参数 / 结果 / 事实详情（只读 JSON）</summary>
        <div v-if="item.node.detail?.args !== undefined" class="am-tl-detail-block">
          <JsonReader :value="item.node.detail.args" title="参数（JSON）" />
        </div>
        <div v-if="item.node.detail?.result !== undefined" class="am-tl-detail-block">
          <JsonReader :value="item.node.detail.result" title="执行结果（JSON）" />
        </div>
        <div v-if="item.node.detail?.error" class="am-tl-detail-block">
          <JsonReader :value="item.node.detail.error" title="错误详情（JSON）" :open="true" />
        </div>
        <div v-if="item.node.detail?.policy" class="am-tl-detail-block">
          <JsonReader :value="item.node.detail.policy" title="策略详情（JSON）" :open="true" />
        </div>
        <div v-if="item.node.detail?.toolFact" class="am-tl-detail-block">
          <JsonReader :value="item.node.detail.toolFact" title="工具事实（共享 ToolFact）" />
        </div>
        <div v-if="item.node.detail?.model" class="am-tl-detail-block">
          <JsonReader :value="item.node.detail.model" title="模型用量（估算/合成，非真实用量）" />
        </div>
        <div v-if="item.node.detail?.retrieval" class="am-tl-detail-block">
          <JsonReader :value="item.node.detail.retrieval" title="检索原始数据（合成语料）" />
        </div>
      </details>
    </li>
  </ol>
</template>
