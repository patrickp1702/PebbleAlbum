<script setup lang="ts">
/**
 * DecorationPanel.vue — page decoration controls, in four sections:
 *  1. Page patterns  — procedural fills (bokeh, confetti, triangles, …) drawn
 *                      BEHIND the photos.
 *  2. Frames & corners — SVG overlay art (corners, frames, bands) drawn at the
 *                      page edges, behind the subjects.
 *  3. Graphic stickers — full-colour SVG stickers (any shape, true aspect ratio).
 *  4. Emoji stickers   — unicode glyph stickers; the theme suggests a set.
 *  5. Lines & shapes   — hairlines, diagonal bands, dashed dividers, accent
 *                      bars, stripe frames (type 'shape'; editable objects).
 * Stickers are movable objects placed in FRONT of the photos.
 * Stickers are listed first: the editor's "Sticker" insert button opens this
 * panel, so the thing the user came for is at the top.
 *
 * Browsing aids (pure view UX — no .pebble format or MCP change):
 *  - every section and sub-group is collapsible; state is remembered per
 *    machine (useUiPref 'decoCollapsed');
 *  - ONE on-demand search (magnifier in the sticky top bar) filters all
 *    sections at once;
 *  - name-only tiles (page patterns, frames & corners) show a rendered
 *    preview card on hover / keyboard focus instead of permanent thumbnails;
 *  - grids auto-fill, so a wider panel shows more items per row.
 *
 * Art colour: tintable line-art sticker thumbnails preview in the album's
 * current art colour (theme `colors.decor`); frames & corners already on the
 * page list a colour dot that opens the same compact colour row as a selected
 * sticker (theme / palette / custom, undoable).
 */
import { computed, ref, onMounted, reactive, watch, nextTick } from 'vue';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { PATTERNS, patternsVersion, refreshUserOverlays } from '@/engine/decoEngine';
import { SHAPE_PRESETS, type ShapePreset } from '@/engine/shapeDecorations';
import { useHistoryStore } from '@/stores/historyStore';
import { patternPreview } from '@/engine/decoPreview';
import { SVG_STICKERS, STICKER_GROUPS, stickerDataUrl, stickerUrl, loadStickerDims, emojiName, type SvgSticker } from '@/config/stickers';
import type { CustomSticker } from '@shared/ipc.types';
import { v4 as uuid } from 'uuid';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import CollapsibleSection from '@/components/ui/CollapsibleSection.vue';
import HoverPreview from '@/components/ui/HoverPreview.vue';
import { useCollapseState } from '@/components/ui/useCollapseState';
import { useHoverPreview } from '@/components/ui/useHoverPreview';
import ArtColorRow from '@/components/editor/ArtColorRow.vue';
import { themeArtColor } from '@/config/artColor';
import { currentArtColor, isTintableDecoration } from '@/engine/artTint';

const project = useProjectStore();
const editor = useEditorStore();

// "My stickers" — user-made cutouts saved in the global library (PNG files).
const customStickers = ref<CustomSticker[]>([]);
const customThumbs = reactive<Record<string, string>>({});
async function loadCustomStickers() {
  try {
    customStickers.value = await window.pebble.listCustomStickers();
    for (const s of customStickers.value) {
      if (!customThumbs[s.path]) {
        window.pebble.readImageBase64(s.path).then((d) => { customThumbs[s.path] = d; }).catch(() => {});
      }
    }
  } catch { customStickers.value = []; }
}
// PNG catalog stickers load lazily: thumbnails fill in as they decode.
const rasterThumbs = reactive<Record<string, string>>({});
async function loadRasterThumbs() {
  for (const s of SVG_STICKERS) if (s.raster) { const u = await stickerUrl(s.id); if (u) rasterThumbs[s.id] = u; }
}
/** Picker thumbnail — line art shows in the album's current art colour. */
const artColor = computed(() => themeArtColor(project.theme));
function thumbOf(s: SvgSticker): string {
  if (s.raster) return rasterThumbs[s.id] ?? '';
  return stickerDataUrl(s.id, s.tintable && artColor.value ? { color: artColor.value } : undefined) ?? '';
}
onMounted(() => { void loadCustomStickers(); void loadRasterThumbs(); void refreshUserOverlays(); });

