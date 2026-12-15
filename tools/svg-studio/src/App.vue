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
import { dropState, installDrop } from '@studio/ai/upload';
import StudioIcon from '@studio/ui/StudioIcon.vue';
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
let offDrop: (() => void) | null = null;
onMounted(() => {
  // Drop image / SVG files anywhere on the window (see ai/upload.ts).
  offDrop = installDrop();
  // The native menu's toggles that belong to the shell; everything else is handled by the owners.
  off = studio?.onMenu((cmd) => { if (cmd === 'toggleChat') doc.chatOpen = !doc.chatOpen; }) ?? null;
  // Bring back the tabs of the last session (each with its drawing and AI chat).
  void initTabs();
});
onBeforeUnmount(() => { off?.(); offDrop?.(); });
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
    <div v-if="dropState.over" class="fixed inset-2 z-50 pointer-events-none rounded-xl border-2 border-dashed border-pebble-accent bg-pebble-bg/70 flex items-center justify-center" data-drop-overlay>
      <div class="text-center space-y-1">
        <StudioIcon name="ai-import" :size="32" class="mx-auto text-pebble-accent-soft" />
        <p class="text-sm text-pebble-text">Drop to upload</p>
        <p class="pa-hint">An SVG goes into the drawing · PNG, JPEG, WebP… are traced to SVG in the chat</p>
      </div>
    </div>
  </div>
</template>
