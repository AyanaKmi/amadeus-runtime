<script setup lang="ts">
withDefaults(defineProps<{ variant?: 'primary' | 'quiet' | 'danger'; type?: 'button' | 'submit' | 'reset'; loading?: boolean; disabled?: boolean }>(), { variant: 'quiet', type: 'button' });
</script>
<template><button class="am-button" :class="`am-button-${variant}`" :type="type" :disabled="disabled || loading" :aria-busy="loading || undefined"><span v-if="loading" class="am-button-spinner" aria-hidden="true"></span><slot /></button></template>
