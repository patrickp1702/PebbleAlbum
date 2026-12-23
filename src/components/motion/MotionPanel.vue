<script setup lang="ts">
/**
 * MotionPanel.vue — the page panel's MOTION tab (add-on; src/types/motion.types.ts).
 * Compact, on demand: Play motion · Overlays (+ add, list: show / brush / remove; the
 * selected one's sliders, colour, erase-restore brush) · Camera move · Animated stickers.
 * Every edit is one undo step (useMotionEdits); locked page / AI agent → read only.
 * Camera: "This page | All pages" (PageScopeSwitch). This page = the page's own camera; All pages
 * = the album default (meta.motionDefaults.camera, used by pages without their own; default
 * None), with "Override" also clearing the pages' own cameras (engine/allPages.ts). Overlays stay
 * per page (each has its own erase mask, drawn for that page's photos).
 */
import { computed, ref } from 'vue';
import type { OverlayKind, OverlaySpec, CameraMove } from '@shared/motion.types';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { OVERLAY_KINDS, OVERLAY_ORDER, MAX_OVERLAYS } from '@/engine/motion/overlays';
import { CAMERA_MOVES, pageCamera, isCameraMove } from '@/engine/motion/camera';
import { applyCameraAll, cameraTargets, hasOwnCamera } from '@/engine/allPages';
import PageScopeSwitch from '@/components/editor/PageScopeSwitch.vue';
import { useAllPagesEdit, scopeCountText } from '@/components/editor/useAllPagesEdit';
import { useAgentStore } from '@/stores/agentStore';
import { STICKER_ANIMS } from '@/engine/motion/stickerAnim';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppSlider from '@/components/ui/AppSlider.vue';
import AppDropdown from '@/components/ui/AppDropdown.vue';
import AppSegmented from '@/components/ui/AppSegmented.vue';
import AppColorPicker from '@/components/ui/AppColorPicker.vue';
import { motionUi } from './motionState';
import { useMotionEdits } from './useMotionEdits';

const project = useProjectStore();
const editor = useEditorStore();
const edits = useMotionEdits();

const page = computed(() => project.pages[editor.activePageIndex]);
const isVideo = computed(() => page.value?.type === 'video');
const why = computed(() => edits.refusal(page.value));
const ro = computed(() => !!why.value);
const overlays = computed<OverlaySpec[]>(() => page.value?.motion?.overlays ?? []);
const sel = computed(() => overlays.value.find((o) => o.id === motionUi.selectedOverlay) ?? null);
const selDef = computed(() => (sel.value ? OVERLAY_KINDS[sel.value.kind] : null));

const adding = ref(false);
function add(kind: OverlayKind) { adding.value = false; edits.addOverlay(kind); }
function pick(o: OverlaySpec) { motionUi.selectedOverlay = motionUi.selectedOverlay === o.id ? null : o.id; if (motionUi.selectedOverlay !== o.id) motionUi.brush.on = false; }
function toggleBrush(o: OverlaySpec) {
  if (ro.value) return;
  if (motionUi.brush.on && motionUi.selectedOverlay === o.id) { motionUi.brush.on = false; return; }
  motionUi.selectedOverlay = o.id;
  motionUi.brush.on = true;
  motionUi.playing = false; // brush on the first frame
}
const num = (key: 'density' | 'speed' | 'size' | 'opacity' | 'wind', label: string) => computed({
  get: () => Math.round(((sel.value?.[key] as number | undefined) ?? (key === 'wind' ? 0 : 1)) * 100),
  set: (v: number) => { if (sel.value) edits.updateOverlay(sel.value.id, { [key]: key === 'wind' && v === 0 ? undefined : v / 100 } as Partial<OverlaySpec>, label, key); },
});
const density = num('density', 'Overlay amount');
const speed = num('speed', 'Overlay speed');
const size = num('size', 'Overlay size');
const opacity = num('opacity', 'Overlay opacity');
const wind = num('wind', 'Overlay wind');
const colour = computed({
  get: () => sel.value?.color ?? selDef.value?.colors[0] ?? '#ffffff',
  set: (v: string) => { if (sel.value) edits.updateOverlay(sel.value.id, { color: v }, 'Overlay colour', 'color'); },
});
function shuffle() { if (sel.value) edits.updateOverlay(sel.value.id, { seed: Math.floor(Math.random() * 2 ** 31) }, 'Shuffle overlay'); }

