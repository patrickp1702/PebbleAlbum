<script setup lang="ts">
/**
 * ImageStrip.vue — Bottom "Images" panel: a horizontal, scrollable strip of
 * EVERY source image.
 *  • Click an image → jump to the page it's mapped to (and select it there).
 *  • Drag an image → drop it on a page (left strip) or the canvas to place/move
 *    it. Images already on a page can be dragged to another page to move them.
 *  • Filter: All / Unused, and a search box.
 *  • DROP a page photo here (a canvas photo dragged off the page, or a "Not
 *    placed" tile) → it is taken off its page and shows as "Unused" again
 *    (undoable; the source file is never touched). The root carries
 *    `data-tray-drop` so the canvas's own (non-HTML5) drag can hit-test it.
 */
import { ref, reactive, computed, watch } from 'vue';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useAppStore } from '@/stores/appStore';
import { setMovePayload, movePayloadFromDrop, isPageImageDrag } from '@/engine/dragMove';
import { usePageImageActions } from '@/composables/usePageImageActions';
import type { ImageRecord } from '@shared/pebble.types';
import { isResultPath } from '@/engine/aiVersions';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppSegmented from '@/components/ui/AppSegmented.vue';

const project = useProjectStore();
const editor = useEditorStore();
const app = useAppStore();
const query = ref('');
const filter = ref<'all' | 'unused'>('all');
const actions = usePageImageActions();
const FILTERS = [{ value: 'all', label: 'All' }, { value: 'unused', label: 'Unused' }] as const;

const list = computed<ImageRecord[]>(() => {
  const q = query.value.toLowerCase();
  return project.images.filter((r) =>
    !r.skipped && !isResultPath(r.relativePath) // AI versions live under their photo (badge), never as photos
    // Editor work files (face patches, AI-edit layers) are not photos — only listed while a page still uses one.
    && (!r.relativePath.startsWith('.pebble_work/') || r.usedOnPages.length > 0)
    && (filter.value === 'all' || r.usedOnPages.length === 0)
    && (!q || r.filename.toLowerCase().includes(q)));
});

const thumbs = reactive<Record<string, string>>({});
watch(list, (l) => l.forEach((r) => {
  if (r.thumbnailPath && !thumbs[r.thumbnailPath]) {
    window.pebble.readImageBase64(r.thumbnailPath).then((d) => { thumbs[r.thumbnailPath] = d; }).catch(() => {});
  }
}), { immediate: true });

/** Page index where this image first appears (or -1). */
function pageIndexOf(rec: ImageRecord): number {
  if (!rec.usedOnPages.length) return -1;
  return project.pages.findIndex((p) => p.id === rec.usedOnPages[0]);
}

/** Click → open the page the image is on and select it. */
function openImage(rec: ImageRecord) {
  const idx = pageIndexOf(rec);
  if (idx < 0) { app.toast('This image is not placed on any page yet — drag it onto a page.', 'info', 2500); return; }
  editor.setPage(idx);
  const page = project.pages[idx];
  const pi = page.images.find((i) => i.filename === rec.relativePath && i.visible);
  if (pi) setTimeout(() => editor.requestSelect(pi.id), 60);
}

