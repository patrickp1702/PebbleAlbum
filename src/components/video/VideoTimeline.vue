<script setup lang="ts">
/**
 * VideoTimeline.vue — the VIDEO tab of a video page's bottom tray (add-on; contract
 * src/types/video.types.ts). InShot's video tab as the model, compact, NOT a video editor:
 *  • play / pause + time; the video plays IN THE PAGE on the editor canvas (editorVideoPlayer.ts
 *    hands its <video> to the canvas — no separate preview here);
 *  • a ruler in OUTPUT time (the kept parts played end to end) and a filmstrip of the kept
 *    parts laid end to end, with a seam between parts;
 *  • click a part to select it → drag its left / right handle to trim it (the canvas shows the
 *    frame at the handle); Split (at the playhead), Delete (the selected part — never the last);
 *  • a SCOPE chip: "Whole video" or "Part N" (the selected part); the options row (VideoTools.vue:
 *    speed, sound, filter, stabilize, duplicate + the page look) applies to it;
 *  • a small button on each SEAM between parts: its transition (the page-turn styles, or None)
 *    and its length; transitions overlap the seam (the length never changes);
 *  • zoom fit / in / out; Space = play / pause, Delete = remove the selected part, Esc = deselect.
 * Every edit is one undo step (projectStore.setVideoCuts / editPageVideo / setVideoVolume). Page
 * lock and the AI agent's lock disable editing. Audio clips are album-wide: the Audio tab.
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentStore } from '@/stores/agentStore';
import type { VideoCut, VideoTransitionStyle } from '@shared/video.types';
import {
  videoCuts, cutsLength, cutOffsets, splitCutsAt, trimCut, deleteCut, fmtTime, partSpeed, partOutLen, transitionAt,
  TRANSITION_STYLES, TRANSITION_DEFAULT_SEC, TRANSITION_MIN_SEC, TRANSITION_MAX_SEC, SOUND_MAX_SPEED,
} from '@/engine/videoPages';
import { cssFilter } from '@/engine/videoCompositor';
import { isTextEntry } from '@/composables/keyboard';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppSlider from '@/components/ui/AppSlider.vue';
import { createEditorVideoPlayer, type EditorVideoPlayer } from './editorVideoPlayer';
import VideoTools from './VideoTools.vue';
import VideoPop from './VideoPop.vue';

const props = withDefaults(defineProps<{ active?: boolean }>(), { active: true });

const project = useProjectStore();
const editor = useEditorStore();
const app = useAppStore();
const agent = useAgentStore();

const index = computed(() => editor.activePageIndex);
const page = computed(() => project.pages[index.value]);
const video = computed(() => page.value?.video);
const srcDur = computed(() => Math.max(0.1, video.value?.durationSec ?? 0.1));
const cuts = computed<VideoCut[]>(() => videoCuts(video.value));
const outLen = computed(() => Math.max(0.1, cutsLength(cuts.value)));
/** The page is locked, or the AI agent is editing this album: no edits from here. */
const locked = computed(() => !!page.value?.locked || agent.locked);

// ── Playback (in the page) ──────────────────────────────────────────────────────
let player: EditorVideoPlayer | null = null;
const ready = ref(false);
const t = ref(0);
const playing = ref(false);
let raf = 0;

function tick() {
  if (player) t.value = player.cuts.outTime;
  followPlayhead();
  if (playing.value) raf = requestAnimationFrame(tick);
}
function onEnded() { playing.value = false; cancelAnimationFrame(raf); t.value = outLen.value; }
async function togglePlay() {
  const p = player;
  if (!p || !ready.value) return;
  if (playing.value) { p.cuts.pause(); playing.value = false; cancelAnimationFrame(raf); t.value = p.cuts.outTime; return; }
  p.showInCanvas(true);
  const ok = await p.cuts.play(t.value >= outLen.value - 0.05 ? 0 : t.value);
  if (ok && player === p) { playing.value = true; cancelAnimationFrame(raf); raf = requestAnimationFrame(tick); }
}
function pause() { if (playing.value) void togglePlay(); }
function seek(out: number) {
  t.value = Math.max(0, Math.min(outLen.value, out));
  if (player && ready.value) { player.showInCanvas(true); player.cuts.seekOut(t.value); }
}

