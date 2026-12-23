<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import AmCompactHead from '../components/AmCompactHead.vue';
import AmState from '../components/AmState.vue';
import EvidenceHits from '../components/EvidenceHits.vue';
import StatusPill from '../components/StatusPill.vue';
import JsonReader from '../shared/JsonReader.vue';
import type { KnowledgeDoc, RetrievalEvidence, RetrievalInfo, RunStatus, TimelineNode } from '../data';
import { formatDuration, formatShort } from '../shared/format';
import {
  consoleError,
  consoleMode,
  initConsole,
  knowledgeDocs,
  loadKnowledge,
  runs,
  runtimeInfo,
} from '../stores/consoleStore';
import { navigate } from '../router';
import '../styles/knowledge.css';

const ASK_PROMPT = '工作坊通票的退款期限是多久？';

interface EvidenceHitView {
  id: string;
  title?: string;
  source?: string;
  locator?: string;
  text: string;
  score?: number;
  scoreText?: string | null;
  matchedTerms?: string[];
}

interface EvidenceRow {
  key: string;
  runId: string;
  runTitle: string;
  runStatus: RunStatus;
  node: TimelineNode;
  retrieval: RetrievalInfo;
  query: string;
  provider: string;
  hits: EvidenceHitView[];
  corpusId: string | null;
  strategy: string | null;
}

const isDemoMode = computed(() => consoleMode.value === 'demo');
const isLiveMode = computed(() => consoleMode.value === 'local-runtime');

const headNote = computed(() =>
  isLiveMode.value
    ? 'shared Agent Runtime 的合成语料与检索证据实例：全部为虚构合成语料，仅用于本地检索演示，不是生产知识库。'
    : 'Demo Mode 不包含真实检索或合成语料；启动本地控制台服务器后查看 shared Agent Runtime 的虚构合成语料与检索证据。',
);

const loadError = ref<string | null>(null);
const knowledgeMeta = computed(() => runtimeInfo.value?.knowledge ?? null);

const corpusLabel = computed(() => {
  const meta = knowledgeMeta.value;
  if (!meta) return '未提供（运行时未返回语料元数据）';
  const parts: string[] = [];
  if (meta.corpusLabel) parts.push(meta.corpusLabel);
  if (meta.corpusId) parts.push(`corpusId: ${meta.corpusId}`);
  return parts.length ? parts.join(' · ') : '未提供（运行时未返回语料元数据）';
});

const syntheticLabel = computed(() => {
  const flag = knowledgeMeta.value?.synthetic;
  if (flag === true) return 'synthetic: true（全部为虚构合成语料）';
  if (flag === false) return 'synthetic: false';
  return '未提供（运行时未返回该字段）';
});

const facts = computed(() => ({
  docs: knowledgeMeta.value?.docs ?? knowledgeDocs.value.length,
  strategy: knowledgeMeta.value?.retrievalStrategy || '未提供（运行时未返回）',
  source: '全部为虚构合成语料，非生产知识库，不读取真实业务数据。',
  corpus: corpusLabel.value,
  synthetic: syntheticLabel.value,
}));

function toHitView(hit: RetrievalEvidence): EvidenceHitView {
  return {
    id: hit.id,
    title: hit.title,
    source: hit.source || '—',
    locator: hit.locator,
    text: hit.text,
    score: typeof hit.score === 'number' ? hit.score : undefined,
    scoreText: typeof hit.score === 'number' ? hit.score.toFixed(2) : null,
    matchedTerms: Array.isArray(hit.matchedTerms) ? hit.matchedTerms : undefined,
  };
}

const evidenceRows = computed<EvidenceRow[]>(() => {
  const rows: EvidenceRow[] = [];
  for (const run of runs.value) {
    for (const node of run.timeline) {
      if (node.kind !== 'retrieval' || !node.detail?.retrieval) continue;
      const retrieval = node.detail.retrieval;
      rows.push({
        key: `${run.id}-${node.id}`,
        runId: run.id,
        runTitle: run.title,
        runStatus: run.status,
        node,
        retrieval,
        query: retrieval.query || '—',
        provider: retrieval.provider || '',
        hits: Array.isArray(retrieval.items) ? retrieval.items.map(toHitView) : [],
        corpusId: retrieval.corpusId || null,
        strategy: retrieval.strategy || null,
      });
    }
  }
  const statusRank = (status: RunStatus): number => (status === 'success' ? 0 : status === 'partial' ? 1 : 2);
  return rows
    .filter((row) => row.hits.length > 0)
    .sort((a, b) => statusRank(a.runStatus) - statusRank(b.runStatus) || b.node.at - a.node.at)
    .slice(0, 8);
});

function docLocator(doc: KnowledgeDoc): string {
  return `${doc.source || '—'} · ${doc.id}`;
}

function openRun(runId: string): void {
  navigate(`/interaction/sessions/${encodeURIComponent(runId)}`);
}

function askInPlayground(): void {
  navigate(`/playground?prompt=${encodeURIComponent(ASK_PROMPT)}`);
}

onMounted(async () => {
  await initConsole();
  const initError = consoleError.value;
  await loadKnowledge();
  loadError.value = consoleError.value ?? initError;
});
</script>

