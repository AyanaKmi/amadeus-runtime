<script setup lang="ts">
// Primary-rail icon set: one 24×24 stroke system instead of platform glyphs.
// Static markup only; names come from the navigation model, never from user input.
import { computed } from 'vue';

const props = defineProps<{ name: string }>();

const ICONS: Record<string, string> = {
  'workbench.runtime': '<circle cx="12" cy="12" r="9"/><path d="m10 8 6 4-6 4z"/>',
  'workbench.architecture': '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5"/>',
  'workbench.modules': '<rect x="3.5" y="3.5" width="7" height="7" rx="1.3"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.3"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.3"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.3"/>',
  'workbench.engineering': '<path d="M4 19V5M4 19h17M8 16v-5M13 16V7M18 16v-9"/>',
  'workbench.control': '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2.5" fill="var(--am-color-rail)"/><circle cx="16" cy="17" r="2.5" fill="var(--am-color-rail)"/>',
  interaction: '<path d="M21 11.4a7.4 7.4 0 0 1-7.4 7.4H8.5L4 22v-5a8 8 0 0 1-2-5.4 7.5 7.5 0 0 1 7.5-7.5h4.1A7.4 7.4 0 0 1 21 11.4Z"/><path d="M7.5 11.5h9"/>',
  cognition: '<path d="M12 5.7A4.3 4.3 0 0 0 4.4 8a4.3 4.3 0 0 0 .7 7 4.2 4.2 0 0 0 6.9 3.6M12 5.7A4.3 4.3 0 0 1 19.6 8a4.3 4.3 0 0 1-.7 7 4.2 4.2 0 0 1-6.9 3.6V5.7ZM8 10l-2 2m8-1 2-2M9 15l2 1"/>',
  reflection: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.5 9A7 7 0 0 1 18 6l2 6M4 12l2 6A7 7 0 0 0 18.5 15"/>',
  agency: '<path d="m13 2-9 12h7l-1 8 10-13h-7l0-7Z"/>',
  governance: '<path d="m12 2 8 4v6c0 5.2-3.1 8.3-8 10-4.9-1.7-8-4.8-8-10V6l8-4Z"/><path d="m8.4 12 2.4 2.5 4.9-5"/>',
  personalization: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c0-4.1 2.6-6.5 7-6.5s7 2.4 7 6.5"/>'
};

const inner = computed(() => ICONS[props.name] ?? '<circle cx="12" cy="12" r="3"/>');
</script>

<template>
  <svg
    class="am-primary-icon"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
    v-html="inner"
  />
</template>
