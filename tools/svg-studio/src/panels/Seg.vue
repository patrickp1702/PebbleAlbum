<script setup lang="ts">
/** Segmented toggle. Options: value + label text and/or icon (StudioIcon name) + title. */
import StudioIcon from '@studio/ui/StudioIcon.vue';

export interface SegOption { value: string; label?: string; icon?: string; title?: string }
defineProps<{ modelValue: string | null; options: SegOption[]; disabled?: boolean }>();
defineEmits<{ 'update:modelValue': [string] }>();
</script>

<template>
  <div class="flex rounded border border-pebble-border overflow-hidden" :class="disabled ? 'opacity-40 pointer-events-none' : ''">
    <button v-for="o in options" :key="o.value" type="button" :title="o.title ?? o.label ?? o.value"
            class="h-6 min-w-6 flex-1 px-1.5 text-2xs inline-flex items-center justify-center border-r border-pebble-border last:border-r-0"
            :class="modelValue === o.value ? 'bg-pebble-accent text-pebble-on-accent' : 'text-pebble-text-dim hover:bg-pebble-hover hover:text-pebble-text'"
            @click="$emit('update:modelValue', o.value)">
      <StudioIcon v-if="o.icon" :name="o.icon" :size="14" />
      <slot name="item" :option="o">{{ o.label }}</slot>
    </button>
  </div>
</template>