const BRUSH_MODES = [
  { value: 'erase' as const, label: 'Erase', icon: 'eraser' as const, title: 'Erase — hide the overlay where you paint (E)' },
  { value: 'restore' as const, label: 'Restore', icon: 'brush' as const, title: 'Restore — paint the overlay back (R)' },
];

// Camera — this page (its own camera; shown: own, else the album default, else None) or all pages.
const agent = useAgentStore();
const allEdit = useAllPagesEdit();
const scope = ref<'page' | 'all'>('page');
const override = ref(false);
const allMode = computed(() => scope.value === 'all' && project.pages.length > 1);
const albumCamera = computed(() => project.meta?.motionDefaults?.camera ?? { move: 'none' as CameraMove });
const shownCamera = computed(() => (allMode.value ? albumCamera.value : pageCamera(page.value, project.meta)));
const cameraMove = computed<CameraMove>(() => shownCamera.value.move);
const ownCamera = computed(() => !!page.value?.motion?.camera);
const photoPages = computed(() => project.pages.filter((p) => !p.locked && p.type !== 'video'));
const lockedCount = computed(() => project.pages.filter((p) => p.locked).length);
const camCount = computed(() => scopeCountText(cameraTargets(project.pages, override.value).length, photoPages.value.length,
  photoPages.value.filter(hasOwnCamera).length, override.value, 'camera'));
function setAllCamera(spec: { move: CameraMove; strength?: number }, coalesce?: string) {
  const ov = override.value;
  allEdit.run('Camera (all pages)', (m, pages) => { applyCameraAll(m, pages, spec, ov); }, coalesce ? `cam|${coalesce}|${ov}` : undefined);
}
function setMove(v: string | number) {
  const move = v as CameraMove;
  if (allMode.value) { setAllCamera({ move, strength: albumCamera.value.strength }); return; }
  edits.setCamera({ move, strength: shownCamera.value.strength });
}
const strength = computed({
  get: () => Math.round((shownCamera.value.strength ?? 1) * 100),
  set: (v: number) => {
    if (allMode.value) { setAllCamera({ ...albumCamera.value, strength: v / 100 }, 'strength'); return; }
    edits.setCamera({ ...shownCamera.value, strength: v / 100 }, 'strength');
  },
});
const hasCameraMove = computed(() => isCameraMove(shownCamera.value));
/** This page follows the album camera again (drops its own). */
function followAlbum() { edits.setCamera(null); }
/** Camera controls read-only: the page's reason (This page), only the agent lock (All pages). */
const camRo = computed(() => (allMode.value ? agent.locked : ro.value));

// Animated stickers on this page
const animated = computed(() => (page.value?.decorations ?? []).filter((d) => d.type === 'sticker' && d.anim));
const presetLabel = (id: string) => STICKER_ANIMS.find((a) => a.id === id)?.label ?? id;
const stickerName = (p: Record<string, unknown>) => String(p.emoji ?? p.glyph ?? (typeof p.svg === 'string' ? p.svg.replace(/[_-]/g, ' ') : '') ?? 'Sticker') || 'Sticker';
</script>

