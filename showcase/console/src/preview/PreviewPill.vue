<script setup lang="ts">
import { computed } from 'vue';
import type { StatusTone } from './scenarios';

const props = withDefaults(defineProps<{ tone?: StatusTone }>(), { tone: 'neutral' });

const MARK: Record<StatusTone, string> = {
  success: '✓',
  warning: '!',
  danger: '×',
  running: '›',
  accent: '◆',
  neutral: '·',
  unknown: '?',
};

const mark = computed(() => MARK[props.tone] ?? '·');
</script>

<template>
  <span class="cp-pill" :data-tone="props.tone">
    <span class="cp-pill-mark" aria-hidden="true">{{ mark }}</span>
    <span class="cp-pill-text"><slot /></span>
  </span>
</template>

<style scoped>
.cp-pill {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  max-width: 100%;
  min-width: 0;
  padding: 2px 8px;
  border: 1px solid var(--am-color-border);
  border-radius: 5px;
  background: var(--am-color-surface-secondary);
  color: var(--am-color-text-secondary);
  font-size: var(--am-font-size-micro);
  font-weight: 600;
  line-height: 1.45;
  overflow-wrap: anywhere;
  word-break: break-word;
  white-space: normal;
}
.cp-pill-mark {
  flex: none;
  font-family: var(--am-font-mono);
  font-size: 11px;
  line-height: 1.45;
  font-weight: 700;
}
.cp-pill[data-tone='accent'] {
  border-color: var(--am-color-accent-border);
  background: var(--am-color-accent-soft);
  color: var(--am-color-accent);
}
.cp-pill[data-tone='success'] {
  border-color: color-mix(in srgb, var(--am-color-success) 30%, var(--am-color-border));
  background: var(--am-color-success-soft);
  color: var(--am-color-success);
}
.cp-pill[data-tone='warning'] {
  border-color: color-mix(in srgb, var(--am-color-warning) 34%, var(--am-color-border));
  background: var(--am-color-warning-soft);
  color: var(--am-color-warning);
}
.cp-pill[data-tone='danger'] {
  border-color: color-mix(in srgb, var(--am-color-danger) 32%, var(--am-color-border));
  background: var(--am-color-danger-soft);
  color: var(--am-color-danger);
}
.cp-pill[data-tone='running'] {
  border-color: color-mix(in srgb, var(--am-color-running) 32%, var(--am-color-border));
  background: var(--am-color-running-soft);
  color: var(--am-color-running);
}
.cp-pill[data-tone='unknown'] {
  border-style: dashed;
  border-color: var(--am-color-border-strong);
  background: var(--am-color-surface-secondary);
  color: var(--am-color-text-secondary);
}
</style>
