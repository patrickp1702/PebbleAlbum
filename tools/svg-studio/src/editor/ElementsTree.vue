<script setup lang="ts">
/**
 * ElementsTree — outline of the whole document (defs included), self-contained
 * and prop-free (also used by the inspector's Outline panel). Selection syncs
 * both ways (click, ⌘-click toggle, shift-click range); drag rows to reorder /
 * reparent (drop on the middle of a group = inside); eye = display="none";
 * lock = data-studio-locked (not selectable on the canvas); double-click the
 * name to rename the id (references follow); delete button.
 */
import { computed, markRaw, nextTick, ref, watch } from 'vue';
import { useDocStore, isGraphic } from '@studio/stores/doc';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import { docOrder, reparent } from './geometry';
import { tagLabel } from './labels';

const doc = useDocStore();
const collapsed = ref(new Set<string>());
const list = ref<HTMLElement>();
const CONTAINERS = new Set(['svg', 'g', 'a', 'defs', 'symbol', 'clipPath', 'mask', 'pattern', 'marker', 'switch']);

interface Row { el: Element; key: string; depth: number; kids: boolean; open: boolean; hidden: boolean; locked: boolean; tag: string; id: string; text: string; isRoot: boolean }

const rows = computed<Row[]>(() => {
  void doc.rev;
  const root = doc.root;
  const out: Row[] = [];
  const walk = (el: Element, depth: number, key: string) => {
    const kids = el.children.length > 0;
    const open = !collapsed.value.has(key);
    const own = Array.from(el.childNodes).filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent || '').join('').trim();
    out.push({
      el, key, depth, kids, open,
      hidden: el !== root && doc.isHidden(el),
      locked: el !== root && el.hasAttribute('data-studio-locked'),
      tag: el === root ? 'SVG' : tagLabel(el.localName),
      id: el.id,
      text: own.length > 24 ? `${own.slice(0, 24)}…` : own,
      isRoot: el === root,
    });
    if (kids && open) Array.from(el.children).forEach((c, i) => walk(c, depth + 1, `${key}/${i}`));
  };
  walk(root, 0, 'r');
  return out;
});

const selSet = computed(() => new Set(doc.selection));

function toggleOpen(r: Row): void {
  const s = new Set(collapsed.value);
  if (s.has(r.key)) s.delete(r.key); else s.add(r.key);
  collapsed.value = s;
}

let anchor: Element | null = null;
function onRowClick(e: MouseEvent, r: Row): void {
  if (r.isRoot) { doc.focus = null; doc.clearSelection(); anchor = null; return; }
  if (e.metaKey || e.ctrlKey) { doc.select(r.el, 'toggle'); anchor = r.el; return; }
  if (e.shiftKey && anchor) {
    const i0 = rows.value.findIndex((x) => x.el === anchor), i1 = rows.value.findIndex((x) => x.el === r.el);
    if (i0 >= 0 && i1 >= 0) {
      const [a, b] = i0 < i1 ? [i0, i1] : [i1, i0];
      doc.select(rows.value.slice(a, b + 1).filter((x) => !x.isRoot).map((x) => x.el));
      return;
    }
  }
  const p = r.el.parentElement as Element | null;
  doc.focus = p && p !== doc.root && isGraphic(p) ? markRaw(p) : null;
  doc.select(r.el);
  anchor = r.el;
}

function toggleHidden(r: Row): void {
  if (r.hidden) { r.el.removeAttribute('display'); (r.el as SVGElement).style?.removeProperty('display'); if (r.el.getAttribute('style') === '') r.el.removeAttribute('style'); }
  else r.el.setAttribute('display', 'none');
  doc.commit(r.hidden ? 'Show' : 'Hide');
}
function toggleLocked(r: Row): void {
  if (r.locked) r.el.removeAttribute('data-studio-locked'); else r.el.setAttribute('data-studio-locked', '1');
  if (!r.locked) doc.select(doc.selection.filter((e) => !r.el.contains(e)));
  doc.commit(r.locked ? 'Unlock' : 'Lock');
}
function del(r: Row): void { doc.remove(r.el); }

