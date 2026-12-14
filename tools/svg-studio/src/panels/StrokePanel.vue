<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import NumberField from './NumberField.vue';
import PaintEditor from './PaintEditor.vue';
import Row from './Row.vue';
import Section from './Section.vue';
import Seg from './Seg.vue';
import Slider from './Slider.vue';
import { INPUT, num, useTargets } from './util';

const { doc, targets, primary, live } = useTargets();
const has = computed(() => !!primary.value);
const g = (p: string, d: string) => (primary.value ? doc.getStyle(primary.value, p) || d : d);
const width = live(() => (primary.value ? num(doc.getStyle(primary.value, 'stroke-width'), 1) : doc.defaultStyle.strokeWidth));
const opacity = live(() => (primary.value ? num(doc.getStyle(primary.value, 'stroke-opacity'), 1) : 1));
const dash = live(() => (g('stroke-dasharray', 'none') === 'none' ? '' : g('stroke-dasharray', '')));
const offset = live(() => num(g('stroke-dashoffset', '0')));
const cap = live(() => g('stroke-linecap', 'butt'));
const join = live(() => g('stroke-linejoin', 'miter'));
const miter = live(() => num(g('stroke-miterlimit', '4'), 4));
const nonScaling = live(() => g('vector-effect', 'none') === 'non-scaling-stroke');
const strokeFirst = live(() => /^\s*stroke/.test(g('paint-order', 'normal')));

function setWidth(v: number): void {
  if (!primary.value) { doc.defaultStyle.strokeWidth = v; return; }
  doc.setStyle(targets.value, 'stroke-width', v, { commit: false });
}
const done = (label: string) => { if (primary.value) doc.commit(label); };
const set = (prop: string, v: string | number | null, label: string) => doc.setStyle(targets.value, prop, v, { label });

const w = () => Math.max(0.5, width.value);
const PRESETS = computed(() => [
  { id: 'solid', title: 'Solid', arr: '', cap: null as string | null },
  { id: 'dashed', title: 'Dashed', arr: `${w() * 3} ${w() * 2}`, cap: null },
  { id: 'dotted', title: 'Dotted', arr: `0 ${w() * 2}`, cap: 'round' },
  { id: 'dashdot', title: 'Dash-dot', arr: `${w() * 4} ${w() * 2} 0 ${w() * 2}`, cap: 'round' },
]);
function applyPreset(p: { arr: string; cap: string | null }): void {
  doc.setStyle(targets.value, 'stroke-dasharray', p.arr || null, { commit: false });
  if (p.cap) doc.setStyle(targets.value, 'stroke-linecap', p.cap, { commit: false });
  else if (!p.arr) doc.setStyle(targets.value, 'stroke-dashoffset', null, { commit: false });
  doc.commit('Stroke dashes');
}
const activePreset = computed(() => {
  const d = dash.value.replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  if (!d) return 'solid';
  return PRESETS.value.find((p) => p.arr === d)?.id ?? '';
});
const dashText = ref('');
watch(dash, (v) => { dashText.value = v; }, { immediate: true });
function applyDash(): void { set('stroke-dasharray', dashText.value.trim() || null, 'Stroke dashes'); }

const CAPS = [{ value: 'butt', label: 'Butt' }, { value: 'round', label: 'Round' }, { value: 'square', label: 'Square' }];
const JOINS = [{ value: 'miter', label: 'Miter' }, { value: 'round', label: 'Round' }, { value: 'bevel', label: 'Bevel' }];
</script>

<template>
  <Section id="stroke.paint" title="Paint"><PaintEditor prop="stroke" /></Section>
  <Section id="stroke.width" title="Stroke">
    <Row label="Width"><NumberField :model-value="width" :step="0.5" :min="0" wide @update:model-value="setWidth" @commit="done('Stroke width')" /></Row>
    <template v-if="has">
      <Row label="Opacity">
        <Slider :model-value="opacity" @update:model-value="(v) => doc.setStyle(targets, 'stroke-opacity', v >= 1 ? null : Math.round(v * 1000) / 1000, { commit: false })" @commit="doc.commit('Stroke opacity')" />
        <NumberField :model-value="Math.round(opacity * 100)" unit="%" :min="0" :max="100" class="w-16" @update:model-value="(v) => doc.setStyle(targets, 'stroke-opacity', v >= 100 ? null : v / 100, { commit: false })" @commit="doc.commit('Stroke opacity')" />
      </Row>
      <Row label="Dashes">
        <button v-for="p in PRESETS" :key="p.id" type="button" :title="p.title"
                class="h-6 flex-1 rounded border inline-flex items-center justify-center px-1"
                :class="activePreset === p.id ? 'border-pebble-accent bg-pebble-hover' : 'border-pebble-border hover:bg-pebble-hover'" @click="applyPreset(p)">
          <svg width="30" height="8" viewBox="0 0 30 8"><line x1="2" y1="4" x2="28" y2="4" stroke="currentColor" stroke-width="2"
               :stroke-dasharray="p.id === 'solid' ? undefined : p.id === 'dashed' ? '6 4' : p.id === 'dotted' ? '0.1 4' : '7 3 0.1 3'" :stroke-linecap="p.id === 'dotted' || p.id === 'dashdot' ? 'round' : 'butt'" /></svg>
        </button>
      </Row>
      <Row label="Custom">
        <input v-model="dashText" :class="INPUT" class="flex-1" placeholder="e.g. 8 4" spellcheck="false" @blur="applyDash" @keydown.enter="applyDash" />
      </Row>
      <Row label="Offset"><NumberField :model-value="offset" :step="0.5" wide @update:model-value="(v) => doc.setStyle(targets, 'stroke-dashoffset', v || null, { commit: false })" @commit="doc.commit('Dash offset')" /></Row>
      <Row label="Cap"><Seg :model-value="cap" :options="CAPS" @update:model-value="(v) => set('stroke-linecap', v === 'butt' ? null : v, 'Line cap')" /></Row>
      <Row label="Join"><Seg :model-value="join" :options="JOINS" @update:model-value="(v) => set('stroke-linejoin', v === 'miter' ? null : v, 'Line join')" /></Row>
      <Row label="Miter"><NumberField :model-value="miter" :step="0.5" :min="1" :disabled="join !== 'miter'" wide @update:model-value="(v) => doc.setStyle(targets, 'stroke-miterlimit', v === 4 ? null : v, { commit: false })" @commit="doc.commit('Miter limit')" /></Row>
      <label class="flex items-center gap-2 text-2xs text-pebble-text-dim">
        <input type="checkbox" :checked="nonScaling" @change="set('vector-effect', ($event.target as HTMLInputElement).checked ? 'non-scaling-stroke' : null, 'Non-scaling stroke')" /> Non-scaling stroke
      </label>
      <label class="flex items-center gap-2 text-2xs text-pebble-text-dim">
        <input type="checkbox" :checked="strokeFirst" @change="set('paint-order', ($event.target as HTMLInputElement).checked ? 'stroke fill markers' : null, 'Paint order')" /> Stroke below fill
      </label>
    </template>
  </Section>
</template>