<template>
  <section class="am-console-page kb" data-page="knowledge">
    <AmCompactHead label="证据" title="Knowledge" title-id="kb-title" :note="headNote" />

    <div
      class="am-scope-strip kb-scope"
      :data-mode="isDemoMode ? 'demo' : 'local-runtime'"
      role="note"
      aria-label="语料来源与边界"
    >
      <span class="am-scope-label">{{ isDemoMode ? 'Demo Mode' : '合成语料 · 只读' }}</span>
      <template v-if="isDemoMode">
        <span class="am-scope-item">未加载真实检索 / 合成语料，不展示伪造文档或命中片段</span>
        <span class="am-scope-item">启动本地控制台服务器后显示 shared Agent Runtime 的虚构合成语料与检索证据</span>
      </template>
      <template v-else>
        <span class="am-scope-item"><strong>数据来源</strong> {{ facts.source }}</span>
        <span class="am-scope-item"><strong>文档</strong> {{ facts.docs }} 篇</span>
        <span class="am-scope-item"><strong>检索策略</strong> {{ facts.strategy }}</span>
        <span class="am-scope-item"><strong>语料标识</strong> {{ facts.corpus }}</span>
        <span class="am-scope-item"><strong>合成标记</strong> {{ facts.synthetic }}</span>
      </template>
    </div>

    <AmState
      v-if="loadError"
      state="error"
      title="合成语料读取失败"
      :message="loadError"
    />

    <template v-else>
      <AmState
        v-if="isDemoMode || knowledgeDocs.length === 0"
        state="empty"
        :title="isDemoMode ? 'Demo Mode 未加载真实检索/合成语料' : '暂无合成语料'"
        :message="isDemoMode
          ? 'Demo Mode 未加载真实检索/合成语料；启动本地控制台服务器后显示 shared Agent Runtime 的虚构合成语料与真实检索证据，不展示伪造文档。'
          : '当前 shared Agent Runtime 没有返回合成语料；启动本地控制台服务器后重试。'"
      />

      <template v-else>
        <div class="kb-layout">
          <section class="am-panel kb-docs" aria-label="合成语料文档">
            <div class="am-panel-header">
              <div>
                <h2 class="am-panel-title">资料 / 文档</h2>
                <p class="am-panel-desc">
                  {{ knowledgeDocs.length }} 篇 · 全部为虚构合成语料，非生产知识库 · 每篇标注引用定位 source · id
                </p>
              </div>
            </div>
            <ul class="kb-doc-list">
              <li v-for="doc in knowledgeDocs" :key="doc.id">
                <article class="kb-doc" :data-doc-id="doc.id">
                  <header class="kb-doc-head">
                    <div class="kb-doc-title-row">
                      <h3>{{ doc.title }}</h3>
                      <code class="am-mono kb-doc-id">{{ doc.id }}</code>
                    </div>
                    <p class="am-tiny kb-doc-locator">
                      引用定位 <code class="am-mono">{{ docLocator(doc) }}</code>
                      <template v-if="doc.corpusId">
                        · corpusId <code class="am-mono">{{ doc.corpusId }}</code>
                      </template>
                    </p>
                    <div v-if="doc.tags?.length" class="kb-tags">
                      <span v-for="tag in doc.tags || []" :key="tag" class="am-chip kb-tag">{{ tag }}</span>
                    </div>
                  </header>
                  <p class="kb-doc-text">{{ doc.text }}</p>
                  <JsonReader
                    class="kb-doc-raw"
                    :value="doc"
                    title="查看文档原始结构（只读 JSON）"
                  />
                </article>
              </li>
            </ul>
          </section>

          <aside class="am-panel kb-evidence" aria-label="检索证据实例">
            <div class="am-panel-header">
              <div>
                <h2 class="am-panel-title">命中片段 / 来源</h2>
                <p class="am-panel-desc">
                  检索证据实例 · 来自共享运行时间线 · 仅展示命中证据的检索实例，成功运行优先、按时间倒序，最多 8 条
                </p>
              </div>
              <a
                class="kb-ask-link"
                :href="'#/playground?prompt=' + encodeURIComponent(ASK_PROMPT)"
                @click.prevent="askInPlayground"
              >
                在 Playground 提问 →
              </a>
            </div>
            <div v-if="evidenceRows.length" class="kb-evidence-list">
              <article
                v-for="row in evidenceRows"
                :key="row.key"
                class="kb-evidence-item"
                :data-run-id="row.runId"
                :data-node-id="row.node.id"
              >
                <header class="kb-evidence-head">
                  <div class="kb-evidence-run">
                    <strong>{{ row.runTitle }}</strong>
                    <p class="am-tiny">
                      <span class="am-mono">{{ row.runId }}</span> ·
                      {{ formatShort(row.node.at) }} ·
                      {{ formatDuration(row.node.durationMs) }}
                    </p>
                  </div>
                  <StatusPill :status="row.runStatus" />
                </header>

                <p v-if="row.node.summary" class="kb-evidence-summary">{{ row.node.summary }}</p>

                <dl v-if="row.corpusId || row.strategy" class="kb-evidence-meta">
                  <template v-if="row.corpusId">
                    <dt>corpusId</dt>
                    <dd class="am-mono">{{ row.corpusId }}</dd>
                  </template>
                  <template v-if="row.strategy">
                    <dt>strategy</dt>
                    <dd>{{ row.strategy }}</dd>
                  </template>
                </dl>

                <EvidenceHits
                  :items="row.hits"
                  :query="row.query"
                  empty-text="本次检索未命中合成语料（无证据注入）。"
                />

                <a
                  class="kb-evidence-link"
                  :href="'#/interaction/sessions/' + encodeURIComponent(row.runId)"
                  @click.prevent="openRun(row.runId)"
                >
                  查看运行详情 →
                </a>
              </article>
            </div>
            <p v-else class="kb-evidence-empty">
              暂无检索证据实例。先到 Playground 提交知识问题（例如：工作坊通票的退款期限是多久？），检索证据会出现在这里。
            </p>
          </aside>
        </div>
      </template>
    </template>
  </section>
</template>
