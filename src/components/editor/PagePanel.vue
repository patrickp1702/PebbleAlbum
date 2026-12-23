<script setup lang="ts">
/**
 * PagePanel.vue — Right sidebar when nothing is selected. Page-centric controls:
 *   • Background colour, fit-all (cover/contain), re-generate album.
 *   • Layering: the page's placed photos top→bottom with ↑/↓ to change z-index
 *     (which photo sits on top), and click to select.
 *   • Not placed: photos assigned to this page but not in the layout — click to add;
 *     hover for "Place on this page" / "Send to Unused"; drag one onto the canvas
 *     (placed at the drop point), onto a page in the left strip (assigned there)
 *     or onto the Images tray (back to Unused).
 *   • ＋ Add photo (PicsArt-style): pick image file(s) from disk; each lands on the
 *     page as a FREE overlay photo (move / resize / rotate / erase). Undoable.
 * (The old right-side "All images" browser was removed; use the bottom Images tab.)
 *
 * The header says what you are looking at, the tabs (icon + label) say what you
 * can do with it. `tab` (optional v-model): the host view may own the active tab
 * so its insert bar can open "Text" / "Design" directly and the tab survives a
 * trip through the selection panels; without it the panel keeps its own state.
 *
 * `variant` (optional, default 'album'): 'photo' is the Pixart photo editor,
 * whose page IS one photo — it hides the album-only controls that would break
 * that model (Layout tab: re-slotting the base photo into a template; the
 * Slideshow settings; the page-strip tip). Everything else is shared unchanged.
 */
import FacePhotosPanel from '@/components/editor/FacePhotosPanel.vue';
import { ref, reactive, computed, watch, onMounted } from 'vue';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { boxForFit, coverBox } from '@/engine/collageComposer';
import { useAddPhoto } from '@/composables/useAddPhoto';
import { usePageImageActions } from '@/composables/usePageImageActions';
import { setMovePayload } from '@/engine/dragMove';
import { getLayout } from '@/engine/layoutSelector';
import { loadImageDataUrl } from '@/engine/imageLoader';
import { displayFile } from '@/engine/aiVersions';
import type { PageImage, ImageRecord } from '@shared/pebble.types';
import AppColorPicker from '@/components/ui/AppColorPicker.vue';
import AppDropdown from '@/components/ui/AppDropdown.vue';
import AppSlider from '@/components/ui/AppSlider.vue';
import AppTabs from '@/components/ui/AppTabs.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppTooltip from '@/components/ui/AppTooltip.vue';
import type { IconName } from '@/components/ui/icons';
import { PATTERNS } from '@/engine/decoEngine';
import LayoutPicker from '@/components/editor/LayoutPicker.vue';
import DecorationPanel from '@/components/editor/DecorationPanel.vue';
import ProverbPanel from '@/components/editor/ProverbPanel.vue';
import ShapePropertiesPanel from '@/components/editor/ShapePropertiesPanel.vue';
import StickerPropertiesPanel from '@/components/editor/StickerPropertiesPanel.vue';
import MotionPanel from '@/components/motion/MotionPanel.vue';
import PageScopeSwitch from '@/components/editor/PageScopeSwitch.vue';
import { useAllPagesEdit, scopeCountText } from '@/components/editor/useAllPagesEdit';
import {
  applyBackgroundAll, applyDurationAll, backgroundTargets, durationTargets, hasOwnBackground, hasOwnDuration, type BackgroundPatch,
} from '@/engine/allPages';
import { isTintableDecoration } from '@/engine/artTint';

const project = useProjectStore();
const editor = useEditorStore();
const page = computed(() => project.pages[editor.activePageIndex]);
/** A selected line / shape decoration shows its properties in this panel. */
const selectedShape = computed(() => (editor.propertiesOpen && editor.selectedType === 'decoration' && editor.selectedObjectId
  ? page.value?.decorations.find((d) => d.id === editor.selectedObjectId && d.type === 'shape') ?? null : null));
/** Selected sticker(s) (multi-selection included) → the sticker panel (colour for tintable
 *  line art; Animation for every sticker — page motion add-on). */
