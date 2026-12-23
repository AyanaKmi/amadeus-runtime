<script setup lang="ts">
import { computed } from 'vue';
import type { RunStatus, TimelineNodeStatus } from '../data/types';
import { NODE_STATUS_META, RUN_STATUS_META, statusMeta } from '../shared/format';

type StatusPillTone = 'neutral' | 'running' | 'warning' | 'danger' | 'success' | 'unknown';

const props = defineProps<{
  status: string;
  label?: string;
  tone?: StatusPillTone;
  title?: string;
}>();

const base = computed<{ label: string; tone: StatusPillTone }>(() => {
  if (Object.prototype.hasOwnProperty.call(RUN_STATUS_META, props.status)) {
    return RUN_STATUS_META[props.status as RunStatus];
  }
  if (Object.prototype.hasOwnProperty.call(NODE_STATUS_META, props.status)) {
    return NODE_STATUS_META[props.status as TimelineNodeStatus];
  }
  const fallback = statusMeta(props.status);
  return { label: fallback.label, tone: fallback.tone };
});

const displayLabel = computed(() => (props.label !== undefined ? props.label : base.value.label));
const displayTone = computed<StatusPillTone>(() => props.tone ?? base.value.tone);
</script>

<template>
  <span
    class="am-pill am-status-pill"
    :data-tone="displayTone"
    :data-status="status"
    :title="title"
  >{{ displayLabel }}</span>
</template>
