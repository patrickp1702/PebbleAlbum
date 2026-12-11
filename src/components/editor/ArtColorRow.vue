<script setup lang="ts">
/**
 * ArtColorRow.vue — compact colour control for tintable decoration art
 * (line-art stickers, frames & corners). One row of small swatches:
 *   [Theme] (follows the album theme) · predefined palette · [custom picker]
 * plus, on demand (⋯): Foil / Flat finish and "use this colour for all art on
 * this page / in the album". Every change is ONE undo step (engine/artTint).
 * Works on several decorations at once (multi-selection).
 */
import { computed, onBeforeUnmount, ref } from 'vue';
import type { Decoration } from '@shared/pebble.types';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { ART_PALETTE, normHex, type ArtFinish } from '@/config/artColor';
import { applyArtColor, currentArtColor, themeColorFor, tintableOn, type ArtColorChange } from '@/engine/artTint';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = withDefaults(defineProps<{
  /** The decorations this row edits (non-tintable ones are ignored). */
  decos: Decoration[];
  /** Show the page / album "apply to all" actions (off for the per-overlay rows). */
  bulk?: boolean;
}>(), { bulk: true });

const project = useProjectStore();
const editor = useEditorStore();

const states = computed(() => props.decos.map((d) => currentArtColor(d, project.theme)));
/** Shared state of all targets (null when they differ). */
const shared = computed(() => {
  const s = states.value;
  if (!s.length) return null;
  const same = s.every((x) => x.manual === s[0].manual && x.finish === s[0].finish && normHex(x.color) === normHex(s[0].color));
  return same ? s[0] : null;
});
/** What "Theme" means for the first target (the same for all of them under a `decor` theme). */
const themeSwatch = computed(() => (props.decos[0] ? themeColorFor(props.decos[0], project.theme) : '#B8934F'));
const followsTheme = computed(() => !!shared.value && !shared.value.manual);
const activeHex = computed(() => (shared.value?.manual ? normHex(shared.value.color) : null));
const activeName = computed(() => {
  if (!shared.value) return 'Mixed';
  if (!shared.value.manual) return 'Theme';
  return ART_PALETTE.find((p) => normHex(p.hex) === activeHex.value)?.label ?? 'Custom';
});
const customIsOffPalette = computed(() => !!activeHex.value && !ART_PALETTE.some((p) => normHex(p.hex) === activeHex.value));
const finish = computed<ArtFinish>(() => shared.value?.finish ?? 'foil');

const more = ref(false);

function set(change: ArtColorChange, what: string) {
  applyArtColor(props.decos, change, what);
}
function pick(hex: string | null, label: string) { set({ color: hex }, hex ? `Colour: ${label}` : 'Colour: follow theme'); }
function setFinish(f: ArtFinish) { set({ finish: f }, f === 'flat' ? 'Flat colour' : 'Foil finish'); }

/** Copy this colour + finish to every tintable decoration on the page / in the album. */
function applyAll(scope: 'page' | 'album') {
  const pages = scope === 'page' ? [project.pages[editor.activePageIndex]].filter(Boolean) : project.pages;
  const s = shared.value ?? states.value[0];
  if (!s) return;
  applyArtColor(tintableOn(pages), { color: s.manual ? s.color : null, finish: s.finish },
    scope === 'page' ? 'Art colour: whole page' : 'Art colour: whole album');
}

// Custom colour: the native picker streams `input` while dragging — preview it
// live (no history), then record ONE undo step on `change` (picker closed).
let pending: { color?: unknown; finish?: unknown }[] | null = null;
let pendingColor: string | null = null;
let liveTimer: ReturnType<typeof setTimeout> | null = null;
function onCustomInput(e: Event) {
  const hex = (e.target as HTMLInputElement).value;
  if (!pending) pending = props.decos.map((d) => ({ color: d.params.color, finish: d.params.finish }));
  pendingColor = hex;
  for (const d of props.decos) d.params = { ...d.params, color: hex };
  if (liveTimer) clearTimeout(liveTimer);
  liveTimer = setTimeout(() => editor.requestRender(), 90);
}
function commitCustom() {
  if (!pending || !pendingColor) return;
  const hex = pendingColor;
  // Restore the pre-drag state so the undo step captures the right "before".
  props.decos.forEach((d, i) => {
    const p = { ...d.params };
    if (pending![i].color === undefined) delete p.color; else p.color = pending![i].color;
    d.params = p;
  });
  pending = null; pendingColor = null;
  set({ color: hex }, 'Colour: custom');
}
onBeforeUnmount(() => { if (liveTimer) clearTimeout(liveTimer); commitCustom(); });
</script>