const selectedArt = computed(() => {
  if (!editor.propertiesOpen || editor.selectedType !== 'decoration' || !page.value) return [];
  const ids = new Set([editor.selectedObjectId, ...editor.selectedIds]);
  return page.value.decorations.filter((d) => ids.has(d.id) && d.type === 'sticker' && (isTintableDecoration(d) || withMotion.value));
});

type PageTab = 'layers' | 'layout' | 'design' | 'proverb' | 'motion' | 'settings' | 'faces';
/** `motion`: the album editor only (page motion add-on) — the Collage Creator (also variant
 *  'album', in memory, never writes to disk, no Preview) and the photo editor have no Motion tab. */
const props = withDefaults(defineProps<{ variant?: 'album' | 'photo'; tab?: PageTab; motion?: boolean }>(), { variant: 'album', motion: false });
const emit = defineEmits<{ (e: 'update:tab', v: PageTab): void }>();
const isAlbum = computed(() => props.variant === 'album');
const withMotion = computed(() => isAlbum.value && props.motion);

/** Active tab: host-owned when `tab` is bound (v-model:tab), else local. */
const localTab = ref<PageTab>('layers');
const tab = computed<PageTab>({
  get: () => props.tab ?? localTab.value,
  set: (v) => { localTab.value = v; emit('update:tab', v); },
});
const ALL_TABS: { id: PageTab; label: string; icon: IconName }[] = [
  { id: 'layers', label: 'Layers', icon: 'layers' },
  { id: 'layout', label: 'Layout', icon: 'layout' },
  { id: 'design', label: 'Design', icon: 'palette' },
  { id: 'proverb', label: 'Text', icon: 'type' },
  { id: 'motion', label: 'Motion', icon: 'motion' }, // page motion (add-on)
  { id: 'settings', label: 'Page', icon: 'page' },
  { id: 'faces', label: 'Faces', icon: 'smile' },
];
// Photo editor: no layouts; a Faces tab (photos kept only to take faces from).
const tabs = computed(() => (isAlbum.value ? ALL_TABS.filter((t) => t.id !== 'faces' && (t.id !== 'motion' || withMotion.value)) : ALL_TABS.filter((t) => t.id !== 'layout' && t.id !== 'motion')));

const recByPath = computed(() => {
  const m = new Map<string, ImageRecord>();
  for (const r of project.images) m.set(r.relativePath, r);
  return m;
});
const placedTopFirst = computed(() => (page.value?.images ?? []).filter((i) => i.visible).slice().sort((a, b) => b.zIndex - a.zIndex));
const notPlaced = computed(() => (page.value?.images ?? []).filter((i) => !i.visible));

// Thumbnails (base64).
const thumbs = reactive<Record<string, string>>({});
function ensureThumb(pi: PageImage) {
  if (pi.version) { // an AI version shown in place of the photo
    const key = `v:${pi.version}`;
    if (thumbs[key] === undefined && project.meta) {
      thumbs[key] = '';
      loadImageDataUrl(project.meta.sourceFolder, displayFile(pi), 240).then((d) => { thumbs[key] = d; }).catch(() => {});
    }
    return;
  }
  const path = recByPath.value.get(pi.filename)?.thumbnailPath;
  if (!path || thumbs[path]) return;
  window.pebble.readImageBase64(path).then((d) => { thumbs[path] = d; }).catch(() => {});
}
const src = (pi: PageImage) => (pi.version ? thumbs[`v:${pi.version}`] : thumbs[recByPath.value.get(pi.filename)?.thumbnailPath ?? '']) ?? '';
watch(() => [placedTopFirst.value, notPlaced.value, ...(page.value?.images ?? []).map((i) => i.version)], () => { placedTopFirst.value.forEach(ensureThumb); notPlaced.value.forEach(ensureThumb); }, { immediate: true });

/** Give every visible image a unique, gap-free z-index so ordering is reliable
 *  and the canvas (which renders by ascending z-index) always matches this list. */
function normalize() {
  if (!page.value) return;
  page.value.images.filter((i) => i.visible).sort((a, b) => a.zIndex - b.zIndex).forEach((im, idx) => { im.zIndex = idx; });
}
onMounted(normalize);
watch(() => editor.activePageIndex, normalize);

