<script setup lang="ts">
/** Range slider: `update:modelValue` while dragging (callers `touch()`), `commit` on release. */
defineProps<{ modelValue: number; min?: number; max?: number; step?: number; disabled?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [number]; commit: [] }>();
</script>

<template>
  <input type="range" :value="modelValue" :min="min ?? 0" :max="max ?? 1" :step="step ?? 0.01" :disabled="disabled"
         class="flex-1 min-w-0 h-4" style="accent-color: rgb(var(--ui-accent))"
         @input="emit('update:modelValue', +($event.target as HTMLInputElement).value)" @change="emit('commit')" />
</template>