// ── rename ──
const renaming = ref<string | null>(null);
const renameValue = ref('');
const renameError = ref('');
function startRename(r: Row): void {
  if (r.isRoot) return;
  renaming.value = r.key; renameValue.value = r.el.id; renameError.value = '';
  void nextTick(() => { const i = list.value?.querySelector<HTMLInputElement>('input[data-rename]'); i?.focus(); i?.select(); });
}
function finishRename(r: Row, ok: boolean): void {
  if (renaming.value !== r.key) return;
  const v = renameValue.value.trim();
  if (!ok || v === r.el.id) { renaming.value = null; return; }
  if (v && !/^[A-Za-z_][\w.-]*$/.test(v)) { renameError.value = 'Ids start with a letter; letters, digits, - _ . only'; return; }
  if (v && doc.root.querySelector(`#${CSS.escape(v)}`)) { renameError.value = 'That id is already used'; return; }
  const old = r.el.id;
  if (v) r.el.id = v; else r.el.removeAttribute('id');
  if (old && v) {
    // keep references working
    for (const el of Array.from(doc.root.querySelectorAll('*'))) {
      for (const a of Array.from(el.attributes)) {
        let val = a.value;
        if ((a.name === 'href' || a.name === 'xlink:href') && val === `#${old}`) val = `#${v}`;
        val = val.replace(new RegExp(`url\\(\\s*(['"]?)#${old.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1\\s*\\)`, 'g'), `url($1#${v}$1)`);
        if (val !== a.value) el.setAttributeNS(a.namespaceURI, a.name, val);
      }
    }
  }
  renaming.value = null;
  doc.commit('Rename');
}

// ── drag & drop ──
const dragging = ref<Element[]>([]);
const drop = ref<{ key: string; where: 'before' | 'after' | 'inside' } | null>(null);

function onDragStart(e: DragEvent, r: Row): void {
  if (r.isRoot) { e.preventDefault(); return; }
  dragging.value = doc.selection.includes(r.el) ? docOrder(doc.selection) : [r.el];
  e.dataTransfer?.setData('text/x-studio-tree', r.key);
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
}
function onDragOver(e: DragEvent, r: Row): void {
  if (!dragging.value.length) return;
  if (dragging.value.some((d) => d === r.el || d.contains(r.el))) { drop.value = null; return; }
  const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const f = (e.clientY - box.top) / box.height;
  let where: 'before' | 'after' | 'inside' = f < 0.3 ? 'before' : f > 0.7 ? 'after' : 'inside';
  if (where === 'inside' && !CONTAINERS.has(r.el.localName)) where = f < 0.5 ? 'before' : 'after';
  if (r.isRoot) where = 'inside';
  e.preventDefault();
  drop.value = { key: r.key, where };
}
function onDrop(e: DragEvent, r: Row): void {
  e.preventDefault();
  const d = drop.value;
  const els = dragging.value;
  drop.value = null; dragging.value = [];
  if (!d || !els.length) return;
  let parent: Element; let before: Element | null;
  if (d.where === 'inside') { parent = r.el; before = null; }
  else {
    parent = r.el.parentElement ?? doc.root;
    before = d.where === 'before' ? r.el : r.el.nextElementSibling;
    while (before && els.includes(before)) before = before.nextElementSibling;
  }
  for (const el of els) reparent(el, parent, before, doc);
  doc.select(els);
  doc.commit('Reorder');
}
function onDragEnd(): void { drop.value = null; dragging.value = []; }

// keep the selected row visible
watch(() => doc.selection, () => {
  void nextTick(() => list.value?.querySelector('[data-selected="1"]')?.scrollIntoView({ block: 'nearest' }));
});

</script>

