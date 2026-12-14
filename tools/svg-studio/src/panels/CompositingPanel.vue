<script setup lang="ts">
import { computed } from 'vue';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import NumberField from './NumberField.vue';
import Row from './Row.vue';
import Section from './Section.vue';
import Slider from './Slider.vue';
import { FX_LABELS, FX_SPEC, addEffect, ownFilter, readEffects, rechain, writeEffect, type FxInfo, type FxKind } from './filters';
import { BTN, INPUT, byId, num, rawPaint, urlId, useTargets } from './util';

const { doc, targets, primary, live } = useTargets();
const has = computed(() => !!primary.value);

const opacity = live(() => (primary.value ? num(doc.getStyle(primary.value, 'opacity'), 1) : 1));
const blend = live(() => (primary.value ? (primary.value as SVGElement).style.getPropertyValue('mix-blend-mode') || 'normal' : 'normal'));
const BLENDS = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity', 'plus-lighter'];
function setBlend(v: string): void {
  for (const t of targets.value) {
    const st = (t as SVGElement).style;
    if (v === 'normal') st.removeProperty('mix-blend-mode'); else st.setProperty('mix-blend-mode', v);
    if (!st.length) t.removeAttribute('style');
  }
  doc.commit('Blend mode');
}

// ── Filters ─────────────────────────────────────────────────────────────────
const effects = live<FxInfo[]>(() => {
  const el = primary.value; if (!el) return [];
  const id = urlId(rawPaint(el, 'filter')); const f = id ? byId(doc.root, id) : null;
  return f?.localName === 'filter' ? readEffects(f) : [];
});
const ADDABLE = Object.keys(FX_LABELS) as FxKind[];
function add(e: Event): void {
  const sel = e.target as HTMLSelectElement; const kind = sel.value as FxKind; sel.value = '';
  if (!kind) return;
  for (const t of targets.value) { const f = ownFilter(doc, t, targets.value, true); if (f) addEffect(doc, f, kind); }
  doc.commit(`Add ${FX_LABELS[kind].toLowerCase()}`);
}
function each(i: number, fn: (p: Element, kind: FxKind) => void): void {
  for (const t of targets.value) {
    const f = ownFilter(doc, t, targets.value, false); if (!f) continue;
    const p = Array.from(f.children).filter((c) => c.localName.startsWith('fe'))[i];
    const info = p && readEffects(f)[i];
    if (p && info && info.kind !== 'custom') fn(p, info.kind);
  }
}
function setFx(i: number, patch: Partial<Pick<FxInfo, 'a' | 'dx' | 'dy' | 'color' | 'opacity'>>): void {
  const cur = effects.value[i]; if (!cur || cur.kind === 'custom') return;
  const v = { a: cur.a, dx: cur.dx, dy: cur.dy, color: cur.color, opacity: cur.opacity, ...patch };
  each(i, (p, kind) => writeEffect(doc, p, kind, v));
  doc.touch();
}
function removeFx(i: number): void {
  for (const t of targets.value) {
    const f = ownFilter(doc, t, targets.value, false); if (!f) continue;
    Array.from(f.children).filter((c) => c.localName.startsWith('fe'))[i]?.remove();
    rechain(f);
    if (!f.children.length) { doc.setStyle(t, 'filter', null, { commit: false }); f.remove(); }
  }
  doc.commit('Remove effect');
}
function moveFx(i: number, d: number): void {
  for (const t of targets.value) {
    const f = ownFilter(doc, t, targets.value, false); if (!f) continue;
    const prims = Array.from(f.children).filter((c) => c.localName.startsWith('fe'));
    const a = prims[i]; const b = prims[i + d]; if (!a || !b) continue;
    if (d > 0) f.insertBefore(b, a); else f.insertBefore(a, b);
    rechain(f);
  }
  doc.commit('Reorder effects');
}
const commit = (l: string) => doc.commit(l);

// ── Clip with top shape ─────────────────────────────────────────────────────
const canClip = computed(() => targets.value.length >= 2 && new Set(targets.value.map((t) => t.parentElement)).size === 1);
const clipped = live(() => !!primary.value && !!urlId(rawPaint(primary.value, 'clip-path')));
function clipWithTop(): void {
  const list = [...targets.value];
  const parent = list[0].parentElement; if (!parent) return;
  list.sort((a, b) => Array.prototype.indexOf.call(parent.children, a) - Array.prototype.indexOf.call(parent.children, b));
  const top = list.pop()!;
  const cp = doc.createEl('clipPath');
  doc.defs().appendChild(cp); doc.ensureId(cp, 'clipPath');
  parent.removeChild(top); cp.appendChild(top);
  const wrapper = doc.createEl('g', { 'clip-path': `url(#${cp.id})` });
  parent.insertBefore(wrapper, list[0]);
  for (const el of list) wrapper.appendChild(el);
  doc.select(wrapper);
  doc.commit('Clip with top shape');
}
function releaseClip(): void {
  const el = primary.value; if (!el) return;
  const id = urlId(rawPaint(el, 'clip-path')); const cp = id ? byId(doc.root, id) : null;
  (el as SVGElement).style.removeProperty('clip-path'); el.removeAttribute('clip-path');
  if (cp && el.parentNode) {
    const others = doc.root.querySelectorAll(`[clip-path="url(#${id})"]`).length;
    if (!others) { for (const c of Array.from(cp.children)) el.parentNode.insertBefore(c, el.nextSibling); cp.remove(); }
  }
  doc.commit('Release clip');
}
</script>

