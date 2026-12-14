<script setup lang="ts">
import { computed } from 'vue';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import { BTN } from './util';
import { useDocStore } from '@studio/stores/doc';

const doc = useDocStore();
const h = computed(() => doc.historyList);
</script>

<template>
  <div class="flex items-center gap-1 px-2.5 py-2 border-b border-pebble-border">
    <button type="button" :class="BTN" :disabled="!doc.canUndo" @click="doc.undo()"><StudioIcon name="undo" :size="13" /> Undo</button>
    <button type="button" :class="BTN" :disabled="!doc.canRedo" @click="doc.redo()"><StudioIcon name="redo" :size="13" /> Redo</button>
    <span class="ml-auto text-2xs text-pebble-text-off">{{ h.labels.length }} states</span>
  </div>
  <div class="py-1">
    <button v-for="(l, i) in [...h.labels].map((x, n) => [x, n] as const).reverse()" :key="l[1]" type="button"
            class="w-full flex items-center gap-2 px-2.5 h-6 text-left text-2xs hover:bg-pebble-hover"
            :class="[l[1] === h.current ? 'bg-pebble-hover text-pebble-text font-medium' : l[1] > h.current ? 'text-pebble-text-off italic' : 'text-pebble-text-dim']"
            @click="doc.jumpTo(l[1])">
      <span class="w-5 text-right tabular-nums text-pebble-text-off">{{ l[1] }}</span>
      <span class="flex-1 truncate">{{ l[0] }}</span>
      <StudioIcon v-if="l[1] === h.current" name="check" :size="12" />
      <span v-else-if="i < 0" />
    </button>
  </div>
</template>
