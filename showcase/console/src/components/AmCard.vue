<script setup lang="ts">withDefaults(defineProps<{ title?: string; as?: string }>(), { as: 'section' });</script>
<template><component :is="as" class="am-card am-panel"><header v-if="title" class="am-card-title"><h3>{{ title }}</h3></header><slot /></component></template>