// --- Drop a page photo here → Unused -----------------------------------------
const trayHover = ref(false);
const root = ref<HTMLElement | null>(null);
function onTrayDragOver(e: DragEvent) {
  if (!isPageImageDrag(e)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  trayHover.value = true;
}
function onTrayDragLeave(e: DragEvent) {
  const to = e.relatedTarget as Node | null;
  if (!to || !root.value?.contains(to)) trayHover.value = false;
}
function onTrayDrop(e: DragEvent) {
  trayHover.value = false;
  const move = movePayloadFromDrop(e);
  if (!move?.fromImageId) return;
  e.preventDefault();
  const pageId = move.fromPageId ?? project.findImage(move.fromImageId)?.page.id;
  if (!pageId) return;
  actions.sendToUnused(pageId, move.fromImageId);
}

function onDragStart(e: DragEvent, rec: ImageRecord) {
  // No source page id → dropping just assigns it to the target page.
  setMovePayload(e, { filename: rec.relativePath });
}
</script>

<template>
  <div ref="root" class="relative h-full flex flex-col" data-tray-drop
       @dragover="onTrayDragOver" @dragleave="onTrayDragLeave" @drop="onTrayDrop">
    <!-- Drop zone highlight: a page photo dragged over the tray goes back to Unused. -->
    <div v-if="trayHover || editor.crossDrag?.overTray"
         class="absolute inset-1 z-10 rounded-lg border-2 border-dashed border-pebble-accent bg-pebble-surface/85 flex items-center justify-center gap-2 text-sm font-medium text-pebble-text pointer-events-none">
      <AppIcon name="arrow-down" :size="16" />Drop to take it off the page — it goes back to Unused
    </div>
    <div class="flex items-center gap-3 px-3 h-10 border-b border-pebble-border shrink-0">
      <AppSegmented v-model="filter" :options="FILTERS" class="w-36 shrink-0" />
      <label class="relative flex-1 max-w-xs min-w-0">
        <AppIcon name="search" :size="14" class="absolute left-2 top-1/2 -translate-y-1/2 text-pebble-text-dim pointer-events-none" />
        <input v-model="query" class="pa-input w-full h-7 !py-0 !pl-7 text-xs" placeholder="Search images" aria-label="Search images" />
      </label>
      <span class="pa-hint truncate hidden xl:inline">Click to open its page · drag onto a page to place or move</span>
      <span class="ml-auto text-2xs text-pebble-text-dim tabular-nums shrink-0">{{ list.length }} image{{ list.length === 1 ? '' : 's' }}</span>
    </div>
    <div class="flex-1 overflow-x-auto overflow-y-hidden p-2">
      <div class="flex gap-2 h-full items-stretch">
        <div v-for="r in list" :key="r.absolutePath"
             draggable="true" @dragstart="onDragStart($event, r)" @click="openImage(r)"
             class="relative shrink-0 w-28 flex flex-col rounded-md overflow-hidden bg-pebble-surface-2 cursor-grab active:cursor-grabbing border border-pebble-border transition-colors hover:border-pebble-border-strong"
             :title="r.filename">
          <img v-if="thumbs[r.thumbnailPath]" :src="thumbs[r.thumbnailPath]" class="w-full flex-1 min-h-0 object-cover pointer-events-none" />
          <div v-else class="w-full flex-1 min-h-0 bg-pebble-hover animate-pulse" />
          <div class="px-1.5 h-5 flex items-center text-2xs text-pebble-text-dim"><span class="truncate">{{ r.filename }}</span></div>
          <div v-if="r.usedOnPages.length" class="absolute top-1 left-1 px-1.5 h-[18px] inline-flex items-center rounded text-2xs font-medium bg-black/70 text-white">p{{ pageIndexOf(r) + 1 }}</div>
          <div v-else class="absolute top-1 left-1 px-1.5 h-[18px] inline-flex items-center rounded text-2xs font-semibold bg-pebble-warning text-pebble-on-warning">Unused</div>
          <div v-if="project.aiVersionsBy.get(r.relativePath)?.length" class="absolute top-1 right-1 px-1 h-[18px] inline-flex items-center gap-0.5 rounded text-2xs font-semibold bg-pebble-accent text-white"
               :title="`${project.aiVersionsBy.get(r.relativePath)!.length} AI version(s) — select the photo on its page to switch Original ⇄ AI`"><AppIcon name="sparkles" :size="10" />{{ project.aiVersionsBy.get(r.relativePath)!.length }}</div>
        </div>
        <div v-if="!list.length" class="text-pebble-text-dim text-xs self-center px-4">
          {{ query || filter === 'unused' ? 'No images match — clear the search or switch to All.' : 'No images in this album yet.' }}
        </div>
      </div>
    </div>
  </div>
</template>
