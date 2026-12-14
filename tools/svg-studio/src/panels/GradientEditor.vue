<script setup lang="ts">
/**
 * GradientEditor — stops bar (click to add, drag to move), per-stop colour picker,
 * angle (linear) / centre+radius+focus (radial), spread method, reverse.
 * Edits go to a gradient owned by the targets (cloned first if others share it).
 */
import { computed, ref, watch } from 'vue';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import ColorPicker from './ColorPicker.vue';
import NumberField from './NumberField.vue';
import Row from './Row.vue';
import { BTN, INPUT, byId, clamp, num, ownServer, r2, r4, rawPaint, toHex, parseColor, urlId, useTargets } from './util';
import { ensureOwnStops, isGradient, sortStops, stopColor, stopOffset, stopsOf, writeStop } from './paint';

const props = defineProps<{ prop: 'fill' | 'stroke' }>();
const { doc, targets, primary, live } = useTargets();

const server = live<Element | null>(() => {
  const el = primary.value; if (!el) return null;
  const id = urlId(rawPaint(el, props.prop));
  const s = id ? byId(doc.root, id) : null;
  return isGradient(s) ? s : null;
});
const isLinear = computed(() => server.value?.localName === 'linearGradient');
const stops = live(() => (server.value ? stopsOf(doc, server.value) : []));
const sel = ref(0);
watch(stops, (s) => { if (sel.value >= s.length) sel.value = Math.max(0, s.length - 1); });
const cur = live(() => { const s = stops.value[sel.value]; return s ? { ...stopColor(s), offset: stopOffset(s) } : { color: '#000000', alpha: 1, offset: 0 }; });

/** Own gradients (distinct) of all targets, cloned when shared with non-targets. */
function owned(): Element[] {
  const out = new Set<Element>();
  for (const t of targets.value) {
    const id = urlId(rawPaint(t, props.prop));
    const s = id ? byId(doc.root, id) : null;
    if (s && isGradient(s)) out.add(ownServer(doc, s, targets.value, props.prop));
  }
  return [...out];
}
function edit(fn: (g: Element) => void, o: { commit?: string } = {}): void {
  for (const g of owned()) fn(g);
  if (o.commit) doc.commit(o.commit); else doc.touch();
}
const commit = (label = 'Edit gradient') => doc.commit(label);

// ── Preview bar ────────────────────────────────────────────────────────────
const css = computed(() => {
  const parts = stops.value.map((s) => {
    const { color, alpha } = stopColor(s); const c = parseColor(color)!;
    return `rgba(${c.r},${c.g},${c.b},${alpha}) ${Math.round(stopOffset(s) * 1000) / 10}%`;
  });
  return parts.length ? `linear-gradient(to right, ${parts.join(',')})` : 'none';
});
const bar = ref<HTMLElement | null>(null);
let dragIdx = -1;
function markerDown(e: PointerEvent, i: number): void {
  e.stopPropagation();
  sel.value = i; dragIdx = i;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}
