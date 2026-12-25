<script setup lang="ts">
/**
 * AppPopover — a small on-demand panel anchored to a button (Saved prompts, filter menus).
 * Teleported to <body> so no panel or floating window clips it; opens below its anchor
 * (above when there is no room), aligned to the anchor's left or right edge and kept inside
 * the window. Closes on Esc (captured, so the screen underneath does not also react) or on a
 * press outside it — the anchor toggles it itself.
 */
import { onBeforeUnmount, onMounted, ref, nextTick } from 'vue';

const props = withDefaults(defineProps<{
  anchor: HTMLElement | null;
  title?: string;
  width?: number;
  align?: 'left' | 'right';
}>(), { width: 280, align: 'right' });
const emit = defineEmits<{ (e: 'close'): void }>();
defineOptions({ inheritAttrs: false }); // data-* hooks go on the panel itself (the root is a Teleport)
const box = ref<HTMLDivElement | null>(null);
const pos = ref<{ left: string; top: string }>({ left: '-9999px', top: '0px' });

async function place() {
  await nextTick();
  const r = props.anchor?.getBoundingClientRect();
  const h = box.value?.offsetHeight ?? 200;
  if (!r) { pos.value = { left: '12px', top: '12px' }; return; }
  const x = props.align === 'right' ? r.right - props.width : r.left;
  const left = Math.max(8, Math.min(window.innerWidth - props.width - 8, x));
  const below = r.bottom + 6;
  const top = below + h > window.innerHeight - 8 && r.top - 6 - h > 8 ? r.top - 6 - h : Math.max(8, Math.min(below, window.innerHeight - h - 8));
  pos.value = { left: `${left}px`, top: `${top}px` };
}

function onDown(e: PointerEvent) {
  const t = e.target as Node | null;
  if (!t || box.value?.contains(t) || props.anchor?.contains(t)) return;
  // A press inside a toast (e.g. its Undo) is not "outside".
  if ((t as HTMLElement).closest?.('[role="status"]')) return;
  emit('close');
}
function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.isComposing) return;
  e.stopPropagation(); e.preventDefault();
  emit('close');
}
let ro: ResizeObserver | null = null;
onMounted(() => {
  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', place);
  void place();
  if (box.value) { ro = new ResizeObserver(() => void place()); ro.observe(box.value); }
});
onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', onDown, true);
  window.removeEventListener('keydown', onKey, true);
  window.removeEventListener('resize', place);
  ro?.disconnect();
});
defineExpose({ place });
</script>

<template>
  <Teleport to="body">
    <div ref="box" v-bind="$attrs" class="fixed z-[80] rounded-lg border border-pebble-border-strong bg-pebble-surface shadow-modal p-2.5 space-y-2 text-xs"
         :style="{ ...pos, width: `${width}px` }" role="dialog" :aria-label="title">
      <div v-if="title || $slots.aside" class="flex items-center justify-between gap-2 text-2xs font-semibold uppercase tracking-wide text-pebble-text-dim">
        <span>{{ title }}</span>
        <slot name="aside" />
      </div>
      <slot />
    </div>
  </Teleport>
</template>