async function setup() {
  const folder = project.meta?.sourceFolder; const pg = page.value;
  if (!pg?.video || !folder) return;
  const meta = project.meta;
  if (!meta) return;
  const p = createEditorVideoPlayer(folder, pg, meta, { onEnded });
  player = p;
  const ok = await p.ready;
  if (!mounted || player !== p) return;
  ready.value = ok;
  if (!ok && p.error && !/can.t play here/i.test(p.error)) app.toast(`Can’t open the video: ${p.error}`, 'error', 5000);
  void grabFrames();
}
// Live edits (parts, settings, look, volume, undo) → the player; the playhead stays inside the new length.
watch(() => JSON.stringify(video.value ?? null), () => {
  if (player && video.value) player.update(video.value);
  if (t.value > outLen.value) t.value = outLen.value;
  if (player && ready.value && !playing.value) player.showInCanvas(true); // show the change in the page
});
// Preview (slideshow) opened over the editor: stop here.
watch(() => props.active, (on) => { if (!on) pause(); });

// ── Frames (grabbed once across the SOURCE, tiled per part) ─────────────────────
const frames = shallowRef<string[]>([]);
const posterUrl = ref('');
async function grabFrames() {
  const folder = project.meta?.sourceFolder; const v = video.value;
  if (!folder || !v) return;
  try { posterUrl.value = await window.pebble.readVideoPoster(folder, v.poster); } catch { /* no poster */ }
  let url = '';
  try { url = await window.pebble.videoUrl(folder, v.file); } catch { return; }
  const fv = document.createElement('video');
  fv.crossOrigin = 'anonymous'; fv.muted = true; fv.preload = 'auto'; fv.src = url;
  const once = (ev: string) => new Promise<void>((res, rej) => {
    const ok = () => { cleanup(); res(); }; const bad = () => { cleanup(); rej(new Error('frame')); };
    const cleanup = () => { fv.removeEventListener(ev, ok); fv.removeEventListener('error', bad); };
    fv.addEventListener(ev, ok); fv.addEventListener('error', bad);
    setTimeout(bad, 4000);
  });
  const n = Math.max(12, Math.min(60, Math.round(srcDur.value / 0.75)));
  try {
    await once('loadeddata');
    const cw = 112; const ch = Math.max(16, Math.round((cw * (fv.videoHeight || 9)) / (fv.videoWidth || 16)));
    const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
    const ctx = cv.getContext('2d');
    const out: string[] = [];
    for (let i = 0; i < n; i += 1) {
      fv.currentTime = ((i + 0.5) / n) * srcDur.value;
      // eslint-disable-next-line no-await-in-loop
      await once('seeked');
      ctx?.drawImage(fv, 0, 0, cw, ch);
      out.push(cv.toDataURL('image/jpeg', 0.6));
      if (!mounted) return;
      if (i % 8 === 7 || i === n - 1) frames.value = [...out, ...Array<string>(n - out.length).fill('')];
    }
  } catch { /* unplayable / tainted: the poster stands in */ } finally {
    fv.removeAttribute('src'); fv.load();
  }
}
function frameAt(src: number): string {
  const f = frames.value;
  if (!f.length) return posterUrl.value;
  return f[Math.max(0, Math.min(f.length - 1, Math.floor((src / srcDur.value) * f.length)))] || posterUrl.value;
}

