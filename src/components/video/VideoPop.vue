<script setup lang="ts">
/**
 * VideoPop.vue — a small on-demand popover for the Video tab's options (add-on). Teleported to
 * <body> (the tray clips its content) and opened ABOVE its anchor button, over the canvas.
 * Closes on Esc or a press outside it (the anchor toggles it itself).
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

const props = withDefaults(defineProps<{ anchor: HTMLElement | null; title?: string; width?: number }>(), { width: 240 });
const emit = defineEmits<{ (e: 'close'): void }>();
const box = ref<HTMLDivElement | null>(null);

const pos = computed(() => {
  const r = props.anchor?.getBoundingClientRect();
  if (!r) return { left: '12px', bottom: '12px' };
  const left = Math.max(8, Math.min(window.innerWidth - props.width - 8, r.left + r.width / 2 - props.width / 2));
  return { left: `${left}px`, bottom: `${Math.max(8, window.innerHeight - r.top + 6)}px` };
});

function onDown(e: PointerEvent) {
  const t = e.target as Node | null;
  if (!t || box.value?.contains(t) || props.anchor?.contains(t)) return;
  emit('close');
}
function onKey(e: KeyboardEvent) { if (e.key === 'Escape') { e.stopPropagation(); emit('close'); } }
onMounted(() => { window.addEventListener('pointerdown', onDown, true); window.addEventListener('keydown', onKey, true); });
onBeforeUnmount(() => { window.removeEventListener('pointerdown', onDown, true); window.removeEventListener('keydown', onKey, true); });
</script>

<template>
  <Teleport to="body">
    <div ref="box" class="fixed z-[70] rounded-lg border border-pebble-border-strong bg-pebble-surface shadow-modal p-2.5 space-y-2 text-xs"
         :style="{ ...pos, width: `${width}px` }" role="dialog" :aria-label="title" data-video-pop>
      <div v-if="title" class="flex items-center justify-between text-2xs font-semibold uppercase tracking-wide text-pebble-text-dim">
        <span>{{ title }}</span>
        <slot name="aside" />
      </div>
      <slot />
    </div>
  </Teleport>
</template>