<template>
  <div v-if="decos.length" class="space-y-1.5">
    <div class="flex items-center gap-1.5 h-6">
      <span class="pa-label">Colour</span>
      <span class="text-2xs text-pebble-text-dim truncate">{{ activeName }}</span>
      <span class="flex-1" />
      <button v-if="shared && shared.manual" type="button" class="h-6 px-1.5 rounded text-2xs text-pebble-text-dim hover:text-pebble-text hover:bg-pebble-hover"
              title="Back to the theme colour" @click="pick(null, 'Theme')">Reset</button>
      <button type="button" :aria-expanded="more" title="Finish and apply-to-all options"
              :class="['h-6 w-6 grid place-items-center rounded text-pebble-text-dim hover:text-pebble-text hover:bg-pebble-hover', more ? 'bg-pebble-hover text-pebble-text' : '']"
              @click="more = !more"><AppIcon name="more" :size="14" /></button>
    </div>

    <div class="flex flex-wrap gap-1" role="radiogroup" aria-label="Decoration colour">
      <!-- Theme: follows the album theme's art colour (half swatch + "T"). -->
      <button type="button" role="radio" :aria-checked="followsTheme" title="Theme colour — follows the album theme"
              :class="['art-sw', followsTheme ? 'is-on' : '']" :style="{ background: themeSwatch }" @click="pick(null, 'Theme')">
        <span class="art-sw-t">T</span>
      </button>
      <span class="w-px h-5 self-center bg-pebble-border mx-0.5" aria-hidden="true" />
      <button v-for="p in ART_PALETTE" :key="p.id" type="button" role="radio" :aria-checked="activeHex === p.hex.toLowerCase()"
              :title="p.label" :aria-label="p.label"
              :class="['art-sw', activeHex === p.hex.toLowerCase() ? 'is-on' : '']" :style="{ background: p.hex }"
              @click="pick(p.hex, p.label)" />
      <!-- Custom colour (native picker). Shows the custom colour when one is set. -->
      <label :class="['art-sw relative cursor-pointer overflow-hidden', customIsOffPalette ? 'is-on' : '']"
             :style="customIsOffPalette ? { background: activeHex! } : { background: 'conic-gradient(#e66 0 60deg,#ec6 0 120deg,#6c6 0 180deg,#6ce 0 240deg,#66e 0 300deg,#e6e 0 360deg)' }"
             title="Custom colour…">
        <input type="color" class="absolute inset-0 opacity-0 cursor-pointer" aria-label="Custom colour"
               :value="activeHex ?? themeSwatch" @input="onCustomInput" @change="commitCustom" @blur="commitCustom" />
      </label>
    </div>

    <div v-if="more" class="space-y-1.5 pt-0.5">
      <div class="flex items-center gap-1.5">
        <span class="pa-label w-12 shrink-0">Finish</span>
        <div class="pa-seg flex-1" role="group">
          <button type="button" class="pa-seg-item" :aria-pressed="finish === 'foil'" title="Shaded metallic foil (keeps highlights and shadows)" @click="setFinish('foil')">Foil</button>
          <button type="button" class="pa-seg-item" :aria-pressed="finish === 'flat'" title="One solid colour" @click="setFinish('flat')">Flat</button>
        </div>
      </div>
      <div v-if="bulk" class="flex items-center gap-1.5">
        <span class="pa-label w-12 shrink-0">Use for</span>
        <button type="button" class="pa-btn !h-6 !px-2 !text-2xs flex-1" title="Give every sticker and frame on this page this colour (undoable)" @click="applyAll('page')">All art on page</button>
        <button type="button" class="pa-btn !h-6 !px-2 !text-2xs flex-1" title="Give every sticker and frame in the album this colour (undoable)" @click="applyAll('album')">Whole album</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.art-sw {
  @apply h-5 w-5 shrink-0 rounded-full border border-black/20 grid place-items-center transition-shadow;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.25);
}
.art-sw:hover { @apply ring-1 ring-pebble-border-strong; }
.art-sw.is-on { @apply ring-2 ring-pebble-accent ring-offset-1 ring-offset-pebble-surface; }
.art-sw-t { @apply text-[9px] font-bold leading-none text-white; text-shadow: 0 0 2px rgba(0, 0, 0, 0.7); }
</style>