<template>
  <div v-if="!has" class="px-2.5 py-2 text-2xs text-pebble-text-off">Select an element.</div>
  <template v-else>
    <Section id="comp.blend" title="Blending">
      <Row label="Opacity">
        <Slider :model-value="opacity" @update:model-value="(v) => doc.setStyle(targets, 'opacity', v >= 1 ? null : Math.round(v * 1000) / 1000, { commit: false })" @commit="commit('Opacity')" />
        <NumberField :model-value="Math.round(opacity * 100)" unit="%" :min="0" :max="100" class="w-16" @update:model-value="(v) => doc.setStyle(targets, 'opacity', v >= 100 ? null : v / 100, { commit: false })" @commit="commit('Opacity')" />
      </Row>
      <Row label="Blend">
        <select :value="blend" :class="INPUT" class="flex-1" @change="setBlend(($event.target as HTMLSelectElement).value)">
          <option v-for="b in BLENDS" :key="b" :value="b">{{ b }}</option>
        </select>
      </Row>
    </Section>

    <Section id="comp.filters" title="Filters">
      <div v-for="(fx, i) in effects" :key="i" class="rounded border border-pebble-border p-1.5 flex flex-col gap-1">
        <div class="flex items-center gap-1">
          <span class="flex-1 text-2xs font-medium">{{ fx.kind === 'custom' ? fx.el.localName : FX_LABELS[fx.kind] }}</span>
          <button type="button" :class="BTN" class="!px-1" title="Move up" :disabled="i === 0" @click="moveFx(i, -1)"><StudioIcon name="chevron-up" :size="12" /></button>
          <button type="button" :class="BTN" class="!px-1" title="Move down" :disabled="i === effects.length - 1" @click="moveFx(i, 1)"><StudioIcon name="chevron-down" :size="12" /></button>
          <button type="button" :class="BTN" class="!px-1" title="Remove" @click="removeFx(i)"><StudioIcon name="x" :size="12" /></button>
        </div>
        <template v-if="fx.kind !== 'custom'">
          <Row>
            <Slider :model-value="fx.a" :min="FX_SPEC[fx.kind].min" :max="FX_SPEC[fx.kind].max" :step="FX_SPEC[fx.kind].step" @update:model-value="setFx(i, { a: $event })" @commit="commit('Edit effect')" />
            <NumberField :model-value="fx.a" :unit="FX_SPEC[fx.kind].unit" :step="FX_SPEC[fx.kind].step" class="w-20" @update:model-value="setFx(i, { a: $event })" @commit="commit('Edit effect')" />
          </Row>
          <template v-if="fx.kind === 'shadow'">
            <Row>
              <NumberField label="dx" :model-value="fx.dx" wide @update:model-value="setFx(i, { dx: $event })" @commit="commit('Edit effect')" />
              <NumberField label="dy" :model-value="fx.dy" wide @update:model-value="setFx(i, { dy: $event })" @commit="commit('Edit effect')" />
            </Row>
            <Row label="Colour">
              <input type="color" :value="fx.color" class="h-6 w-10 bg-transparent" @input="setFx(i, { color: ($event.target as HTMLInputElement).value })" @change="commit('Edit effect')" />
              <Slider :model-value="fx.opacity" @update:model-value="setFx(i, { opacity: $event })" @commit="commit('Edit effect')" />
              <span class="w-8 text-right text-2xs tabular-nums text-pebble-text-dim">{{ Math.round(fx.opacity * 100) }}%</span>
            </Row>
          </template>
        </template>
        <span v-else class="text-2xs text-pebble-text-off">Custom primitive (not editable here)</span>
      </div>
      <select :class="INPUT" value="" @change="add">
        <option value="">Add effect…</option>
        <option v-for="k in ADDABLE" :key="k" :value="k">{{ FX_LABELS[k] }}</option>
      </select>
    </Section>

    <Section id="comp.clip" title="Clip">
      <div class="flex gap-1.5">
        <button type="button" :class="BTN" class="flex-1" :disabled="!canClip" title="Uses the top shape of the selection as clip path (needs 2+ siblings)" @click="clipWithTop"><StudioIcon name="pn-clip" :size="13" /> Clip with top shape</button>
        <button type="button" :class="BTN" :disabled="!clipped" @click="releaseClip">Release</button>
      </div>
    </Section>
  </template>
</template>
