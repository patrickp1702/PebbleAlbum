<script setup lang="ts">
/** Left tool bar (~44 px): drawing / editing tools; the polygon family has a flyout with options. */
import { computed } from 'vue';
import { useDocStore, type ToolId } from '@studio/stores/doc';
import IconBtn from '@studio/ui/IconBtn.vue';
import Flyout from './Flyout.vue';
import { ed } from './state';

const doc = useDocStore();

type Item = { id: ToolId; icon: string; label: string; key?: string } | 'poly' | 'sep';

const ITEMS: Item[] = [
  { id: 'select', icon: 'ed-select', label: 'Select', key: 'V' },
  { id: 'node', icon: 'ed-node', label: 'Edit nodes', key: 'A' },
  'sep',
  { id: 'pen', icon: 'ed-pen', label: 'Bezier pen', key: 'P' },
  { id: 'freehand', icon: 'ed-freehand', label: 'Freehand', key: 'F' },
  { id: 'rect', icon: 'ed-rect', label: 'Rectangle', key: 'R' },
  { id: 'ellipse', icon: 'ed-ellipse', label: 'Ellipse', key: 'E' },
  { id: 'circle', icon: 'ed-circle', label: 'Circle', key: 'C' },
  'poly',
  { id: 'text', icon: 'ed-text', label: 'Text', key: 'T' },
  { id: 'textPath', icon: 'ed-textpath', label: 'Text on path (click a path)', key: '⇧T' },
  'sep',
  { id: 'crop', icon: 'ed-viewbox', label: 'Crop / viewBox', key: 'K' },
  { id: 'scissors', icon: 'scissors', label: 'Scissors (cut path)', key: 'X' },
  'sep',
  { id: 'pan', icon: 'ed-hand', label: 'Hand (or hold Space)', key: 'H' },
  { id: 'zoom', icon: 'zoom-in', label: 'Zoom (alt-click out, drag a box)', key: 'Z' },
];

const POLY = [
  { id: 'triangle' as const, icon: 'ed-triangle', label: 'Triangle' },
  { id: 'polygon' as const, icon: 'ed-polygon', label: 'Polygon' },
  { id: 'star' as const, icon: 'ed-star', label: 'Star' },
];
const polyActive = computed(() => doc.tool === 'triangle' || doc.tool === 'polygon' || doc.tool === 'star');
const polyCurrent = computed(() => POLY.find((p) => p.id === (polyActive.value ? doc.tool : ed.lastPolyTool)) ?? POLY[2]);
function setPoly(id: 'triangle' | 'polygon' | 'star'): void { ed.lastPolyTool = id; doc.tool = id; }
function num(e: Event): number { return parseFloat((e.target as HTMLInputElement).value); }
</script>

<template>
  <div class="w-11 flex flex-col items-center gap-0.5 py-1.5 bg-pebble-surface border-r border-pebble-border overflow-y-auto studio-scroll" data-left-tools>
    <template v-for="(it, i) in ITEMS" :key="i">
      <div v-if="it === 'sep'" class="w-6 h-px bg-pebble-border my-1" />
      <div v-else-if="it === 'poly'" class="relative flex items-center">
        <IconBtn :icon="polyCurrent.icon" :label="polyCurrent.label" shortcut="Y" :active="polyActive" :data-tool="polyCurrent.id" @click="doc.tool = polyCurrent.id" />
        <Flyout label="Triangle / polygon / star options" side="right" corner>
            <div class="w-52 space-y-2" data-poly-options>
              <div class="flex gap-1">
                <button v-for="p in POLY" :key="p.id" type="button" class="flex-1 h-8 rounded-md inline-flex flex-col items-center justify-center text-2xs"
                        :class="(polyActive ? doc.tool : ed.lastPolyTool) === p.id ? 'bg-pebble-accent text-pebble-on-accent' : 'hover:bg-pebble-hover text-pebble-text-dim'"
                        :data-poly="p.id" @click="setPoly(p.id)">{{ p.label }}</button>
              </div>
              <label class="flex items-center gap-2"><span class="w-24 text-pebble-text-dim">Polygon sides</span>
                <input type="number" min="3" max="64" class="w-16 h-6 px-1 rounded bg-pebble-bg border border-pebble-border" :value="ed.polygonSides" @change="ed.polygonSides = Math.max(3, Math.min(64, num($event) || 6))" /></label>
              <label class="flex items-center gap-2"><span class="w-24 text-pebble-text-dim">Star points</span>
                <input type="number" min="3" max="64" class="w-16 h-6 px-1 rounded bg-pebble-bg border border-pebble-border" :value="ed.starPoints" @change="ed.starPoints = Math.max(3, Math.min(64, num($event) || 5))" /></label>
              <label class="flex items-center gap-2"><span class="w-24 text-pebble-text-dim">Inner ratio</span>
                <input type="range" min="0.1" max="0.9" step="0.05" class="flex-1" :value="ed.starRatio" @input="ed.starRatio = num($event)" />
                <span class="w-8 tabular-nums">{{ ed.starRatio.toFixed(2) }}</span></label>
            </div>
        </Flyout>
      </div>
      <IconBtn v-else :icon="it.icon" :label="it.label" :shortcut="it.key" :active="doc.tool === it.id" :data-tool="it.id" @click="doc.tool = it.id" />
    </template>
  </div>
</template>
