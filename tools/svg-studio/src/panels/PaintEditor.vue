<script setup lang="ts">
/**
 * PaintEditor — the paint type switch (none / solid / linear / radial / pattern) and the
 * matching editor, for `fill` or `stroke`. Edits the selection, or `doc.defaultStyle`
 * (none / solid only) when nothing is selected.
 */
import { computed } from 'vue';
import ColorPicker from './ColorPicker.vue';
import GradientEditor from './GradientEditor.vue';
import PatternEditor from './PatternEditor.vue';
import Seg from './Seg.vue';
import { darker, makeGradient, makePattern, readPaint, stopColor, stopsOf, type PaintType } from './paint';
import { parseColor, toHex, useTargets } from './util';

const props = defineProps<{ prop: 'fill' | 'stroke' }>();
const { doc, targets, primary, live } = useTargets();

const lastSolid: Record<string, string> = ((globalThis as unknown as { __pnLast?: Record<string, string> }).__pnLast ??= {});
const noSel = computed(() => !primary.value);
const info = live(() => {
  const el = primary.value;
  if (!el) {
    const v = doc.defaultStyle[props.prop] as string;
    const c = parseColor(v);
    return c ? { type: 'solid' as PaintType, color: toHex(c), alpha: 1, server: null } : { type: 'none' as PaintType, color: '#000000', alpha: 1, server: null };
  }
  const i = readPaint(doc, el, props.prop);
  if (i.type === 'solid') lastSolid[props.prop] = i.color;
  return i;
});

const ALL = [
  { value: 'none', icon: 'pn-none', title: 'No paint' }, { value: 'solid', icon: 'pn-solid', title: 'Solid colour' },
  { value: 'linear', icon: 'pn-linear', title: 'Linear gradient' }, { value: 'radial', icon: 'pn-radial', title: 'Radial gradient' },
  { value: 'pattern', icon: 'pn-pattern', title: 'Pattern' },
];
const types = computed(() => (noSel.value ? ALL.slice(0, 2) : ALL));

function setPaintValue(value: string): void {
  for (const t of targets.value) {
    doc.setStyle(t, props.prop, value, { commit: false });
    if (value === 'none') continue;
  }
}
/** Colour a gradient→solid switch should land on. */
function baseColor(): string {
  const i = info.value;
  if (i.type === 'solid') return i.color;
  if (i.server && i.type !== 'pattern') { const s = stopsOf(doc, i.server)[0]; if (s) return stopColor(s).color; }
  return lastSolid[props.prop] || (props.prop === 'fill' ? '#4a7bd6' : '#1d2b4f');
}
function setType(t: string): void {
  const type = t as PaintType;
  if (type === info.value.type) return;
  const base = baseColor();
  if (noSel.value) {
    doc.defaultStyle[props.prop] = type === 'none' ? 'none' : (lastSolid[props.prop] || base);
    return;
  }
  if (type === 'none') setPaintValue('none');
  else if (type === 'solid') {
    setPaintValue(base);
    for (const el of targets.value) doc.setStyle(el, `${props.prop}-opacity`, null, { commit: false });
  } else if (type === 'pattern') setPaintValue(`url(#${makePattern(doc, 'stripes', base).id})`);
  else {
    const g = makeGradient(doc, type, base, darker(base));
    setPaintValue(`url(#${g.id})`);
  }
  doc.commit(`${props.prop === 'fill' ? 'Fill' : 'Stroke'}: ${type}`);
}
function onSolid(hex: string, a: number): void {
  if (noSel.value) { doc.defaultStyle[props.prop] = hex; return; }
  lastSolid[props.prop] = hex;
  for (const t of targets.value) {
    doc.setStyle(t, props.prop, hex, { commit: false });
    doc.setStyle(t, `${props.prop}-opacity`, a < 1 ? Math.round(a * 1000) / 1000 : null, { commit: false });
  }
}
function onCommit(): void { if (!noSel.value) doc.commit(`Change ${props.prop}`); }
</script>

<template>
  <div class="flex flex-col gap-2">
    <Seg :model-value="info.type" :options="types" @update:model-value="setType" />
    <ColorPicker v-if="info.type === 'solid'" :color="info.color" :alpha="info.alpha" :show-alpha="!noSel" @input="onSolid" @commit="onCommit" />
    <GradientEditor v-else-if="info.type === 'linear' || info.type === 'radial'" :prop="prop" />
    <PatternEditor v-else-if="info.type === 'pattern'" :prop="prop" />
    <div v-else class="text-2xs text-pebble-text-off">No {{ prop }}</div>
  </div>
</template>
