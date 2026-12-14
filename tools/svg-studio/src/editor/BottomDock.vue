<script setup lang="ts">
/** Bottom dock: tabs Elements / Animations; collapsible (doc.bottomTab = null), resizable height. */
import { ref } from 'vue';
import { useDocStore, type BottomTab } from '@studio/stores/doc';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import ElementsTree from './ElementsTree.vue';
import AnimationsTimeline from './AnimationsTimeline.vue';

const doc = useDocStore();
const height = ref(Number(localStorage.getItem('svgstudio.dockH')) || 220);

function toggle(t: Exclude<BottomTab, null>): void { doc.bottomTab = doc.bottomTab === t ? null : t; }

let drag: { y: number; h: number } | null = null;
function down(e: PointerEvent): void { drag = { y: e.clientY, h: height.value }; (e.target as HTMLElement).setPointerCapture(e.pointerId); }
function move(e: PointerEvent): void { if (drag) height.value = Math.min(window.innerHeight * 0.7, Math.max(100, drag.h - (e.clientY - drag.y))); }
function up(): void { if (drag) localStorage.setItem('svgstudio.dockH', String(Math.round(height.value))); drag = null; }
</script>

<template>
  <div class="shrink-0 flex flex-col bg-pebble-surface border-t border-pebble-border relative" data-bottom-dock>
    <div v-if="doc.bottomTab" class="absolute -top-1 left-0 right-0 h-2 cursor-row-resize z-10" @pointerdown="down" @pointermove="move" @pointerup="up" />
    <div class="flex items-center h-7 px-1 gap-0.5 shrink-0">
      <button v-for="t in ([['elements', 'Elements', 'layers'], ['animations', 'Animations', 'ed-keyframe']] as const)" :key="t[0]" type="button"
              class="h-6 px-2 rounded inline-flex items-center gap-1.5 text-xs transition-colors"
              :class="doc.bottomTab === t[0] ? 'bg-pebble-hover text-pebble-text' : 'text-pebble-text-dim hover:text-pebble-text hover:bg-pebble-hover'"
              :data-tab="t[0]" :aria-pressed="doc.bottomTab === t[0]" @click="toggle(t[0])">
        <StudioIcon :name="t[2]" :size="13" />{{ t[1] }}
      </button>
      <div class="flex-1" />
      <button type="button" class="w-6 h-6 rounded inline-flex items-center justify-center text-pebble-text-dim hover:bg-pebble-hover"
              :title="doc.bottomTab ? 'Collapse' : 'Expand'" :aria-label="doc.bottomTab ? 'Collapse dock' : 'Expand dock'"
              @click="doc.bottomTab = doc.bottomTab ? null : 'elements'">
        <StudioIcon :name="doc.bottomTab ? 'chevron-down' : 'chevron-up'" :size="14" />
      </button>
    </div>
    <div v-if="doc.bottomTab" class="min-h-0 border-t border-pebble-border" :style="{ height: height + 'px' }">
      <ElementsTree v-if="doc.bottomTab === 'elements'" />
      <AnimationsTimeline v-else />
    </div>
  </div>
</template>
