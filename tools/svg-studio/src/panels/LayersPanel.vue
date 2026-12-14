<script setup lang="ts">
/** Layers (top-level <g>), definitions (gradients, patterns, filters, …) and the reference image. */
import { computed, nextTick, ref } from 'vue';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import { markRaw } from 'vue';
import Row from './Row.vue';
import Section from './Section.vue';
import Slider from './Slider.vue';
import { BTN, INPUT, byId, refsTo, useTargets } from './util';
import { stopColor, stopOffset, stopsOf } from './paint';

const { doc, live } = useTargets();

// ── Layers ─────────────────────────────────────────────────────────────────
const layers = live(() => Array.from(doc.root.children).filter((c) => c.localName === 'g').reverse());
const name = (g: Element, i: number) => g.id || `Layer ${layers.value.length - i}`;
const hidden = (g: Element) => g.getAttribute('display') === 'none' || (g as SVGElement).style.display === 'none';
const locked = (g: Element) => g.getAttribute('data-studio-locked') === '1';
const isCurrent = (g: Element) => doc.focus === g;
const editing = ref<Element | null>(null);
const editText = ref('');

function addLayer(): void {
  const ids = layers.value.map((g) => g.id);
  let n = layers.value.length + 1; while (ids.includes(`Layer ${n}`)) n++;
  const g = doc.createEl('g', { id: `Layer ${n}`.replace(/ /g, '-') });
  doc.root.appendChild(g);
  doc.focus = markRaw(g);
  doc.commit('Add layer');
}
function setCurrent(g: Element): void { doc.focus = doc.focus === g ? null : markRaw(g); doc.touch(); }
function toggleHidden(g: Element): void {
  (g as SVGElement).style.removeProperty('display'); if (!(g as SVGElement).style.length) g.removeAttribute('style');
  if (hidden(g)) g.removeAttribute('display'); else g.setAttribute('display', 'none');
  doc.commit(hidden(g) ? 'Hide layer' : 'Show layer');
}
function toggleLock(g: Element): void {
  if (locked(g)) g.removeAttribute('data-studio-locked'); else g.setAttribute('data-studio-locked', '1');
  doc.commit(locked(g) ? 'Lock layer' : 'Unlock layer');
}
function move(g: Element, dir: 1 | -1): void {
  // list is top-first; "up" = later in document order
  if (dir === 1) { const nx = g.nextElementSibling; if (!nx) return; doc.root.insertBefore(nx, g); }
  else { const pv = g.previousElementSibling; if (!pv) return; doc.root.insertBefore(g, pv); }
  doc.commit('Reorder layer');
}
function remove(g: Element): void { doc.remove(g, { label: 'Delete layer' }); }
function startRename(g: Element, i: number): void { editing.value = g; editText.value = name(g, i); nextTick(() => (document.getElementById('pn-layer-edit') as HTMLInputElement | null)?.select()); }
function endRename(): void {
  const g = editing.value; editing.value = null;
  if (!g) return;
  const v = editText.value.trim().replace(/\s+/g, '-');
  if (!v || v === g.id) return;
  if (doc.root.querySelector(`#${CSS.escape(v)}`) && doc.root.querySelector(`#${CSS.escape(v)}`) !== g) { doc.setStatus(`Id "${v}" already exists`); return; }
  g.id = v; doc.commit('Rename layer');
}
function moveSelectionHere(g: Element): void {
  const sel = doc.selection.filter((e) => e !== g && !e.contains(g));
  if (!sel.length) return;
  for (const e of sel) g.appendChild(e);
  doc.commit('Move to layer');
}

