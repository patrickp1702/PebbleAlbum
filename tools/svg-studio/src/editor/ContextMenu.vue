<script setup lang="ts">
/**
 * ContextMenu — right-click menu on the canvas (copy/paste, duplicate, group, arrange,
 * lock/hide, delete). Right-clicking an unselected element selects it first.
 */
import { computed, nextTick, onBeforeUnmount, ref } from 'vue';
import { useDocStore, isGraphic } from '@studio/stores/doc';
import { hitTest } from './geometry';
import { run, type EditorCommand } from './shortcuts';
import { canGroup, canUngroup } from './ops';

const doc = useDocStore();
const open = ref(false);
const pos = ref({ left: 0, top: 0 });
const panel = ref<HTMLElement>();
const has = computed(() => { void doc.rev; return doc.selection.some((e) => isGraphic(e) || e.localName === 'g'); });
interface Item { cmd: EditorCommand; label: string; key?: string; off?: boolean; sep?: boolean }
const items = computed<Item[]>(() => {
  void doc.rev; void doc.selection;
  const h = has.value;
  return [
    { cmd: 'cut', label: 'Cut', key: '⌘X', off: !h }, { cmd: 'copy', label: 'Copy', key: '⌘C', off: !h },
    { cmd: 'paste', label: 'Paste', key: '⌘V' }, { cmd: 'pasteInPlace', label: 'Paste in place', key: '⇧⌘V' },
    { cmd: 'duplicate', label: 'Duplicate', key: '⌘D', off: !h, sep: true },
    { cmd: 'group', label: 'Group', key: '⌘G', off: !canGroup(doc) }, { cmd: 'ungroup', label: 'Ungroup', key: '⇧⌘G', off: !canUngroup(doc) },
    { cmd: 'front', label: 'Bring to front', key: '⇧⌘]', off: !h, sep: true }, { cmd: 'back', label: 'Send to back', key: '⇧⌘[', off: !h },
    { cmd: 'flipH', label: 'Flip horizontally', key: '⇧H', off: !h }, { cmd: 'flipV', label: 'Flip vertically', key: '⇧V', off: !h },
    { cmd: 'lock', label: 'Lock', key: '⌘L', off: !h, sep: true }, { cmd: 'hide', label: 'Hide', key: '⇧⌘H', off: !h },
    { cmd: 'showAll', label: 'Show / unlock all' },
    { cmd: 'zoomSel', label: 'Zoom to selection', key: '⇧2', off: !h, sep: true },
    { cmd: 'delete', label: 'Delete', key: '⌫', off: !h, sep: true },
  ];
});

function close(): void {
  open.value = false;
  document.removeEventListener('pointerdown', onDoc, true);
  document.removeEventListener('keydown', onKey, true);
}
function onDoc(e: PointerEvent): void { if (!panel.value?.contains(e.target as Node)) close(); }
function onKey(e: KeyboardEvent): void { if (e.key === 'Escape') close(); }
/** Open for a `contextmenu` event on the canvas viewport. */
function show(e: MouseEvent): void {
  e.preventDefault();
  if (doc.tool !== 'select') return;
  const hit = hitTest(e.clientX, e.clientY);
  if (hit && !doc.selection.includes(hit.el)) doc.select(hit.el);
  else if (!hit) doc.clearSelection();
  pos.value = { left: e.clientX, top: e.clientY };
  open.value = true;
  void nextTick(() => {
    const r = panel.value?.getBoundingClientRect();
    if (r) pos.value = { left: Math.min(e.clientX, window.innerWidth - r.width - 6), top: Math.min(e.clientY, window.innerHeight - r.height - 6) };
  });
  document.addEventListener('pointerdown', onDoc, true);
  document.addEventListener('keydown', onKey, true);
}
function pick(i: Item): void { if (i.off) return; close(); run(i.cmd, 'ui'); }
onBeforeUnmount(close);
defineExpose({ show });
</script>

<template>
  <Teleport to="body">
    <div v-if="open" ref="panel" class="fixed z-50 w-52 bg-pebble-surface border border-pebble-border rounded-lg shadow-pop p-1 text-xs text-pebble-text" :style="{ left: pos.left + 'px', top: pos.top + 'px' }" data-context-menu>
      <template v-for="i in items" :key="i.cmd">
        <div v-if="i.sep" class="h-px my-1 bg-pebble-border" />
        <button type="button" class="w-full flex items-center h-6 px-2 rounded text-left hover:bg-pebble-hover disabled:opacity-40" :disabled="i.off" :data-ctx="i.cmd" @click="pick(i)">
          <span class="flex-1">{{ i.label }}</span><span class="text-pebble-text-off text-2xs">{{ i.key }}</span>
        </button>
      </template>
    </div>
  </Teleport>
</template>
