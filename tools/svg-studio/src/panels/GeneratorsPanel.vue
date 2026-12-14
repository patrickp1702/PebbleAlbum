<script setup lang="ts">
/**
 * Generators (polygon/star, spiral, line grid, radial repeat, linear array) with a live
 * preview in the document, plus document settings (size, units, canvas colour, snapping).
 * The preview elements carry `data-studio-preview` and are removed before anything is committed.
 */
import { computed, markRaw, onBeforeUnmount, reactive, ref, watch } from 'vue';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import NumberField from './NumberField.vue';
import Row from './Row.vue';
import Section from './Section.vue';
import Seg from './Seg.vue';
import { BTN, BTN_ACCENT, INPUT, parseColor, r2, r4, useTargets, usePersisted } from './util';

const { doc } = useTargets();

const kind = usePersisted<string>('gen.kind', 'polygon');
const KINDS = [
  { value: 'polygon', icon: 'pn-star', title: 'Polygon / star' }, { value: 'spiral', icon: 'pn-spiral', title: 'Spiral' },
  { value: 'grid', icon: 'pn-grid-lines', title: 'Grid of lines' }, { value: 'radial', icon: 'pn-radial-rep', title: 'Radial repeat of selection' },
  { value: 'array', icon: 'pn-array', title: 'Linear array of selection' },
];
const vb = () => doc.viewBox();
const unit0 = () => Math.min(vb().width, vb().height);
const p = reactive({
  sides: 5, star: true, inner: 0.5, round: 0, radius: 0,
  turns: 4, spacing: 0,
  cols: 6, rows: 6, cell: 0,
  count: 8, around: 'artboard',
  acols: 3, arows: 3, gapx: 10, gapy: 10,
});
const radius = computed({ get: () => p.radius || r2(unit0() * 0.35), set: (v) => { p.radius = v; } });
const spacing = computed({ get: () => p.spacing || r2(unit0() * 0.05), set: (v) => { p.spacing = v; } });
const cell = computed({ get: () => p.cell || r2(unit0() * 0.08), set: (v) => { p.cell = v; } });

const needsSel = computed(() => kind.value === 'radial' || kind.value === 'array');
const hasSel = computed(() => doc.selection.length > 0);

function style(fill: boolean): Record<string, string | number> {
  const ds = doc.defaultStyle;
  const stroke = ds.stroke && ds.stroke !== 'none' ? ds.stroke : '#1d2b4f';
  return fill ? { fill: ds.fill || 'none', stroke: ds.stroke || 'none', 'stroke-width': ds.strokeWidth } : { fill: 'none', stroke, 'stroke-width': ds.strokeWidth || 2 };
}
const f = (n: number) => String(r4(n));