function addCustomSticker(s: CustomSticker) {
  const page = project.pages[editor.activePageIndex];
  if (!page || !project.meta) return;
  const h = Math.round(project.meta.albumHeight * 0.22);
  const w = Math.round(h * ((s.width || 1) / (s.height || 1)));
  page.decorations.push({
    id: uuid(), type: 'sticker', params: { file: s.path },
    position: { x: project.meta.albumWidth / 2 - w / 2, y: project.meta.albumHeight / 2 - h / 2, width: w, height: h, rotation: 0 },
    opacity: 1, blendMode: 'normal', zIndex: 400, visible: true, locked: false,
  });
  project.markDirty();
  editor.requestRender();
}

async function removeCustomSticker(s: CustomSticker) {
  try { await window.pebble.deleteCustomSticker(s.path); await loadCustomStickers(); } catch { /* keep list */ }
}
const drawable = PATTERNS.filter((p) => p.type === 'canvas_draw');
const overlays = computed(() => { void patternsVersion.value; return PATTERNS.filter((p) => p.type === 'svg_overlay' || p.type === 'image_overlay'); });
// Frames & corners grouped by the optional `group` in patterns.json (fine-line gold art first).
const OVERLAY_GROUP_ORDER = ['Elegant gold & greenery', 'My corners & frames', 'Classic'];
const overlayGroups = computed(() => OVERLAY_GROUP_ORDER
  .map((name) => ({ name, items: overlays.value.filter((p) => (p.group ?? 'Classic') === name) }))
  .filter((g) => g.items.length > 0));

/** Add a line / shape preset (undoable) and select it so its properties open. */
const history = useHistoryStore();
function addShape(sp: ShapePreset) {
  const page = project.pages[editor.activePageIndex];
  if (!page || !project.meta) return;
  const accent = project.theme?.colors.accent || '#B8945A';
  const d = { id: uuid(), ...sp.make(project.meta.albumWidth, project.meta.albumHeight, accent) };
  history.run({
    type: 'decoration', description: `Add ${sp.label.toLowerCase()}`,
    execute: () => { if (!page.decorations.some((x) => x.id === d.id)) page.decorations.push(d); project.markDirty(); editor.requestRender(); },
    undo: () => { page.decorations = page.decorations.filter((x) => x.id !== d.id); if (editor.selectedObjectId === d.id) editor.selectObject(null); project.markDirty(); editor.requestRender(); },
  });
  setTimeout(() => editor.requestSelect(d.id, true), 120); // after the rebuild
}
/** Tiny glyphs for the preset tiles (24×24 viewBox). */
const SHAPE_ICONS: Record<string, string> = {
  hairline_diagonal: '<path d="M16 2 8 22" stroke="currentColor" stroke-width="1.2"/>',
  band_diagonal: '<path d="M13 1h6L11 23H5z" fill="currentColor" opacity=".6"/>',
  dashed_divider: '<path d="M2 12h20" stroke="currentColor" stroke-width="2" stroke-dasharray="3 2"/>',
  vertical_bar: '<rect x="10" y="2" width="4" height="20" fill="currentColor" opacity=".7"/>',
  stripe_frame: '<rect x="3" y="3" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"/>',
  dotted_circle: '<circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="0.1 3" stroke-linecap="round"/>',
};
const shapeView = computed(() => SHAPE_PRESETS.filter((p) => matches(p.label, p.hint, 'line shape divider band bar frame stripe diagonal cross')));

const GENERAL_STICKERS = ['🦋', '🌸', '💐', '🌿', '🍃', '⭐', '✨', '❤️', '🤍', '🎈', '🎉', '🕊️', '🌙', '☀️', '🌊', '🧭', '📷', '💍'];
const themeStickers = computed(() => project.theme?.stickers ?? []);

