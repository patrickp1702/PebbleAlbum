<script setup lang="ts">
/**
 * AppHeader — the slim (40 px) top bar: tool name, file name + unsaved dot, New / Open /
 * Save / Save As / Export ▾ / Add to Pebble (primary) / AI chat toggle. Handles the
 * native menu's file commands (new, open, save, saveAs, exportSvg/Png/Jpeg, addToPebble)
 * and mounts the Add-to-Pebble dialog.
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';
import type { MenuCommand } from '@shared-studio/ipc';
import { studio } from '@studio/lib/api';
import { useDocStore } from '@studio/stores/doc';
import IconBtn from '@studio/ui/IconBtn.vue';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import AddToPebbleDialog from './AddToPebbleDialog.vue';
import { exportRaster, exportSvg, newDocument, openAddToPebble, openDocument, saveDocument } from './fileActions';

const doc = useDocStore();
const exportOpen = ref(false);
const exportRoot = ref<HTMLElement | null>(null);

function onCommand(cmd: MenuCommand): void {
  switch (cmd) {
    case 'new': newDocument(); break;
    case 'open': void openDocument(); break;
    case 'save': void saveDocument(false); break;
    case 'saveAs': void saveDocument(true); break;
    case 'exportSvg': void exportSvg(); break;
    case 'exportPng': void exportRaster('png'); break;
    case 'exportJpeg': void exportRaster('jpeg'); break;
    case 'addToPebble': openAddToPebble(); break;
    default: break;
  }
}
function pickExport(what: 'svg' | 'png' | 'jpeg'): void {
  exportOpen.value = false;
  if (what === 'svg') void exportSvg(); else void exportRaster(what);
}
function onDocClick(e: MouseEvent): void {
  if (exportOpen.value && exportRoot.value && !exportRoot.value.contains(e.target as Node)) exportOpen.value = false;
}

let off: (() => void) | null = null;
onMounted(() => {
  off = studio?.onMenu(onCommand) ?? null;
  window.addEventListener('mousedown', onDocClick, true);
});
onBeforeUnmount(() => { off?.(); window.removeEventListener('mousedown', onDocClick, true); });
</script>

<template>
  <header class="h-10 flex items-center gap-1 px-2 bg-pebble-surface border-b border-pebble-border" data-app-header>
    <div class="flex items-center gap-1.5 pr-2 mr-1 border-r border-pebble-border h-6">
      <StudioIcon name="ai-trace" :size="16" class="text-pebble-accent-soft" />
      <span class="text-sm font-semibold text-pebble-text tracking-tight">SVG Studio</span>
    </div>
    <div class="flex items-center gap-1.5 min-w-0 max-w-[280px] px-1" :title="doc.filePath || 'Not saved yet'">
      <span class="text-xs text-pebble-text truncate" data-file-name>{{ doc.fileName }}</span>
      <span v-if="doc.dirty" class="w-1.5 h-1.5 rounded-full bg-pebble-accent shrink-0" title="Unsaved changes" data-dirty-dot />
    </div>
    <div class="w-px h-5 bg-pebble-border mx-1" />
    <IconBtn icon="ai-new" label="New" shortcut="⌘N" @click="newDocument" />
    <IconBtn icon="ai-open" label="Open…" shortcut="⌘O" @click="openDocument" />
    <IconBtn icon="save" label="Save" shortcut="⌘S" @click="saveDocument(false)" />
    <IconBtn icon="ai-save-as" label="Save As…" shortcut="⇧⌘S" @click="saveDocument(true)" />
    <div ref="exportRoot" class="relative">
      <IconBtn icon="ai-export" label="Export" :active="exportOpen" @click="exportOpen = !exportOpen" />
      <div v-if="exportOpen" class="absolute left-0 top-9 z-40 w-36 py-1 rounded-md border border-pebble-border bg-pebble-surface shadow-pop" role="menu">
        <button v-for="o in [{ k: 'svg', l: 'SVG…' }, { k: 'png', l: 'PNG…' }, { k: 'jpeg', l: 'JPEG…' }] as const" :key="o.k" type="button" role="menuitem"
                class="w-full text-left px-3 h-7 text-xs text-pebble-text hover:bg-pebble-hover" @click="pickExport(o.k)">
          {{ o.l }}
        </button>
      </div>
    </div>
    <div class="flex-1" />
    <button type="button" class="pa-btn !h-7 !bg-pebble-accent !text-pebble-on-accent !border-transparent hover:!bg-pebble-accent-hover"
            title="Add to Pebble as a sticker, corner or frame (⇧⌘P)" data-add-to-pebble @click="openAddToPebble">
      <StudioIcon name="ai-pebble" :size="15" /> Add to Pebble
    </button>
    <IconBtn icon="ai-chat" label="AI chat" :active="doc.chatOpen" @click="doc.chatOpen = !doc.chatOpen" />
    <AddToPebbleDialog />
  </header>
</template>