// ── Defs ───────────────────────────────────────────────────────────────────
const KINDS: { tag: string; label: string }[] = [
  { tag: 'linearGradient', label: 'Linear gradients' }, { tag: 'radialGradient', label: 'Radial gradients' }, { tag: 'pattern', label: 'Patterns' },
  { tag: 'filter', label: 'Filters' }, { tag: 'clipPath', label: 'Clip paths' }, { tag: 'mask', label: 'Masks' }, { tag: 'symbol', label: 'Symbols' }, { tag: 'marker', label: 'Markers' },
];
const defs = live(() => {
  const out: { tag: string; label: string; items: { el: Element; id: string; uses: number }[] }[] = [];
  for (const k of KINDS) {
    const items = Array.from(doc.root.querySelectorAll(k.tag)).map((el) => ({ el, id: el.id, uses: el.id ? refsTo(doc.root, el.id).filter((r) => !el.contains(r.el)).length : 0 }));
    if (items.length) out.push({ ...k, items });
  }
  return out;
});
const unusedCount = computed(() => defs.value.reduce((n, g) => n + g.items.filter((i) => !i.uses).length, 0));
function removeDef(el: Element): void { el.remove(); doc.commit(`Delete ${el.localName}`); }
function cleanup(): void {
  let removed = 0; let again = true;
  while (again) {
    again = false;
    for (const k of KINDS) for (const el of Array.from(doc.root.querySelectorAll(k.tag))) {
      if (!el.isConnected) continue;
      if (!el.id || !refsTo(doc.root, el.id).filter((r) => !el.contains(r.el)).length) { el.remove(); removed++; again = true; }
    }
  }
  // empty <defs>
  doc.root.querySelectorAll('defs').forEach((d) => { if (!d.children.length) d.remove(); });
  if (removed) doc.commit(`Remove ${removed} unused definition${removed > 1 ? 's' : ''}`);
}
function preview(el: Element): string | null {
  if (el.localName !== 'linearGradient' && el.localName !== 'radialGradient') return null;
  const stops = stopsOf(doc, el).map((s) => `${stopColor(s).color} ${Math.round(stopOffset(s) * 100)}%`);
  if (!stops.length) return null;
  return el.localName === 'linearGradient' ? `linear-gradient(to right, ${stops.join(',')})` : `radial-gradient(circle, ${stops.join(',')})`;
}
function selectUsers(el: Element): void {
  const users = refsTo(doc.root, el.id).map((r) => r.el).filter((e) => !el.contains(e) && !e.closest('defs'));
  if (users.length) doc.select(users);
}
void byId;

// ── Reference image ────────────────────────────────────────────────────────
const ref_ = computed(() => doc.reference);
</script>