<template>
  <div class="p-3 space-y-4 text-sm" data-motion-panel>
    <div class="flex items-center gap-2">
      <div class="flex-1 min-w-0">
        <div class="pa-section">Motion</div>
        <div class="text-2xs text-pebble-text-dim truncate">Plays in Preview and Save video</div>
      </div>
      <button type="button" class="pa-btn !h-7 !px-2" :class="motionUi.playing ? '!border-pebble-accent !text-pebble-accent-soft' : ''" :disabled="isVideo"
              :aria-pressed="motionUi.playing" data-motion-play :title="motionUi.playing ? 'Stop — show the first frame' : 'Play the motion on the page'"
              @click="motionUi.playing = !motionUi.playing; if (motionUi.playing) motionUi.brush.on = false">
        <AppIcon :name="motionUi.playing ? 'pause' : 'play'" :size="14" />{{ motionUi.playing ? 'Stop' : 'Play' }}
      </button>
    </div>
    <p v-if="isVideo" class="pa-hint">A video page plays its video — no overlays or camera moves here.</p>
    <p v-else-if="why" class="pa-hint !text-pebble-warning">{{ why }}</p>

    <template v-if="!isVideo">
      <!-- OVERLAYS -->
      <section class="space-y-1.5">
        <div class="flex items-center justify-between">
          <div class="pa-label">Overlays</div>
          <div class="relative">
            <button type="button" class="pa-btn !h-7 !px-2" :disabled="ro || overlays.length >= MAX_OVERLAYS" data-motion-add
                    :title="overlays.length >= MAX_OVERLAYS ? `Up to ${MAX_OVERLAYS} overlays per page` : 'Add an animated overlay'" @click="adding = !adding">
              <AppIcon name="plus" :size="14" />Add
            </button>
            <div v-if="adding" class="fixed inset-0 z-[60]" @click="adding = false" />
            <div v-if="adding" class="absolute right-0 top-full mt-1 z-[61] w-56 p-1 grid grid-cols-2 gap-0.5 rounded-lg bg-pebble-surface-2 border border-pebble-border-strong/50 shadow-pop text-xs" role="menu" data-motion-kinds>
              <button v-for="k in OVERLAY_ORDER" :key="k" type="button" role="menuitem" class="text-left px-2 h-7 rounded hover:bg-pebble-hover truncate" :data-kind="k" @click="add(k)">{{ OVERLAY_KINDS[k].label }}</button>
            </div>
          </div>
        </div>
        <div v-for="o in overlays" :key="o.id" class="group flex items-center gap-1 h-8 pl-2 pr-0.5 rounded-md cursor-pointer border-l-2"
             :class="motionUi.selectedOverlay === o.id ? 'bg-pebble-accent/15 border-pebble-accent' : 'border-transparent hover:bg-pebble-hover'"
             :data-overlay-row="o.kind" @click="pick(o)">
          <span class="flex-1 truncate text-xs" :class="o.hidden ? 'text-pebble-text-off line-through' : ''">{{ OVERLAY_KINDS[o.kind]?.label ?? o.kind }}</span>
          <AppIcon v-if="o.mask" name="eraser" :size="12" class="text-pebble-text-off" title="Partly erased" />
          <AppIconButton size="sm" :icon="o.hidden ? 'eye-off' : 'eye'" :label="o.hidden ? 'Show overlay' : 'Hide overlay'" :disabled="ro" placement="top" @click.stop="edits.updateOverlay(o.id, { hidden: o.hidden ? undefined : true }, o.hidden ? 'Show overlay' : 'Hide overlay')" />
          <AppIconButton size="sm" icon="eraser" toggle :active="motionUi.brush.on && motionUi.selectedOverlay === o.id" label="Erase / restore brush" :disabled="ro" placement="top" data-motion-brush @click.stop="toggleBrush(o)" />
          <AppIconButton size="sm" icon="trash" label="Remove overlay" :disabled="ro" placement="top" @click.stop="edits.removeOverlay(o.id)" />
        </div>
        <p v-if="!overlays.length" class="pa-hint">Snow, confetti, sparkles… drawn over the page and animated in Preview.</p>

        <!-- Selected overlay -->
        <div v-if="sel && selDef" class="rounded-md border border-pebble-border p-2 space-y-1.5" data-motion-overlay-edit>
          <template v-if="motionUi.brush.on">
            <div class="flex items-center gap-2">
              <AppSegmented v-model="motionUi.brush.mode" :options="BRUSH_MODES" />
              <div class="flex-1" />
              <button type="button" class="pa-btn !h-7 !px-2" @click="motionUi.brush.on = false">Done</button>
            </div>
            <AppSlider v-model="motionUi.brush.size" label="Size" :min="4" :max="500" unit="px" :reset-to="60" />
            <AppSlider v-model="motionUi.brush.hardness" label="Hardness" :min="0" :max="100" unit="%" :reset-to="40" />
            <AppSlider v-model="motionUi.brush.opacity" label="Opacity" :min="1" :max="100" unit="%" :reset-to="100" />
            <p class="pa-hint">Paint on the page. Erased areas are tinted while the brush is on. <kbd class="pa-kbd">[</kbd><kbd class="pa-kbd">]</kbd> size · <kbd class="pa-kbd">E</kbd><kbd class="pa-kbd">R</kbd> erase / restore · <kbd class="pa-kbd">Esc</kbd> done. Each stroke is one undo step.</p>
          </template>
          <template v-else>
            <AppSlider v-model="density" label="Amount" :min="5" :max="100" unit="%" :reset-to="Math.round(selDef.density * 100)" :disabled="ro" />
            <AppSlider v-model="speed" label="Speed" :min="20" :max="300" unit="%" :reset-to="100" :disabled="ro" />
            <AppSlider v-model="size" label="Size" :min="30" :max="300" unit="%" :reset-to="100" :disabled="ro" />
            <AppSlider v-model="opacity" label="Opacity" :min="0" :max="100" unit="%" :reset-to="100" :disabled="ro" />
            <AppSlider v-if="selDef.wind" v-model="wind" label="Wind" :min="-100" :max="100" unit="" :reset-to="0" :disabled="ro" />
            <div class="flex items-center gap-1">
              <div class="flex-1 min-w-0"><AppColorPicker v-model="colour" label="Colour" /></div>
              <AppIconButton v-if="sel.color" size="sm" icon="rotate-ccw" label="Own colours" :disabled="ro" placement="top" @click="edits.updateOverlay(sel.id, { color: undefined }, 'Overlay colour')" />
            </div>
            <div class="flex gap-1.5 pt-0.5">
              <button type="button" class="pa-btn !h-7 !px-2 flex-1" :disabled="ro" title="A new random layout of the particles" @click="shuffle"><AppIcon name="repeat" :size="13" />Shuffle</button>
              <button type="button" class="pa-btn !h-7 !px-2 flex-1" :disabled="ro" @click="toggleBrush(sel)"><AppIcon name="eraser" :size="13" />Erase…</button>
              <AppIconButton v-if="sel.mask" size="sm" icon="x" label="Clear erasing (show the whole overlay)" :disabled="ro" placement="top" @click="edits.setOverlayMask(page!.id, sel.id, undefined, 'Clear overlay erasing')" />
            </div>
          </template>
        </div>
      </section>

      <!-- CAMERA -->
      <section class="space-y-1.5" data-motion-camera-section>
        <PageScopeSwitch v-if="project.pages.length > 1" v-model:scope="scope" v-model:override="override" what="camera" :locked="lockedCount" :disabled="agent.locked" />
        <AppDropdown :label="allMode ? 'Camera · all pages' : 'Camera'" :model-value="cameraMove" :options="CAMERA_MOVES.map((m) => ({ value: m.id, label: m.label }))" data-motion-camera
                     :class="camRo ? 'pointer-events-none opacity-60' : ''" @update:model-value="setMove" />
        <AppSlider v-if="hasCameraMove" v-model="strength" label="Strength" :min="25" :max="200" unit="%" :reset-to="100" :disabled="camRo" />
        <p v-if="allMode" class="pa-hint" data-scope-count="camera">{{ camCount }}</p>
        <p v-else-if="ownCamera" class="pa-hint">This page has its own camera. <button type="button" class="text-pebble-accent-soft hover:underline" :disabled="ro" data-motion-camera-follow @click="followAlbum">Use the album’s ({{ CAMERA_MOVES.find((m) => m.id === albumCamera.move)?.label ?? albumCamera.move }})</button></p>
        <p class="pa-hint">Moves inside the page (never past its edge) in Preview and Save video. Default None; Auto = the gentle random zoom. Preview’s “Ken Burns” switch turns camera motion off.</p>
      </section>

      <!-- ANIMATED STICKERS -->
      <section class="space-y-1.5">
        <div class="pa-label">Animated stickers</div>
        <div class="flex gap-1.5">
          <button type="button" class="pa-btn !h-7 !px-2 flex-1" :disabled="ro" data-motion-star @click="edits.addAnimatedSticker('star')">⭐ Twinkling star</button>
          <button type="button" class="pa-btn !h-7 !px-2 flex-1" :disabled="ro" @click="edits.addAnimatedSticker('heart')">❤️ Beating heart</button>
        </div>
        <button v-for="d in animated" :key="d.id" type="button" class="flex items-center gap-2 w-full h-7 px-2 rounded hover:bg-pebble-hover text-xs text-left"
                :title="'Select this sticker'" @click="editor.requestSelect(d.id, true)">
          <span class="flex-1 truncate">{{ stickerName(d.params) }}</span>
          <span class="text-2xs text-pebble-text-dim">{{ presetLabel(d.anim!.preset) }}</span>
        </button>
        <p class="pa-hint">Any sticker can move: select it on the page → Animation.</p>
      </section>
    </template>
  </div>
</template>