// ── Zoom / layout ───────────────────────────────────────────────────────────────
const PAD = 12; const RULER_H = 16; const STRIP_H = 60;
const scroller = ref<HTMLDivElement | null>(null);
const contentEl = ref<HTMLDivElement | null>(null);
const viewW = ref(600);
const zoomK = ref(1);
const fitPps = computed(() => Math.max(4, (viewW.value - PAD * 2) / outLen.value));
const pps = computed(() => fitPps.value * zoomK.value);
const contentW = computed(() => Math.max(viewW.value - PAD * 2, outLen.value * pps.value));
function zoom(f: number) { zoomK.value = f === 0 ? 1 : Math.max(1, Math.min(40, zoomK.value * f)); }
const tileW = computed(() => {
  const v = video.value;
  return Math.max(24, Math.round(STRIP_H * ((v?.width || 16) / (v?.height || 9))));
});
const ticks = computed(() => {
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120];
  const step = steps.find((s) => s * pps.value >= 56) ?? 300;
  const out: { x: number; label: string }[] = [];
  for (let s = 0; s <= outLen.value + 1e-6; s += step) out.push({ x: s * pps.value, label: fmtTime(s, step < 1) });
  return out;
});
function followPlayhead() {
  const sc = scroller.value;
  if (!sc || !playing.value) return;
  const x = t.value * pps.value;
  if (x > sc.scrollLeft + sc.clientWidth - 30 || x < sc.scrollLeft) sc.scrollLeft = Math.max(0, x - 40);
}
let ro: ResizeObserver | null = null;

// ── Parts (cuts): layout, select, trim ──────────────────────────────────────────
const sel = ref<number | null>(null);
watch(cuts, (list) => { if (sel.value !== null && sel.value >= list.length) sel.value = null; });
watch(() => editor.selectedObjectId, (id) => { if (id) sel.value = null; });
function select(i: number | null) {
  sel.value = i;
  if (i !== null && editor.selectedObjectId) editor.selectObject(null); // one selection at a time (Delete)
}

interface Drag { i: number; edge: 'start' | 'end'; x0: number; orig: VideoCut[]; preview: VideoCut[] | null }
const drag = ref<Drag | null>(null);
/** Boxes of the parts on the strip (output layout; the part being trimmed follows the handle). */
const boxes = computed(() => {
  const base = cuts.value; const offs = cutOffsets(base); const d = drag.value; const k = pps.value;
  return base.map((c, i) => {
    const sp = partSpeed(c);
    let x = offs[i] * k; let from = c.from; let to = c.to;
    if (d && d.i === i && d.preview) {
      const n = d.preview[i];
      if (d.edge === 'start') x += ((n.from - c.from) / sp) * k;
      from = n.from; to = n.to;
    }
    const w = ((to - from) / sp) * k;
    const n = Math.max(1, Math.ceil(w / tileW.value));
    const tiles = Array.from({ length: n }, (_, j) => {
      const tx = j * tileW.value; const tw = Math.min(tileW.value, w - tx);
      return { x: tx, w: Math.max(0, tw), src: from + ((tx + tw / 2) / Math.max(1, w)) * (to - from) };
    });
    return {
      i, x, w, from, to, tiles, dragging: !!d && d.i === i,
      speed: sp, stab: !!c.stabilize, silent: (c.volume ?? 1) === 0 || sp > SOUND_MAX_SPEED, filter: cssFilter(c.filter),
    };
  });
});
function partAt(clientX: number): { i: number; out: number } | null {
  const r = contentEl.value?.getBoundingClientRect();
  if (!r) return null;
  const out = Math.max(0, Math.min(outLen.value, (clientX - r.left - PAD) / pps.value));
  const offs = cutOffsets(cuts.value);
  let i = offs.findIndex((o, k) => out >= o && out < o + partOutLen(cuts.value[k]));
  if (i < 0) i = cuts.value.length - 1;
  return { i, out };
}
let scrubbing = false;
function scrubDown(e: PointerEvent, selectPart: boolean) {
  if (e.button !== 0) return;
  e.stopPropagation();
  scrubbing = true;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  pause();
  const p = partAt(e.clientX);
  if (!p) return;
  if (selectPart) select(p.i);
  seek(p.out);
}
function scrubMove(e: PointerEvent) { if (scrubbing) { const p = partAt(e.clientX); if (p) seek(p.out); } }
function scrubUp() { scrubbing = false; }