<template>
  <Section id="lay.layers" title="Layers">
    <template #actions><button type="button" :class="BTN" class="!h-5 !px-1" title="Add layer" @click="addLayer"><StudioIcon name="plus" :size="12" /></button></template>
    <div v-if="!layers.length" class="text-2xs text-pebble-text-off">No layers yet. Top-level groups appear here.</div>
    <div v-for="(g, i) in layers" :key="i" class="group flex items-center gap-0.5 rounded px-1 h-7 border"
         :class="isCurrent(g) ? 'border-pebble-accent bg-pebble-hover' : 'border-transparent hover:bg-pebble-hover'">
      <button type="button" class="p-1 text-pebble-text-dim hover:text-pebble-text" :title="hidden(g) ? 'Show' : 'Hide'" @click="toggleHidden(g)"><StudioIcon :name="hidden(g) ? 'eye-off' : 'eye'" :size="13" /></button>
      <button type="button" class="p-1 hover:text-pebble-text" :class="locked(g) ? 'text-pebble-accent' : 'text-pebble-text-dim'" :title="locked(g) ? 'Unlock' : 'Lock'" @click="toggleLock(g)"><StudioIcon :name="locked(g) ? 'pn-lock-on' : 'pn-lock-off'" :size="13" /></button>
      <input v-if="editing === g" id="pn-layer-edit" v-model="editText" :class="INPUT" class="flex-1 !h-5" @blur="endRename" @keydown.enter="endRename" @keydown.esc="editing = null" />
      <button v-else type="button" class="flex-1 min-w-0 text-left text-2xs truncate px-1" :class="[hidden(g) ? 'opacity-50' : '', isCurrent(g) ? 'font-medium' : '']"
              :title="isCurrent(g) ? 'Current layer (click to leave)' : 'Make current layer'" @click="setCurrent(g)" @dblclick="startRename(g, i)">{{ name(g, i) }} <span class="text-pebble-text-off">({{ g.children.length }})</span></button>
      <div class="hidden group-hover:flex items-center">
        <button type="button" class="p-0.5 text-pebble-text-dim hover:text-pebble-text" title="Move selection here" @click="moveSelectionHere(g)"><StudioIcon name="arrow-down" :size="12" /></button>
        <button type="button" class="p-0.5 text-pebble-text-dim hover:text-pebble-text" title="Raise" :disabled="i === 0" @click="move(g, 1)"><StudioIcon name="chevron-up" :size="12" /></button>
        <button type="button" class="p-0.5 text-pebble-text-dim hover:text-pebble-text" title="Lower" :disabled="i === layers.length - 1" @click="move(g, -1)"><StudioIcon name="chevron-down" :size="12" /></button>
        <button type="button" class="p-0.5 text-pebble-text-dim hover:text-pebble-danger" title="Delete layer" @click="remove(g)"><StudioIcon name="trash" :size="12" /></button>
      </div>
    </div>
    <div v-if="layers.length" class="text-2xs text-pebble-text-off">Click = current layer (new shapes go there) · double-click = rename</div>
  </Section>

  <Section id="lay.defs" title="Definitions">
    <template #actions><button type="button" :class="BTN" class="!h-5 !px-1.5" :disabled="!unusedCount" title="Remove unused definitions" @click="cleanup">Clean up ({{ unusedCount }})</button></template>
    <div v-if="!defs.length" class="text-2xs text-pebble-text-off">No gradients, patterns, filters or clip paths.</div>
    <div v-for="grp in defs" :key="grp.tag" class="flex flex-col gap-0.5">
      <div class="text-2xs text-pebble-text-dim">{{ grp.label }}</div>
      <div v-for="it in grp.items" :key="it.id + it.el.localName + grp.items.indexOf(it)" class="flex items-center gap-1.5 h-6 px-1 rounded hover:bg-pebble-hover">
        <span class="w-8 h-4 rounded-sm border border-pebble-border shrink-0 overflow-hidden"
              :style="preview(it.el) ? { background: preview(it.el)! } : undefined">
          <svg v-if="it.el.localName === 'pattern' && it.id" width="32" height="16"><rect width="32" height="16" :fill="`url(#${it.id})`" /></svg>
        </span>
        <button type="button" class="flex-1 min-w-0 text-left text-2xs truncate" :title="it.uses ? 'Select users' : ''" @click="it.uses && selectUsers(it.el)">{{ it.id || '(no id)' }}</button>
        <span class="text-2xs tabular-nums" :class="it.uses ? 'text-pebble-text-dim' : 'text-pebble-warning'" :title="it.uses ? `${it.uses} use(s)` : 'Unused'">{{ it.uses || 'unused' }}</span>
        <button type="button" class="p-0.5 text-pebble-text-dim hover:text-pebble-danger" title="Delete" @click="removeDef(it.el)"><StudioIcon name="trash" :size="12" /></button>
      </div>
    </div>
  </Section>

  <Section v-if="ref_" id="lay.ref" title="Reference image">
    <Row label="Visible">
      <input type="checkbox" :checked="ref_.visible" @change="doc.reference = { ...ref_!, visible: ($event.target as HTMLInputElement).checked }" />
      <button type="button" :class="BTN" class="ml-auto" @click="doc.reference = null"><StudioIcon name="trash" :size="12" /> Remove</button>
    </Row>
    <Row label="Opacity"><Slider :model-value="ref_.opacity" @update:model-value="doc.reference = { ...ref_!, opacity: $event }" /></Row>
  </Section>
</template>
