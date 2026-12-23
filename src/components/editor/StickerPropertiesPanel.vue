<script setup lang="ts">
/**
 * StickerPropertiesPanel.vue — properties of the selected TINTABLE line-art
 * sticker(s): the art colour (theme / palette / custom, foil or flat, apply to
 * page / album). Shown by PagePanel when the canvas selection holds one or more
 * tintable stickers (multi-selection edits them all at once). Full-colour
 * stickers and emoji have no colour row.
 * (Page motion add-on: every sticker gets an Animation row — components/motion/StickerAnimRow.vue.)
 */
import { computed } from 'vue';
import type { Decoration } from '@shared/pebble.types';
import { useEditorStore } from '@/stores/editorStore';
import { getSticker } from '@/config/stickers';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import ArtColorRow from '@/components/editor/ArtColorRow.vue';
import StickerAnimRow from '@/components/motion/StickerAnimRow.vue';
import { isTintableDecoration } from '@/engine/artTint';

/** anim: show the Animation row (album editor only — page motion add-on). */
const props = defineProps<{ decos: Decoration[]; anim?: boolean }>();
const editor = useEditorStore();
/** The tintable ones get the colour row. */
const tintable = computed(() => props.decos.filter((d) => isTintableDecoration(d)));

const title = computed(() => {
  if (props.decos.length > 1) return `${props.decos.length} stickers`;
  const id = props.decos[0]?.params?.svg;
  return (typeof id === 'string' && getSticker(id)?.label) || 'Sticker';
});
function back() { editor.propertiesOpen = false; }
</script>

<template>
  <div class="flex flex-col h-full">
    <header class="pl-1.5 pr-3 h-12 shrink-0 border-b border-pebble-border flex items-center gap-1.5">
      <AppIconButton icon="chevron-left" label="Back to page" @click="back" />
      <div class="min-w-0 flex-1">
        <div class="pa-section">Sticker</div>
        <div class="text-sm font-medium truncate">{{ title }}</div>
      </div>
    </header>
    <div class="flex-1 min-h-0 overflow-auto p-3 space-y-3 text-sm">
      <ArtColorRow v-if="tintable.length" :decos="tintable" />
      <StickerAnimRow v-if="anim" :decos="decos" />
      <p class="pa-hint"><template v-if="tintable.length">“T” follows the album theme’s art colour. </template>Drag on the page to move; corner handles resize. <kbd class="pa-kbd">Delete</kbd> removes it — undoable.</p>
    </div>
  </div>
</template>