// Decorations are keyed by the pattern *id* (stored in `renderer`), which is what
// the renderer looks up — for BOTH canvas_draw and svg_overlay patterns.
function has(id: string): boolean {
  return !!project.pages[editor.activePageIndex]?.decorations.some((d) => d.renderer === id);
}

function togglePattern(id: string) {
  const page = project.pages[editor.activePageIndex];
  if (!page) return;
  const idx = page.decorations.findIndex((d) => d.renderer === id);
  if (idx >= 0) page.decorations.splice(idx, 1);
  else page.decorations.push({
    id: uuid(), type: 'pattern_tile', renderer: id, params: {},
    position: { x: 0, y: 0, width: 1, height: 1, rotation: 0 },
    opacity: 1, blendMode: 'normal', zIndex: -5, visible: true, locked: false,
  });
  project.markDirty();
  editor.requestRender();
}

/** Add an emoji/glyph sticker at the page centre; the user can drag it anywhere. */
function addSticker(emoji: string) {
  const page = project.pages[editor.activePageIndex];
  if (!page || !project.meta) return;
  const size = Math.round(project.meta.albumHeight * 0.12);
  page.decorations.push({
    id: uuid(), type: 'sticker', params: { emoji },
    position: { x: project.meta.albumWidth / 2 - size / 2, y: project.meta.albumHeight / 2 - size / 2, width: size, height: size, rotation: 0 },
    opacity: 1, blendMode: 'normal', zIndex: 400, visible: true, locked: false,
  });
  project.markDirty();
  editor.requestRender();
}

/**
 * Add an SVG sticker. The placed box is sized to the sticker's INTRINSIC aspect
 * ratio (from its <svg> width/height), so a non-square sticker keeps its shape
 * and is never stretched.
 */
async function addSvgSticker(s: SvgSticker) {
  if (s.raster) await loadStickerDims(s.id); // PNG: true aspect only known once decoded
  const page = project.pages[editor.activePageIndex];
  if (!page || !project.meta) return;
  const h = Math.round(project.meta.albumHeight * 0.16);
  const w = Math.round(h * (s.w / s.h));
  page.decorations.push({
    id: uuid(), type: 'sticker', params: { svg: s.id },
    position: { x: project.meta.albumWidth / 2 - w / 2, y: project.meta.albumHeight / 2 - h / 2, width: w, height: h, rotation: 0 },
    opacity: 1, blendMode: 'normal', zIndex: 400, visible: true, locked: false,
  });
  project.markDirty();
  editor.requestRender();
}

// ---------------------------------------------------------------------------
// Collapsible sections. Ids: 'sec:<section>' and 'grp:<sticker|overlay>:<name>'.
// Defaults: sections open; only the FIRST sticker group open (the catalog is
// huge); frames & corners groups open (short).
const FIRST_STICKER_GROUP = `grp:sticker:${STICKER_GROUPS[0]?.name ?? ''}`;
const collapse = useCollapseState('decoCollapsed', (id) => !id.startsWith('grp:sticker:') || id === FIRST_STICKER_GROUP);

// ---------------------------------------------------------------------------
// On-demand search across every section (not persisted). While a query is
// active, groups with matches are shown open regardless of the saved state
// (which is left untouched); a header click then only toggles for this search.
const searchOpen = ref(false);
const query = ref('');
const searchInput = ref<HTMLInputElement | null>(null);
const tokens = computed(() => query.value.trim().toLowerCase().split(/\s+/).filter(Boolean));
const searching = computed(() => tokens.value.length > 0);
const searchToggled = reactive(new Set<string>());
watch(query, () => searchToggled.clear());

/** Every query word must appear somewhere in the item's label / group / keywords. */
function matches(...parts: (string | undefined)[]): boolean {
  if (!searching.value) return true;
  const hay = parts.join(' ').toLowerCase();
  return tokens.value.every((t) => hay.includes(t));
}
function isOpen(id: string): boolean {
  return searching.value ? !searchToggled.has(id) : collapse.isOpen(id);
}
function toggle(id: string) {
  if (!searching.value) { collapse.toggle(id); return; }
  if (searchToggled.has(id)) searchToggled.delete(id); else searchToggled.add(id);
}
async function openSearch() {
  searchOpen.value = true;
  await nextTick();
  searchInput.value?.focus();
}
function closeSearch() { query.value = ''; searchOpen.value = false; }
function onSearchBlur() { if (!query.value.trim()) searchOpen.value = false; }

