<script setup lang="ts">
/**
 * App.vue — SVG Studio's window layout (owned by the scaffold; areas are filled by
 * their own components):
 *
 *   ┌──────────────────────── AppHeader (ai/) ───────────────────────────┐
 *   ├──────────────────────── TopToolbar (editor/) ──────────────────────┤
 *   │ Chat │ Left │  CanvasArea (rulers, canvas, breadcrumbs, │ Inspector │
 *   │ (ai/)│ tools│  bottom Elements/Animations dock, XML)    │ (panels/) │
 *   └──────┴──────┴───────────────────────────────────────────┴───────────┘
 */
import { onMounted, onBeforeUnmount, watch } from 'vue';
import { useDocStore } from '@studio/stores/doc';
import { studio } from '@studio/lib/api';
import { initTabs } from '@studio/stores/tabs';
import AppHeader from '@studio/ai/AppHeader.vue';
import ChatPanel from '@studio/ai/ChatPanel.vue';
import TopToolbar from '@studio/editor/TopToolbar.vue';
import LeftToolbar from '@studio/editor/LeftToolbar.vue';
import CanvasArea from '@studio/editor/CanvasArea.vue';
import Inspector from '@studio/panels/Inspector.vue';

const doc = useDocStore();

// Keep the window title + close guard in step with the document.
watch(() => [doc.dirty, doc.fileName] as const, ([d, n]) => studio?.setDirty(d, n), { immediate: true });

let off: (() => void) | null = null;
onMounted(() => {
  // The native menu's toggles that belong to the shell; everything else is handled by the owners.
  off = studio?.onMenu((cmd) => { if (cmd === 'toggleChat') doc.chatOpen = !doc.chatOpen; }) ?? null;
  // Bring back the tabs of the last session (each with its drawing and AI chat).
  void initTabs();
});
onBeforeUnmount(() => off?.());
</script>

<template>
  <div class="h-full flex flex-col bg-pebble-bg text-pebble-text">
    <AppHeader class="shrink-0" />
    <TopToolbar class="shrink-0" />
    <div class="flex-1 min-h-0 flex">
      <ChatPanel v-show="doc.chatOpen" class="shrink-0" />
      <LeftToolbar class="shrink-0" />
      <CanvasArea class="flex-1 min-w-0" />
      <Inspector class="shrink-0" />
    </div>
  </div>
</template>