/**
 * Drag-to-reorder the layers list. Moves the dragged photo to the drop slot in
 * the front→back order and reassigns sequential z-indices (front = highest), so
 * the canvas (which draws by ascending z-index) always matches the list.
 */
const dragIndex = ref<number | null>(null);
const overIndex = ref<number | null>(null);
function dropReorder(to: number) {
  const from = dragIndex.value;
  dragIndex.value = null; overIndex.value = null;
  if (from === null || from === to) return;
  const order = placedTopFirst.value.slice(); // front→back
  const [moved] = order.splice(from, 1);
  order.splice(to, 0, moved);
  const n = order.length;
  order.forEach((im, idx) => { im.zIndex = n - 1 - idx; });
  project.markDirty(); editor.requestRender();
}

// ── Page options: "This page | All pages" (album editor; engine/allPages.ts) ─────────────
// This page: edits the page (its background gets the `ownBackground` mark; its time on screen
// is its own durationSec). All pages: one undo step over every page; "Override" (off by
// default, not saved) also replaces the pages' own values. Locked pages are left alone.
/** The scope switch: the album editor only (`motion` prop — not the Collage Creator, not the photo
 *  editor), with more than one page. */
const showScope = computed(() => withMotion.value && project.pages.length > 1);
const scope = ref<'page' | 'all'>('page');
const override = ref(false);
const allMode = computed(() => showScope.value && scope.value === 'all');
const allEdit = useAllPagesEdit();
const lockedCount = computed(() => project.pages.filter((p) => p.locked).length);
const photoPages = computed(() => project.pages.filter((p) => !p.locked && p.type !== 'video'));
const bgCount = computed(() => scopeCountText(backgroundTargets(project.pages, override.value).length, photoPages.value.length,
  photoPages.value.filter(hasOwnBackground).length, override.value, 'background'));
const durCount = computed(() => scopeCountText(durationTargets(project.pages, override.value).length, photoPages.value.length,
  photoPages.value.filter(hasOwnDuration).length, override.value, 'time'));
/** All pages: the background being set (starts as this page's, when switching to All pages). */
const allBg = reactive<{ color: string; gradient?: { from: string; to: string; angle: number }; pattern: string }>({ color: '#ffffff', pattern: '' });
watch(allMode, (on) => {
  if (!on || !page.value) return;
  allBg.color = page.value.backgroundColor || '#ffffff';
  allBg.gradient = page.value.backgroundGradient ? { ...page.value.backgroundGradient } : undefined;
  allBg.pattern = page.value.backgroundPattern || '';
});
/** Shown values: this page's, or (All pages) the ones being set. */
const bgColor = computed(() => (allMode.value ? allBg.color : page.value?.backgroundColor || '#ffffff'));
const bgGradient = computed(() => (allMode.value ? allBg.gradient : page.value?.backgroundGradient));
const bgPattern = computed(() => (allMode.value ? allBg.pattern : page.value?.backgroundPattern || ''));
function bgAll(patch: BackgroundPatch, description: string, coalesce?: string) {
  if (patch.backgroundColor !== undefined) allBg.color = patch.backgroundColor;
  if ('backgroundGradient' in patch) allBg.gradient = patch.backgroundGradient ? { ...patch.backgroundGradient } : undefined;
  if ('backgroundPattern' in patch) allBg.pattern = patch.backgroundPattern ?? '';
  const ov = override.value;
  allEdit.run(description, (_m, pages) => { applyBackgroundAll(pages, patch, ov); }, coalesce ? `bg|${coalesce}|${ov}` : undefined);
}
/** A background edit on THIS page: it now has its own background (kept by All pages without Override). */
function ownBg() { if (page.value && withMotion.value) page.value.ownBackground = true; }

function setBg(color: string) {
  if (allMode.value) { bgAll({ backgroundColor: color }, 'Background colour (all pages)', 'color'); return; }
  if (page.value) { page.value.backgroundColor = color; ownBg(); project.markDirty(); editor.requestRender(); }
}

/** All pages: every page stays `raw` seconds (album default; Override also clears the pages' own). */
function setAllDuration(el: HTMLInputElement) {
  const raw = el.value;
  const v = Number(raw);
  const ov = override.value;
  if (raw && !Number.isNaN(v) && v > 0) allEdit.run('Time on screen (all pages)', (m, pages) => { applyDurationAll(m, pages, v, ov); });
  el.value = String(project.meta?.slideshowInterval ?? 4); // the value it got (clamped 1–60), or back to it
}

