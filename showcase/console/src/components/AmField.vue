<script setup lang="ts">
import { useId } from 'vue';
defineProps<{ label: string; hint?: string }>();
const id = useId();
</script>
<template><div class="am-field"><label :for="id">{{ label }}</label><slot :id="id" /><small v-if="hint">{{ hint }}</small></div></template>
