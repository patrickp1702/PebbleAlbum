<script setup lang="ts">
/**
 * IconBtn — the tool's square icon button with a hover tooltip (title + optional shortcut).
 * `active` = toggled/selected state (accent fill). Emits click.
 */
import StudioIcon from './StudioIcon.vue';

withDefaults(defineProps<{ icon: string; label: string; shortcut?: string; active?: boolean; disabled?: boolean; size?: number }>(), { size: 18 });
defineEmits<{ click: [MouseEvent] }>();
</script>

<template>
  <button type="button" :disabled="disabled" :aria-label="label" :aria-pressed="active"
          :title="shortcut ? `${label} (${shortcut})` : label"
          class="inline-flex items-center justify-center rounded-md w-8 h-8 transition-colors disabled:opacity-35 disabled:pointer-events-none"
          :class="active ? 'bg-pebble-accent text-pebble-on-accent' : 'text-pebble-text-dim hover:bg-pebble-hover hover:text-pebble-text'"
          @click="$emit('click', $event)">
    <StudioIcon :name="icon" :size="size" />
  </button>
</template>
