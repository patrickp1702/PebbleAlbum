<script setup lang="ts">
/**
 * ExportPanel — Inspector → Export: SVG, PNG (width, transparent or a background),
 * JPEG (width, background). Shows the last written file with Reveal. Settings are shared
 * with the File → Export menu commands (ai.export).
 */
import { computed } from 'vue';
import { studio } from '@studio/lib/api';
import { useDocStore } from '@studio/stores/doc';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import { ai } from './aiState';
import { exportRaster, exportSvg, openAddToPebble } from './fileActions';

const doc = useDocStore();
const vb = computed(() => { void doc.rev; return doc.viewBox(); });
const heightFor = (w: number) => Math.round((w * vb.value.height) / Math.max(1, vb.value.width));
const WIDTHS = [512, 1024, 2048, 4096];
const clampW = (v: number) => Math.max(16, Math.min(12000, Math.round(Number(v) || 0)));
</script>

<template>
  <div class="flex-1 min-h-0 overflow-y-auto studio-scroll p-3 space-y-4" data-export-panel>
    <section class="space-y-1.5">
      <h3 class="pa-section">SVG</h3>
      <button type="button" class="pa-btn w-full" @click="exportSvg"><StudioIcon name="ai-export" :size="15" /> Export SVG…</button>
    </section>

    <section class="space-y-1.5">
      <h3 class="pa-section">PNG</h3>
      <div class="flex items-center gap-1.5">
        <input :value="ai.export.pngWidth" type="number" min="16" max="12000" class="pa-input !py-1 w-24 !text-xs"
               @change="ai.export.pngWidth = clampW(+($event.target as HTMLInputElement).value)" />
        <span class="text-2xs text-pebble-text-dim tabular-nums">× {{ heightFor(ai.export.pngWidth) }} px</span>
      </div>
      <div class="flex gap-1">
        <button v-for="w in WIDTHS" :key="w" type="button" class="flex-1 h-6 rounded text-2xs border transition-colors"
                :class="ai.export.pngWidth === w ? 'border-pebble-accent text-pebble-accent-soft' : 'border-pebble-border text-pebble-text-dim hover:text-pebble-text'"
                @click="ai.export.pngWidth = w">{{ w }}</button>
      </div>
      <div class="flex items-center gap-2">
        <label class="flex items-center gap-1.5 text-xs text-pebble-text-dim"><input v-model="ai.export.pngTransparent" type="checkbox" /> Transparent</label>
        <input v-if="!ai.export.pngTransparent" v-model="ai.export.pngBackground" type="color" title="Background" class="h-6 w-8 rounded border border-pebble-border bg-transparent" />
      </div>
      <button type="button" class="pa-btn w-full" @click="exportRaster('png')"><StudioIcon name="image" :size="15" /> Export PNG…</button>
    </section>

    <section class="space-y-1.5">
      <h3 class="pa-section">JPEG</h3>
      <div class="flex items-center gap-1.5">
        <input :value="ai.export.jpegWidth" type="number" min="16" max="12000" class="pa-input !py-1 w-24 !text-xs"
               @change="ai.export.jpegWidth = clampW(+($event.target as HTMLInputElement).value)" />
        <span class="text-2xs text-pebble-text-dim tabular-nums">× {{ heightFor(ai.export.jpegWidth) }} px</span>
        <input v-model="ai.export.jpegBackground" type="color" title="Background (JPEG has no transparency)" class="ml-auto h-6 w-8 rounded border border-pebble-border bg-transparent" />
      </div>
      <button type="button" class="pa-btn w-full" @click="exportRaster('jpeg')"><StudioIcon name="image" :size="15" /> Export JPEG…</button>
    </section>

    <section class="space-y-1.5">
      <h3 class="pa-section">Pebble</h3>
      <button type="button" class="pa-btn w-full" @click="openAddToPebble"><StudioIcon name="ai-pebble" :size="15" /> Add to Pebble…</button>
    </section>

    <section v-if="ai.lastSaved" class="rounded-md border border-pebble-border bg-pebble-bg p-2 space-y-1" data-last-saved>
      <div class="flex items-center justify-between">
        <span class="pa-label">Last {{ ai.lastSaved.what }}</span>
        <button type="button" class="text-2xs text-pebble-accent-soft hover:underline inline-flex items-center gap-1" @click="studio.revealPath(ai.lastSaved.path)">
          <StudioIcon name="ai-reveal" :size="13" /> Reveal
        </button>
      </div>
      <p class="text-2xs font-mono text-pebble-text-dim break-all">{{ ai.lastSaved.path }}</p>
    </section>
  </div>
</template>
