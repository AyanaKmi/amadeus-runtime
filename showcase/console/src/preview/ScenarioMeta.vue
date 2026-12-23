<script setup lang="ts">
import PreviewPill from './PreviewPill.vue';
import type { ScenarioBase } from './scenarios';

defineProps<{ scenario: ScenarioBase }>();
</script>

<template>
  <div class="cp-meta">
    <section class="cp-meta-panel" aria-labelledby="cp-rules-title">
      <div class="cp-meta-head">
        <h3 id="cp-rules-title" class="cp-meta-title">适用规则</h3>
        <span class="cp-meta-tag">先看规则怎么拦住</span>
      </div>
      <ol class="cp-rule-list">
        <li v-for="rule in scenario.rules" :key="rule.id" class="cp-rule">
          <div class="cp-rule-top">
            <span class="cp-rule-id">{{ rule.id }}</span>
            <strong class="cp-rule-name">{{ rule.title }}</strong>
          </div>
          <p class="cp-rule-detail">{{ rule.detail }}</p>
          <div class="cp-rule-effect">
            <span class="cp-rule-effect-label">规则结果</span>
            <PreviewPill :tone="rule.tone">{{ rule.effect }}</PreviewPill>
          </div>
        </li>
      </ol>
    </section>

    <section class="cp-meta-panel" aria-labelledby="cp-facts-title">
      <div class="cp-meta-head">
        <h3 id="cp-facts-title" class="cp-meta-title">结果台账</h3>
        <span class="cp-meta-tag">合成事实</span>
      </div>
      <dl class="cp-fact-list">
        <div v-for="fact in scenario.facts" :key="fact.label" class="cp-fact-row">
          <dt>{{ fact.label }}</dt>
          <dd>
            <PreviewPill v-if="fact.tone" :tone="fact.tone">{{ fact.value }}</PreviewPill>
            <span v-else>{{ fact.value }}</span>
          </dd>
        </div>
      </dl>
    </section>

    <section class="cp-meta-panel cp-stop-panel" aria-labelledby="cp-stop-title">
      <div class="cp-stop-head">
        <span class="cp-stop-mark" aria-hidden="true">■</span>
        <div>
          <p class="cp-stop-eyebrow">为什么停止 · {{ scenario.stop.stage }}</p>
          <h3 id="cp-stop-title" class="cp-stop-title">{{ scenario.stop.title }}</h3>
        </div>
      </div>
      <p class="cp-stop-reason">{{ scenario.stop.reason }}</p>
      <p class="cp-stop-boundary"><strong>边界：</strong>{{ scenario.stop.boundary }}</p>
    </section>
  </div>
</template>

<style scoped>
.cp-meta {
  display: grid;
  gap: var(--am-space-3);
  min-width: 0;
}
.cp-meta-panel {
  min-width: 0;
  padding: var(--am-space-3);
  border: 1px solid var(--am-color-border);
  border-radius: var(--am-radius-md);
  background: var(--am-color-surface);
  box-shadow: var(--am-shadow-panel);
}
.cp-meta-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 10px;
  margin-bottom: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--am-color-border);
}
.cp-meta-title {
  margin: 0;
  font-size: var(--am-font-size-panel-title);
  font-weight: 700;
  line-height: 1.35;
}
.cp-meta-tag {
  color: var(--am-color-text-muted);
  font-size: var(--am-font-size-micro);
  line-height: 1.45;
}
.cp-rule-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 9px;
}
.cp-rule {
  display: grid;
  gap: 4px;
  min-width: 0;
  padding: 8px 9px;
  border: 1px solid var(--am-color-border);
  border-radius: var(--am-radius-sm);
  background: var(--am-color-surface-subtle);
}
.cp-rule-top {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 7px;
  min-width: 0;
}
.cp-rule-id {
  flex: none;
  padding: 0 5px;
  border: 1px solid var(--am-color-border);
  border-radius: 4px;
  background: var(--am-color-surface);
  color: var(--am-color-text-muted);
  font: 700 11px/1.6 var(--am-font-mono);
}
.cp-rule-name {
  min-width: 0;
  font-size: var(--am-font-size-small);
  font-weight: 600;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.cp-rule-detail {
  margin: 0;
  color: var(--am-color-text-secondary);
  font-size: var(--am-font-size-micro);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.cp-rule-effect {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 7px;
  min-width: 0;
}
.cp-rule-effect-label {
  color: var(--am-color-text-muted);
  font-size: 12px;
  line-height: 1.45;
}
.cp-fact-list {
  display: grid;
  gap: 0;
  margin: 0;
}
.cp-fact-row {
  display: grid;
  grid-template-columns: minmax(88px, 116px) minmax(0, 1fr);
  gap: 8px 10px;
  align-items: start;
  padding: 7px 0;
  border-top: 1px solid var(--am-color-border);
}
.cp-fact-row:first-child {
  border-top: 0;
  padding-top: 1px;
}
.cp-fact-row dt {
  color: var(--am-color-text-secondary);
  font-size: var(--am-font-size-micro);
  line-height: 1.55;
}
.cp-fact-row dd {
  margin: 0;
  min-width: 0;
  color: var(--am-color-text-primary);
  font-size: var(--am-font-size-small);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.cp-stop-panel {
  border-color: color-mix(in srgb, var(--am-color-warning) 36%, var(--am-color-border));
  border-inline-start: 3px solid var(--am-color-warning);
  background: color-mix(in srgb, var(--am-color-warning-soft) 58%, var(--am-color-surface));
}
.cp-stop-head {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}
.cp-stop-mark {
  flex: none;
  margin-top: 2px;
  color: var(--am-color-warning);
  font-size: 11px;
  line-height: 1.5;
}
.cp-stop-eyebrow {
  margin: 0 0 3px;
  color: var(--am-color-warning);
  font-size: var(--am-font-size-micro);
  font-weight: 700;
  letter-spacing: 0.03em;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.cp-stop-title {
  margin: 0;
  font-size: var(--am-font-size-title);
  font-weight: 700;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.cp-stop-reason,
.cp-stop-boundary {
  margin: 8px 0 0;
  font-size: var(--am-font-size-micro);
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.cp-stop-reason { color: var(--am-color-text-primary); }
.cp-stop-boundary { color: var(--am-color-text-secondary); }
.cp-stop-boundary strong { color: var(--am-color-text-primary); font-weight: 700; }

@media (max-width: 480px) {
  .cp-fact-row { grid-template-columns: minmax(0, 1fr); gap: 2px; }
}
</style>
