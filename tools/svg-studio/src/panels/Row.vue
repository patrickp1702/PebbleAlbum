<script setup lang="ts">
defineProps<{ label?: string; wide?: boolean }>();
</script>

<template>
  <div class="flex items-center gap-2 min-h-6">
    <span v-if="label" class="shrink-0 text-2xs text-pebble-text-dim" :class="wide ? 'w-20' : 'w-14'">{{ label }}</span>
    <div class="flex-1 min-w-0 flex items-center gap-1"><slot /></div>
  </div>
</template>
