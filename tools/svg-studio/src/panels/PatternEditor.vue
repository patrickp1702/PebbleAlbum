<script setup lang="ts">
/** PatternEditor — preset, colour, background, tile size and angle of a generated <pattern>. */
import { computed } from 'vue';
import ColorPicker from './ColorPicker.vue';
import NumberField from './NumberField.vue';
import Row from './Row.vue';
import Seg from './Seg.vue';
import { byId, ownServer, rawPaint, urlId, useTargets } from './util';
import { fillPattern, readPattern, type PatternKind } from './paint';

const props = defineProps<{ prop: 'fill' | 'stroke' }>();
const { doc, targets, primary, live } = useTargets();

const server = live<Element | null>(() => {
  const el = primary.value; if (!el) return null;
  const id = urlId(rawPaint(el, props.prop));
  const s = id ? byId(doc.root, id) : null;
  return s?.localName === 'pattern' ? s : null;
});
const p = live(() => (server.value ? readPattern(server.value) : null));
const KINDS = [
  { value: 'stripes', label: 'Stripes' }, { value: 'dots', label: 'Dots' },
  { value: 'checker', label: 'Checker' }, { value: 'hatch', label: 'Hatch' },
];
function owned(): Element[] {
  const out = new Set<Element>();
  for (const t of targets.value) {
    const id = urlId(rawPaint(t, props.prop));
    const s = id ? byId(doc.root, id) : null;
    if (s?.localName === 'pattern') out.add(ownServer(doc, s, targets.value, props.prop));
  }
  return [...out];
}
function change(patch: Partial<NonNullable<typeof p.value>>, commit?: string): void {
  const base = p.value; if (!base) return;
  const next = { ...base, ...patch };
  if (next.kind === 'custom') next.kind = 'stripes';
  for (const s of owned()) fillPattern(doc, s, next);
  if (commit) doc.commit(commit); else doc.touch();
}
const bgOn = computed(() => !!p.value?.bg);
</script>

<template>
  <div v-if="p" class="flex flex-col gap-1.5">
    <Seg :model-value="p.kind === 'custom' ? null : p.kind" :options="KINDS" @update:model-value="change({ kind: $event as PatternKind }, 'Pattern preset')" />
    <Row label="Size"><NumberField :model-value="p.size" :min="2" :max="400" wide @update:model-value="change({ size: $event })" @commit="doc.commit('Pattern size')" /></Row>
    <Row label="Angle"><NumberField :model-value="p.angle" unit="°" :min="-360" :max="360" wide @update:model-value="change({ angle: $event })" @commit="doc.commit('Pattern angle')" /></Row>
    <Row label="Back">
      <input type="checkbox" :checked="bgOn" @change="change({ bg: ($event.target as HTMLInputElement).checked ? '#ffffff' : null }, 'Pattern background')" />
      <input v-if="bgOn" type="color" :value="p.bg ?? '#ffffff'" class="h-6 w-10 bg-transparent" @input="change({ bg: ($event.target as HTMLInputElement).value })" @change="doc.commit('Pattern background')" />
    </Row>
    <ColorPicker :color="p.fg" :show-alpha="false" @input="(h) => change({ fg: h })" @commit="doc.commit('Pattern colour')" />
  </div>
</template>