/** Per-page slideshow dwell time; empty input returns to the album default. */
function setPageDuration(raw: string) {
  if (!page.value) return;
  const v = Number(raw);
  if (!raw || Number.isNaN(v) || v <= 0) page.value.durationSec = undefined;
  else page.value.durationSec = Math.min(60, Math.max(1, v));
  project.markDirty();
}

const TEXTURE_PATTERNS = [{ value: '', label: 'None' }, ...PATTERNS.filter((p) => p.type === 'canvas_draw').map((p) => ({ value: p.id, label: p.label }))];
function toggleBgGradient(on: boolean) {
  if (allMode.value) {
    bgAll({ backgroundGradient: on ? { from: allBg.color, to: project.theme?.colors.accent || '#cccccc', angle: 135 } : undefined },
      on ? 'Gradient background (all pages)' : 'No gradient (all pages)');
    return;
  }
  if (!page.value) return;
  page.value.backgroundGradient = on
    ? { from: page.value.backgroundColor || '#ffffff', to: project.theme?.colors.accent || '#cccccc', angle: 135 }
    : undefined;
  ownBg(); project.markDirty(); editor.requestRender();
}
function setBgGradient(part: 'from' | 'to' | 'angle', val: string | number) {
  if (allMode.value) {
    const g = allBg.gradient ?? { from: '#ffffff', to: '#cccccc', angle: 135 };
    bgAll({ backgroundGradient: { ...g, [part]: val } as { from: string; to: string; angle: number } }, 'Gradient (all pages)', `grad-${part}`);
    return;
  }
  if (!page.value) return;
  const g = page.value.backgroundGradient ?? { from: '#ffffff', to: '#cccccc', angle: 135 };
  page.value.backgroundGradient = { ...g, [part]: val } as { from: string; to: string; angle: number };
  ownBg(); project.markDirty(); editor.requestRender();
}
function setBgPattern(id: string | number) {
  if (allMode.value) { bgAll({ backgroundPattern: String(id) || undefined }, 'Background texture (all pages)'); return; }
  if (page.value) { page.value.backgroundPattern = String(id) || undefined; ownBg(); project.markDirty(); editor.requestRender(); }
}

function fitAll(mode: 'cover' | 'contain') {
  if (!page.value) return;
  for (const pi of page.value.images) {
    if (!pi.slotRect) continue;
    pi.fit = mode; pi.manual = false; // auto re-fit + re-centre to the chosen mode
  }
  project.markDirty(); editor.requestRender();
}

const pageActions = usePageImageActions();
/** Not placed → Unused: take it off this page (undoable). */
function sendToUnused(pi: PageImage) { if (page.value) pageActions.sendToUnused(page.value.id, pi.id); }
/** Drag a Not-placed tile: canvas (place at drop) / page strip (assign) / tray (Unused). */
function onNotPlacedDragStart(e: DragEvent, pi: PageImage) {
  if (!page.value) return;
  setMovePayload(e, { filename: pi.filename, fromPageId: page.value.id, fromImageId: pi.id });
}

function placeExisting(pi: PageImage) {
  if (!page.value || !project.meta) return;
  const layout = getLayout(page.value.layoutId) ?? getLayout('grid_4_equal')!;
  const used = new Set(placedTopFirst.value.map((i) => i.slotId));
  const slot = layout.slots.find((s) => !used.has(s.id));
  const m = project.meta;
  const rec = recByPath.value.get(pi.filename);
  if (slot) {
    const frame = { x: slot.x * m.albumWidth, y: slot.y * m.albumHeight, width: slot.w * m.albumWidth, height: slot.h * m.albumHeight };
    const box = coverBox(frame, rec?.width ?? frame.width, rec?.height ?? frame.height);
    pi.slotId = slot.id; pi.slotRect = frame; pi.free = false;
    pi.position = { x: box.x, y: box.y, width: box.width, height: box.height, rotation: slot.rotation ?? 0, scaleX: 1, scaleY: 1, flipX: false, flipY: false };
  } else {
    const w = m.albumWidth * 0.3; const ar = rec && rec.height ? rec.width / rec.height : 1.5;
    pi.free = true; pi.slotId = 'free'; pi.slotRect = undefined;
    pi.position = { x: m.albumWidth / 2 - w / 2, y: m.albumHeight / 2 - (w / ar) / 2, width: w, height: w / ar, rotation: 0, scaleX: 1, scaleY: 1, flipX: false, flipY: false };
  }
  pi.visible = true;
  project.markDirty(); editor.requestRender();
}

