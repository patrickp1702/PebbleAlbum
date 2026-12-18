<script setup lang="ts">
/**
 * VideoTools.vue — the Video tab's row of options (add-on; contract src/types/video.types.ts).
 * Icon-first, each opens a small popover (VideoPop.vue) on demand. They apply to the SCOPE:
 * the selected part, or the whole video (every part) when no part is selected:
 *   Speed · Volume · Filter · Stabilize · Duplicate (a part only).
 * The page look is for the whole page whatever is selected:
 *   Fit / Fill · Rotate 90° · Mirror · Background colour.
 * Every change is ONE undo step (projectStore.setVideoCuts / editPageVideo / setVideoVolume;
 * sliders coalesce). Page lock and the AI agent's lock disable them.
 */
import { computed, ref } from 'vue';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import type { VideoCut, VideoFilter, VideoFilterPreset } from '@shared/video.types';
import {
  videoCuts, patchParts, duplicateCut, partSpeed, videoLook, SPEED_PRESETS, SPEED_MIN, SPEED_MAX, SOUND_MAX_SPEED, FILTER_PRESETS,
} from '@/engine/videoPages';
import { cssFilter } from '@/engine/videoCompositor';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppSlider from '@/components/ui/AppSlider.vue';
import AppColorPicker from '@/components/ui/AppColorPicker.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import VideoPop from './VideoPop.vue';
import { useVideoPageActions } from './useVideoPageActions';

const props = defineProps<{ index: number; scope: number | null; locked: boolean }>();
const emit = defineEmits<{ (e: 'select', i: number): void }>();

const project = useProjectStore();
const editor = useEditorStore();
const actions = useVideoPageActions();

const page = computed(() => project.pages[props.index]);
const video = computed(() => page.value?.video);
const cuts = computed<VideoCut[]>(() => videoCuts(video.value));
/** The parts the options act on. */
const scoped = computed<VideoCut[]>(() => (props.scope === null ? cuts.value : cuts.value[props.scope] ? [cuts.value[props.scope]] : []));
const look = computed(() => videoLook(video.value));
const where = computed(() => (props.scope === null ? 'whole video' : `part ${props.scope + 1}`));

// ── Popovers ───────────────────────────────────────────────────────────────────
type Pop = '' | 'speed' | 'volume' | 'filter' | 'background';
const open = ref<Pop>('');
const anchors: Record<string, HTMLElement | null> = {};
const anchorRef = (k: Pop) => (el: unknown) => { anchors[k] = (el as { $el?: HTMLElement } | null)?.$el ?? (el as HTMLElement | null); };
function toggle(k: Pop) { open.value = open.value === k ? '' : k; }

// ── Edits ──────────────────────────────────────────────────────────────────────
function setParts(fn: (c: VideoCut) => VideoCut, description: string, coalesce?: string) {
  if (props.locked || !video.value) return;
  if (project.setVideoCuts(props.index, patchParts(cuts.value, props.scope, fn), `${description} (${where.value})`, coalesce)) editor.requestRender();
}
function setLook(patch: Partial<{ background: string; fit: 'fit' | 'fill'; rotate: 0 | 90 | 180 | 270; flip: boolean }>, description: string, coalesce?: string) {
  if (props.locked || !video.value) return;
  if (project.editPageVideo(props.index, description, (v) => { Object.assign(v, patch); return true; }, coalesce)) editor.requestRender();
}

// Speed
const speedNow = computed<number | null>(() => {
  const s = scoped.value.map((c) => partSpeed(c));
  return s.length && s.every((x) => Math.abs(x - s[0]) < 1e-6) ? s[0] : null; // null = mixed
});
const speedLabel = computed(() => (speedNow.value === null ? 'Mixed' : `${+speedNow.value.toFixed(2)}×`));
const customSpeed = ref('');
function setSpeed(v: number) {
  const sp = Math.max(SPEED_MIN, Math.min(SPEED_MAX, Math.round(v * 100) / 100));
  if (!Number.isFinite(sp)) return;
  setParts((c) => ({ ...c, speed: sp }), `Speed ${sp}×`);
}
function applyCustom() {
  const v = Number(String(customSpeed.value).replace(',', '.').replace(/[x×]/i, ''));
  if (Number.isFinite(v) && v > 0) setSpeed(v);
  customSpeed.value = '';
}

