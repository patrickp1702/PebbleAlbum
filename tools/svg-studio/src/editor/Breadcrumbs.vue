<script setup lang="ts">
/** Breadcrumb chips over the canvas: SVG › … › selected element. Click selects that ancestor. */
import { markRaw } from 'vue';
import { useDocStore } from '@studio/stores/doc';
import { elementLabel } from './labels';

const doc = useDocStore();

function pick(el: Element): void {
  if (el === doc.root) { doc.focus = null; doc.clearSelection(); return; }
  const p = el.parentElement as Element | null;
  doc.focus = p && p !== doc.root && (p.localName === 'g' || p.localName === 'a' || p.localName === 'svg') ? markRaw(p) : null;
  doc.select(el);
}
</script>

<template>
  <div class="flex items-center gap-0.5 text-2xs select-none" data-ui>
    <template v-for="(el, i) in doc.breadcrumbs" :key="i">
      <span v-if="i > 0" class="text-pebble-text-off px-0.5">›</span>
      <button type="button" class="px-2 h-5 rounded-full border transition-colors"
              :class="i === doc.breadcrumbs.length - 1 ? 'bg-pebble-accent text-pebble-on-accent border-transparent' : 'bg-pebble-surface/90 text-pebble-text-dim border-pebble-border hover:text-pebble-text hover:bg-pebble-hover'"
              :title="`<${el.localName}>`" @click="pick(el)">{{ elementLabel(el, doc.root) }}</button>
    </template>
  </div>
</template>