function handleDown(e: PointerEvent, i: number, edge: 'start' | 'end') {
  if (e.button !== 0) return;
  e.stopPropagation();
  if (locked.value) return;
  pause();
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  drag.value = { i, edge, x0: e.clientX, orig: cuts.value.map((c) => ({ ...c })), preview: null };
}
function handleMove(e: PointerEvent) {
  const d = drag.value;
  if (!d) return;
  const c = d.orig[d.i];
  const dx = ((e.clientX - d.x0) / pps.value) * partSpeed(c); // screen = output time; edges move in source time
  d.preview = trimCut(d.orig, d.i, d.edge, d.edge === 'start' ? c.from + dx : c.to + dx, srcDur.value);
  // Show the frame at the handle in the page (InShot-style).
  const n = d.preview?.[d.i];
  if (n && player && ready.value) {
    player.showInCanvas(true);
    player.cuts.showSource(d.i, d.edge === 'start' ? n.from : Math.max(n.from, n.to - 0.04));
  }
}
function handleUp() {
  const d = drag.value;
  drag.value = null;
  if (!d?.preview || JSON.stringify(d.preview) === JSON.stringify(d.orig)) return;
  project.setVideoCuts(index.value, d.preview, d.edge === 'start' ? 'Trim video start' : 'Trim video end');
  // Playhead on the trimmed edge.
  const offs = cutOffsets(d.preview);
  const n = d.preview[d.i];
  seek(d.edge === 'start' ? offs[d.i] : offs[d.i] + partOutLen(n) - 0.05);
}

// ── Split / delete ──────────────────────────────────────────────────────────────
const canSplit = computed(() => !!splitCutsAt(cuts.value, t.value));
function splitAtPlayhead() {
  if (locked.value || !video.value) return;
  const r = splitCutsAt(cuts.value, t.value);
  if (!r) { app.toast('Move the playhead inside a part (not right at its edge) to split it.', 'info', 2500); return; }
  if (project.setVideoCuts(index.value, r.cuts, 'Split video')) select(r.index);
}
function deleteSelected() {
  if (locked.value || sel.value === null) return;
  const i = sel.value;
  const next = deleteCut(cuts.value, i);
  if (!next) { app.toast('The last part of the video can’t be deleted — trim it instead.', 'info', 3000); return; }
  pause();
  if (!project.setVideoCuts(index.value, next, 'Delete video part')) return;
  sel.value = null;
  const offs = cutOffsets(next);
  seek(offs[Math.min(i, next.length - 1)] ?? 0);
}

// ── Seams: the transition from one part into the next ─────────────────────────────
const TRANSITION_LABEL: Record<VideoTransitionStyle, string> = {
  curl: 'Page curl', slide: 'Slide', push: 'Push', fade: 'Fade', zoom: 'Zoom', flip_up: 'Flip up', hard: 'Hard flip',
};
const seams = computed(() => {
  const list = cuts.value; const offs = cutOffsets(list);
  return list.slice(0, -1).map((c, k) => ({ k, x: offs[k + 1] * pps.value, style: c.transition?.style ?? null, eff: transitionAt(list, k)?.sec ?? 0, want: c.transition?.sec ?? TRANSITION_DEFAULT_SEC }));
});
const seamOpen = ref<number | null>(null);
const seamAnchor = ref<HTMLElement | null>(null);
function openSeam(e: MouseEvent, k: number) {
  seamAnchor.value = e.currentTarget as HTMLElement;
  seamOpen.value = seamOpen.value === k ? null : k;
}
function setTransition(k: number, style: VideoTransitionStyle | null, sec?: number, coalesce?: string) {
  if (locked.value || !video.value) return;
  const list = cuts.value.map((c, i) => {
    if (i !== k) return c;
    const { transition: _t, ...rest } = c;
    return style ? { ...rest, transition: { style, sec: sec ?? c.transition?.sec ?? TRANSITION_DEFAULT_SEC } } : rest;
  });
  if (project.setVideoCuts(index.value, list, style ? `Transition: ${TRANSITION_LABEL[style]}` : 'No transition', coalesce) && !playing.value) {
    // Show the middle of it in the page.
    const offs = cutOffsets(videoCuts(video.value));
    if (style) seek(offs[k + 1] - 0.0001);
  }
}
const seamSec = computed({
  get: () => (seamOpen.value === null ? TRANSITION_DEFAULT_SEC : (cuts.value[seamOpen.value]?.transition?.sec ?? TRANSITION_DEFAULT_SEC)),
  set: (v: number) => { const k = seamOpen.value; const st = k === null ? null : cuts.value[k]?.transition?.style; if (k !== null && st) setTransition(k, st, v, `seam-${k}`); },
});