// Volume: whole video = the video's own sound (mute + level); a part = that part's level.
const partVol = computed(() => {
  const v = scoped.value.map((c) => c.volume ?? 1);
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) : 100;
});
const volumePct = computed({
  get: () => (props.scope === null ? Math.round((video.value?.volume ?? 1) * 100) : partVol.value),
  set: (n: number) => {
    if (props.locked) return;
    if (props.scope === null) project.setVideoVolume(props.index, n / 100);
    else setParts((c) => ({ ...c, volume: n / 100 }), 'Part volume', `part-volume-${props.scope}`);
  },
});
let lastVolume = 1; // remembered for un-mute (session only)
function toggleMute() {
  const v = video.value;
  if (!v || props.locked) return;
  if (v.volume > 0) { lastVolume = v.volume; project.setVideoVolume(props.index, 0); } else project.setVideoVolume(props.index, lastVolume || 1);
}
const muted = computed(() => (video.value?.volume ?? 1) === 0 || (props.scope !== null && partVol.value === 0));
const fastSilent = computed(() => scoped.value.some((c) => partSpeed(c) > SOUND_MAX_SPEED));

// Filter
const FILTER_LABEL: Record<VideoFilterPreset, string> = { none: 'None', vivid: 'Vivid', warm: 'Warm', cool: 'Cool', mono: 'Mono', sepia: 'Sepia', faded: 'Faded' };
const filterNow = computed<VideoFilter>(() => scoped.value[0]?.filter ?? {});
const filtered = computed(() => scoped.value.some((c) => !!c.filter));
function setFilter(patch: Partial<VideoFilter>, coalesce?: string) {
  setParts((c) => ({ ...c, filter: { ...(c.filter ?? {}), ...patch } }), 'Filter', coalesce);
}
const adj = (k: 'brightness' | 'contrast' | 'saturation') => computed({
  get: () => Math.round((filterNow.value[k] ?? 0) * 100),
  set: (n: number) => setFilter({ [k]: n / 100 }, `filter-${k}-${props.scope}`),
});
const brightness = adj('brightness'); const contrast = adj('contrast'); const saturation = adj('saturation');
const presetThumb = (p: VideoFilterPreset) => ({ filter: cssFilter({ preset: p }) });

// Stabilize
const stabOn = computed(() => scoped.value.length > 0 && scoped.value.every((c) => !!c.stabilize));
const stabRunning = computed(() => actions.stab.value && actions.stab.value.pageId === page.value?.id ? actions.stab.value : null);
function toggleStab() {
  if (props.locked || !video.value) return;
  if (stabRunning.value) { actions.cancelStabilize(props.index); return; }
  void actions.stabilize(props.index, props.scope, !stabOn.value);
}

// Duplicate (a part)
function duplicate() {
  if (props.locked || props.scope === null) return;
  const r = duplicateCut(cuts.value, props.scope);
  if (r && project.setVideoCuts(props.index, r.cuts, `Duplicate part ${props.scope + 1}`)) emit('select', r.index);
}