<template>
  <div ref="list" class="h-full min-h-0 overflow-auto studio-scroll text-xs select-none py-0.5" data-elements-tree>
    <div v-for="r in rows" :key="r.key"
         class="group relative flex items-center h-[22px] pr-1 cursor-default"
         :class="[selSet.has(r.el) ? 'bg-pebble-accent/20 text-pebble-text' : 'hover:bg-pebble-hover text-pebble-text-dim', r.hidden ? 'opacity-50' : '']"
         :style="{ paddingLeft: 4 + r.depth * 14 + 'px' }"
         :data-selected="selSet.has(r.el) ? '1' : null" :data-key="r.key"
         :draggable="!r.isRoot && renaming !== r.key"
         @click="onRowClick($event, r)" @dragstart="onDragStart($event, r)" @dragover="onDragOver($event, r)" @drop="onDrop($event, r)" @dragend="onDragEnd">
      <div v-if="drop && drop.key === r.key" class="absolute left-0 right-0 pointer-events-none"
           :class="drop.where === 'inside' ? 'inset-y-0 border border-pebble-accent rounded-sm' : drop.where === 'before' ? 'top-0 h-0.5 bg-pebble-accent' : 'bottom-0 h-0.5 bg-pebble-accent'" />
      <button v-if="r.kids" type="button" class="w-4 h-4 inline-flex items-center justify-center shrink-0 text-pebble-text-off hover:text-pebble-text" :aria-label="r.open ? 'Collapse' : 'Expand'" @click.stop="toggleOpen(r)">
        <StudioIcon :name="r.open ? 'ed-caret-down' : 'ed-caret-right'" :size="12" :stroke="2" />
      </button>
      <span v-else class="w-4 shrink-0" />
      <template v-if="renaming === r.key">
        <input v-model="renameValue" data-rename class="flex-1 min-w-0 h-[18px] px-1 rounded-sm bg-pebble-bg border border-pebble-accent text-xs text-pebble-text outline-none"
               placeholder="id" @click.stop @keydown.enter.prevent="finishRename(r, true)" @keydown.esc.prevent="finishRename(r, false)" @blur="finishRename(r, true)" />
        <span v-if="renameError" class="absolute right-1 top-full z-10 text-2xs bg-pebble-danger-fill text-pebble-danger px-1 rounded">{{ renameError }}</span>
      </template>
      <span v-else class="flex-1 min-w-0 truncate" @dblclick.stop="startRename(r)" :title="r.isRoot ? 'Document' : 'Double-click to rename the id'">
        <span :class="selSet.has(r.el) ? 'text-pebble-text font-medium' : ''">{{ r.tag }}</span>
        <span v-if="r.id" class="ml-1 text-pebble-accent-soft">#{{ r.id }}</span>
        <span v-if="r.text" class="ml-1 text-pebble-text-off italic">“{{ r.text }}”</span>
      </span>
      <template v-if="!r.isRoot">
        <button type="button" class="w-5 h-5 inline-flex items-center justify-center rounded hover:bg-pebble-pressed shrink-0"
                :class="r.locked ? 'text-pebble-warning' : 'text-pebble-text-off opacity-0 group-hover:opacity-100'"
                :title="r.locked ? 'Unlock' : 'Lock (not selectable on the canvas)'" :aria-label="r.locked ? 'Unlock' : 'Lock'" data-act="lock" @click.stop="toggleLocked(r)">
          <StudioIcon :name="r.locked ? 'lock' : 'unlock'" :size="12" />
        </button>
        <button type="button" class="w-5 h-5 inline-flex items-center justify-center rounded hover:bg-pebble-pressed shrink-0"
                :class="r.hidden ? 'text-pebble-text' : 'text-pebble-text-off opacity-0 group-hover:opacity-100'"
                :title="r.hidden ? 'Show' : 'Hide'" :aria-label="r.hidden ? 'Show' : 'Hide'" data-act="eye" @click.stop="toggleHidden(r)">
          <StudioIcon :name="r.hidden ? 'eye-off' : 'eye'" :size="12" />
        </button>
        <button type="button" class="w-5 h-5 inline-flex items-center justify-center rounded hover:bg-pebble-pressed text-pebble-text-off opacity-0 group-hover:opacity-100 hover:text-pebble-danger shrink-0"
                title="Delete" aria-label="Delete" data-act="delete" @click.stop="del(r)">
          <StudioIcon name="trash" :size="12" />
        </button>
      </template>
    </div>
  </div>
</template>