function polygonPath(): string {
  const { cx, cy } = centre(); const R = radius.value;
  const n = Math.max(3, Math.round(p.sides));
  const pts: [number, number][] = [];
  const total = p.star ? n * 2 : n;
  for (let i = 0; i < total; i++) {
    const r = p.star && i % 2 ? R * p.inner : R;
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / total;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  if (p.round <= 0) return `M${pts.map(([x, y]) => `${f(x)} ${f(y)}`).join('L')}Z`;
  const corner = pts.map((v, i) => {
    const pr = pts[(i + total - 1) % total]; const nx = pts[(i + 1) % total];
    const l1 = Math.hypot(pr[0] - v[0], pr[1] - v[1]); const l2 = Math.hypot(nx[0] - v[0], nx[1] - v[1]);
    const r = p.round * 0.5 * Math.min(l1, l2);
    return { a: [v[0] + ((pr[0] - v[0]) / l1) * r, v[1] + ((pr[1] - v[1]) / l1) * r], v, b: [v[0] + ((nx[0] - v[0]) / l2) * r, v[1] + ((nx[1] - v[1]) / l2) * r] };
  });
  let d = `M${f(corner[0].b[0])} ${f(corner[0].b[1])}`;
  for (let i = 1; i < total; i++) { const c = corner[i]; d += `L${f(c.a[0])} ${f(c.a[1])}Q${f(c.v[0])} ${f(c.v[1])} ${f(c.b[0])} ${f(c.b[1])}`; }
  const c0 = corner[0];
  return `${d}L${f(c0.a[0])} ${f(c0.a[1])}Q${f(c0.v[0])} ${f(c0.v[1])} ${f(c0.b[0])} ${f(c0.b[1])}Z`;
}
function spiralPath(): string {
  const { cx, cy } = centre();
  const steps = Math.max(8, Math.round(p.turns * 72));
  const pts: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const th = (i / steps) * p.turns * 2 * Math.PI;
    const r = (spacing.value * th) / (2 * Math.PI);
    pts.push(`${f(cx + r * Math.cos(th))} ${f(cy + r * Math.sin(th))}`);
  }
  return `M${pts.join('L')}`;
}
function gridPath(): string {
  const { cx, cy } = centre(); const c = cell.value; const w = p.cols * c; const h = p.rows * c;
  const x0 = cx - w / 2; const y0 = cy - h / 2; const d: string[] = [];
  for (let i = 0; i <= p.cols; i++) d.push(`M${f(x0 + i * c)} ${f(y0)}V${f(y0 + h)}`);
  for (let j = 0; j <= p.rows; j++) d.push(`M${f(x0)} ${f(y0 + j * c)}H${f(x0 + w)}`);
  return d.join('');
}
function centre(): { cx: number; cy: number } { const v = vb(); return { cx: v.x + v.width / 2, cy: v.y + v.height / 2 }; }

// ── building ───────────────────────────────────────────────────────────────
function sortedSelection(): Element[] {
  return [...doc.selection].filter((e) => e.parentElement).sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
}
function cloneAfter(src: Element, last: Map<Element, Element>): Element {
  const c = src.cloneNode(true) as Element;
  c.removeAttribute('id'); c.querySelectorAll('[id]').forEach((e) => e.removeAttribute('id'));
  const after = last.get(src) ?? src;
  after.parentNode!.insertBefore(c, after.nextSibling);
  last.set(src, c);
  return markRaw(c);
}
/** Create + insert the generated elements. Returns them (empty when nothing can be built). */
function build(): Element[] {
  if (kind.value === 'polygon' || kind.value === 'spiral' || kind.value === 'grid') {
    const d = kind.value === 'polygon' ? polygonPath() : kind.value === 'spiral' ? spiralPath() : gridPath();
    const el = doc.createEl('path', { d, ...style(kind.value === 'polygon') });
    if (kind.value !== 'polygon' && (!doc.defaultStyle.strokeWidth)) el.setAttribute('stroke-width', '2');
    (doc.focus ?? doc.root).appendChild(el);
    return [el];
  }
  const sel = sortedSelection();
  if (!sel.length) return [];
  const out: Element[] = []; const last = new Map<Element, Element>();
  if (kind.value === 'radial') {
    const b = doc.selectionBBox(sel); if (!b) return [];
    const c = p.around === 'artboard' ? centre() : { cx: b.x + b.width / 2, cy: b.y + b.height / 2 };
    const n = Math.max(2, Math.round(p.count));
    for (let i = 1; i < n; i++) {
      const m = new DOMMatrix().translate(c.cx, c.cy).rotate((360 * i) / n).translate(-c.cx, -c.cy);
      for (const s of sel) { const cl = cloneAfter(s, last); doc.applyRootTransform(cl, m); out.push(cl); }
    }
  } else {
    const b = doc.selectionBBox(sel); if (!b) return [];
    const cols = Math.max(1, Math.round(p.acols)); const rows = Math.max(1, Math.round(p.arows));
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      if (!r && !c) continue;
      const m = new DOMMatrix().translate(c * (b.width + p.gapx), r * (b.height + p.gapy));
      for (const s of sel) { const cl = cloneAfter(s, last); doc.applyRootTransform(cl, m); out.push(cl); }
    }
  }
  return out;
}

