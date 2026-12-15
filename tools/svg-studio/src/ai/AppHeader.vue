<script setup lang="ts">
/**
 * AppHeader — the slim (40 px) top bar: tool name, New tab / Open / Save project /
 * Save project as / Export ▾, the TABS (each its own drawing + AI chat; unsaved dot,
 * close ×, middle-click closes), Add to Pebble (primary) / AI chat toggle. Handles the
 * native menu's file + tab commands and mounts the Add-to-Pebble dialog.
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';
import type { MenuCommand } from '@shared-studio/ipc';
import { studio } from '@studio/lib/api';
import { useDocStore } from '@studio/stores/doc';
import IconBtn from '@studio/ui/IconBtn.vue';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import AddToPebbleDialog from './AddToPebbleDialog.vue';
import { exportRaster, exportSvg, newDocument, openAddToPebble, openDocument, saveDocument } from './fileActions';
import { uploadImage } from './upload';
import { tabs, activate, closeTab, cycleTab, reopenClosedTab, tabTitle, tabDirty } from '@studio/stores/tabs';

const doc = useDocStore();
const exportOpen = ref(false);
const exportRoot = ref<HTMLElement | null>(null);

function onCommand(cmd: MenuCommand): void {
  switch (cmd) {
    case 'new': newDocument(); break;
    case 'open': void openDocument(); break;
    case 'upload': void uploadImage(); break;
    case 'save': void saveDocument(false); break;
    case 'saveAs': void saveDocument(true); break;
    case 'closeTab': closeTab(); break;
    case 'reopenTab': reopenClosedTab(); break;
    case 'nextTab': cycleTab(1); break;
    case 'prevTab': cycleTab(-1); break;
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
    <IconBtn icon="ai-open" label="Open an SVG or a project…" shortcut="⌘O" data-open @click="openDocument" />
    <IconBtn icon="ai-import" label="Upload an image (traced to SVG in the chat) or an SVG (added to the drawing)…" shortcut="⌘U" data-upload-header @click="uploadImage" />
    <IconBtn icon="save" label="Save project (drawing + chat, reopen any time)" shortcut="⌘S" data-save @click="saveDocument(false)" />
    <IconBtn icon="ai-save-as" label="Save project as…" shortcut="⇧⌘S" data-save-as @click="saveDocument(true)" />
    <div ref="exportRoot" class="relative">
      <IconBtn icon="ai-export" label="Export" :active="exportOpen" @click="exportOpen = !exportOpen" />
      <div v-if="exportOpen" class="absolute left-0 top-9 z-40 w-36 py-1 rounded-md border border-pebble-border bg-pebble-surface shadow-pop" role="menu">
        <button v-for="o in [{ k: 'svg', l: 'SVG…' }, { k: 'png', l: 'PNG…' }, { k: 'jpeg', l: 'JPEG…' }] as const" :key="o.k" type="button" role="menuitem"
                class="w-full text-left px-3 h-7 text-xs text-pebble-text hover:bg-pebble-hover" @click="pickExport(o.k)">
          {{ o.l }}
        </button>
      </div>
    </div>
    <div class="w-px h-5 bg-pebble-border mx-1" />
    <!-- tabs: each is its own drawing + AI chat -->
    <div class="flex-1 min-w-0 flex items-center gap-0.5 overflow-x-auto studio-scroll" role="tablist" data-tabs>
      <div v-for="t in tabs.list" :key="t.id" role="tab" :aria-selected="t.id === tabs.active"
           class="group h-7 shrink-0 max-w-[180px] flex items-center gap-1 pl-2.5 pr-1 rounded-md text-xs cursor-default select-none border"
           :class="t.id === tabs.active ? 'bg-pebble-bg border-pebble-border text-pebble-text' : 'border-transparent text-pebble-text-dim hover:bg-pebble-hover'"
           :title="t.projectPath || (t.id === tabs.active ? doc.filePath : t.state?.filePath) || 'Not saved to a file yet'"
           :data-tab="t.id" @mousedown.left="activate(t.id)" @mousedown.middle.prevent="closeTab(t.id)">
        <span class="truncate">{{ tabTitle(t) }}</span>
        <span v-if="tabDirty(t)" class="w-1.5 h-1.5 rounded-full bg-pebble-accent shrink-0 group-hover:hidden" title="Not saved to a file" data-dirty-dot />
        <button type="button" class="w-4 h-4 shrink-0 rounded grid place-items-center text-pebble-text-off hover:text-pebble-text hover:bg-pebble-hover"
                :class="tabDirty(t) ? 'hidden group-hover:grid' : (t.id === tabs.active ? '' : 'invisible group-hover:visible')"
                title="Close tab (⌘W)" data-close-tab @mousedown.stop @click.stop="closeTab(t.id)">
          <StudioIcon name="x" :size="11" />
        </button>
      </div>
      <IconBtn icon="plus" label="New tab (its own drawing and AI chat)" shortcut="⌘N" data-new-tab @click="newDocument" />
    </div>
    <button type="button" class="pa-btn !h-7 !bg-pebble-accent !text-pebble-on-accent !border-transparent hover:!bg-pebble-accent-hover"
            title="Add to Pebble as a sticker, corner or frame (⇧⌘P)" data-add-to-pebble @click="openAddToPebble">
      <StudioIcon name="ai-pebble" :size="15" /> Add to Pebble
    </button>
    <IconBtn icon="ai-chat" label="AI chat" :active="doc.chatOpen" @click="doc.chatOpen = !doc.chatOpen" />
    <AddToPebbleDialog />
  </header>
</template>
