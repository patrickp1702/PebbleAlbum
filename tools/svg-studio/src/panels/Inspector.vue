<script setup lang="ts">
/**
 * Inspector — the right-hand side: a ~300 px panel area and a 44 px vertical icon strip.
 * Clicking the active strip icon collapses the panel area (`doc.rightOpen`).
 */
import { computed } from 'vue';
import { useDocStore, type RightPanel } from '@studio/stores/doc';
import IconBtn from '@studio/ui/IconBtn.vue';
import ElementsTree from '@studio/editor/ElementsTree.vue';
import ExportPanel from '@studio/ai/ExportPanel.vue';
import LibraryPanel from '@studio/ai/LibraryPanel.vue';
import FillPanel from './FillPanel.vue';
import StrokePanel from './StrokePanel.vue';
import CompositingPanel from './CompositingPanel.vue';
import TypographyPanel from './TypographyPanel.vue';
import GeometryPanel from './GeometryPanel.vue';
import CommentsPanel from './CommentsPanel.vue';
import LayersPanel from './LayersPanel.vue';
import HistoryPanel from './HistoryPanel.vue';
import GeneratorsPanel from './GeneratorsPanel.vue';

const doc = useDocStore();

const PANELS: { id: RightPanel; title: string; icon: string; comp: object; flush?: boolean }[] = [
  { id: 'fill', title: 'Fill', icon: 'pn-fill', comp: FillPanel },
  { id: 'stroke', title: 'Stroke', icon: 'pn-stroke', comp: StrokePanel },
  { id: 'compositing', title: 'Compositing', icon: 'pn-composite', comp: CompositingPanel },
  { id: 'typography', title: 'Typography', icon: 'type', comp: TypographyPanel },
  { id: 'geometry', title: 'Geometry', icon: 'pn-ruler', comp: GeometryPanel },
  { id: 'comments', title: 'Comments', icon: 'pn-comment', comp: CommentsPanel },
  { id: 'outline', title: 'Elements', icon: 'pn-outline', comp: ElementsTree, flush: true },
  { id: 'layers', title: 'Layers & defs', icon: 'layers', comp: LayersPanel },
  { id: 'export', title: 'Export', icon: 'download', comp: ExportPanel, flush: true },
  { id: 'history', title: 'History', icon: 'clock', comp: HistoryPanel },
  { id: 'library', title: 'Library', icon: 'book', comp: LibraryPanel, flush: true },
  { id: 'generators', title: 'Generators & settings', icon: 'pn-gear', comp: GeneratorsPanel },
];
const current = computed(() => PANELS.find((p) => p.id === doc.rightPanel) ?? PANELS[0]);

function pick(id: RightPanel): void {
  if (doc.rightPanel === id && doc.rightOpen) doc.rightOpen = false;
  else { doc.rightPanel = id; doc.rightOpen = true; }
}
</script>

<template>
  <div class="flex h-full min-h-0 border-l border-pebble-border bg-pebble-surface">
    <div v-if="doc.rightOpen" class="w-[300px] min-w-0 flex flex-col min-h-0 border-r border-pebble-border">
      <div class="shrink-0 h-9 px-3 flex items-center border-b border-pebble-border">
        <h2 class="text-lg font-medium text-pebble-text truncate">{{ current.title }}</h2>
      </div>
      <div class="flex-1 min-h-0 flex flex-col" :class="current.flush ? 'overflow-hidden' : 'overflow-y-auto studio-scroll'" data-inspector-body>
        <component :is="current.comp" />
      </div>
    </div>
    <div class="w-11 shrink-0 flex flex-col items-center gap-0.5 py-1.5">
      <IconBtn v-for="p in PANELS" :key="p.id" :icon="p.icon" :label="p.title" :active="doc.rightOpen && doc.rightPanel === p.id" @click="pick(p.id)" />
    </div>
  </div>
</template>
