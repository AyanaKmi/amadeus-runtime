<script setup lang="ts">
import { computed } from 'vue';

interface EvidenceHitItem {
  id: string;
  title?: string;
  source?: string;
  /** Preferred citation label (e.g. "handbook/refunds · doc-refund"); falls back to source. */
  locator?: string;
  text: string;
  score?: number;
  scoreText?: string | null;
  matchedTerms?: string[];
}

const props = defineProps<{
  items: EvidenceHitItem[];
  query?: string;
  provider?: string;
  emptyText?: string;
  compact?: boolean;
}>();

const emptyMessage = computed(() => props.emptyText || '本次检索未命中合成语料。');

function scoreText(item: EvidenceHitItem): string {
  if (typeof item.score === 'number' && Number.isFinite(item.score)) return item.score.toFixed(2);
  return item.scoreText ?? '';
}
</script>

<template>
  <div class="am-evidence-hits" :class="{ 'am-evidence-hits--compact': compact }">
    <p v-if="query || provider" class="am-evidence-meta">
      <span class="am-evidence-meta-label">检索证据</span>
      <span v-if="query">查询：{{ query }}</span>
      <span v-if="provider" class="am-evidence-provider">{{ provider }}</span>
    </p>
    <ul v-if="items.length" class="am-evidence-list">
      <li
        v-for="item in items"
        :key="item.id"
        class="am-evidence-hit"
        :data-evidence-id="item.id"
      >
        <header class="am-evidence-hit-head">
          <code class="am-evidence-hit-id">[{{ item.id }}]</code>
          <span class="am-evidence-hit-title">{{ item.title || item.id }}</span>
          <span class="am-evidence-hit-source">来源 {{ item.locator || item.source || '—' }}</span>
          <span v-if="scoreText(item)" class="am-evidence-hit-score">score {{ scoreText(item) }}</span>
        </header>
        <p v-if="item.matchedTerms && item.matchedTerms.length" class="am-evidence-hit-terms">
          <span class="am-evidence-hit-terms-label">命中词</span>
          <span v-for="term in item.matchedTerms" :key="term" class="am-chip am-evidence-hit-term">{{ term }}</span>
        </p>
        <p class="am-evidence-hit-text">{{ item.text }}</p>
      </li>
    </ul>
    <p v-else class="am-evidence-empty">{{ emptyMessage }}</p>
  </div>
</template>