const stickerGroupsView = computed(() => STICKER_GROUPS
  .map((g) => ({ name: g.name, id: `grp:sticker:${g.name}`, items: g.stickers.filter((s) => matches(s.label, s.id.replace(/_/g, ' '), g.name, 'sticker')) }))
  .filter((g) => g.items.length > 0));
const stickerCount = computed(() => stickerGroupsView.value.reduce((n, g) => n + g.items.length, 0));
const customView = computed(() => customStickers.value.filter((s) => matches(s.name, 'my sticker custom cutout')));
const emojiView = computed(() => [...themeStickers.value, ...GENERAL_STICKERS]
  .map((s, i) => ({ s, i, name: emojiName(s) }))
  .filter((e) => matches(e.name, e.s, 'emoji')));
const drawableView = computed(() => drawable.filter((p) => matches(p.label, p.id.replace(/_/g, ' '), 'page pattern')));
const overlayGroupsView = computed(() => overlayGroups.value
  .map((g) => ({ name: g.name, id: `grp:overlay:${g.name}`, items: g.items.filter((p) => matches(p.label, p.id.replace(/_/g, ' '), g.name, 'frames corners')) }))
  .filter((g) => g.items.length > 0));
const overlayCount = computed(() => overlayGroupsView.value.reduce((n, g) => n + g.items.length, 0));

/** Tintable frames & corners already on this page (each gets a colour dot). */
const activeArtOverlays = computed(() => (project.pages[editor.activePageIndex]?.decorations ?? [])
  .filter((d) => d.type !== 'sticker' && isTintableDecoration(d)));
const overlayLabel = (id?: string) => overlays.value.find((p) => p.id === id)?.label ?? id ?? '';
const overlayDot = (d: (typeof activeArtOverlays.value)[number]) => currentArtColor(d, project.theme);
/** Which on-page overlay has its colour row open (one at a time). */
const colorOpenId = ref<string | null>(null);
const nothingFound = computed(() => searching.value && !stickerCount.value && !customView.value.length
  && !emojiView.value.length && !drawableView.value.length && !overlayCount.value && !shapeView.value.length);

// ---------------------------------------------------------------------------
// Hover / focus preview for the name-only tiles, rendered by the real renderer.
const rootEl = ref<HTMLElement | null>(null);
const preview = useHoverPreview((id) => (project.meta && project.theme ? patternPreview(id, project.meta, project.theme) : null));
const albumAspect = computed(() => (project.meta ? project.meta.albumWidth / Math.max(1, project.meta.albumHeight) : 1.5));
</script>


