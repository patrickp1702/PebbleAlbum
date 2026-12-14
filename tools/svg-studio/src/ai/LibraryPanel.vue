<script setup lang="ts">
/**
 * LibraryPanel — Inspector → Library: the tool's own saved symbols
 * (<userData>/svg-studio/library). Save the selection (or the whole drawing) under a
 * name; click a symbol to insert it into the drawing as a <g> (sanitised, ids made
 * unique, referenced defs carried along, fitted + centred), then select it.
 */
import { computed, onMounted, ref } from 'vue';
import type { LibraryItem } from '@shared-studio/ipc';
import { studio } from '@studio/lib/api';
import { SVG_NS, matrixAttr, parseSvg, useDocStore } from '@studio/stores/doc';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import IconBtn from '@studio/ui/IconBtn.vue';
import { errText, svgDataUrl } from './aiState';

const doc = useDocStore();
const items = ref<LibraryItem[]>([]);
const name = ref('');
const error = ref('');
const busy = ref(false);
const hasSelection = computed(() => { void doc.rev; return doc.selection.length > 0; });

async function refresh(): Promise<void> {
  try { items.value = await studio.libraryList(); error.value = ''; } catch (e) { error.value = errText(e); }
}
onMounted(refresh);

function refsIn(el: Element, out: Set<string>): void {
  const scan = (node: Element) => {
    for (const a of Array.from(node.attributes)) {
      const v = a.value;
      if ((a.localName === 'href') && v.startsWith('#')) out.add(v.slice(1));
      let m: RegExpExecArray | null;
      const re = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/g;
      while ((m = re.exec(v))) out.add(m[1]);
    }
    for (const c of Array.from(node.children)) scan(c);
  };
  scan(el);
}

/** A standalone SVG of the selection (with the defs it references), viewBox = its bounds. */
function selectionSvg(): string | null {
  const els = doc.selection.filter((e) => doc.root.contains(e));
  const box = doc.selectionBBox(els);
  if (!els.length || !box || box.width <= 0 || box.height <= 0) return null;
  const pad = Math.max(box.width, box.height) * 0.02;
  const out = document.createElementNS(SVG_NS, 'svg');
  const vb = { x: box.x - pad, y: box.y - pad, w: box.width + 2 * pad, h: box.height + 2 * pad };
  out.setAttribute('xmlns', SVG_NS);
  out.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
  out.setAttribute('width', String(Math.round(vb.w * 100) / 100));
  out.setAttribute('height', String(Math.round(vb.h * 100) / 100));
  const defs = document.createElementNS(SVG_NS, 'defs');
  const wanted = new Set<string>();
  for (const el of els) {
    const clone = el.cloneNode(true) as Element;
    refsIn(clone, wanted);
    const parent = el.parentElement;
    if (parent && (parent as Element) !== doc.root) {
      const g = document.createElementNS(SVG_NS, 'g');
      const t = matrixAttr(doc.toRootMatrix(parent));
      if (t) g.setAttribute('transform', t);
      g.appendChild(clone);
      out.appendChild(g);
    } else out.appendChild(clone);
  }
  // Referenced defs (and what they reference, e.g. a gradient's href).
  const done = new Set<string>();
  const queue = [...wanted];
  while (queue.length) {
    const id = queue.shift()!;
    if (done.has(id)) continue;
    done.add(id);
    const src = doc.root.querySelector(`#${CSS.escape(id)}`);
    if (!src || els.some((e) => e === src || e.contains(src))) continue;
    const c = src.cloneNode(true) as Element;
    const more = new Set<string>(); refsIn(c, more); more.forEach((m) => queue.push(m));
    defs.appendChild(c);
  }
  if (defs.children.length) out.insertBefore(defs, out.firstChild);
  return new XMLSerializer().serializeToString(out);
}

async function save(): Promise<void> {
  if (busy.value) return;
  const svg = hasSelection.value ? selectionSvg() : doc.serialize();
  if (!svg) { error.value = 'Nothing visible is selected.'; return; }
  busy.value = true;
  try {
    await studio.librarySave(name.value.trim() || (hasSelection.value ? 'Symbol' : doc.fileName.replace(/\.svg$/i, '')), svg);
    name.value = '';
    await refresh();
  } catch (e) { error.value = errText(e); } finally { busy.value = false; }
}

