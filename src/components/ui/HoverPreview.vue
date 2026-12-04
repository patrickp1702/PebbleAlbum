<script setup lang="ts">
/**
 * HoverPreview — the floating preview card shown by useHoverPreview: a small
 * rendered thumbnail + the item name, teleported to <body> with fixed
 * coordinates (never clipped by the scrolling panel) and pointer-events off.
 *
 * Placement keeps it OUTSIDE the side panel and never over the hovered tile:
 *   1. just left of `boundary` (the panel), vertically centred on the tile;
 *   2. else just left of the tile; 3. else just right of it;
 *   4. else above (or below) the tile.
 * Always clamped to the window.
 */
import { ref, watch, nextTick } from 'vue';
import type { HoverPreviewState } from '@/components/ui/useHoverPreview';

const props = withDefaults(defineProps<{
  state: HoverPreviewState;
  /** Element to stay outside of (usually the panel root). */
  boundary?: HTMLElement | null;
  /** width / height of the preview image (placeholder size before it loads). */
  aspect?: number;
}>(), { boundary: null, aspect: 1.5 });

const IMG_W = 220;
const card = ref<HTMLElement | null>(null);
const pos = ref({ left: -9999, top: -9999 });

async function place() {
  await nextTick();
  const a = props.state.anchor?.getBoundingClientRect();
  const c = card.value?.getBoundingClientRect();
  if (!a || !c) return;
  const gap = 8; const m = 8;
  const vw = window.innerWidth; const vh = window.innerHeight;
  const b = props.boundary?.getBoundingClientRect();
  const clampY = (y: number) => Math.min(Math.max(m, y), vh - c.height - m);
  let left: number; let top = clampY(a.top + a.height / 2 - c.height / 2);
  if (b && b.left - gap - c.width >= m) left = b.left - gap - c.width;
  else if (a.left - gap - c.width >= m) left = a.left - gap - c.width;
  else if (a.right + gap + c.width <= vw - m) left = a.right + gap;
  else {
    left = Math.min(Math.max(m, a.left + a.width / 2 - c.width / 2), vw - c.width - m);
    top = a.top - gap - c.height >= m ? a.top - gap - c.height : Math.min(a.bottom + gap, vh - c.height - m);
  }
  pos.value = { left, top };
}

watch(() => [props.state.anchor, props.state.src, props.state.failed], () => { void place(); });
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="state.anchor" ref="card" role="tooltip"
           class="fixed z-[300] pointer-events-none p-2 rounded-lg bg-pebble-surface border border-pebble-border-strong/60 shadow-pop"
           :style="{ left: `${pos.left}px`, top: `${pos.top}px`, width: `${IMG_W + 16}px` }">
        <template v-if="!state.failed">
          <img v-if="state.src" :src="state.src" alt="" class="block w-full h-auto rounded border border-pebble-border" @load="place" />
          <div v-else class="w-full rounded bg-pebble-surface-2 animate-pulse" :style="{ aspectRatio: String(aspect) }" />
        </template>
        <div class="text-xs text-pebble-text truncate" :class="state.failed ? '' : 'mt-1.5'">{{ state.label }}</div>
      </div>
    </Transition>
  </Teleport>
</template>
