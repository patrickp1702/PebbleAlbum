<script setup lang="ts">
/**
 * PanelResizeHandle — thin vertical drag handle for the left edge of the right
 * panel. Drop it as the first child of a `relative` <aside>; pass the object
 * returned by useResizablePanel(). Wider panels show more items at a glance
 * (the grids inside auto-fill), the 304px default is unchanged.
 */
import type { useResizablePanel } from '@/composables/useResizablePanel';

defineProps<{ panel: ReturnType<typeof useResizablePanel> }>();
</script>

<template>
  <div role="separator" aria-orientation="vertical" aria-label="Resize side panel" tabindex="0"
       :aria-valuenow="panel.width.value" :aria-valuemin="panel.min" :aria-valuemax="panel.max.value"
       title="Drag to resize · double-click to reset"
       class="group absolute inset-y-0 -left-px w-1.5 z-20 cursor-col-resize touch-none outline-none"
       @pointerdown="panel.onPointerDown" @pointermove="panel.onPointerMove"
       @pointerup="panel.onPointerUp" @pointercancel="panel.onPointerUp"
       @dblclick="panel.reset" @keydown="panel.onKeyDown">
    <div class="absolute inset-y-0 left-0 w-0.5 transition-colors group-hover:bg-pebble-accent/70 group-focus-visible:bg-pebble-accent/70"
         :class="panel.dragging.value ? '!bg-pebble-accent' : ''" />
  </div>
</template>