/** Make every id in `scope` unique in the document; rewrite references inside `scope`. */
function uniquifyIds(scope: Element): void {
  const map = new Map<string, string>();
  for (const el of [scope, ...Array.from(scope.querySelectorAll('[id]'))]) {
    const id = el.getAttribute('id');
    if (!id) continue;
    let next = id; let n = 1;
    while (doc.root.querySelector(`#${CSS.escape(next)}`) || [...map.values()].includes(next)) next = `${id}-${n++}`;
    if (next !== id) { map.set(id, next); el.setAttribute('id', next); }
  }
  if (!map.size) return;
  const fix = (v: string) => v.replace(/url\(\s*(['"]?)#([^'")\s]+)\1\s*\)/g, (m, q, id) => (map.has(id) ? `url(#${map.get(id)})` : m));
  for (const el of [scope, ...Array.from(scope.querySelectorAll('*'))]) {
    for (const a of Array.from(el.attributes)) {
      if (a.localName === 'href' && a.value.startsWith('#') && map.has(a.value.slice(1))) a.value = `#${map.get(a.value.slice(1))}`;
      else if (a.value.includes('url(')) a.value = fix(a.value);
    }
  }
}

async function insert(item: LibraryItem): Promise<void> {
  try {
    const clean = await studio.sanitize(item.svg);
    const src = parseSvg(clean);
    const svb = src.viewBox?.baseVal;
    const iw = svb && svb.width ? svb.width : parseFloat(src.getAttribute('width') || '100') || 100;
    const ih = svb && svb.height ? svb.height : parseFloat(src.getAttribute('height') || '100') || 100;
    const ix = svb && svb.width ? svb.x : 0; const iy = svb && svb.height ? svb.y : 0;
    const g = doc.createEl('g', {});
    g.setAttribute('data-name', item.name);
    // defs → the document's <defs>; everything else → the group.
    const holder = doc.createEl('g', {});
    for (const c of Array.from(src.children)) holder.appendChild(c);
    uniquifyIds(holder);
    for (const d of Array.from(holder.querySelectorAll(':scope > defs'))) {
      const target = doc.defs();
      for (const c of Array.from(d.children)) target.appendChild(c);
      d.remove();
    }
    for (const c of Array.from(holder.childNodes)) g.appendChild(c);
    // Fit: at most half of the drawing's smaller side, centred.
    const vb = doc.viewBox();
    const s = Math.min(1, (Math.min(vb.width, vb.height) * 0.5) / Math.max(iw, ih));
    const tx = vb.x + (vb.width - iw * s) / 2 - ix * s;
    const ty = vb.y + (vb.height - ih * s) / 2 - iy * s;
    g.setAttribute('transform', s === 1 ? `translate(${+tx.toFixed(3)} ${+ty.toFixed(3)})` : `translate(${+tx.toFixed(3)} ${+ty.toFixed(3)}) scale(${+s.toFixed(5)})`);
    doc.insert(g, doc.root, null, { label: `Insert ${item.name}` });
    doc.select(g);
  } catch (e) { error.value = errText(e); }
}

async function remove(item: LibraryItem): Promise<void> {
  if (!window.confirm(`Delete “${item.name}” from the library?`)) return;
  try { await studio.libraryDelete(item.id); await refresh(); } catch (e) { error.value = errText(e); }
}
</script>

<template>
  <div class="flex-1 min-h-0 flex flex-col" data-library-panel>
    <div class="shrink-0 p-3 space-y-1.5 border-b border-pebble-border">
      <div class="flex gap-1.5">
        <input v-model="name" type="text" maxlength="80" class="pa-input flex-1 !py-1 !text-xs" :placeholder="hasSelection ? 'Name of the selection' : 'Name of the drawing'" @keydown.enter="save" />
        <button type="button" class="pa-btn !h-7 !px-2" :disabled="busy" :title="hasSelection ? 'Save the selection to the library' : 'Save the whole drawing to the library'" @click="save">
          <StudioIcon name="plus" :size="14" /> {{ hasSelection ? 'Selection' : 'Drawing' }}
        </button>
      </div>
      <p v-if="error" class="text-2xs text-pebble-danger">{{ error }}</p>
    </div>
    <div class="flex-1 min-h-0 overflow-y-auto studio-scroll p-3">
      <p v-if="!items.length" class="pa-hint text-center pt-4">No saved symbols yet.</p>
      <div v-else class="grid grid-cols-3 gap-2">
        <div v-for="it in items" :key="it.id" class="group relative">
          <button type="button" class="pa-tile w-full aspect-square p-1.5 flex items-center justify-center bg-white" :title="`Insert “${it.name}”`" @click="insert(it)">
            <img :src="svgDataUrl(it.svg)" :alt="it.name" class="max-w-full max-h-full object-contain" />
          </button>
          <div class="mt-0.5 text-2xs text-pebble-text-dim truncate text-center">{{ it.name }}</div>
          <IconBtn icon="trash" label="Delete" :size="13" class="!w-6 !h-6 absolute top-0.5 right-0.5 opacity-0 group-hover:opacity-100 bg-pebble-surface/90" @click="remove(it)" />
        </div>
      </div>
    </div>
  </div>
</template>
