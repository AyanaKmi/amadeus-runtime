<script setup lang="ts">
import { computed } from 'vue';
import AmState from './AmState.vue';
import type { PromptLayerView } from '../data/types';

/**
 * Read-only prompt layer reader for the fixed `composeAgentPromptBundle`
 * preview on the Runtime page. This is NOT a per-run snapshot: layers only
 * carry fixed prompt segments, while retrieval evidence is injected per Run.
 * The share bar is a character-share metric only (never tokens / billing).
 */
const props = defineProps<{ layers: PromptLayerView[] }>();

const safeLayers = computed<PromptLayerView[]>(() => (Array.isArray(props.layers) ? props.layers : []));

function charsOf(layer: PromptLayerView): number {
  const raw = Number(layer.chars);
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
}

const totalChars = computed(() =>
  safeLayers.value.reduce((sum, layer) => sum + charsOf(layer), 0),
);

function ratioOf(layer: PromptLayerView): number {
  if (!totalChars.value) return 0;
  return Math.min(1, charsOf(layer) / totalChars.value);
}

function barWidth(layer: PromptLayerView): string {
  return `${(ratioOf(layer) * 100).toFixed(1)}%`;
}

function charsText(layer: PromptLayerView): string {
  return charsOf(layer).toLocaleString('zh-CN');
}

/** Character share only — never converts to tokens or claims provider usage. */
function shareText(layer: PromptLayerView): string {
  const chars = charsOf(layer);
  if (!totalChars.value || chars <= 0) return '0%';
  const percent = (chars / totalChars.value) * 100;
  return percent >= 1 ? `${Math.round(percent)}%` : '<1%';
}

function layerNumber(layer: PromptLayerView, index: number): string {
  const raw = Number(layer.index);
  const n = Number.isFinite(raw) && raw > 0 ? Math.round(raw) : index + 1;
  return String(n).padStart(2, '0');
}

function layerTitle(layer: PromptLayerView, index: number): string {
  return layer.title?.trim() || layer.id?.trim() || `未命名层 #${index + 1}`;
}

function hasContent(layer: PromptLayerView): boolean {
  return typeof layer.content === 'string' && layer.content.trim().length > 0;
}
</script>

<template>
  <div class="rtl" data-testid="prompt-layers-view">
    <AmState
      v-if="safeLayers.length === 0"
      state="empty"
      title="暂无 Prompt 固定层"
      message="当前数据源没有返回共享 composeAgentPromptBundle 的固定 Prompt 分层预览；这不代表某次 Run 没有 Prompt，也不代表已采集 Run 快照。"
    />

    <template v-else>
      <p class="rtl-overview">
        <span class="am-pill">只读 · 固定分层</span>
        <span>{{ safeLayers.length }} 层 · 合计 {{ totalChars.toLocaleString('zh-CN') }} 字符</span>
        <span class="rtl-overview-note">占比按各层字符数计算（仅字符占比，不折算 token，不代表供应商用量）</span>
      </p>

      <div class="rtl-list">
        <details
          v-for="(layer, index) in safeLayers"
          :key="layer.id || index"
          class="rtl-layer rt-layer"
          :data-layer-id="layer.id"
          :data-chars="charsOf(layer)"
          :data-share="shareText(layer)"
          :open="index === 0"
        >
          <summary class="rtl-head rt-layer-head">
            <span class="rtl-index rt-layer-index" aria-hidden="true">#{{ layerNumber(layer, index) }}</span>
            <span class="rtl-title rt-layer-title">{{ layerTitle(layer, index) }}</span>
            <span class="rtl-tags">
              <span class="rtl-tag rtl-source">
                <span class="rtl-tag-key">来源</span>{{ layer.source || '未提供' }}
              </span>
              <span class="rtl-tag rtl-kind">
                <span class="rtl-tag-key">kind</span>{{ layer.kind || '未提供' }}
              </span>
              <span class="rtl-tag rtl-chars">{{ charsText(layer) }} 字符 · 占 {{ shareText(layer) }}</span>
            </span>
            <span class="rtl-bar" aria-hidden="true">
              <span class="rtl-bar-fill" :style="{ width: barWidth(layer) }"></span>
            </span>
          </summary>

          <div class="rtl-body rt-layer-body">
            <p class="rtl-meta rt-layer-ids">
              <span>编号 <span class="am-mono">#{{ layerNumber(layer, index) }}</span></span>
              <span>id <span class="am-mono">{{ layer.id || '未提供' }}</span></span>
              <span>source <span class="am-mono">{{ layer.source || '未提供' }}</span></span>
              <span>kind <span class="am-mono">{{ layer.kind || '未提供' }}</span></span>
              <span>{{ charsText(layer) }} 字符 · 字符占比 {{ shareText(layer) }}</span>
            </p>
            <pre v-if="hasContent(layer)" class="rtl-content rt-layer-content">{{ layer.content }}</pre>
            <p v-else class="rtl-no-content">
              <strong>无正文/仅保留字符数</strong>：该层仅保留 {{ charsText(layer) }} 字符的计量，没有可读正文。
            </p>
          </div>
        </details>
      </div>
    </template>
  </div>
</template>
