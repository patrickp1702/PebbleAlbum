<script setup lang="ts">
/**
 * ShapePropertiesPanel.vue — properties of the selected LINE / SHAPE decoration
 * (type 'shape'): kind, colour (or 2-stop gradient for bands), thickness, dash,
 * opacity, layer (in front of / behind the photos), delete. Shown by PagePanel
 * when a shape is selected on the canvas. Slider drags update the model live and
 * rebuild the (cheap, vector) canvas debounced; discrete changes are undoable.
 */
import { computed } from 'vue';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore } from '@/stores/historyStore';
import AppSlider from '@/components/ui/AppSlider.vue';
import AppColorPicker from '@/components/ui/AppColorPicker.vue';
import AppSegmented from '@/components/ui/AppSegmented.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import { shapeParams } from '@/engine/shapeDecorations';
import type { Decoration, ShapeParams } from '@shared/pebble.types';

const project = useProjectStore();
const editor = useEditorStore();
const history = useHistoryStore();

const deco = computed<Decoration | null>(() => {
  const id = editor.selectedObjectId;
  if (!id) return null;
  return project.pages[editor.activePageIndex]?.decorations.find((d) => d.id === id && d.type === 'shape') ?? null;
});
const params = computed(() => (deco.value ? shapeParams(deco.value) : null));
const raw = () => deco.value!.params as unknown as ShapeParams;

const KIND_LABEL: Record<string, string> = { line: 'Line', band: 'Band', rect_outline: 'Stripe frame', circle: 'Circle' };
const DASHES = [{ value: 'solid', label: 'Solid' }, { value: 'dashed', label: 'Dashed' }, { value: 'dotted', label: 'Dotted' }] as const;
const LAYERS = [{ value: 'front', label: 'In front of photos' }, { value: 'behind', label: 'Behind photos' }] as const;
const FILLS = [{ value: 'fill', label: 'Filled' }, { value: 'outline', label: 'Outline' }] as const;

/** Continuous edit (slider / colour drag): model now, the canvas object is
 *  updated IN PLACE (no page rebuild — its paint reads the params live). */
function touch() {
  project.markDirty();
  if (deco.value) editor.requestLiveUpdate(deco.value.id);
}
/** Discrete edit → one undo step. */
function commit(description: string, mutate: (p: ShapeParams, d: Decoration) => void) {
  const d = deco.value; if (!d) return;
  const before = JSON.parse(JSON.stringify({ params: d.params, position: d.position, opacity: d.opacity }));
  mutate(d.params as unknown as ShapeParams, d);
  const after = JSON.parse(JSON.stringify({ params: d.params, position: d.position, opacity: d.opacity }));
  const set = (s: typeof before) => { d.params = JSON.parse(JSON.stringify(s.params)); d.position = { ...s.position }; d.opacity = s.opacity; project.markDirty(); editor.requestRender(); };
  history.run({ type: 'shape', description, execute: () => set(after), undo: () => set(before) });
}

const dashValue = computed(() => {
  const v = params.value?.dash;
  if (Array.isArray(v)) return 'dashed'; // custom dash array (MCP) reads as dashed
  return v === 'dashed' || v === 'dotted' ? v : 'solid';
});
const thickness = computed(() => Math.round(params.value?.kind === 'line' ? (deco.value?.position.height ?? 4) : (params.value?.strokeWidth ?? 6)));
function setThickness(v: number) {
  const d = deco.value; if (!d) return;
  const p = raw();
  p.strokeWidth = Math.max(1, v);
  if (shapeParams(d).kind === 'line') {
    // Keep the centre line where it is while the thickness changes.
    const a = (d.position.rotation * Math.PI) / 180; const dh = p.strokeWidth - d.position.height;
    d.position.x += (dh / 2) * Math.sin(a); d.position.y -= (dh / 2) * Math.cos(a);
    d.position.height = p.strokeWidth;
  }
  touch();
}
const bandHeight = computed(() => Math.round(deco.value?.position.height ?? 0));
function setBandHeight(v: number) { const d = deco.value; if (!d) return; d.position.height = Math.max(1, v); touch(); }
const opacityPct = computed(() => Math.round((deco.value?.opacity ?? 1) * 100));
function setOpacity(v: number) { const d = deco.value; if (!d) return; d.opacity = Math.max(0, Math.min(1, v / 100)); touch(); }
function setColor(c: string) { raw().color = c; if (raw().gradient) raw().gradient = { ...raw().gradient!, from: c }; touch(); }
function toggleGradient(on: boolean) {
  commit(on ? 'Gradient band' : 'Solid band', (p) => { p.gradient = on ? { from: p.color || '#ffffff', to: '#ffffff', angle: 0 } : null; });
}
function setGradient(part: 'to' | 'angle', v: string | number) { const g = raw().gradient; if (!g) return; raw().gradient = { ...g, [part]: v }; touch(); }
const rotation = computed(() => Math.round(deco.value?.position.rotation ?? 0));
function setRotation(v: number) { const d = deco.value; if (!d) return; d.position.rotation = v; touch(); }

