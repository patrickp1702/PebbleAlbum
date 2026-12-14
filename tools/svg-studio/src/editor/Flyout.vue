<script setup lang="ts">
/**
 * Flyout — a small toggle button (default "⋮") that opens a popover panel
 * (position: fixed, so scrolling/overflow containers never clip it).
 * Closes on outside click / Escape. `side` = where the panel opens.
 */
import { nextTick, onBeforeUnmount, ref } from 'vue';
import StudioIcon from '@studio/ui/StudioIcon.vue';

const props = withDefaults(defineProps<{ label: string; icon?: string; side?: 'bottom' | 'right'; narrow?: boolean; disabled?: boolean; corner?: boolean }>(), { icon: 'ed-dots-v', side: 'bottom', narrow: true });

const open = ref(false);
const btn = ref<HTMLButtonElement>();
const panel = ref<HTMLDivElement>();
const pos = ref({ left: 0, top: 0 });

function place(): void {
  const r = btn.value?.getBoundingClientRect();
  if (!r) return;
  const pw = panel.value?.offsetWidth ?? 200;
  if (props.side === 'right') pos.value = { left: r.right + 4, top: Math.min(r.top, window.innerHeight - (panel.value?.offsetHeight ?? 100) - 8) };
  else pos.value = { left: Math.min(r.left, window.innerWidth - pw - 8), top: r.bottom + 4 };
}
function onDoc(e: PointerEvent): void {
  const t = e.target as Node;
  if (panel.value?.contains(t) || btn.value?.contains(t)) return;
  close();
}
function onKey(e: KeyboardEvent): void { if (e.key === 'Escape') close(); }
function close(): void {
  open.value = false;
  document.removeEventListener('pointerdown', onDoc, true);
  document.removeEventListener('keydown', onKey, true);
}
function toggle(): void {
  if (open.value) { close(); return; }
  open.value = true;
  void nextTick(place);
  document.addEventListener('pointerdown', onDoc, true);
  document.addEventListener('keydown', onKey, true);
}
onBeforeUnmount(close);
defineExpose({ close });
</script>

<template>
  <button v-if="corner" ref="btn" type="button" :aria-label="label" :title="label" :aria-expanded="open" :disabled="disabled"
          class="absolute right-0 bottom-0 w-3.5 h-3.5 flex items-end justify-end p-[2px] rounded-br-md text-pebble-text-off hover:text-pebble-text" @click.stop="toggle">
    <svg width="6" height="6" viewBox="0 0 6 6" aria-hidden="true"><path d="M6 0V6H0z" fill="currentColor" /></svg>
  </button>
  <button v-else ref="btn" type="button" :aria-label="label" :title="label" :aria-expanded="open" :disabled="disabled"
          class="inline-flex items-center justify-center rounded-md h-8 transition-colors disabled:opacity-35 disabled:pointer-events-none"
          :class="[narrow ? 'w-4' : 'w-8', open ? 'bg-pebble-hover text-pebble-text' : 'text-pebble-text-off hover:bg-pebble-hover hover:text-pebble-text']"
          @click="toggle">
    <StudioIcon :name="icon" :size="narrow ? 14 : 18" :stroke="narrow ? 2.5 : 1.75" />
  </button>
  <Teleport to="body">
    <div v-if="open" ref="panel" class="fixed z-50 bg-pebble-surface border border-pebble-border rounded-lg shadow-pop p-2 text-xs text-pebble-text"
         :style="{ left: pos.left + 'px', top: pos.top + 'px' }" data-flyout>
      <slot :close="close" />
    </div>
  </Teleport>
</template>