// Look
const BG_SWATCHES = ['#000000', '#ffffff', '#1f2937', '#f5efe6', '#7c6a58', '#0f3d3e'];
const bg = computed({ get: () => look.value.background, set: (c: string) => { if (/^#[0-9a-f]{6}$/i.test(c)) setLook({ background: c.toLowerCase() }, 'Video background', 'video-bg'); } });
</script>

<template>
  <div class="flex items-center gap-0.5" data-video-tools>
    <!-- Part / whole-video options -->
    <span :ref="anchorRef('speed')" class="inline-flex">
      <button type="button" class="pa-iconbtn !h-7 !w-auto px-1.5 gap-1 text-2xs tabular-nums" :class="open === 'speed' || (speedNow !== null && speedNow !== 1) ? '!text-pebble-accent-soft' : ''"
              :disabled="locked || !video" :title="`Speed (${where})`" aria-label="Speed" data-video-speed @click="toggle('speed')">
        <AppIcon name="gauge" :size="15" />{{ speedLabel }}
      </button>
    </span>
    <span :ref="anchorRef('volume')" class="inline-flex">
      <AppIconButton size="sm" :icon="muted ? 'volume-x' : 'volume'" :label="`Sound (${where})`" placement="top" :active="open === 'volume'"
                     :disabled="locked || !video?.hasAudio" disabled-hint="This video has no sound" data-video-volume @click="toggle('volume')" />
    </span>
    <span :ref="anchorRef('filter')" class="inline-flex">
      <AppIconButton size="sm" icon="filters" :label="`Colour filter (${where})`" placement="top" :active="open === 'filter' || filtered"
                     :disabled="locked || !video" data-video-filter @click="toggle('filter')" />
    </span>
    <AppIconButton v-if="!stabRunning" size="sm" icon="stabilize" placement="top" toggle :active="stabOn"
                   :label="stabOn ? `Stabilize is on (${where}) — click to turn it off` : `Stabilize gently (${where}): less shake, a 5 % zoom`"
                   :disabled="locked || !video || (!!actions.busy.value && actions.busy.value !== 'stabilize')" data-video-stab @click="toggleStab" />
    <button v-else type="button" class="pa-iconbtn !h-7 !w-auto px-1.5 gap-1 text-2xs tabular-nums !text-pebble-accent-soft" title="Stabilizing — click to cancel"
            aria-label="Cancel stabilize" data-video-stab-progress @click="toggleStab">
      <AppIcon name="stabilize" :size="15" class="animate-pulse" />{{ stabRunning.pct }}%<AppIcon name="x" :size="12" />
    </button>
    <AppIconButton size="sm" icon="copy" label="Duplicate the selected part" placement="top" :disabled="locked || scope === null"
                   disabled-hint="Click a part to select it" data-video-duplicate @click="duplicate" />
    <div class="w-px h-5 bg-pebble-border mx-1" />
    <!-- Page look (whole page) -->
    <AppIconButton size="sm" :icon="look.fit === 'fill' ? 'maximize' : 'frame'" placement="top" toggle :active="look.fit === 'fill'"
                   :label="look.fit === 'fill' ? 'Fill: the video covers the page (cropped) — click for Fit' : 'Fit: the whole video on the background — click to Fill the page'"
                   :disabled="locked || !video" data-video-fit @click="setLook({ fit: look.fit === 'fill' ? 'fit' : 'fill' }, look.fit === 'fill' ? 'Video: fit' : 'Video: fill')" />
    <AppIconButton size="sm" icon="rotate-cw" :label="`Rotate 90° (now ${look.rotate}°)`" placement="top" :active="look.rotate !== 0"
                   :disabled="locked || !video" data-video-rotate @click="setLook({ rotate: ((look.rotate + 90) % 360) as 0 | 90 | 180 | 270 }, 'Rotate video')" />
    <AppIconButton size="sm" icon="flip-h" label="Mirror left–right" placement="top" toggle :active="look.flip"
                   :disabled="locked || !video" data-video-flip @click="setLook({ flip: !look.flip }, 'Mirror video')" />
    <span :ref="anchorRef('background')" class="inline-flex">
      <button type="button" class="pa-iconbtn !h-7 !w-7" :disabled="locked || !video" title="Page colour around the video" aria-label="Background colour" data-video-bg @click="toggle('background')">
        <span class="w-4 h-4 rounded border border-pebble-border-strong" :style="{ background: look.background }" />
      </button>
    </span>

    <!-- Popovers -->
    <VideoPop v-if="open === 'speed'" :anchor="anchors.speed" :title="`Speed · ${where}`" :width="252" @close="open = ''">
      <div class="grid grid-cols-4 gap-1">
        <button v-for="p in SPEED_PRESETS" :key="p" type="button" class="pa-btn !h-7 !px-0 justify-center tabular-nums"
                :class="speedNow !== null && Math.abs(speedNow - p) < 1e-6 ? '!border-pebble-accent !text-pebble-accent-soft' : ''"
                :data-speed="p" @click="setSpeed(p)">{{ p }}×</button>
      </div>
      <form class="flex items-center gap-1.5" @submit.prevent="applyCustom">
        <input v-model="customSpeed" class="pa-input h-7 !py-0 w-20 text-xs tabular-nums" :placeholder="`${SPEED_MIN}–${SPEED_MAX}`" inputmode="decimal" aria-label="Custom speed" data-speed-custom />
        <button type="submit" class="pa-btn !h-7 !px-2">Set</button>
        <span class="text-2xs text-pebble-text-dim">custom ×</span>
      </form>
      <p class="text-2xs text-pebble-text-dim leading-snug">Sound keeps its pitch; above {{ SOUND_MAX_SPEED }}× the part plays silent.</p>
    </VideoPop>

    <VideoPop v-if="open === 'volume'" :anchor="anchors.volume" :title="scope === null ? 'The video’s sound' : `Sound · ${where}`" @close="open = ''">
      <div class="flex items-center gap-2">
        <AppIconButton v-if="scope === null" size="sm" :icon="(video?.volume ?? 1) > 0 ? 'volume' : 'volume-x'" :label="(video?.volume ?? 1) > 0 ? 'Mute the video’s sound' : 'Use the video’s sound'"
                       placement="top" toggle :active="video?.volume === 0" data-video-mute @click="toggleMute" />
        <AppSlider v-model="volumePct" class="flex-1" :min="0" :max="100" :step="1" :reset-to="100" />
        <span class="w-9 text-right tabular-nums text-pebble-text-dim">{{ volumePct }}%</span>
      </div>
      <p v-if="scope !== null" class="text-2xs text-pebble-text-dim leading-snug">On top of the whole video’s level ({{ Math.round((video?.volume ?? 1) * 100) }}%).</p>
      <p v-if="fastSilent" class="text-2xs text-pebble-warning leading-snug">Faster than {{ SOUND_MAX_SPEED }}×: plays silent.</p>
    </VideoPop>

    <VideoPop v-if="open === 'filter'" :anchor="anchors.filter" :title="`Filter · ${where}`" :width="264" @close="open = ''">
      <template #aside><button type="button" class="underline normal-case font-normal" :disabled="!filtered" @click="setParts((c) => ({ ...c, filter: undefined }), 'Filter off')">Reset</button></template>
      <div class="grid grid-cols-4 gap-1">
        <button v-for="p in FILTER_PRESETS" :key="p" type="button" class="flex flex-col items-center gap-0.5 rounded-md border p-0.5"
                :class="(filterNow.preset ?? 'none') === p ? 'border-pebble-accent text-pebble-accent-soft' : 'border-transparent hover:border-pebble-border-strong'"
                :data-filter="p" @click="setFilter({ preset: p })">
          <span class="w-full h-6 rounded-sm" :style="presetThumb(p)" style="background: linear-gradient(90deg,#d9734a,#e8c25c 35%,#6aa86a 65%,#4a7fc0)" />
          <span class="text-2xs">{{ FILTER_LABEL[p] }}</span>
        </button>
      </div>
      <AppSlider v-model="brightness" label="Brightness" :min="-50" :max="50" :step="1" />
      <AppSlider v-model="contrast" label="Contrast" :min="-50" :max="50" :step="1" />
      <AppSlider v-model="saturation" label="Saturation" :min="-50" :max="50" :step="1" />
    </VideoPop>

    <VideoPop v-if="open === 'background'" :anchor="anchors.background" title="Page colour" @close="open = ''">
      <div class="flex gap-1">
        <button v-for="c in BG_SWATCHES" :key="c" type="button" class="w-6 h-6 rounded border" :class="look.background === c ? 'border-pebble-accent ring-1 ring-pebble-accent' : 'border-pebble-border-strong'"
                :style="{ background: c }" :title="c" :aria-label="`Background ${c}`" :data-bg="c" @click="bg = c" />
      </div>
      <AppColorPicker v-model="bg" />
      <p class="text-2xs text-pebble-text-dim leading-snug">Shows around the video (Fit) — also on the printed page.</p>
    </VideoPop>
  </div>
</template>