// ── preview ────────────────────────────────────────────────────────────────
const previewOn = usePersisted<boolean>('gen.preview', true);
let preview: Element[] = [];
function clearPreview(touch = true): void {
  if (!preview.length) return;
  for (const e of preview) e.remove();
  preview = [];
  if (touch) doc.touch();
}
let suppress = false;
function refreshPreview(): void {
  clearPreview(false);
  if (suppress) { suppress = false; doc.touch(); return; }
  if (previewOn.value && (!needsSel.value || hasSel.value)) {
    preview = build();
    for (const e of preview) e.setAttribute('data-studio-preview', '1');
  }
  doc.touch();
}
watch([kind, previewOn, () => ({ ...p }), () => doc.selection, () => doc.defaultStyle.fill], refreshPreview, { immediate: true, deep: true });
watch(() => doc.root, () => { preview = []; });
onBeforeUnmount(() => clearPreview());

function insert(): void {
  clearPreview(false);
  const els = build();
  if (!els.length) { doc.setStatus(needsSel.value ? 'Select something to repeat first' : ''); doc.touch(); return; }
  suppress = true;
  doc.select(els);
  doc.commit(`Generate ${KINDS.find((k) => k.value === kind.value)?.title.toLowerCase() ?? kind.value}`);
  preview = [];
}

// ── Document settings ──────────────────────────────────────────────────────
const UNITS: Record<string, number> = { px: 1, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, pt: 96 / 72 };
const unit = usePersisted<string>('doc.unit', 'px');
const size = computed(() => { void doc.rev; const v = vb(); return { w: v.width / UNITS[unit.value], h: v.height / UNITS[unit.value] }; });
function setSize(axis: 'w' | 'h', val: number): void {
  if (val <= 0) return;
  const v = vb(); const px = Math.round(val * UNITS[unit.value] * 1000) / 1000;
  const nw = axis === 'w' ? px : v.width; const nh = axis === 'h' ? px : v.height;
  doc.root.setAttribute('viewBox', `${v.x} ${v.y} ${r4(nw)} ${r4(nh)}`);
  doc.root.setAttribute('width', String(r4(nw))); doc.root.setAttribute('height', String(r4(nh)));
  doc.touch();
}
const bg = usePersisted<string>('canvasBg', '');
watch(bg, (v) => { if (v) document.documentElement.style.setProperty('--studio-canvas-bg', v); else document.documentElement.style.removeProperty('--studio-canvas-bg'); }, { immediate: true });
const bgHex = computed(() => { const c = parseColor(bg.value); return c ? `#${[c.r, c.g, c.b].map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}` : '#ffffff'; });
const sn = computed(() => doc.snapping);
const done = (l: string) => doc.commit(l);
void ref; void INPUT;
</script>

