<script setup lang="ts">
import type { ScenarioInputItem } from './scenarios';

defineProps<{ items: ScenarioInputItem[]; title?: string }>();
</script>

<template>
  <section class="cp-input-panel" aria-labelledby="cp-input-title">
    <div class="cp-panel-head">
      <h3 id="cp-input-title" class="cp-panel-title">{{ title || '输入' }}</h3>
      <span class="cp-panel-note">合成样例 · 只读</span>
    </div>
    <dl class="cp-input-list">
      <div v-for="item in items" :key="item.label" class="cp-input-row">
        <dt>{{ item.label }}</dt>
        <dd>{{ item.value }}</dd>
      </div>
    </dl>
  </section>
</template>

<style scoped>
.cp-input-panel {
  min-width: 0;
  padding: var(--am-space-3);
  border: 1px solid var(--am-color-border);
  border-radius: var(--am-radius-md);
  background: var(--am-color-surface);
  box-shadow: var(--am-shadow-panel);
}
.cp-panel-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 10px;
  margin-bottom: 7px;
  padding-bottom: 7px;
  border-bottom: 1px solid var(--am-color-border);
}
.cp-panel-title {
  margin: 0;
  font-size: var(--am-font-size-panel-title);
  font-weight: 700;
  line-height: 1.35;
}
.cp-panel-note {
  color: var(--am-color-text-muted);
  font-size: var(--am-font-size-micro);
  line-height: 1.45;
}
.cp-input-list {
  display: grid;
  gap: 0;
  margin: 0;
}
.cp-input-row {
  display: grid;
  grid-template-columns: minmax(76px, 104px) minmax(0, 1fr);
  gap: 8px 10px;
  padding: 6px 0;
  border-top: 1px solid var(--am-color-border);
}
.cp-input-row:first-child {
  border-top: 0;
  padding-top: 1px;
}
.cp-input-row dt {
  color: var(--am-color-text-secondary);
  font-size: var(--am-font-size-micro);
  line-height: 1.6;
}
.cp-input-row dd {
  margin: 0;
  min-width: 0;
  color: var(--am-color-text-primary);
  font-size: var(--am-font-size-small);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
@media (max-width: 520px) {
  .cp-input-row { grid-template-columns: minmax(0, 1fr); gap: 2px; }
}
</style>