function remove() {
  const d = deco.value; const pg = project.pages[editor.activePageIndex];
  if (!d || !pg) return;
  const idx = pg.decorations.indexOf(d);
  history.run({
    type: 'decoration', description: 'Delete shape',
    execute: () => { const i = pg.decorations.findIndex((x) => x.id === d.id); if (i >= 0) pg.decorations.splice(i, 1); editor.selectObject(null); project.markDirty(); editor.requestRender(); },
    undo: () => { if (!pg.decorations.some((x) => x.id === d.id)) pg.decorations.splice(Math.min(idx, pg.decorations.length), 0, d); project.markDirty(); editor.requestRender(); },
  });
}
function back() { editor.propertiesOpen = false; }
</script>

<template>
  <div v-if="deco && params" class="flex flex-col h-full">
    <header class="pl-1.5 pr-3 h-12 shrink-0 border-b border-pebble-border flex items-center gap-1.5">
      <AppIconButton icon="chevron-left" label="Back to page" @click="back" />
      <div class="min-w-0 flex-1">
        <div class="pa-section">Line &amp; shape</div>
        <div class="text-sm font-medium truncate">{{ KIND_LABEL[params.kind] }}</div>
      </div>
      <AppIconButton icon="trash" label="Delete shape (undoable)" @click="remove" />
    </header>

    <div class="flex-1 min-h-0 overflow-auto p-3 space-y-4 text-sm">
      <section class="space-y-2.5">
        <div class="pa-section">Colour</div>
        <AppColorPicker :label="params.kind === 'band' && params.gradient ? 'From' : 'Colour'" :model-value="params.gradient?.from ?? params.color" @update:model-value="setColor" />
        <template v-if="params.kind === 'band'">
          <label class="flex items-center justify-between text-xs h-7 cursor-pointer">
            <span>Gradient</span>
            <input type="checkbox" :checked="!!params.gradient" @change="toggleGradient(($event.target as HTMLInputElement).checked)" />
          </label>
          <template v-if="params.gradient">
            <AppColorPicker label="To" :model-value="params.gradient.to" @update:model-value="v => setGradient('to', v)" />
            <AppSlider label="Gradient angle" :min="0" :max="360" :reset-to="0" :model-value="params.gradient.angle ?? 0" unit="°" @update:model-value="v => setGradient('angle', v)" />
          </template>
        </template>
        <AppSlider label="Opacity" :min="0" :max="100" :reset-to="100" :model-value="opacityPct" unit="%" @update:model-value="setOpacity" />
      </section>

      <section class="space-y-2.5">
        <div class="pa-section">Shape</div>
        <div v-if="params.kind === 'circle'">
          <AppSegmented :model-value="params.fill === false ? 'outline' : 'fill'" :options="FILLS"
                        @update:model-value="v => commit('Circle style', (p) => { p.fill = v === 'fill'; })" />
        </div>
        <AppSlider v-if="params.kind !== 'band' && !(params.kind === 'circle' && params.fill !== false)"
                   label="Thickness" :min="1" :max="120" :model-value="thickness" unit="px" @update:model-value="setThickness" />
        <AppSlider v-if="params.kind === 'band'" label="Band width" :min="2" :max="1200" :model-value="bandHeight" unit="px" @update:model-value="setBandHeight" />
        <div v-if="params.kind !== 'band' && !(params.kind === 'circle' && params.fill !== false)">
          <div class="pa-label mb-1">Line style</div>
          <AppSegmented :model-value="dashValue" :options="DASHES" @update:model-value="v => commit('Line style', (p) => { p.dash = v === 'solid' ? null : v; })" />
        </div>
        <AppSlider label="Rotation" :min="-180" :max="180" :reset-to="0" :model-value="rotation" unit="°" @update:model-value="setRotation" />
      </section>

      <section class="space-y-2">
        <div class="pa-section">Layer</div>
        <AppSegmented :model-value="params.behind ? 'behind' : 'front'" :options="LAYERS"
                      @update:model-value="v => commit('Shape layer', (p) => { p.behind = v === 'behind'; })" />
        <p class="pa-hint">Drag on the page to move; handles resize (side handles change length / thickness) and rotate. <kbd class="pa-kbd">Delete</kbd> removes it — undoable.</p>
      </section>
    </div>
  </div>
</template>