// ── Keys: Space = play/pause, Delete = remove the selected part ─────────────────
function onKey(e: KeyboardEvent) {
  if (!props.active || isTextEntry(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (editor.cutoutRequest) return;
  if (e.code === 'Space') { e.preventDefault(); void togglePlay(); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && sel.value !== null && !editor.hasSelection) { e.preventDefault(); deleteSelected(); }
  else if (e.key === 'Escape' && sel.value !== null) sel.value = null;
}

let mounted = false;
onMounted(() => {
  mounted = true;
  window.addEventListener('keydown', onKey);
  if (scroller.value && typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => { if (scroller.value && scroller.value.clientWidth > 0) viewW.value = scroller.value.clientWidth; });
    ro.observe(scroller.value);
    if (scroller.value.clientWidth > 0) viewW.value = scroller.value.clientWidth;
  }
  void setup();
});
onBeforeUnmount(() => {
  mounted = false;
  window.removeEventListener('keydown', onKey);
  cancelAnimationFrame(raf);
  ro?.disconnect();
  player?.dispose(); player = null; // the page shows its poster again
});
defineExpose({ togglePlay, seek });
/** The selected part (from the options row: a duplicate selects its copy). */
function onToolSelect(i: number) { select(i); const offs = cutOffsets(cuts.value); seek(offs[i] ?? 0); }
</script>

<template>
  <div class="h-full flex flex-col" data-video-timeline>
    <!-- Toolbar: transport · scope · split / delete · options (VideoTools) · zoom -->
    <div class="flex items-center gap-1 h-9 border-b border-pebble-border shrink-0 pl-2 pr-1.5 min-w-0">
      <AppIconButton size="sm" :icon="playing ? 'pause' : 'play'" :label="playing ? 'Pause' : 'Play in the page'" shortcut="Space" placement="top" :disabled="!ready" data-tl-play @click="togglePlay" />
      <span class="text-xs tabular-nums text-pebble-text-dim w-[5.5rem] shrink-0" data-tl-time>{{ video ? `${fmtTime(t, true)} / ${fmtTime(outLen, true)}` : '—' }}</span>
      <button type="button" class="h-6 px-2 rounded-full border text-2xs font-medium inline-flex items-center gap-1 shrink-0"
              :class="sel === null ? 'border-pebble-border-strong text-pebble-text-dim' : 'border-pebble-accent text-pebble-accent-soft bg-pebble-accent/10'"
              :title="sel === null ? 'The options apply to the whole video — click a part to choose one' : 'The options apply to this part — click to go back to the whole video'"
              :disabled="!video" data-video-scope @click="select(null)">
        <template v-if="sel === null">Whole video</template>
        <template v-else>Part {{ sel + 1 }}<AppIcon name="x" :size="11" /></template>
      </button>
      <div class="w-px h-5 bg-pebble-border mx-0.5" />
      <AppIconButton size="sm" icon="scissors" label="Split at the playhead" placement="top" :disabled="!video || !canSplit || locked"
                     disabled-hint="Put the playhead inside a part to split it" data-tl-split @click="splitAtPlayhead" />
      <AppIconButton size="sm" icon="trash" label="Delete the selected part" shortcut="Del" placement="top" :disabled="sel === null || cuts.length <= 1 || locked"
                     :disabled-hint="cuts.length <= 1 ? 'Split the video first — the last part can’t be deleted' : 'Click a part to select it'" data-tl-delete @click="deleteSelected" />
      <div class="w-px h-5 bg-pebble-border mx-0.5" />
      <VideoTools v-if="video" class="min-w-0 overflow-x-auto" :index="index" :scope="sel" :locked="locked" @select="onToolSelect" />
      <div class="flex-1" />
      <AppIconButton size="sm" icon="zoom-out" label="Zoom out" placement="top" :disabled="zoomK <= 1" @click="zoom(1 / 1.6)" />
      <AppIconButton size="sm" icon="maximize" label="Fit the whole video" placement="top" @click="zoom(0)" />
      <AppIconButton size="sm" icon="zoom-in" label="Zoom in" placement="top" data-tl-zoomin @click="zoom(1.6)" />
    </div>

    <p v-if="!video" class="pa-hint p-3">Add a video to this page first (the button on the page, or the Video panel on the right).</p>
    <!-- Strip -->
    <div v-else ref="scroller" class="flex-1 min-w-0 overflow-x-auto overflow-y-hidden relative" @pointerdown="select(null)">
      <div ref="contentEl" class="relative h-full" :style="{ width: contentW + PAD * 2 + 'px' }">
        <!-- Ruler (output time): click / drag = move the playhead -->
        <div class="absolute left-0 right-0 top-0 cursor-col-resize select-none" :style="{ height: RULER_H + 'px' }" data-tl-ruler
             @pointerdown="scrubDown($event, false)" @pointermove="scrubMove" @pointerup="scrubUp" @pointercancel="scrubUp">
          <div v-for="tk in ticks" :key="tk.x" class="absolute top-0 h-full border-l border-pebble-border-strong/60 pl-0.5 text-[9px] leading-[10px] text-pebble-text-off tabular-nums" :style="{ left: PAD + tk.x + 'px' }">{{ tk.label }}</div>
        </div>
        <!-- Kept parts, end to end (a seam between parts) -->
        <div v-for="b in boxes" :key="b.i"
             class="absolute rounded-md overflow-hidden bg-black select-none touch-none cursor-pointer border-2"
             :class="[sel === b.i ? 'border-pebble-accent z-10' : 'border-transparent hover:border-white/40', b.dragging ? 'z-20' : '']"
             :style="{ left: PAD + b.x + 1 + 'px', width: Math.max(6, b.w - 2) + 'px', top: RULER_H + 4 + 'px', height: STRIP_H + 'px' }"
             :data-cut="b.i" :title="`Part ${b.i + 1}: ${fmtTime(b.from, true)}–${fmtTime(b.to, true)} of the video`"
             @pointerdown="scrubDown($event, true)" @pointermove="scrubMove" @pointerup="scrubUp" @pointercancel="scrubUp">
          <div v-for="(tl, j) in b.tiles" :key="j" class="absolute top-0 h-full bg-center bg-cover pointer-events-none"
               :style="{ left: tl.x + 'px', width: tl.w + 'px', backgroundImage: frameAt(tl.src) ? `url(${frameAt(tl.src)})` : undefined, filter: b.filter !== 'none' ? b.filter : undefined }" />
          <!-- What this part does differently (speed, stabilized, silent) -->
          <span v-if="b.speed !== 1 || b.stab || b.silent" class="absolute left-3.5 top-0.5 flex items-center gap-0.5 pointer-events-none" data-part-badges>
            <span v-if="b.speed !== 1" class="px-1 rounded bg-black/70 text-white text-[9px] leading-[13px] tabular-nums">{{ +b.speed.toFixed(2) }}×</span>
            <span v-if="b.stab" class="px-0.5 rounded bg-black/70 text-white" title="Stabilized"><AppIcon name="stabilize" :size="10" /></span>
            <span v-if="b.silent" class="px-0.5 rounded bg-black/70 text-white" title="Silent"><AppIcon name="volume-x" :size="10" /></span>
          </span>
          <template v-if="sel === b.i && !locked">
            <div class="absolute left-0 top-0 h-full w-3 bg-pebble-accent cursor-ew-resize flex items-center justify-center" data-edge="start" title="Drag to trim the start of this part"
                 @pointerdown="handleDown($event, b.i, 'start')" @pointermove="handleMove" @pointerup="handleUp" @pointercancel="handleUp">
              <span class="w-0.5 h-4 rounded bg-white/90" />
            </div>
            <div class="absolute right-0 top-0 h-full w-3 bg-pebble-accent cursor-ew-resize flex items-center justify-center" data-edge="end" title="Drag to trim the end of this part"
                 @pointerdown="handleDown($event, b.i, 'end')" @pointermove="handleMove" @pointerup="handleUp" @pointercancel="handleUp">
              <span class="w-0.5 h-4 rounded bg-white/90" />
            </div>
          </template>
          <span v-if="b.dragging" class="absolute left-1/2 -translate-x-1/2 bottom-1 px-1 rounded bg-black/75 text-white text-2xs tabular-nums pointer-events-none">{{ fmtTime(b.to - b.from, true) }}</span>
        </div>
        <!-- Seams: the transition into the next part (click: choose) -->
        <button v-for="sm in seams" :key="`seam-${sm.k}`" type="button"
                class="absolute z-20 -translate-x-1/2 w-5 h-5 rounded-md border flex items-center justify-center shadow-sm"
                :class="sm.style ? 'bg-pebble-accent border-pebble-accent text-pebble-on-accent' : 'bg-pebble-surface border-pebble-border-strong text-pebble-text-dim hover:text-pebble-text'"
                :style="{ left: PAD + sm.x + 'px', top: RULER_H + 4 + STRIP_H / 2 - 10 + 'px' }"
                :title="sm.style ? `Transition: ${TRANSITION_LABEL[sm.style]} (${sm.eff.toFixed(1)} s) — click to change` : 'No transition (a cut) — click to add one'"
                :disabled="locked" :data-seam="sm.k" @pointerdown.stop @click.stop="openSeam($event, sm.k)">
          <AppIcon :name="sm.style ? 'transition' : 'plus'" :size="11" />
        </button>
        <!-- Playhead -->
        <div class="absolute top-0 bottom-0 w-px bg-pebble-danger pointer-events-none z-30" :style="{ left: PAD + t * pps + 'px' }" data-tl-playhead>
          <div class="absolute -top-0 -left-[5px] w-[11px] h-[7px] bg-pebble-danger" style="clip-path: polygon(0 0, 100% 0, 50% 100%)" />
        </div>
      </div>
    </div>
    <VideoPop v-if="seamOpen !== null && seamOpen < cuts.length - 1" :anchor="seamAnchor" :title="`Transition · parts ${seamOpen + 1} → ${seamOpen + 2}`" :width="260" @close="seamOpen = null">
      <div class="grid grid-cols-4 gap-1">
        <button type="button" class="pa-btn !h-7 !px-0 justify-center text-2xs" :class="!cuts[seamOpen]?.transition ? '!border-pebble-accent !text-pebble-accent-soft' : ''"
                data-transition="none" @click="setTransition(seamOpen!, null)">None</button>
        <button v-for="st in TRANSITION_STYLES" :key="st" type="button" class="pa-btn !h-7 !px-0 justify-center text-2xs"
                :class="cuts[seamOpen]?.transition?.style === st ? '!border-pebble-accent !text-pebble-accent-soft' : ''"
                :data-transition="st" @click="setTransition(seamOpen!, st)">{{ TRANSITION_LABEL[st] }}</button>
      </div>
      <AppSlider v-model="seamSec" label="Length" :min="TRANSITION_MIN_SEC" :max="TRANSITION_MAX_SEC" :step="0.1" unit=" s" :reset-to="TRANSITION_DEFAULT_SEC" :disabled="!cuts[seamOpen]?.transition" />
      <p class="text-2xs text-pebble-text-dim leading-snug">Overlaps the seam — the video keeps its length. Shorter parts shorten it.</p>
    </VideoPop>
  </div>
</template>
