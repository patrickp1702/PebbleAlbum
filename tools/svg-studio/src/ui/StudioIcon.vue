<script setup lang="ts">
/**
 * StudioIcon — Pebble's icon set (src/components/ui/icons.ts) plus the tool's own
 * glyphs (editor/icons.ts, panels/icons.ts, ai/icons.ts), same stroke convention.
 */
import { computed } from 'vue';
import { ICONS } from '@/components/ui/icons';
import { EDITOR_ICONS } from '@studio/editor/icons';
import { PANELS_ICONS } from '@studio/panels/icons';
import { AI_ICONS } from '@studio/ai/icons';

const ALL: Record<string, string> = { ...ICONS, ...EDITOR_ICONS, ...PANELS_ICONS, ...AI_ICONS };

const props = withDefaults(defineProps<{ name: string; size?: number; stroke?: number }>(), { size: 18, stroke: 1.75 });
const d = computed(() => ALL[props.name] ?? ICONS.help);
</script>

<template>
  <svg :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor"
       :stroke-width="stroke" stroke-linecap="round" stroke-linejoin="round"
       class="shrink-0 inline-block" aria-hidden="true" focusable="false">
    <path :d="d" />
  </svg>
</template>