function markerMove(e: PointerEvent): void {
  if (dragIdx < 0 || !bar.value) return;
  const r = bar.value.getBoundingClientRect();
  const off = r4(clamp((e.clientX - r.left) / r.width, 0, 1));
  const i = dragIdx;
  edit((g) => { const s = ensureOwnStops(doc, g)[i]; if (s) s.setAttribute('offset', String(off)); });
}
function markerUp(e: PointerEvent): void {
  if (dragIdx < 0) return;
  (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
  const el = stops.value[dragIdx];
  edit((g) => sortStops(g), { commit: 'Move gradient stop' });
  dragIdx = -1;
  if (el) { const n = stops.value.indexOf(el); if (n >= 0) sel.value = n; }
}
function barDown(e: PointerEvent): void {
  if (!bar.value || !server.value) return;
  const r = bar.value.getBoundingClientRect();
  const off = r4(clamp((e.clientX - r.left) / r.width, 0, 1));
  // interpolate a colour from the neighbouring stops
  const list = stops.value.map((s) => ({ o: stopOffset(s), ...stopColor(s) }));
  const a = [...list].reverse().find((s) => s.o <= off) ?? list[0];
  const b = list.find((s) => s.o >= off) ?? list[list.length - 1];
  const t = b.o === a.o ? 0 : (off - a.o) / (b.o - a.o);
  const ca = parseColor(a.color)!; const cb = parseColor(b.color)!;
  const mix = toHex({ r: ca.r + (cb.r - ca.r) * t, g: ca.g + (cb.g - ca.g) * t, b: ca.b + (cb.b - ca.b) * t });
  const alpha = r2(a.alpha + (b.alpha - a.alpha) * t);
  edit((g) => {
    ensureOwnStops(doc, g);
    const s = doc.createEl('stop', { offset: off });
    writeStop(s, mix, alpha);
    g.appendChild(s); sortStops(g);
  }, { commit: 'Add gradient stop' });
  sel.value = Math.max(0, stops.value.findIndex((s) => stopOffset(s) === off));
}
function removeStop(): void {
  if (stops.value.length <= 2) return;
  const i = sel.value;
  edit((g) => { ensureOwnStops(doc, g)[i]?.remove(); }, { commit: 'Remove gradient stop' });
  sel.value = Math.max(0, i - 1);
}
function setStopColor(hex: string, a: number): void {
  const i = sel.value;
  edit((g) => { const s = ensureOwnStops(doc, g)[i]; if (s) writeStop(s, hex, a); });
}
function setOffset(pct: number): void {
  const i = sel.value;
  edit((g) => { const s = ensureOwnStops(doc, g)[i]; if (s) s.setAttribute('offset', String(r4(clamp(pct, 0, 100) / 100))); });
}
function offsetDone(): void {
  const el = stops.value[sel.value];
  edit((g) => sortStops(g), { commit: 'Edit gradient stop' });
  if (el) { const n = stops.value.indexOf(el); if (n >= 0) sel.value = n; }
}
function reverse(): void {
  edit((g) => {
    const list = ensureOwnStops(doc, g);
    for (const s of list) s.setAttribute('offset', String(r4(1 - stopOffset(s))));
    sortStops(g);
  }, { commit: 'Reverse gradient' });
  sel.value = stops.value.length - 1 - sel.value;
}

// ── Geometry of the gradient ───────────────────────────────────────────────
function frame(g: Element): { x: number; y: number; w: number; h: number } | null {
  if (g.getAttribute('gradientUnits') === 'userSpaceOnUse') return null;
  try { const b = (primary.value as SVGGraphicsElement).getBBox(); return { x: b.x, y: b.y, w: b.width || 1, h: b.height || 1 }; } catch { return { x: 0, y: 0, w: 1, h: 1 }; }
}
const co = (g: Element, n: string, d: number): number => {
  const raw = g.getAttribute(n); if (raw === null) return d;
  const v = parseFloat(raw); if (!Number.isFinite(v)) return d;
  return raw.trim().endsWith('%') ? v / 100 : v;
};
const angle = live(() => {
  const g = server.value; if (!g || !isLinear.value) return 0;
  const f = frame(g) ?? { x: 0, y: 0, w: 1, h: 1 }; const usou = !frame(g);
  const dx = (co(g, 'x2', 1) - co(g, 'x1', 0)) * (usou ? 1 : f.w);
  const dy = (co(g, 'y2', 0) - co(g, 'y1', 0)) * (usou ? 1 : f.h);
  return Math.round(((Math.atan2(dy, dx) * 180) / Math.PI) * 100) / 100;
});
function setAngle(deg: number): void {
  edit((g) => {
    const f = frame(g); const th = (deg * Math.PI) / 180; const c = Math.cos(th); const s = Math.sin(th);
    if (f) {
      const L = Math.abs(f.w * c) + Math.abs(f.h * s); const cx = f.x + f.w / 2; const cy = f.y + f.h / 2;
      const p1 = { x: cx - (c * L) / 2, y: cy - (s * L) / 2 }; const p2 = { x: cx + (c * L) / 2, y: cy + (s * L) / 2 };
      g.setAttribute('x1', String(r4((p1.x - f.x) / f.w))); g.setAttribute('y1', String(r4((p1.y - f.y) / f.h)));
      g.setAttribute('x2', String(r4((p2.x - f.x) / f.w))); g.setAttribute('y2', String(r4((p2.y - f.y) / f.h)));
    } else {
      const x1 = co(g, 'x1', 0); const y1 = co(g, 'y1', 0); const x2 = co(g, 'x2', 1); const y2 = co(g, 'y2', 0);
      const mx = (x1 + x2) / 2; const my = (y1 + y2) / 2; const L = Math.hypot(x2 - x1, y2 - y1) || 100;
      g.setAttribute('x1', String(r4(mx - (c * L) / 2))); g.setAttribute('y1', String(r4(my - (s * L) / 2)));
      g.setAttribute('x2', String(r4(mx + (c * L) / 2))); g.setAttribute('y2', String(r4(my + (s * L) / 2)));
    }
  });
}
// Radial: percent of the box when objectBoundingBox, raw units otherwise.
const radialScale = live(() => (server.value && frame(server.value) ? 100 : 1));
const rad = live(() => {
  const g = server.value; const k = radialScale.value;
  if (!g || isLinear.value) return { cx: 50, cy: 50, r: 50, fx: 50, fy: 50 };
  const cx = co(g, 'cx', 0.5); const cy = co(g, 'cy', 0.5);
  return { cx: cx * k, cy: cy * k, r: co(g, 'r', 0.5) * k, fx: co(g, 'fx', cx) * k, fy: co(g, 'fy', cy) * k };
});
function setRad(name: 'cx' | 'cy' | 'r' | 'fx' | 'fy', v: number): void {
  const k = radialScale.value;
  edit((g) => {
    if ((name === 'fx' || name === 'fy') && !g.hasAttribute(name)) { g.setAttribute('fx', String(co(g, 'cx', 0.5))); g.setAttribute('fy', String(co(g, 'cy', 0.5))); }
    g.setAttribute(name, String(r4(v / k)));
  });
}
const spread = live(() => server.value?.getAttribute('spreadMethod') || 'pad');
function setSpread(v: string): void { edit((g) => { if (v === 'pad') g.removeAttribute('spreadMethod'); else g.setAttribute('spreadMethod', v); }, { commit: 'Gradient spread' }); }
void num;
</script>

<template>
  <div v-if="server" class="flex flex-col gap-1.5">
    <!-- stops bar -->
    <div class="relative pt-0.5 pb-3.5">
      <div ref="bar" class="relative h-5 rounded border border-pebble-border cursor-copy" title="Click to add a stop"
           :style="{ background: `${css},repeating-conic-gradient(#bbb 0% 25%,#fff 0% 50%) 0 0/8px 8px` }" @pointerdown="barDown">
        <div v-for="(s, i) in stops" :key="i" class="absolute top-full -translate-x-1/2 mt-0.5 cursor-grab touch-none"
             :style="{ left: stopOffset(s) * 100 + '%' }" @pointerdown="markerDown($event, i)" @pointermove="markerMove" @pointerup="markerUp" @pointercancel="markerUp">
          <div class="w-3 h-3 rounded-sm border-2 rotate-45" :class="i === sel ? 'border-pebble-accent' : 'border-pebble-border-strong'"
               :style="{ background: stopColor(s).color }" />
        </div>
      </div>
    </div>

    <Row label="Stop">
      <NumberField :model-value="r2(cur.offset * 100)" unit="%" :min="0" :max="100" wide @update:model-value="setOffset" @commit="offsetDone" />
      <button type="button" :class="BTN" title="Remove stop" :disabled="stops.length <= 2" @click="removeStop"><StudioIcon name="trash" :size="13" /></button>
      <button type="button" :class="BTN" title="Reverse stops" @click="reverse"><StudioIcon name="pn-swap" :size="13" class="rotate-90" /></button>
    </Row>

    <template v-if="isLinear">
      <Row label="Angle">
        <NumberField :model-value="angle" unit="°" :step="1" :min="-360" :max="360" wide @update:model-value="setAngle" @commit="commit('Gradient angle')" />
      </Row>
    </template>
    <template v-else>
      <Row label="Centre">
        <NumberField label="X" :model-value="r2(rad.cx)" :unit="radialScale === 100 ? '%' : ''" :scrub="radialScale === 100 ? 1 : 1" wide @update:model-value="setRad('cx', $event)" @commit="commit('Gradient centre')" />
        <NumberField label="Y" :model-value="r2(rad.cy)" :unit="radialScale === 100 ? '%' : ''" wide @update:model-value="setRad('cy', $event)" @commit="commit('Gradient centre')" />
      </Row>
      <Row label="Radius">
        <NumberField :model-value="r2(rad.r)" :unit="radialScale === 100 ? '%' : ''" :min="0" wide @update:model-value="setRad('r', $event)" @commit="commit('Gradient radius')" />
      </Row>
      <Row label="Focus">
        <NumberField label="X" :model-value="r2(rad.fx)" :unit="radialScale === 100 ? '%' : ''" wide @update:model-value="setRad('fx', $event)" @commit="commit('Gradient focus')" />
        <NumberField label="Y" :model-value="r2(rad.fy)" :unit="radialScale === 100 ? '%' : ''" wide @update:model-value="setRad('fy', $event)" @commit="commit('Gradient focus')" />
      </Row>
    </template>
    <Row label="Spread">
      <select :value="spread" :class="INPUT" class="flex-1" @change="setSpread(($event.target as HTMLSelectElement).value)">
        <option value="pad">pad</option><option value="reflect">reflect</option><option value="repeat">repeat</option>
      </select>
    </Row>
    <ColorPicker :color="cur.color" :alpha="cur.alpha" @input="setStopColor" @commit="commit('Gradient stop colour')" />
  </div>
</template>
