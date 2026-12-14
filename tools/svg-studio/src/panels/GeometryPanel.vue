<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import NumberField from './NumberField.vue';
import Row from './Row.vue';
import Section from './Section.vue';
import { BTN, INPUT, num, r2, useTargets, usePersisted } from './util';

const { doc, targets, primary, live } = useTargets();
const lock = usePersisted<boolean>('geo.lock', false);

const box = live(() => (targets.value.length ? doc.selectionBBox(targets.value) : null));
const rot = live(() => {
  if (targets.value.length !== 1) return 0;
  const m = (targets.value[0] as SVGGraphicsElement).transform?.baseVal?.consolidate()?.matrix;
  return m ? Math.round(((Math.atan2(m.b, m.a) * 180) / Math.PI) * 100) / 100 : 0;
});

function each(fn: (el: Element, m: DOMMatrix) => void): void { for (const t of targets.value) fn(t, new DOMMatrix()); }
function moveTo(axis: 'x' | 'y', v: number): void {
  const b = box.value; if (!b) return;
  const d = v - b[axis];
  if (!d) return;
  each((el) => doc.applyRootTransform(el, new DOMMatrix().translate(axis === 'x' ? d : 0, axis === 'y' ? d : 0)));
  doc.touch();
}
function resize(axis: 'w' | 'h', v: number): void {
  const b = box.value; if (!b || v <= 0) return;
  let sx = 1; let sy = 1;
  if (axis === 'w') { sx = v / b.width; if (lock.value) sy = sx; } else { sy = v / b.height; if (lock.value) sx = sy; }
  if (sx === 1 && sy === 1) return;
  const m = new DOMMatrix().translate(b.x, b.y).scale(sx, sy).translate(-b.x, -b.y);
  each((el) => doc.applyRootTransform(el, m));
  doc.touch();
}
function rotate(v: number): void {
  const b = box.value; if (!b) return;
  const d = v - rot.value;
  if (!d) return;
  const m = new DOMMatrix().translate(b.x + b.width / 2, b.y + b.height / 2).rotate(d).translate(-(b.x + b.width / 2), -(b.y + b.height / 2));
  each((el) => doc.applyRootTransform(el, m));
  doc.touch();
}
const done = (l: string) => doc.commit(l);

// Element-specific attributes
const FIELDS: Record<string, string[]> = {
  rect: ['x', 'y', 'width', 'height', 'rx', 'ry'], circle: ['cx', 'cy', 'r'], ellipse: ['cx', 'cy', 'rx', 'ry'],
  line: ['x1', 'y1', 'x2', 'y2'], image: ['x', 'y', 'width', 'height'], use: ['x', 'y', 'width', 'height'],
};
const attrs = computed(() => (primary.value ? FIELDS[primary.value.localName] ?? [] : []));
const attrVals = live(() => Object.fromEntries(attrs.value.map((a) => [a, primary.value ? num(primary.value.getAttribute(a)) : 0])));
function setAttr(a: string, v: number): void {
  for (const t of targets.value) if (t.localName === primary.value?.localName) t.setAttribute(a, String(v));
  doc.touch();
}

// Raw transform
const tf = ref('');
const tfFocus = ref(false);
watch([primary, () => doc.rev], () => { if (!tfFocus.value) tf.value = primary.value?.getAttribute('transform') ?? ''; }, { immediate: true });
const tfBad = computed(() => { void doc.rev; const el = primary.value as SVGGraphicsElement | null; return !!el && !!tf.value.trim() && !tfFocus.value && !el.transform?.baseVal?.numberOfItems; });
function applyTf(): void {
  tfFocus.value = false;
  const el = primary.value; if (!el) return;
  const v = tf.value.trim();
  if ((el.getAttribute('transform') ?? '') === v) return;
  if (v) el.setAttribute('transform', v); else el.removeAttribute('transform');
  doc.commit('Edit transform');
}
</script>

<template>
  <div v-if="!box" class="px-2.5 py-2 text-2xs text-pebble-text-off">Select an element.</div>
  <template v-else>
    <Section id="geo.box" title="Position & size">
      <div class="grid grid-cols-2 gap-x-2 gap-y-1.5">
        <NumberField label="X" :model-value="r2(box.x)" :step="1" @update:model-value="moveTo('x', $event)" @commit="done('Move')" />
        <NumberField label="Y" :model-value="r2(box.y)" :step="1" @update:model-value="moveTo('y', $event)" @commit="done('Move')" />
        <NumberField label="W" :model-value="r2(box.width)" :step="1" :min="0.01" @update:model-value="resize('w', $event)" @commit="done('Resize')" />
        <NumberField label="H" :model-value="r2(box.height)" :step="1" :min="0.01" @update:model-value="resize('h', $event)" @commit="done('Resize')" />
      </div>
      <Row>
        <NumberField label="∠" :model-value="rot" unit="°" :step="1" wide @update:model-value="rotate" @commit="done('Rotate')" />
        <button type="button" :class="BTN" class="!px-1.5" :title="lock ? 'Aspect locked' : 'Lock aspect ratio'" @click="lock = !lock">
          <StudioIcon :name="lock ? 'pn-lock-on' : 'pn-lock-off'" :size="13" />
        </button>
      </Row>
    </Section>
    <Section v-if="attrs.length" id="geo.attrs" :title="`${primary?.localName} attributes`">
      <div class="grid grid-cols-2 gap-x-2 gap-y-1.5">
        <NumberField v-for="a in attrs" :key="a" :label="a" :model-value="attrVals[a]" :step="1" @update:model-value="setAttr(a, $event)" @commit="done(`Edit ${a}`)" />
      </div>
    </Section>
    <Section id="geo.transform" title="Transform">
      <input v-model="tf" :class="[INPUT, tfBad ? '!border-pebble-danger' : '']" class="w-full font-mono" placeholder="translate(10 5) rotate(15)" spellcheck="false"
             @focus="tfFocus = true" @blur="applyTf" @keydown.enter="($event.target as HTMLInputElement).blur()" />
    </Section>
  </template>
</template>
