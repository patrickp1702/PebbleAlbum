<script setup lang="ts">
/**
 * XmlSourceView — editable XML source of the document (doc.serialize(true)).
 * Apply (⌘Enter) replaces the document as ONE undo step (doc.applyXml); parse
 * errors are shown inline and nothing is applied. Follows the document while
 * the text is not being edited.
 */
import { onBeforeUnmount, ref, watch } from 'vue';
import { useDocStore } from '@studio/stores/doc';
import StudioIcon from '@studio/ui/StudioIcon.vue';

const doc = useDocStore();
const text = ref('');
const edited = ref(false);
const error = ref('');
const width = ref(Number(localStorage.getItem('svgstudio.xmlW')) || 420);

function refresh(): void { text.value = doc.serialize(true); edited.value = false; error.value = ''; }
watch(() => [doc.rev, doc.root], () => { if (!edited.value) refresh(); }, { immediate: true });

function apply(): void {
  try {
    doc.applyXml(text.value);
    refresh();
    doc.setStatus('XML applied');
  } catch (e) {
    error.value = (e as Error).message;
  }
}

let drag: { x: number; w: number } | null = null;
function onResizeDown(e: PointerEvent): void {
  drag = { x: e.clientX, w: width.value };
  (e.target as HTMLElement).setPointerCapture(e.pointerId);
}
function onResizeMove(e: PointerEvent): void {
  if (!drag) return;
  width.value = Math.min(1000, Math.max(240, drag.w - (e.clientX - drag.x)));
}
function onResizeUp(): void { drag = null; localStorage.setItem('svgstudio.xmlW', String(width.value)); }
onBeforeUnmount(() => { drag = null; });
</script>

<template>
  <div class="relative shrink-0 flex flex-col bg-pebble-surface border-l border-pebble-border min-h-0" :style="{ width: width + 'px' }">
    <div class="absolute -left-1 top-0 bottom-0 w-2 cursor-col-resize z-10" @pointerdown="onResizeDown" @pointermove="onResizeMove" @pointerup="onResizeUp" />
    <div class="flex items-center gap-1 h-8 px-2 border-b border-pebble-border shrink-0">
      <StudioIcon name="ed-code" :size="15" class="text-pebble-text-dim" />
      <span class="text-xs font-medium flex-1">XML source</span>
      <span v-if="edited" class="text-2xs text-pebble-warning">edited</span>
      <button type="button" class="h-6 px-2 rounded text-2xs bg-pebble-accent text-pebble-on-accent disabled:opacity-40" :disabled="!edited" title="Apply (⌘Enter)" @click="apply">Apply</button>
      <button type="button" class="h-6 px-2 rounded text-2xs text-pebble-text-dim hover:bg-pebble-hover disabled:opacity-40" :disabled="!edited" title="Discard edits" @click="refresh">Revert</button>
      <button type="button" class="w-6 h-6 rounded inline-flex items-center justify-center text-pebble-text-dim hover:bg-pebble-hover" title="Close" aria-label="Close XML source" @click="doc.xmlOpen = false">
        <StudioIcon name="x" :size="14" />
      </button>
    </div>
    <div v-if="error" class="px-2 py-1.5 text-2xs bg-pebble-danger-fill text-pebble-danger border-b border-pebble-border break-words" data-xml-error>{{ error }}</div>
    <textarea v-model="text" spellcheck="false" data-xml-source
              class="flex-1 min-h-0 w-full resize-none bg-pebble-bg text-pebble-text font-mono text-[11.5px] leading-[1.45] p-2 outline-none studio-scroll whitespace-pre"
              @input="edited = true; error = ''"
              @keydown.meta.enter.prevent="apply" @keydown.ctrl.enter.prevent="apply" />
  </div>
</template>
