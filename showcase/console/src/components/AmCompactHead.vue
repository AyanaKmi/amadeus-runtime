<script setup lang="ts">
// Compact page head: domain label — title (last refresh) — one small note.
// It replaces the large eyebrow/title/description stack where the page has
// nothing extra to say; pages keep their own actions in the default slot.
defineProps<{
  label?: string;
  title: string;
  titleId?: string;
  updatedAt?: string;
  note?: string;
}>();
</script>

<template>
  <header class="am-compact-head am-page-head">
    <div class="am-compact-main">
      <div class="am-compact-line">
        <span v-if="label" class="am-compact-label">{{ label }}</span>
        <span v-if="label" class="am-compact-divider" aria-hidden="true">/</span>
        <h1 :id="titleId" class="am-compact-title">
          {{ title }}<span v-if="updatedAt" class="am-compact-time">（上次刷新 {{ updatedAt }}）</span>
        </h1>
      </div>
      <p v-if="$slots.note || note" class="am-compact-note"><slot name="note">{{ note }}</slot></p>
    </div>
    <div v-if="$slots.actions" class="am-compact-actions"><slot name="actions" /></div>
  </header>
</template>

<style scoped>
.am-compact-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 16px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--am-color-border);
}
.am-compact-main { min-width: 0; }
.am-compact-line { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px; min-width: 0; }
.am-compact-label { color: var(--am-color-text-muted); font-size: 12px; font-weight: 600; letter-spacing: .04em; white-space: nowrap; }
.am-compact-divider { color: var(--am-color-text-muted); font-size: 12px; opacity: .6; }
.am-compact-head .am-compact-title { margin: 0; font-size: 24px; line-height: 1.25; letter-spacing: -.4px; font-weight: 650; }
.am-compact-time { margin-left: 10px; color: var(--am-color-text-muted); font-size: 12px; font-weight: 400; letter-spacing: 0; white-space: nowrap; }
.am-compact-note { margin: 3px 0 0; color: var(--am-color-text-secondary); font-size: 12px; line-height: 1.5; max-width: 92ch; }
.am-compact-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
</style>