<template>
  <Section id="gen.gen" title="Generators">
    <Seg v-model="kind" :options="KINDS" />
    <template v-if="kind === 'polygon'">
      <Row label="Sides"><NumberField :model-value="p.sides" :min="3" :max="60" :step="1" :precision="0" wide @update:model-value="p.sides = $event" /></Row>
      <Row label="Radius"><NumberField :model-value="radius" :min="1" wide @update:model-value="radius = $event" /></Row>
      <Row label=""><label class="flex items-center gap-2 text-2xs text-pebble-text-dim"><input v-model="p.star" type="checkbox" /> Star</label></Row>
      <Row v-if="p.star" label="Inner"><NumberField :model-value="p.inner" :min="0.05" :max="0.95" :step="0.05" wide @update:model-value="p.inner = $event" /></Row>
      <Row label="Round"><NumberField :model-value="p.round" :min="0" :max="1" :step="0.05" wide @update:model-value="p.round = $event" /></Row>
    </template>
    <template v-else-if="kind === 'spiral'">
      <Row label="Turns"><NumberField :model-value="p.turns" :min="0.5" :max="40" :step="0.5" wide @update:model-value="p.turns = $event" /></Row>
      <Row label="Spacing"><NumberField :model-value="spacing" :min="0.5" wide @update:model-value="spacing = $event" /></Row>
    </template>
    <template v-else-if="kind === 'grid'">
      <Row label="Columns"><NumberField :model-value="p.cols" :min="1" :max="100" :precision="0" wide @update:model-value="p.cols = $event" /></Row>
      <Row label="Rows"><NumberField :model-value="p.rows" :min="1" :max="100" :precision="0" wide @update:model-value="p.rows = $event" /></Row>
      <Row label="Cell"><NumberField :model-value="cell" :min="1" wide @update:model-value="cell = $event" /></Row>
    </template>
    <template v-else-if="kind === 'radial'">
      <Row label="Copies"><NumberField :model-value="p.count" :min="2" :max="120" :precision="0" wide @update:model-value="p.count = $event" /></Row>
      <Row label="Around"><Seg v-model="p.around" :options="[{ value: 'artboard', label: 'Artboard' }, { value: 'selection', label: 'Selection' }]" /></Row>
    </template>
    <template v-else>
      <Row label="Columns"><NumberField :model-value="p.acols" :min="1" :max="60" :precision="0" wide @update:model-value="p.acols = $event" /></Row>
      <Row label="Rows"><NumberField :model-value="p.arows" :min="1" :max="60" :precision="0" wide @update:model-value="p.arows = $event" /></Row>
      <Row label="Gap"><NumberField label="X" :model-value="p.gapx" wide @update:model-value="p.gapx = $event" /><NumberField label="Y" :model-value="p.gapy" wide @update:model-value="p.gapy = $event" /></Row>
    </template>
    <div v-if="needsSel && !hasSel" class="text-2xs text-pebble-warning">Select the element(s) to repeat.</div>
    <div class="flex items-center gap-2">
      <label class="flex items-center gap-1.5 text-2xs text-pebble-text-dim"><input v-model="previewOn" type="checkbox" /> Preview</label>
      <button type="button" :class="BTN_ACCENT" class="ml-auto" :disabled="needsSel && !hasSel" @click="insert"><StudioIcon name="plus" :size="13" /> {{ needsSel ? 'Apply' : 'Insert' }}</button>
    </div>
  </Section>

  <Section id="gen.doc" title="Document">
    <Row label="Size">
      <NumberField label="W" :model-value="r2(size.w)" :min="0.01" wide @update:model-value="setSize('w', $event)" @commit="done('Resize document')" />
      <NumberField label="H" :model-value="r2(size.h)" :min="0.01" wide @update:model-value="setSize('h', $event)" @commit="done('Resize document')" />
      <select v-model="unit" :class="INPUT" class="w-12"><option v-for="(_, u) in UNITS" :key="u" :value="u">{{ u }}</option></select>
    </Row>
    <div class="text-2xs text-pebble-text-off">Content is not scaled when the size changes.</div>
    <Row label="Canvas">
      <input type="color" :value="bgHex" class="h-6 w-10 bg-transparent" @input="bg = ($event.target as HTMLInputElement).value" />
      <button type="button" :class="BTN" :disabled="!bg" @click="bg = ''">Reset</button>
      <span class="text-2xs text-pebble-text-off">view only</span>
    </Row>
  </Section>

  <Section id="gen.snap" title="Snapping">
    <label class="flex items-center gap-2 text-2xs text-pebble-text-dim"><input v-model="sn.enabled" type="checkbox" /> Snapping on</label>
    <label class="flex items-center gap-2 text-2xs text-pebble-text-dim"><input v-model="sn.grid" type="checkbox" /> Grid</label>
    <Row label="Grid size"><NumberField :model-value="sn.gridSize" :min="1" wide @update:model-value="sn.gridSize = $event" /></Row>
    <label class="flex items-center gap-2 text-2xs text-pebble-text-dim"><input v-model="sn.objects" type="checkbox" /> Objects</label>
    <label class="flex items-center gap-2 text-2xs text-pebble-text-dim"><input v-model="sn.guides" type="checkbox" /> Artboard guides</label>
    <label class="flex items-center gap-2 text-2xs text-pebble-text-dim"><input v-model="sn.pixel" type="checkbox" /> Whole units</label>
  </Section>
</template>
