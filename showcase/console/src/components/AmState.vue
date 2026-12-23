<script setup lang="ts">
const props = withDefaults(defineProps<{
  state: 'loading' | 'empty' | 'error' | 'unauthorized' | 'unknown' | 'partial' | 'locked' | 'unselected';
  message: string;
  rich?: boolean;
  title?: string;
  icon?: string;
  actionLabel?: string;
  actionHref?: string;
}>(), { rich: false });
const labels = { loading: '读取中', empty: '暂无数据', error: '读取失败', unauthorized: '未授权', unknown: '未知', partial: '部分可用', locked: '策略锁定', unselected: '尚未选择会话' } as const;
const icons: Record<string, string> = { loading: '⋯', empty: '✓', error: '!', unauthorized: '锁', unknown: '?', partial: '!', locked: '锁', unselected: '○' };
</script>
<template>
  <div v-if="props.rich" class="am-empty-rich" :data-state="props.state" :role="props.state === 'error' || props.state === 'unauthorized' ? 'alert' : 'status'">
    <div class="am-empty-icon" aria-hidden="true">{{ props.icon || icons[props.state] }}</div>
    <div>
      <strong>{{ props.title || labels[props.state] }}</strong>
      <p>{{ props.message }}</p>
      <a v-if="props.actionLabel && props.actionHref" :href="props.actionHref">{{ props.actionLabel }} →</a>
    </div>
  </div>
  <div v-else class="am-state" :data-state="props.state" :role="props.state === 'error' || props.state === 'unauthorized' ? 'alert' : 'status'"><strong>{{ props.title || labels[props.state] }}</strong><p>{{ props.message }}</p></div>
</template>