<template>
  <div ref="rootEl" class="h-full overflow-auto">
    <!-- Sticky top bar: on-demand search (icon first; the box only when asked for). -->
    <div class="sticky top-0 z-10 h-10 px-3 flex items-center gap-1.5 bg-pebble-surface border-b border-pebble-border">
      <template v-if="!searchOpen">
        <span class="pa-hint flex-1 truncate">Click to add · hover a name to preview</span>
        <AppIconButton icon="search" label="Search stickers, emoji, patterns & frames" size="sm" @click="openSearch" />
      </template>
      <div v-else class="relative flex-1 min-w-0">
        <AppIcon name="search" :size="14" class="absolute left-2 top-1/2 -translate-y-1/2 text-pebble-text-dim pointer-events-none" />
        <input ref="searchInput" v-model="query" type="text" spellcheck="false" autocomplete="off"
               class="pa-input w-full h-7 !py-0 pl-7 pr-7 !text-xs" placeholder="Search stickers, emoji, patterns…"
               aria-label="Search stickers, emoji, patterns and frames"
               @keydown.esc.stop.prevent="closeSearch" @blur="onSearchBlur" />
        <button type="button" class="absolute right-1 top-1/2 -translate-y-1/2 h-5 w-5 grid place-items-center rounded text-pebble-text-dim hover:text-pebble-text hover:bg-pebble-hover"
                aria-label="Clear and close search" @mousedown.prevent @click="closeSearch">
          <AppIcon name="x" :size="12" :stroke="2.25" />
        </button>
      </div>
    </div>

    <div class="p-3 space-y-4">
      <p v-if="nothingFound" class="pa-hint text-center py-6">No matches for “{{ query.trim() }}”.</p>

      <!-- Grid column math (panel 304px → content ≈ 280px; auto-fill gives
           floor((280 + gap) / (min + gap)) columns, so a wider panel shows more):
             stickers  gap 6: 4 cols need min in (51.2, 65.5]  → 60px
             emoji     gap 6: 6 cols need min in (34.9, 41.7]  → 38px
             names     gap 6: 3 cols need min in (65.5, 89.3]  → 80px -->

      <CollapsibleSection v-if="stickerCount" title="Stickers" :count="stickerCount" :open="isOpen('sec:stickers')" @toggle="toggle('sec:stickers')">
        <p v-if="!searching" class="pa-hint mb-2">Click to drop one on the page, then drag it into place. Select it and press Delete to remove.</p>
        <CollapsibleSection v-for="g in stickerGroupsView" :key="g.id" level="group" :title="g.name" :count="g.items.length"
                            :open="isOpen(g.id)" class="mb-1" @toggle="toggle(g.id)">
          <div class="grid gap-1.5 pb-1.5" style="grid-template-columns: repeat(auto-fill, minmax(60px, 1fr))">
            <button v-for="s in g.items" :key="s.id" type="button" @click="addSvgSticker(s)" :title="s.label"
                    class="pa-tile aspect-square !bg-pebble-bg flex items-center justify-center p-1.5">
              <img :src="thumbOf(s)" :alt="s.label" class="max-h-full max-w-full object-contain pointer-events-none" />
            </button>
          </div>
        </CollapsibleSection>
      </CollapsibleSection>

      <CollapsibleSection v-if="customView.length" title="My stickers" :count="customView.length" :open="isOpen('sec:custom')" @toggle="toggle('sec:custom')">
        <p v-if="!searching" class="pa-hint mb-2">Saved from the Erase / restore studio — available in every project.</p>
        <div class="grid gap-1.5" style="grid-template-columns: repeat(auto-fill, minmax(60px, 1fr))">
          <div v-for="s in customView" :key="s.path" class="relative group">
            <button type="button" @click="addCustomSticker(s)" :title="s.name"
                    class="pa-tile w-full aspect-square !bg-pebble-bg flex items-center justify-center p-1.5 overflow-hidden">
              <img v-if="customThumbs[s.path]" :src="customThumbs[s.path]" :alt="s.name" class="max-h-full max-w-full object-contain pointer-events-none" />
            </button>
            <button type="button" class="absolute -top-1.5 -right-1.5 hidden group-hover:flex group-focus-within:flex h-5 w-5 items-center justify-center rounded-full bg-pebble-danger-fill text-white"
                    title="Delete sticker" aria-label="Delete sticker" @click.stop="removeCustomSticker(s)"><AppIcon name="x" :size="11" :stroke="2.5" /></button>
          </div>
        </div>
      </CollapsibleSection>

      <CollapsibleSection v-if="emojiView.length" title="Emoji stickers" :count="emojiView.length" :open="isOpen('sec:emoji')" @toggle="toggle('sec:emoji')">
        <template v-if="themeStickers.length && !searching" #aside><span class="text-pebble-accent-soft">· theme picks first</span></template>
        <div class="grid gap-1.5" style="grid-template-columns: repeat(auto-fill, minmax(38px, 1fr))">
          <button v-for="e in emojiView" :key="e.s + e.i" type="button" @click="addSticker(e.s)"
                  :title="e.name || undefined" :aria-label="e.name ? `${e.name} sticker` : undefined"
                  class="pa-tile aspect-square text-xl leading-none">
            {{ e.s }}
          </button>
        </div>
      </CollapsibleSection>

      <CollapsibleSection v-if="shapeView.length" title="Lines &amp; shapes" :count="shapeView.length" :open="isOpen('sec:shapes')" @toggle="toggle('sec:shapes')">
        <p v-if="!searching" class="pa-hint mb-2">Studio-album cross lines. Click to add, then drag, resize or rotate it; colour, thickness and dash are in its properties.</p>
        <div class="grid gap-1.5" style="grid-template-columns: repeat(auto-fill, minmax(80px, 1fr))">
          <button v-for="sp in shapeView" :key="sp.id" type="button" @click="addShape(sp)" :title="sp.hint"
                  class="pa-tile px-1.5 h-12 flex flex-col items-center justify-center gap-0.5 text-2xs leading-tight">
            <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" v-html="SHAPE_ICONS[sp.id]" />
            <span class="truncate max-w-full">{{ sp.label }}</span>
          </button>
        </div>
      </CollapsibleSection>

      <CollapsibleSection v-if="drawableView.length" title="Page patterns" :count="drawableView.length" :open="isOpen('sec:patterns')" @toggle="toggle('sec:patterns')">
        <p v-if="!searching" class="pa-hint mb-2">Drawn behind the photos. Click to switch on or off.</p>
        <div class="grid gap-1.5" style="grid-template-columns: repeat(auto-fill, minmax(80px, 1fr))">
          <button v-for="p in drawableView" :key="p.id" type="button" @click="togglePattern(p.id)" :aria-pressed="has(p.id)"
                  v-bind="preview.bind(p.id, p.label)"
                  :class="['pa-tile px-1.5 h-9 text-2xs leading-tight', has(p.id) ? 'is-active !bg-pebble-accent/15' : '']">
            {{ p.label }}
          </button>
        </div>
      </CollapsibleSection>

      <CollapsibleSection v-if="overlayCount" title="Frames & corners" :count="overlayCount" :open="isOpen('sec:overlays')" @toggle="toggle('sec:overlays')">
        <!-- On this page: colour per tintable frame / corner (compact; opens on demand). -->
        <div v-if="activeArtOverlays.length && !searching" class="mb-2 space-y-1">
          <div class="flex flex-wrap gap-1">
            <button v-for="d in activeArtOverlays" :key="d.id" type="button" :aria-expanded="colorOpenId === d.id"
                    :title="`Colour of ${overlayLabel(d.renderer)}`"
                    :class="['pa-chip !h-6 gap-1.5 !pl-1', colorOpenId === d.id ? 'ring-1 ring-pebble-accent' : '']"
                    @click="colorOpenId = colorOpenId === d.id ? null : d.id">
              <span class="h-3.5 w-3.5 rounded-full border border-black/20" :style="{ background: overlayDot(d).color }" />
              <span class="truncate max-w-[9rem]">{{ overlayLabel(d.renderer) }}</span>
            </button>
          </div>
          <template v-for="d in activeArtOverlays" :key="'c' + d.id">
            <div v-if="colorOpenId === d.id" class="rounded-md border border-pebble-border p-2">
              <ArtColorRow :decos="[d]" />
            </div>
          </template>
        </div>
        <CollapsibleSection v-for="g in overlayGroupsView" :key="g.id" level="group" :title="g.name" :count="g.items.length"
                            :open="isOpen(g.id)" class="mb-1" @toggle="toggle(g.id)">
          <div class="grid gap-1.5 pb-1.5" style="grid-template-columns: repeat(auto-fill, minmax(80px, 1fr))">
            <button v-for="p in g.items" :key="p.id" type="button" @click="togglePattern(p.id)" :aria-pressed="has(p.id)"
                    v-bind="preview.bind(p.id, p.label)"
                    :class="['pa-tile px-1.5 h-9 text-2xs leading-tight', has(p.id) ? 'is-active !bg-pebble-accent/15' : '']">
              {{ p.label }}
            </button>
          </div>
        </CollapsibleSection>
      </CollapsibleSection>
    </div>

    <HoverPreview :state="preview.state" :boundary="rootEl" :aspect="albumAspect" />
  </div>
</template>