/**
 * ＋ Add photo: the shared implementation lives in `composables/useAddPhoto`
 * (dialog → registry → FREE overlay on top, centred + staggered, undoable,
 * selected after the rebuild, locked-page / error toasts). PixartView's header
 * button calls the very same function, so there is ONE add-photo behaviour.
 */
const { adding, addPhotos } = useAddPhoto();

// (Re-generate album moved to the bottom album bar — it's an album-wide action.)
</script>

<template>
  <ShapePropertiesPanel v-if="page && selectedShape" />
  <StickerPropertiesPanel v-else-if="page && selectedArt.length" :decos="selectedArt" :anim="withMotion" />
  <div v-else-if="page" class="flex flex-col h-full">
    <!-- What you are looking at -->
    <div class="px-3 h-12 flex flex-col justify-center border-b border-pebble-border shrink-0">
      <template v-if="isAlbum">
        <div class="text-sm font-semibold capitalize truncate">Page {{ editor.activePageIndex + 1 }} · {{ page.type.replace('_', ' ') }}</div>
        <div class="text-2xs text-pebble-text-dim">{{ placedTopFirst.length }} photo{{ placedTopFirst.length === 1 ? '' : 's' }} · page {{ editor.activePageIndex + 1 }} of {{ project.pages.length }}</div>
      </template>
      <template v-else>
        <div class="text-sm font-semibold">Photo</div>
        <div class="text-2xs text-pebble-text-dim">{{ placedTopFirst.length }} layer{{ placedTopFirst.length === 1 ? '' : 's' }}</div>
      </template>
    </div>

    <!-- Per-page editing tabs (icon + label) -->
    <AppTabs v-model="tab" :tabs="tabs" stacked />

    <div class="flex-1 overflow-auto text-sm">
      <!-- LAYERS -->
      <div v-if="tab === 'layers'" class="p-3 space-y-5">
        <div>
          <div class="flex items-center justify-between mb-2">
            <div class="pa-section">Layers</div>
            <button type="button" class="pa-btn !h-7 !px-2" :disabled="adding || page.locked"
                    :title="page.locked ? 'Page is locked — unlock it to add photos' : 'Add photos from your computer as free overlays'"
                    @click="addPhotos">
              <AppIcon name="plus" :size="14" />{{ adding ? 'Adding…' : 'Add photo' }}
            </button>
          </div>
          <div class="space-y-0.5">
            <div v-for="(pi, i) in placedTopFirst" :key="pi.id"
                 draggable="true"
                 @dragstart="dragIndex = i" @dragover.prevent="overIndex = i" @drop="dropReorder(i)" @dragend="dragIndex = null; overIndex = null"
                 class="group flex items-center gap-2 h-10 pl-1 pr-1 rounded-md border-l-2 cursor-pointer transition-colors"
                 :class="[editor.selectedObjectId === pi.id ? 'bg-pebble-accent/15 border-pebble-accent' : 'border-transparent hover:bg-pebble-hover',
                          overIndex === i && dragIndex !== null ? 'ring-1 ring-pebble-accent' : '']"
                 @click="editor.requestSelect(pi.id, false)">
              <span class="text-pebble-text-off cursor-grab active:cursor-grabbing" title="Drag to reorder"><AppIcon name="grip" :size="14" :stroke="2.5" /></span>
              <img v-if="src(pi)" :src="src(pi)" class="h-8 w-8 rounded object-cover pointer-events-none" />
              <div v-else class="h-8 w-8 rounded bg-pebble-surface-2 animate-pulse" />
              <span class="flex-1 truncate text-xs">{{ pi.filename }}</span>
              <AppTooltip text="Edit photo">
                <button type="button" class="pa-iconbtn !h-7 !w-7" aria-label="Edit photo" @click.stop="editor.requestSelect(pi.id, true)">
                  <AppIcon name="pencil" :size="14" />
                </button>
              </AppTooltip>
            </div>
            <div v-if="!placedTopFirst.length" class="rounded-md border border-dashed border-pebble-border px-3 py-4 text-center pa-hint">
              No photos on this {{ isAlbum ? 'page' : 'canvas' }} yet. Use <b class="text-pebble-text">Add photo</b>{{ isAlbum ? ', or drag one up from the Images tray' : '' }}.
            </div>
          </div>
          <p v-if="placedTopFirst.length" class="pa-hint mt-2">Top of the list is in front. Click to highlight, drag to reorder.</p>
        </div>
        <div v-if="notPlaced.length">
          <div class="pa-section !text-pebble-warning mb-1">Not placed ({{ notPlaced.length }})</div>
          <p class="pa-hint mb-2">Assigned to this page but not in the layout. Click one to place it, or drag it onto the page, another page or the Images tray.</p>
          <!-- auto-fill so a wider panel shows MORE thumbs. Math: content width 304-24 = 280px,
               gap 6px; 4 cols need 4m+18 <= 280 and 5 cols 5m+24 > 280 => m in (51.2, 65.5]; min 64px. -->
          <div class="grid gap-1.5" style="grid-template-columns: repeat(auto-fill, minmax(64px, 1fr))">
            <div v-for="pi in notPlaced" :key="pi.id" role="button" tabindex="0" draggable="true" :aria-label="`Place ${pi.filename}`"
                 class="group relative rounded overflow-hidden aspect-square ring-1 ring-pebble-warning/50 hover:ring-2 hover:ring-pebble-warning focus-visible:ring-2 focus-visible:ring-pebble-warning transition-shadow cursor-grab active:cursor-grabbing outline-none"
                 data-not-placed
                 @click="placeExisting(pi)" @keydown.enter.prevent="placeExisting(pi)" @dragstart="onNotPlacedDragStart($event, pi)">
              <img v-if="src(pi)" :src="src(pi)" class="w-full h-full object-cover opacity-80 pointer-events-none" />
              <div v-else class="w-full h-full bg-pebble-surface-2 animate-pulse" />
              <!-- Hover actions -->
              <div class="absolute inset-x-0 bottom-0 flex justify-center gap-1 p-1 bg-gradient-to-t from-black/60 to-transparent opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
                <AppTooltip text="Place on this page" placement="top">
                  <button type="button" class="h-6 w-6 inline-flex items-center justify-center rounded bg-black/70 text-white hover:bg-pebble-accent" aria-label="Place on this page" @click.stop="placeExisting(pi)">
                    <AppIcon name="plus" :size="13" :stroke="2.5" />
                  </button>
                </AppTooltip>
                <AppTooltip text="Send to Unused (Images tray)" placement="top">
                  <button type="button" class="h-6 w-6 inline-flex items-center justify-center rounded bg-black/70 text-white hover:bg-pebble-accent" aria-label="Send to Unused" data-send-unused @click.stop="sendToUnused(pi)">
                    <AppIcon name="arrow-down" :size="13" :stroke="2.5" />
                  </button>
                </AppTooltip>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- LAYOUT (per-page) -->
      <LayoutPicker v-else-if="tab === 'layout'" />

      <!-- DESIGN: patterns + stickers (per-page) -->
      <DecorationPanel v-else-if="tab === 'design'" />

      <!-- TEXT: proverbs / text blocks (per-page) -->
      <ProverbPanel v-else-if="tab === 'proverb'" />

      <!-- MOTION (add-on): overlays, camera, animated stickers -->
      <MotionPanel v-else-if="tab === 'motion'" />

      <!-- FACES (photo editor): photos kept only to take faces from -->
      <FacePhotosPanel v-else-if="tab === 'faces'" />

      <!-- PAGE SETTINGS -->
      <div v-else class="p-3 space-y-5" data-page-settings>
        <PageScopeSwitch v-if="showScope" v-model:scope="scope" v-model:override="override" what="background and time on screen" :locked="lockedCount" />
        <section class="space-y-2.5" data-bg-section>
          <div class="pa-section">Background</div>
          <p v-if="allMode" class="pa-hint" data-scope-count="background">{{ bgCount }}<template v-if="project.videoPageCount"> Video pages keep their video’s background.</template></p>
          <AppColorPicker label="Colour" :model-value="bgColor" @update:model-value="setBg" />
          <label class="flex items-center justify-between text-xs h-7 cursor-pointer">
            <span>Gradient background</span>
            <input type="checkbox" :checked="!!bgGradient" data-bg-gradient @change="toggleBgGradient(($event.target as HTMLInputElement).checked)" />
          </label>
          <template v-if="bgGradient">
            <AppColorPicker label="From" :model-value="bgGradient.from" @update:model-value="v => setBgGradient('from', v)" />
            <AppColorPicker label="To" :model-value="bgGradient.to" @update:model-value="v => setBgGradient('to', v)" />
            <AppSlider label="Angle" :min="0" :max="360" :model-value="bgGradient.angle" unit="°" @update:model-value="v => setBgGradient('angle', v)" />
          </template>
          <AppDropdown label="Texture" :model-value="bgPattern" :options="TEXTURE_PATTERNS" data-bg-texture @update:model-value="setBgPattern" />
        </section>
        <section v-if="!allMode" class="space-y-2">
          <div class="pa-section">Photos</div>
          <div class="pa-label">Fit all photos to their frames</div>
          <div class="flex gap-2">
            <button type="button" class="pa-btn flex-1" title="Crop every photo to fill its frame" @click="fitAll('cover')">Fill frames</button>
            <button type="button" class="pa-btn flex-1" title="Show every photo whole inside its frame" @click="fitAll('contain')">Fit whole</button>
          </div>
        </section>
        <section v-if="isAlbum" class="space-y-2.5">
          <div class="pa-section">Slideshow</div>
          <label v-if="allMode" class="block">
            <span class="pa-label">Every page stays on screen (seconds)</span>
            <div class="flex items-center gap-2 mt-1">
              <input type="number" min="1" max="60" step="0.5" class="pa-input w-24 h-8 !py-0" data-all-duration
                     :value="project.meta?.slideshowInterval ?? 4"
                     @change="setAllDuration($event.target as HTMLInputElement)" />
            </div>
            <span class="pa-hint block mt-1" data-scope-count="duration">{{ durCount }}<template v-if="project.videoPageCount"> Video pages last as long as their video.</template></span>
          </label>
          <label v-else class="block">
            <span class="pa-label">This page stays on screen (seconds)</span>
            <div class="flex items-center gap-2 mt-1">
              <input type="number" min="1" max="60" step="0.5" class="pa-input w-24 h-8 !py-0" data-page-duration
                     :value="page.durationSec ?? ''" :placeholder="String(project.meta?.slideshowInterval ?? 4)"
                     @input="setPageDuration(($event.target as HTMLInputElement).value)" />
              <button v-if="page.durationSec" type="button" class="text-2xs text-pebble-accent-soft hover:underline"
                      @click="setPageDuration('')">Use default ({{ project.meta?.slideshowInterval ?? 4 }}s)</button>
            </div>
          </label>
          <AppDropdown label="Turn style" :model-value="project.meta?.pageTurnStyle || 'curl'"
            :options="[{value:'curl',label:'Page curl (realistic)'},{value:'slide',label:'Slide'},{value:'push',label:'Push'},{value:'fade',label:'Fade'},{value:'zoom',label:'Zoom'},{value:'flip_up',label:'Flip up'},{value:'hard',label:'Hard flip'}]"
            @update:model-value="v => { if (project.meta) { project.meta.pageTurnStyle = v as any; project.markDirty(); } }" />
          <AppDropdown label="Speed" :model-value="project.meta?.pageTurnSpeed || 'normal'"
            :options="[{value:'slow',label:'Slow'},{value:'normal',label:'Normal'},{value:'fast',label:'Fast'}]"
            @update:model-value="v => { if (project.meta) { project.meta.pageTurnSpeed = v as any; project.markDirty(); } }" />
        </section>
        <p v-if="isAlbum" class="pa-hint">Tip: right-click a page in the left strip for Duplicate, Lock or Delete.</p>
      </div>
    </div>
  </div>
</template>
