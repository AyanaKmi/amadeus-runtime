<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
withDefaults(defineProps<{ title: string; placement?: 'center' | 'side'; size?: 'normal' | 'wide' }>(), { placement: 'center', size: 'normal' });
const emit = defineEmits<{ close: [] }>();
const dialog = ref<HTMLDialogElement>();
const previous = document.activeElement as HTMLElement | null;
// A backdrop click may only close when the press started on the backdrop too.
// Selecting text inside a side panel and releasing outside must not discard the form.
let pressOnBackdrop = false;
function onPointerDown(event: PointerEvent) { pressOnBackdrop = event.target === dialog.value; }
function onClick(event: MouseEvent) {
  const backdropClick = pressOnBackdrop && event.target === dialog.value;
  pressOnBackdrop = false;
  if (backdropClick) emit('close');
}
onMounted(() => dialog.value?.showModal());
onUnmounted(() => { dialog.value?.close(); if (previous?.isConnected) previous.focus(); });
</script>
<template>
  <dialog ref="dialog" class="am-dialog" :data-placement="placement" :data-size="size" aria-modal="true" :aria-label="title"
    @cancel.prevent="emit('close')" @keydown.esc.prevent.stop="emit('close')" @pointerdown="onPointerDown" @click="onClick">
    <header>
      <slot name="header"><h2>{{ title }}</h2></slot>
      <button class="am-button" type="button" aria-label="关闭面板" @click="emit('close')">关闭</button>
    </header>
    <slot />
  </dialog>
</template>
